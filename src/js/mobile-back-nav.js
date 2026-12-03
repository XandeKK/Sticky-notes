/**
 * Android Mobile Back Navigation & Double-Press-to-Exit Controller.
 *
 * Pure state machine decoupled from DOM/Tauri globals so every navigation rule,
 * overlay dismissal, unsaved-change flush, and 2-second double-back exit window
 * can be deterministically verified in automated tests as well as driven by
 * Tauri 2's native Android `onBackButtonPress` event.
 */

export const HOME_TAB = 'notes';
export const EXIT_CONFIRM_WINDOW_MS = 2000;
export const EXIT_TOAST_MESSAGE = 'Press back again to exit';

/**
 * Resolves the list screen that an editor should return to on Back.
 * - Checklist editor -> 'checklists'
 * - Plain sticky note editor -> 'notes'
 */
export function resolveEditorReturnTab(noteKind, fallbackTab = HOME_TAB) {
  if (noteKind === 'checklist') return 'checklists';
  if (noteKind === 'text') return HOME_TAB;
  return fallbackTab || HOME_TAB;
}

/**
 * Creates the authoritative mobile back-navigation controller.
 *
 * Priority order when Back is pressed:
 * 1. Open modal / dialog / bottom sheet / overlay -> close top-most overlay only.
 * 2. Active note or checklist editor -> flush unsaved edits and return to Notes or Checklists.
 * 3. Secondary tab (Settings, History, Checklists) -> navigate to previous screen in stack (or Home).
 * 4. Home screen ('notes') -> double-press within 2 seconds to exit cleanly.
 */
export function createMobileBackController({
  getActiveTab,
  setActiveTab,
  getOpenNote,
  getActiveOverlay,
  closeOverlay,
  closeEditorAndReturn,
  onTabNavigated,
  showExitToast,
  hideExitToast,
  exitApp,
  now = () => Date.now(),
  scheduleTimer = (fn, ms) => setTimeout(fn, ms),
  clearScheduledTimer = (id) => clearTimeout(id),
  exitWindowMs = EXIT_CONFIRM_WINDOW_MS,
} = {}) {
  const tabHistory = [];
  let pendingExit = false;
  let lastHomeBackAt = 0;
  let exitResetTimer = null;
  let handlingInFlight = false;

  function cancelExitPrompt() {
    if (exitResetTimer !== null) {
      clearScheduledTimer(exitResetTimer);
      exitResetTimer = null;
    }
    if (pendingExit) {
      pendingExit = false;
      lastHomeBackAt = 0;
      if (typeof hideExitToast === 'function') {
        hideExitToast();
      }
    }
  }

  function getTabHistory() {
    return [...tabHistory];
  }

  function isExitPromptPending() {
    return pendingExit;
  }

  function isAtHomeScreen() {
    const overlay = typeof getActiveOverlay === 'function' ? getActiveOverlay() : null;
    const openNote = typeof getOpenNote === 'function' ? getOpenNote() : null;
    const tab = typeof getActiveTab === 'function' ? getActiveTab() : HOME_TAB;
    return !overlay && !openNote && tab === HOME_TAB;
  }

  /**
   * Records a forward navigation to another top-level tab and cancels any pending exit prompt.
   */
  function recordTabNavigation(targetTab, { fromTab = null } = {}) {
    if (!targetTab) return;
    cancelExitPrompt();

    const currentTab = fromTab || (typeof getActiveTab === 'function' ? getActiveTab() : HOME_TAB);

    if (targetTab === HOME_TAB) {
      tabHistory.length = 0;
      if (typeof setActiveTab === 'function') setActiveTab(HOME_TAB);
      return;
    }

    if (currentTab !== targetTab) {
      // Remove any earlier occurrence of targetTab so the back stack stays acyclic.
      const existingIdx = tabHistory.indexOf(targetTab);
      if (existingIdx !== -1) {
        tabHistory.splice(existingIdx, 1);
      }
      if (tabHistory[tabHistory.length - 1] !== currentTab) {
        tabHistory.push(currentTab);
      }
    }

    if (typeof setActiveTab === 'function') {
      setActiveTab(targetTab);
    }
  }

  /**
   * Called whenever the user opens an editor or overlay (leaving the idle home state).
   */
  function notifyLeftHome() {
    cancelExitPrompt();
  }

  /**
   * Computes the target tab when closing an editor and keeps the tab back stack consistent.
   */
  function prepareEditorReturn(note) {
    cancelExitPrompt();
    const currentTab = typeof getActiveTab === 'function' ? getActiveTab() : HOME_TAB;
    const targetTab = resolveEditorReturnTab(note?.kind, currentTab);

    if (targetTab === HOME_TAB) {
      tabHistory.length = 0;
    } else if (currentTab !== targetTab) {
      const existingIdx = tabHistory.indexOf(targetTab);
      if (existingIdx !== -1) {
        tabHistory.splice(existingIdx, 1);
      }
      if (tabHistory[tabHistory.length - 1] !== currentTab) {
        tabHistory.push(currentTab);
      }
    }

    if (typeof setActiveTab === 'function') {
      setActiveTab(targetTab);
    }
    return targetTab;
  }

  /**
   * Handles a Back press event (Android system Back button, Back gesture, or Escape).
   *
   * @param {object} [options]
   * @param {boolean} [options.allowExit=true] Whether pressing Back twice on Home may exit the app.
   */
  async function handleBackPress({ allowExit = true } = {}) {
    if (handlingInFlight) {
      return { action: 'busy' };
    }

    // 1. Highest priority: close any open dialog, modal, popup, or overlay first.
    const activeOverlay = typeof getActiveOverlay === 'function' ? getActiveOverlay() : null;
    if (activeOverlay) {
      cancelExitPrompt();
      handlingInFlight = true;
      try {
        const closed = typeof closeOverlay === 'function' ? await closeOverlay(activeOverlay) : true;
        return {
          action: closed === false ? 'blocked' : 'close_overlay',
          overlay: activeOverlay,
        };
      } finally {
        handlingInFlight = false;
      }
    }

    // 2. Active Note or Checklist editor -> flush unsaved changes safely & return to Notes/Checklists.
    const openNote = typeof getOpenNote === 'function' ? getOpenNote() : null;
    if (openNote) {
      cancelExitPrompt();
      handlingInFlight = true;
      try {
        const currentTab = typeof getActiveTab === 'function' ? getActiveTab() : HOME_TAB;
        const targetTab = resolveEditorReturnTab(openNote.kind, currentTab);
        let committed = false;
        const commitReturnTab = () => {
          if (committed) return targetTab;
          committed = true;
          return prepareEditorReturn(openNote);
        };
        if (typeof closeEditorAndReturn === 'function') {
          await closeEditorAndReturn(targetTab, openNote, commitReturnTab);
        }
        if (!committed) {
          commitReturnTab();
        }
        return { action: 'close_editor', targetTab, noteId: openNote.id || null };
      } finally {
        handlingInFlight = false;
      }
    }

    // 3. Secondary screen (Settings, History, Checklists) -> navigate to previous screen or Home.
    const currentTab = typeof getActiveTab === 'function' ? getActiveTab() : HOME_TAB;
    if (currentTab !== HOME_TAB) {
      cancelExitPrompt();
      let previousTab = tabHistory.pop();
      while (previousTab === currentTab && tabHistory.length > 0) {
        previousTab = tabHistory.pop();
      }
      const targetTab = previousTab && previousTab !== currentTab ? previousTab : HOME_TAB;
      if (targetTab === HOME_TAB) {
        tabHistory.length = 0;
      }
      if (typeof setActiveTab === 'function') {
        setActiveTab(targetTab);
      }
      handlingInFlight = true;
      try {
        if (typeof onTabNavigated === 'function') {
          await onTabNavigated(targetTab);
        }
      } finally {
        handlingInFlight = false;
      }
      return { action: 'navigate_tab', fromTab: currentTab, targetTab };
    }

    // 4. Home screen ('notes'): require double-press within 2 seconds to exit.
    if (!allowExit) {
      return { action: 'noop_home' };
    }

    const timestamp = now();
    const withinWindow = pendingExit && timestamp - lastHomeBackAt <= exitWindowMs;

    if (withinWindow) {
      cancelExitPrompt();
      handlingInFlight = true;
      try {
        if (typeof exitApp === 'function') {
          await exitApp();
        }
        return { action: 'exit_app' };
      } finally {
        handlingInFlight = false;
      }
    }

    // First Back press on Home: start 2-second confirmation window and show toast.
    if (exitResetTimer !== null) {
      clearScheduledTimer(exitResetTimer);
      exitResetTimer = null;
    }
    pendingExit = true;
    lastHomeBackAt = timestamp;
    exitResetTimer = scheduleTimer(() => {
      pendingExit = false;
      lastHomeBackAt = 0;
      exitResetTimer = null;
      if (typeof hideExitToast === 'function') {
        hideExitToast();
      }
    }, exitWindowMs);

    if (typeof showExitToast === 'function') {
      showExitToast(EXIT_TOAST_MESSAGE, exitWindowMs);
    }

    return { action: 'prompt_exit', message: EXIT_TOAST_MESSAGE };
  }

  function dispose() {
    cancelExitPrompt();
    tabHistory.length = 0;
  }

  return {
    handleBackPress,
    recordTabNavigation,
    prepareEditorReturn,
    notifyLeftHome,
    cancelExitPrompt,
    getTabHistory,
    isExitPromptPending,
    isAtHomeScreen,
    dispose,
  };
}
