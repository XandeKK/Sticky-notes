import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  createMobileBackController,
  EXIT_CONFIRM_WINDOW_MS,
  EXIT_TOAST_MESSAGE,
  HOME_TAB,
  resolveEditorReturnTab,
} from '../src/js/mobile-back-nav.js';

function createHarness({ initialTab = HOME_TAB } = {}) {
  let currentTime = 1000;
  let nextTimerId = 1;
  const timers = new Map();

  const appState = {
    activeTab: initialTab,
    openNote: null,
    overlays: [], // stack of open overlays, top-most is last
    unsavedTitle: null,
    unsavedContent: null,
    unsavedChecklistItem: null,
    savedChanges: [],
    toasts: [],
    toastVisible: false,
    exitCount: 0,
    renderedTabs: [],
    overlayBlocksClose: false,
  };

  const controller = createMobileBackController({
    getActiveTab: () => appState.activeTab,
    setActiveTab: (tab) => {
      appState.activeTab = tab;
    },
    getOpenNote: () => appState.openNote,
    getActiveOverlay: () =>
      appState.overlays.length > 0 ? appState.overlays[appState.overlays.length - 1] : null,
    closeOverlay: async (overlay) => {
      if (appState.overlayBlocksClose) return false;
      const idx = appState.overlays.lastIndexOf(overlay);
      if (idx !== -1) appState.overlays.splice(idx, 1);
      return true;
    },
    closeEditorAndReturn: async (targetTab, openNote, commitReturnTab) => {
      // Simulate flushing unsaved note/checklist drafts before closing
      if (appState.unsavedTitle !== null) {
        appState.savedChanges.push({
          noteId: openNote.id,
          field: 'title',
          value: appState.unsavedTitle,
        });
        appState.unsavedTitle = null;
      }
      if (appState.unsavedContent !== null) {
        appState.savedChanges.push({
          noteId: openNote.id,
          field: 'content',
          value: appState.unsavedContent,
        });
        appState.unsavedContent = null;
      }
      if (appState.unsavedChecklistItem !== null) {
        appState.savedChanges.push({
          noteId: openNote.id,
          field: 'task',
          value: appState.unsavedChecklistItem,
        });
        appState.unsavedChecklistItem = null;
      }
      commitReturnTab();
      appState.openNote = null;
      appState.renderedTabs.push(targetTab);
    },
    onTabNavigated: async (targetTab) => {
      appState.renderedTabs.push(targetTab);
    },
    showExitToast: (message, durationMs) => {
      appState.toasts.push({ message, durationMs, at: currentTime });
      appState.toastVisible = true;
    },
    hideExitToast: () => {
      appState.toastVisible = false;
    },
    exitApp: async () => {
      appState.exitCount += 1;
    },
    now: () => currentTime,
    scheduleTimer: (fn, ms) => {
      const id = nextTimerId++;
      timers.set(id, { fn, runAt: currentTime + ms });
      return id;
    },
    clearScheduledTimer: (id) => {
      timers.delete(id);
    },
  });

  function advanceTime(ms) {
    currentTime += ms;
    for (const [id, entry] of Array.from(timers.entries())) {
      if (entry.runAt <= currentTime) {
        timers.delete(id);
        entry.fn();
      }
    }
  }

  return { appState, controller, advanceTime };
}

// Test 1: Open Settings and press Back -> return to previous screen
test('1. Settings and History back navigation returns to the previous screen instead of exiting', async () => {
  const { appState, controller } = createHarness();

  // Notes -> Checklists -> Settings
  controller.recordTabNavigation('checklists');
  assert.equal(appState.activeTab, 'checklists');

  controller.recordTabNavigation('settings');
  assert.equal(appState.activeTab, 'settings');

  // Press Back from Settings -> returns to Checklists (previous screen)
  const r1 = await controller.handleBackPress();
  assert.equal(r1.action, 'navigate_tab');
  assert.equal(r1.targetTab, 'checklists');
  assert.equal(appState.activeTab, 'checklists');
  assert.equal(appState.exitCount, 0);

  // Navigate to History -> press Back -> returns to Checklists
  controller.recordTabNavigation('history');
  assert.equal(appState.activeTab, 'history');
  const r2 = await controller.handleBackPress();
  assert.equal(r2.action, 'navigate_tab');
  assert.equal(r2.targetTab, 'checklists');

  // Press Back from Checklists -> returns to Home (Notes)
  const r3 = await controller.handleBackPress();
  assert.equal(r3.action, 'navigate_tab');
  assert.equal(r3.targetTab, 'notes');
  assert.equal(appState.activeTab, 'notes');
  assert.equal(appState.exitCount, 0);
});

// Test 2: Open note editor and press Back -> return to Notes preserving unsaved changes
test('2. Note editor Back press flushes unsaved title/content and returns to Notes', async () => {
  const { appState, controller } = createHarness();
  appState.openNote = { id: 'note-1', kind: 'text', title: 'Draft' };
  appState.unsavedTitle = 'Updated Title';
  appState.unsavedContent = 'Important unsaved paragraph';
  controller.notifyLeftHome();

  const res = await controller.handleBackPress();
  assert.equal(res.action, 'close_editor');
  assert.equal(res.targetTab, 'notes');
  assert.equal(appState.openNote, null);
  assert.equal(appState.activeTab, 'notes');
  assert.equal(appState.exitCount, 0);
  assert.deepEqual(appState.savedChanges, [
    { noteId: 'note-1', field: 'title', value: 'Updated Title' },
    { noteId: 'note-1', field: 'content', value: 'Important unsaved paragraph' },
  ]);
});

// Test 3: Open checklist editor and press Back -> return to Checklists preserving changes
test('3. Checklist editor Back press flushes unsaved edits and returns to Checklists', async () => {
  const { appState, controller } = createHarness();
  // Even if opened from Notes tab, checklist editor returns to Checklists and preserves Notes on stack
  appState.openNote = { id: 'chk-1', kind: 'checklist', title: 'Daily Routine' };
  appState.unsavedTitle = 'Daily Routine v2';
  appState.unsavedChecklistItem = 'Drink water';
  controller.notifyLeftHome();

  const res = await controller.handleBackPress();
  assert.equal(res.action, 'close_editor');
  assert.equal(res.targetTab, 'checklists');
  assert.equal(appState.openNote, null);
  assert.equal(appState.activeTab, 'checklists');
  assert.equal(appState.exitCount, 0);
  assert.deepEqual(appState.savedChanges, [
    { noteId: 'chk-1', field: 'title', value: 'Daily Routine v2' },
    { noteId: 'chk-1', field: 'task', value: 'Drink water' },
  ]);

  // Pressing Back again from Checklists returns to Notes (Home)
  const r2 = await controller.handleBackPress();
  assert.equal(r2.action, 'navigate_tab');
  assert.equal(r2.targetTab, 'notes');
  assert.equal(appState.activeTab, 'notes');
});

// Test 4: Open a dialog/overlay and press Back -> close overlay first without leaving underlying screen
test('4. Open dialog, sheet, or color overlay closes first without leaving underlying screen', async () => {
  const { appState, controller } = createHarness();

  // Navigate to Settings and open Pair dialog + Wizard dialog
  controller.recordTabNavigation('settings');
  appState.overlays.push('pair');
  appState.overlays.push('wizard');

  const r1 = await controller.handleBackPress();
  assert.equal(r1.action, 'close_overlay');
  assert.equal(r1.overlay, 'wizard');
  assert.equal(appState.activeTab, 'settings');
  assert.deepEqual(appState.overlays, ['pair']);

  const r2 = await controller.handleBackPress();
  assert.equal(r2.action, 'close_overlay');
  assert.equal(r2.overlay, 'pair');
  assert.equal(appState.activeTab, 'settings');
  assert.deepEqual(appState.overlays, []);

  // Next Back press now navigates away from Settings back to Notes
  const r3 = await controller.handleBackPress();
  assert.equal(r3.action, 'navigate_tab');
  assert.equal(r3.targetTab, 'notes');
  assert.equal(appState.exitCount, 0);
});

// Test 5: On Home screen, first Back press shows exit message without closing
test('5. Home screen first Back press shows exit toast and does not exit', async () => {
  const { appState, controller } = createHarness();

  const res = await controller.handleBackPress();
  assert.equal(res.action, 'prompt_exit');
  assert.equal(res.message, EXIT_TOAST_MESSAGE);
  assert.equal(appState.exitCount, 0);
  assert.equal(controller.isExitPromptPending(), true);
  assert.equal(appState.toastVisible, true);
  assert.equal(appState.toasts[0].message, 'Press back again to exit');
  assert.equal(appState.toasts[0].durationMs, EXIT_CONFIRM_WINDOW_MS);
});

// Test 6: On Home screen, pressing Back twice within 2 seconds exits cleanly
test('6. Home screen double Back press within 2 seconds exits cleanly', async () => {
  const { appState, controller, advanceTime } = createHarness();

  const r1 = await controller.handleBackPress();
  assert.equal(r1.action, 'prompt_exit');
  assert.equal(appState.exitCount, 0);

  advanceTime(1500); // within 2000ms window
  const r2 = await controller.handleBackPress();
  assert.equal(r2.action, 'exit_app');
  assert.equal(appState.exitCount, 1);
  assert.equal(controller.isExitPromptPending(), false);
  assert.equal(appState.toastVisible, false);
});

// Test 7: Waiting longer than 2 seconds resets double-press state and keeps app open
test('7. Waiting > 2 seconds after first Back press resets exit state and keeps app open', async () => {
  const { appState, controller, advanceTime } = createHarness();

  const r1 = await controller.handleBackPress();
  assert.equal(r1.action, 'prompt_exit');
  assert.equal(appState.exitCount, 0);

  // Advance beyond 2 seconds
  advanceTime(2100);
  assert.equal(controller.isExitPromptPending(), false);
  assert.equal(appState.toastVisible, false);

  // Next press must show the toast again, NOT exit
  const r2 = await controller.handleBackPress();
  assert.equal(r2.action, 'prompt_exit');
  assert.equal(appState.exitCount, 0);
  assert.equal(appState.toasts.length, 2);
  assert.equal(appState.toasts[1].message, 'Press back again to exit');
});

// Test 7b: Navigating away from Home cancels pending double-press exit state
test('7b. Navigating away from Home cancels pending exit prompt', async () => {
  const { appState, controller, advanceTime } = createHarness();

  await controller.handleBackPress();
  assert.equal(controller.isExitPromptPending(), true);

  // Navigate to Settings before 2s elapse
  advanceTime(500);
  controller.recordTabNavigation('settings');
  assert.equal(controller.isExitPromptPending(), false);
  assert.equal(appState.toastVisible, false);

  // Press Back to return to Home -> must return to Home, NOT exit
  const rBack = await controller.handleBackPress();
  assert.equal(rBack.action, 'navigate_tab');
  assert.equal(rBack.targetTab, 'notes');
  assert.equal(appState.exitCount, 0);

  // Pressing Back again immediately on Home must start a fresh first press
  advanceTime(300);
  const rHome = await controller.handleBackPress();
  assert.equal(rHome.action, 'prompt_exit');
  assert.equal(appState.exitCount, 0);
});

// Test 8: Linux desktop capabilities & files remain completely untouched; mobile capabilities enable native exit
test('8. Mobile capabilities allow core:app:allow-exit while Linux desktop config stays isolated', () => {
  const mobileCap = JSON.parse(
    fs.readFileSync(path.resolve('src-tauri/capabilities/mobile.json'), 'utf8')
  );
  const desktopCap = JSON.parse(
    fs.readFileSync(path.resolve('src-tauri/capabilities/default.json'), 'utf8')
  );
  const apiSource = fs.readFileSync(path.resolve('src/js/api.js'), 'utf8');
  const mobileSource = fs.readFileSync(path.resolve('src/js/mobile.js'), 'utf8');
  const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');

  assert.ok(
    mobileCap.permissions.includes('core:app:allow-exit'),
    'mobile.json must grant core:app:allow-exit for native Android activity finish'
  );
  assert.ok(
    !desktopCap.permissions.includes('core:app:allow-exit'),
    'default.json (Linux desktop) should remain untouched'
  );
  assert.ok(
    !stripComments(apiSource).includes('window.close(') &&
      !stripComments(mobileSource).includes('window.close('),
    'mobile code must never invoke browser window.close() as a substitute for native Android exit'
  );
  assert.equal(resolveEditorReturnTab('text'), 'notes');
  assert.equal(resolveEditorReturnTab('checklist'), 'checklists');
});
