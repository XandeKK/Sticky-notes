/**
 * Phase 2 Bidirectional Synchronization Engine (Deterministic JS Implementation).
 *
 * Mirrors the exact algorithms in `src-tauri/src/sync.rs` and `src-tauri/src/db_sync.rs`:
 * - Dataset validation (schema version, unique UUIDs, foreign key integrity)
 * - Read-only Initial Synchronization Preview (Option A / B / C)
 * - Conflict detection (notes, checklists, tasks, completion states, deletion vs edit)
 * - Conflict resolution (Keep Computer, Keep Phone, Keep Both with new UUID, Resolve Manually)
 * - Incremental delta synchronization (loop-free via originDeviceId + lastSyncedVersion)
 * - Tombstone propagation and safe retention until all active peers acknowledge
 * - Atomic transaction commit with full rollback, pre-sync backups, backup restore, and device revocation
 */

export const SYNC_PROTOCOL_VERSION = 2;

export const INITIAL_STRATEGIES = {
  USE_COMPUTER: 'use_computer',
  USE_PHONE: 'use_phone',
  MERGE_BOTH: 'merge_both',
};

export const CONFLICT_CHOICES = {
  KEEP_COMPUTER: 'keep_computer',
  KEEP_PHONE: 'keep_phone',
  KEEP_BOTH: 'keep_both',
  MANUAL_MERGE: 'manual_merge',
};

function deepClone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

function makeUuid(prefix = 'id') {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 10)}`;
}

export function notesContentEqual(a, b) {
  if (!a || !b) return false;
  return (
    a.title === b.title &&
    a.kind === b.kind &&
    (a.content || '') === (b.content || '') &&
    (a.recurrence || null) === (b.recurrence || null) &&
    a.color === b.color &&
    Boolean(a.pinned) === Boolean(b.pinned) &&
    Boolean(a.archived) === Boolean(b.archived)
  );
}

export function tasksContentEqual(a, b) {
  if (!a || !b) return false;
  const daysA = JSON.stringify(Array.isArray(a.scheduleDays) ? a.scheduleDays : []);
  const daysB = JSON.stringify(Array.isArray(b.scheduleDays) ? b.scheduleDays : []);
  return (
    a.noteId === b.noteId &&
    a.title === b.title &&
    (a.details || '') === (b.details || '') &&
    Number(a.position) === Number(b.position) &&
    Boolean(a.completed) === Boolean(b.completed) &&
    daysA === daysB &&
    (a.scheduleDayOfMonth ?? null) === (b.scheduleDayOfMonth ?? null) &&
    (a.scheduleRecurrence || null) === (b.scheduleRecurrence || null) &&
    (a.reminderTime || null) === (b.reminderTime || null) &&
    (a.reminderEnabled !== undefined ? Boolean(a.reminderEnabled) : true) ===
      (b.reminderEnabled !== undefined ? Boolean(b.reminderEnabled) : true)
  );
}

export function validateDatasetSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') {
    throw new Error('Invalid dataset snapshot: payload is empty.');
  }
  if (Number(snapshot.protocolVersion) > SYNC_PROTOCOL_VERSION) {
    throw new Error(
      `Unsupported sync protocol version ${snapshot.protocolVersion} (max ${SYNC_PROTOCOL_VERSION}).`
    );
  }
  const noteIds = new Set();
  for (const n of snapshot.notes || []) {
    if (!n.id || !String(n.id).trim()) throw new Error('Invalid note: empty UUID.');
    if (noteIds.has(n.id)) throw new Error(`Duplicate note UUID detected: ${n.id}`);
    if (n.kind !== 'text' && n.kind !== 'checklist') {
      throw new Error(`Invalid note kind '${n.kind}' for note ${n.id}`);
    }
    if (n.recurrence && !['daily', 'weekly', 'monthly'].includes(n.recurrence)) {
      throw new Error(`Invalid recurrence '${n.recurrence}' for note ${n.id}`);
    }
    noteIds.add(n.id);
  }
  const taskIds = new Set();
  for (const t of snapshot.tasks || []) {
    if (!t.id || !String(t.id).trim()) throw new Error('Invalid task: empty UUID.');
    if (taskIds.has(t.id)) throw new Error(`Duplicate task UUID detected: ${t.id}`);
    if (!noteIds.has(t.noteId)) {
      throw new Error(`Orphan task ${t.id} references missing note ${t.noteId}`);
    }
    taskIds.add(t.id);
  }
  const compIds = new Set();
  for (const c of snapshot.completions || []) {
    if (!c.id || !String(c.id).trim()) throw new Error('Invalid completion: empty UUID.');
    if (compIds.has(c.id)) throw new Error(`Duplicate completion UUID detected: ${c.id}`);
    if (!noteIds.has(c.noteId)) {
      throw new Error(`Orphan completion ${c.id} references missing note ${c.noteId}`);
    }
    compIds.add(c.id);
  }
  return true;
}

function buildTombstoneMap(tombstones) {
  const map = new Map();
  for (const t of tombstones || []) {
    const key = `${t.entityType}:${t.entityId}`;
    const existing = map.get(key);
    if (!existing || String(t.deletedAt) > String(existing.deletedAt)) {
      map.set(key, t);
    }
  }
  return map;
}

function summarizeNote(note) {
  if (!note) return null;
  return {
    id: note.id,
    title: note.title,
    kind: note.kind,
    content: note.content || '',
    recurrence: note.recurrence || null,
    color: note.color,
    pinned: Boolean(note.pinned),
    archived: Boolean(note.archived),
    updatedAt: note.updatedAt,
  };
}

function summarizeTask(task) {
  if (!task) return null;
  return {
    id: task.id,
    noteId: task.noteId,
    title: task.title,
    details: task.details || '',
    position: Number(task.position || 0),
    completed: Boolean(task.completed),
    scheduleDays: Array.isArray(task.scheduleDays) ? task.scheduleDays : [],
    scheduleDayOfMonth: task.scheduleDayOfMonth ?? null,
    scheduleRecurrence: task.scheduleRecurrence || null,
    reminderTime: task.reminderTime || null,
    reminderEnabled: task.reminderEnabled !== undefined ? Boolean(task.reminderEnabled) : true,
    createdAt: task.createdAt,
  };
}

/**
 * Computes a complete read-only Initial Synchronization Preview WITHOUT mutating either device.
 */
export function computeInitialSyncPreview(computerSnap, phoneSnap, strategy) {
  validateDatasetSnapshot(computerSnap);
  validateDatasetSnapshot(phoneSnap);

  const compNotes = new Map((computerSnap.notes || []).map((n) => [n.id, n]));
  const phoneNotes = new Map((phoneSnap.notes || []).map((n) => [n.id, n]));
  const compTasks = new Map((computerSnap.tasks || []).map((t) => [t.id, t]));
  const phoneTasks = new Map((phoneSnap.tasks || []).map((t) => [t.id, t]));
  const compTombstones = buildTombstoneMap(computerSnap.tombstones);
  const phoneTombstones = buildTombstoneMap(phoneSnap.tombstones);

  const computerNotesCount = (computerSnap.notes || []).filter((n) => n.kind === 'text').length;
  const computerChecklistsCount = (computerSnap.notes || []).filter((n) => n.kind === 'checklist').length;
  const phoneNotesCount = (phoneSnap.notes || []).filter((n) => n.kind === 'text').length;
  const phoneChecklistsCount = (phoneSnap.notes || []).filter((n) => n.kind === 'checklist').length;

  let newNotesFromComputer = 0;
  let newNotesFromPhone = 0;
  let newChecklistsFromComputer = 0;
  let newChecklistsFromPhone = 0;
  let newTasksFromComputer = 0;
  let newTasksFromPhone = 0;
  let notesToUpdate = 0;
  let checklistsToUpdate = 0;
  let alreadyMatchingRecords = 0;
  let tombstoneAffectedCount = 0;
  const conflicts = [];
  const warnings = [];

  if (strategy === INITIAL_STRATEGIES.USE_COMPUTER) {
    warnings.push(
      'Phone user data (notes, checklists, items, and completion history) will be replaced with your computer data. A recoverable pre-sync backup will be created on both devices first.'
    );
    for (const [id, cn] of compNotes) {
      const pn = phoneNotes.get(id);
      if (!pn) {
        if (cn.kind === 'checklist') newChecklistsFromComputer += 1;
        else newNotesFromComputer += 1;
      } else if (notesContentEqual(cn, pn)) {
        alreadyMatchingRecords += 1;
      } else {
        if (cn.kind === 'checklist') checklistsToUpdate += 1;
        else notesToUpdate += 1;
      }
    }
    for (const [id, ct] of compTasks) {
      const pt = phoneTasks.get(id);
      if (!pt) newTasksFromComputer += 1;
      else if (tasksContentEqual(ct, pt)) alreadyMatchingRecords += 1;
    }
    tombstoneAffectedCount = (computerSnap.tombstones || []).length;
  } else if (strategy === INITIAL_STRATEGIES.USE_PHONE) {
    warnings.push(
      'Computer user data (notes, checklists, items, and completion history) will be replaced with your phone data. Desktop window & sidebar settings will be preserved, and a recoverable backup will be created first.'
    );
    for (const [id, pn] of phoneNotes) {
      const cn = compNotes.get(id);
      if (!cn) {
        if (pn.kind === 'checklist') newChecklistsFromPhone += 1;
        else newNotesFromPhone += 1;
      } else if (notesContentEqual(cn, pn)) {
        alreadyMatchingRecords += 1;
      } else {
        if (pn.kind === 'checklist') checklistsToUpdate += 1;
        else notesToUpdate += 1;
      }
    }
    for (const [id, pt] of phoneTasks) {
      const ct = compTasks.get(id);
      if (!ct) newTasksFromPhone += 1;
      else if (tasksContentEqual(ct, pt)) alreadyMatchingRecords += 1;
    }
    tombstoneAffectedCount = (phoneSnap.tombstones || []).length;
  } else {
    // MERGE_BOTH
    const allNoteIds = new Set([...compNotes.keys(), ...phoneNotes.keys()]);
    for (const id of allNoteIds) {
      const cn = compNotes.get(id) || null;
      const pn = phoneNotes.get(id) || null;
      const cDel = compTombstones.get(`note:${id}`) || null;
      const pDel = phoneTombstones.get(`note:${id}`) || null;

      if (cn && pn) {
        if (notesContentEqual(cn, pn)) {
          alreadyMatchingRecords += 1;
        } else {
          conflicts.push({
            conflictId: `conflict-note-${id}`,
            entityType: 'note',
            entityId: id,
            parentNoteId: id,
            title: cn.title || pn.title || 'Untitled Note',
            conflictKind: 'edit_vs_edit',
            summary:
              cn.kind === 'checklist'
                ? 'Checklist title or settings were modified differently on computer and phone.'
                : 'Note content or metadata was modified differently on computer and phone.',
            computerVersion: summarizeNote(cn),
            phoneVersion: summarizeNote(pn),
            computerDeletedAt: null,
            phoneDeletedAt: null,
          });
        }
      } else if (cn && !pn) {
        if (pDel) {
          tombstoneAffectedCount += 1;
          if (String(cn.updatedAt) > String(pDel.deletedAt)) {
            conflicts.push({
              conflictId: `conflict-note-${id}`,
              entityType: 'note',
              entityId: id,
              parentNoteId: id,
              title: cn.title || 'Untitled Note',
              conflictKind: 'deletion_vs_edit',
              summary: 'Deleted on phone, but edited more recently on computer.',
              computerVersion: summarizeNote(cn),
              phoneVersion: null,
              computerDeletedAt: null,
              phoneDeletedAt: pDel.deletedAt,
            });
          }
        } else {
          if (cn.kind === 'checklist') newChecklistsFromComputer += 1;
          else newNotesFromComputer += 1;
        }
      } else if (!cn && pn) {
        if (cDel) {
          tombstoneAffectedCount += 1;
          if (String(pn.updatedAt) > String(cDel.deletedAt)) {
            conflicts.push({
              conflictId: `conflict-note-${id}`,
              entityType: 'note',
              entityId: id,
              parentNoteId: id,
              title: pn.title || 'Untitled Note',
              conflictKind: 'deletion_vs_edit',
              summary: 'Deleted on computer, but edited more recently on phone.',
              computerVersion: null,
              phoneVersion: summarizeNote(pn),
              computerDeletedAt: cDel.deletedAt,
              phoneDeletedAt: null,
            });
          }
        } else {
          if (pn.kind === 'checklist') newChecklistsFromPhone += 1;
          else newNotesFromPhone += 1;
        }
      }
    }

    const allTaskIds = new Set([...compTasks.keys(), ...phoneTasks.keys()]);
    for (const id of allTaskIds) {
      const ct = compTasks.get(id) || null;
      const pt = phoneTasks.get(id) || null;
      const cDel = compTombstones.get(`task:${id}`) || null;
      const pDel = phoneTombstones.get(`task:${id}`) || null;

      if (ct && pt) {
        if (tasksContentEqual(ct, pt)) {
          alreadyMatchingRecords += 1;
        } else {
          const completionConflict = Boolean(ct.completed) !== Boolean(pt.completed);
          conflicts.push({
            conflictId: `conflict-task-${id}`,
            entityType: 'task',
            entityId: id,
            parentNoteId: ct.noteId,
            title: ct.title || pt.title || 'Checklist Item',
            conflictKind: completionConflict ? 'task_completion_conflict' : 'edit_vs_edit',
            summary: completionConflict
              ? 'Checklist item completion status differs between computer and phone.'
              : 'Checklist item text, details, or order changed on both devices.',
            computerVersion: summarizeTask(ct),
            phoneVersion: summarizeTask(pt),
            computerDeletedAt: null,
            phoneDeletedAt: null,
          });
        }
      } else if (ct && !pt) {
        if (pDel) {
          tombstoneAffectedCount += 1;
          conflicts.push({
            conflictId: `conflict-task-${id}`,
            entityType: 'task',
            entityId: id,
            parentNoteId: ct.noteId,
            title: ct.title || 'Checklist Item',
            conflictKind: 'deletion_vs_edit',
            summary: 'Checklist item was deleted on phone while still present on computer.',
            computerVersion: summarizeTask(ct),
            phoneVersion: null,
            computerDeletedAt: null,
            phoneDeletedAt: pDel.deletedAt,
          });
        } else {
          newTasksFromComputer += 1;
        }
      } else if (!ct && pt) {
        if (cDel) {
          tombstoneAffectedCount += 1;
          conflicts.push({
            conflictId: `conflict-task-${id}`,
            entityType: 'task',
            entityId: id,
            parentNoteId: pt.noteId,
            title: pt.title || 'Checklist Item',
            conflictKind: 'deletion_vs_edit',
            summary: 'Checklist item was deleted on computer while still present on phone.',
            computerVersion: null,
            phoneVersion: summarizeTask(pt),
            computerDeletedAt: cDel.deletedAt,
            phoneDeletedAt: null,
          });
        } else {
          newTasksFromPhone += 1;
        }
      }
    }
  }

  // Recurring history union count
  const compCompKeys = new Set(
    (computerSnap.completions || []).map((c) => `${c.taskId}|${c.periodKey}`)
  );
  const phoneCompKeys = new Set(
    (phoneSnap.completions || []).map((c) => `${c.taskId}|${c.periodKey}`)
  );
  let newCompletionsCount = 0;
  if (strategy === INITIAL_STRATEGIES.USE_COMPUTER) {
    for (const k of compCompKeys) if (!phoneCompKeys.has(k)) newCompletionsCount += 1;
  } else if (strategy === INITIAL_STRATEGIES.USE_PHONE) {
    for (const k of phoneCompKeys) if (!compCompKeys.has(k)) newCompletionsCount += 1;
  } else {
    for (const k of compCompKeys) if (!phoneCompKeys.has(k)) newCompletionsCount += 1;
    for (const k of phoneCompKeys) if (!compCompKeys.has(k)) newCompletionsCount += 1;
  }

  return {
    strategy,
    computerDeviceId: computerSnap.deviceId,
    computerDeviceName: computerSnap.deviceName,
    phoneDeviceId: phoneSnap.deviceId,
    phoneDeviceName: phoneSnap.deviceName,
    computerNotesCount,
    computerChecklistsCount,
    computerTasksCount: (computerSnap.tasks || []).length,
    computerCompletionsCount: (computerSnap.completions || []).length,
    phoneNotesCount,
    phoneChecklistsCount,
    phoneTasksCount: (phoneSnap.tasks || []).length,
    phoneCompletionsCount: (phoneSnap.completions || []).length,
    newNotesFromComputer,
    newNotesFromPhone,
    newChecklistsFromComputer,
    newChecklistsFromPhone,
    newTasksFromComputer,
    newTasksFromPhone,
    newCompletionsCount,
    notesToUpdate,
    checklistsToUpdate,
    alreadyMatchingRecords,
    tombstoneAffectedCount,
    conflicts,
    warnings,
  };
}

/**
 * Resolves the unified initial sync dataset after the user confirms strategy + conflict resolutions.
 */
export function resolveInitialSyncDataset(computerSnap, phoneSnap, strategy, resolutions = []) {
  const preview = computeInitialSyncPreview(computerSnap, phoneSnap, strategy);
  const resolutionMap = new Map((resolutions || []).map((r) => [r.conflictId, r]));

  if (strategy === INITIAL_STRATEGIES.MERGE_BOTH) {
    for (const c of preview.conflicts) {
      if (!resolutionMap.has(c.conflictId)) {
        throw new Error(
          `Conflict '${c.title}' (${c.entityId}) requires an explicit resolution before committing.`
        );
      }
    }
  }

  if (strategy === INITIAL_STRATEGIES.USE_COMPUTER) {
    return {
      protocolVersion: SYNC_PROTOCOL_VERSION,
      strategy,
      notes: deepClone(computerSnap.notes || []),
      tasks: deepClone(computerSnap.tasks || []),
      completions: deepClone(computerSnap.completions || []),
      tombstones: deepClone(computerSnap.tombstones || []),
      addedCount:
        preview.newNotesFromComputer +
        preview.newChecklistsFromComputer +
        preview.newTasksFromComputer,
      updatedCount: preview.notesToUpdate + preview.checklistsToUpdate,
      deletedCount: Math.max(
        0,
        (phoneSnap.notes || []).length - (computerSnap.notes || []).length
      ),
      resolvedConflicts: 0,
    };
  }

  if (strategy === INITIAL_STRATEGIES.USE_PHONE) {
    return {
      protocolVersion: SYNC_PROTOCOL_VERSION,
      strategy,
      notes: deepClone(phoneSnap.notes || []),
      tasks: deepClone(phoneSnap.tasks || []),
      completions: deepClone(phoneSnap.completions || []),
      tombstones: deepClone(phoneSnap.tombstones || []),
      addedCount:
        preview.newNotesFromPhone + preview.newChecklistsFromPhone + preview.newTasksFromPhone,
      updatedCount: preview.notesToUpdate + preview.checklistsToUpdate,
      deletedCount: Math.max(
        0,
        (computerSnap.notes || []).length - (phoneSnap.notes || []).length
      ),
      resolvedConflicts: 0,
    };
  }

  // MERGE_BOTH
  const compNotes = new Map((computerSnap.notes || []).map((n) => [n.id, n]));
  const phoneNotes = new Map((phoneSnap.notes || []).map((n) => [n.id, n]));
  const compTasks = new Map((computerSnap.tasks || []).map((t) => [t.id, t]));
  const phoneTasks = new Map((phoneSnap.tasks || []).map((t) => [t.id, t]));
  const compTombstones = buildTombstoneMap(computerSnap.tombstones);
  const phoneTombstones = buildTombstoneMap(phoneSnap.tombstones);

  const finalNotes = new Map();
  const finalTasks = new Map();
  const finalTombstones = new Map();
  const duplicatedNoteClones = [];
  let resolvedConflicts = 0;

  // Merge notes
  const allNoteIds = new Set([...compNotes.keys(), ...phoneNotes.keys()]);
  for (const id of allNoteIds) {
    const cn = compNotes.get(id) || null;
    const pn = phoneNotes.get(id) || null;
    const cDel = compTombstones.get(`note:${id}`) || null;
    const pDel = phoneTombstones.get(`note:${id}`) || null;
    const conflictId = `conflict-note-${id}`;
    const res = resolutionMap.get(conflictId);

    if (cn && pn) {
      if (notesContentEqual(cn, pn)) {
        finalNotes.set(id, deepClone(cn));
      } else {
        resolvedConflicts += 1;
        if (res.choice === CONFLICT_CHOICES.KEEP_COMPUTER) {
          finalNotes.set(id, deepClone(cn));
        } else if (res.choice === CONFLICT_CHOICES.KEEP_PHONE) {
          finalNotes.set(id, { ...deepClone(cn), ...deepClone(pn), id });
        } else if (res.choice === CONFLICT_CHOICES.KEEP_BOTH) {
          finalNotes.set(id, deepClone(cn));
          const dupId = makeUuid('note');
          const dup = {
            ...deepClone(pn),
            id: dupId,
            title: `${pn.title} (Phone copy)`,
            updatedAt: new Date().toISOString(),
          };
          finalNotes.set(dupId, dup);
          duplicatedNoteClones.push({ sourceNoteId: id, cloneNoteId: dupId });
        } else if (res.choice === CONFLICT_CHOICES.MANUAL_MERGE) {
          const m = res.manual || {};
          finalNotes.set(id, {
            ...deepClone(cn),
            title: m.title !== undefined ? m.title : cn.title,
            content: m.content !== undefined ? m.content : cn.content,
            color: m.color !== undefined ? m.color : cn.color,
            pinned: m.pinned !== undefined ? Boolean(m.pinned) : cn.pinned,
            archived: m.archived !== undefined ? Boolean(m.archived) : cn.archived,
            updatedAt: new Date().toISOString(),
          });
        }
      }
    } else if (cn && !pn) {
      if (pDel) {
        if (res) {
          resolvedConflicts += 1;
          if (res.choice === CONFLICT_CHOICES.KEEP_PHONE) {
            finalTombstones.set(`note:${id}`, deepClone(pDel));
          } else {
            finalNotes.set(id, deepClone(cn));
          }
        } else {
          // Tombstone is newer than note -> propagate deletion
          finalTombstones.set(`note:${id}`, deepClone(pDel));
        }
      } else {
        finalNotes.set(id, deepClone(cn));
      }
    } else if (!cn && pn) {
      if (cDel) {
        if (res) {
          resolvedConflicts += 1;
          if (res.choice === CONFLICT_CHOICES.KEEP_COMPUTER) {
            finalTombstones.set(`note:${id}`, deepClone(cDel));
          } else {
            finalNotes.set(id, deepClone(pn));
          }
        } else {
          finalTombstones.set(`note:${id}`, deepClone(cDel));
        }
      } else {
        finalNotes.set(id, deepClone(pn));
      }
    }
  }

  // Merge tasks (only for surviving parent notes)
  const allTaskIds = new Set([...compTasks.keys(), ...phoneTasks.keys()]);
  for (const id of allTaskIds) {
    const ct = compTasks.get(id) || null;
    const pt = phoneTasks.get(id) || null;
    const parentId = ct ? ct.noteId : pt.noteId;
    if (!finalNotes.has(parentId)) continue;

    const cDel = compTombstones.get(`task:${id}`) || null;
    const pDel = phoneTombstones.get(`task:${id}`) || null;
    const conflictId = `conflict-task-${id}`;
    const res = resolutionMap.get(conflictId);

    if (ct && pt) {
      if (tasksContentEqual(ct, pt)) {
        finalTasks.set(id, deepClone(ct));
      } else {
        resolvedConflicts += 1;
        if (res.choice === CONFLICT_CHOICES.KEEP_COMPUTER) {
          finalTasks.set(id, deepClone(ct));
        } else if (res.choice === CONFLICT_CHOICES.KEEP_PHONE) {
          finalTasks.set(id, deepClone(pt));
        } else if (res.choice === CONFLICT_CHOICES.KEEP_BOTH) {
          finalTasks.set(id, deepClone(ct));
          const dupId = makeUuid('task');
          finalTasks.set(dupId, {
            ...deepClone(pt),
            id: dupId,
            title: `${pt.title} (Phone copy)`,
            position: Number(pt.position || 0) + 1,
          });
        } else if (res.choice === CONFLICT_CHOICES.MANUAL_MERGE) {
          const m = res.manual || {};
          finalTasks.set(id, {
            ...deepClone(ct),
            title: m.title !== undefined ? m.title : ct.title,
            details: m.details !== undefined ? m.details : ct.details,
            completed: m.completed !== undefined ? Boolean(m.completed) : ct.completed,
            position: m.position !== undefined ? Number(m.position) : ct.position,
          });
        }
      }
    } else if (ct && !pt) {
      if (pDel) {
        resolvedConflicts += 1;
        if (res.choice === CONFLICT_CHOICES.KEEP_PHONE) {
          finalTombstones.set(`task:${id}`, deepClone(pDel));
        } else {
          finalTasks.set(id, deepClone(ct));
        }
      } else {
        finalTasks.set(id, deepClone(ct));
      }
    } else if (!ct && pt) {
      if (cDel) {
        resolvedConflicts += 1;
        if (res.choice === CONFLICT_CHOICES.KEEP_COMPUTER) {
          finalTombstones.set(`task:${id}`, deepClone(cDel));
        } else {
          finalTasks.set(id, deepClone(pt));
        }
      } else {
        finalTasks.set(id, deepClone(pt));
      }
    }
  }

  // Clone phone tasks onto any duplicated Keep Both checklist copies
  for (const { sourceNoteId, cloneNoteId } of duplicatedNoteClones) {
    for (const pt of phoneSnap.tasks || []) {
      if (pt.noteId === sourceNoteId) {
        const dupTaskId = makeUuid('task');
        finalTasks.set(dupTaskId, { ...deepClone(pt), id: dupTaskId, noteId: cloneNoteId });
      }
    }
  }

  // Merge recurring completion history (deduplicated union by taskId + periodKey)
  const completionsByKey = new Map();
  for (const c of [...(computerSnap.completions || []), ...(phoneSnap.completions || [])]) {
    if (!finalNotes.has(c.noteId)) continue;
    const key = `${c.taskId}|${c.periodKey}`;
    const existing = completionsByKey.get(key);
    if (!existing || String(c.completedAt) > String(existing.completedAt)) {
      completionsByKey.set(key, deepClone(c));
    }
  }

  // Keep non-revived tombstones from both devices
  for (const t of [...(computerSnap.tombstones || []), ...(phoneSnap.tombstones || [])]) {
    const key = `${t.entityType}:${t.entityId}`;
    const revived =
      (t.entityType === 'note' && finalNotes.has(t.entityId)) ||
      (t.entityType === 'task' && finalTasks.has(t.entityId));
    if (!revived && !finalTombstones.has(key)) {
      finalTombstones.set(key, deepClone(t));
    }
  }

  const dataset = {
    protocolVersion: SYNC_PROTOCOL_VERSION,
    strategy,
    notes: Array.from(finalNotes.values()),
    tasks: Array.from(finalTasks.values()),
    completions: Array.from(completionsByKey.values()),
    tombstones: Array.from(finalTombstones.values()),
    addedCount:
      preview.newNotesFromComputer +
      preview.newNotesFromPhone +
      preview.newChecklistsFromComputer +
      preview.newChecklistsFromPhone +
      preview.newTasksFromComputer +
      preview.newTasksFromPhone +
      preview.newCompletionsCount,
    updatedCount: preview.notesToUpdate + preview.checklistsToUpdate + resolvedConflicts,
    deletedCount: finalTombstones.size,
    resolvedConflicts,
  };

  validateDatasetSnapshot(dataset);
  return dataset;
}

/**
 * In-memory deterministic replica of `Database` + `db_sync.rs` for automated end-to-end
 * multi-device synchronization testing across all 16 scenarios.
 */
export class DeviceSyncStore {
  constructor(deviceId, deviceName, platform, role) {
    this.deviceId = deviceId;
    this.deviceName = deviceName;
    this.platform = platform;
    this.role = role;
    this.notes = new Map();
    this.tasks = new Map();
    this.completions = new Map();
    this.syncMeta = new Map(); // key: `${entityType}:${entityId}`
    this.tombstones = new Map(); // key: `${entityType}:${entityId}`
    this.peers = new Map();
    this.backups = new Map();
    this.conflicts = new Map();
    this.history = [];
    this.changeSeq = 0;
    this.preferences = { theme: 'light', sidebarPosition: 'right' };
  }

  _nextSeq() {
    this.changeSeq += 1;
    return this.changeSeq;
  }

  _recordMeta(entityType, entityId, isDeleted = false, origin = this.deviceId, syncedVersion = null) {
    const key = `${entityType}:${entityId}`;
    const prev = this.syncMeta.get(key);
    const version = prev ? prev.version + 1 : 1;
    const seq = this._nextSeq();
    this.syncMeta.set(key, {
      entityType,
      entityId,
      version,
      lastSyncedVersion: syncedVersion !== null ? syncedVersion : prev ? prev.lastSyncedVersion : 0,
      originDeviceId: origin,
      modifiedAt: new Date().toISOString(),
      isDeleted,
      changeSeq: seq,
    });
    return seq;
  }

  upsertNote(note) {
    const now = note.updatedAt || new Date().toISOString();
    const record = {
      id: note.id || makeUuid('note'),
      title: note.title || 'Untitled',
      kind: note.kind || 'text',
      content: note.content || '',
      recurrence: note.recurrence || null,
      color: note.color || 'butter',
      pinned: Boolean(note.pinned),
      archived: Boolean(note.archived),
      createdAt: note.createdAt || now,
      updatedAt: now,
    };
    this.notes.set(record.id, record);
    this.tombstones.delete(`note:${record.id}`);
    this._recordMeta('note', record.id, false, this.deviceId);
    return record;
  }

  deleteNote(noteId, deletedAt = new Date().toISOString()) {
    this.notes.delete(noteId);
    for (const [tid, t] of [...this.tasks.entries()]) {
      if (t.noteId === noteId) {
        this.tasks.delete(tid);
        const tSeq = this._recordMeta('task', tid, true, this.deviceId);
        this.tombstones.set(`task:${tid}`, {
          entityType: 'task',
          entityId: tid,
          deletedAt,
          originDeviceId: this.deviceId,
          changeSeq: tSeq,
        });
      }
    }
    for (const [cid, c] of [...this.completions.entries()]) {
      if (c.noteId === noteId) this.completions.delete(cid);
    }
    const seq = this._recordMeta('note', noteId, true, this.deviceId);
    this.tombstones.set(`note:${noteId}`, {
      entityType: 'note',
      entityId: noteId,
      deletedAt,
      originDeviceId: this.deviceId,
      changeSeq: seq,
    });
  }

  upsertTask(task) {
    const now = task.createdAt || new Date().toISOString();
    const record = {
      id: task.id || makeUuid('task'),
      noteId: task.noteId,
      title: task.title || 'Item',
      details: task.details || '',
      position: Number(task.position || 0),
      completed: Boolean(task.completed),
      scheduleDays: Array.isArray(task.scheduleDays) ? [...task.scheduleDays] : [],
      scheduleDayOfMonth: task.scheduleDayOfMonth ?? null,
      scheduleRecurrence: task.scheduleRecurrence || null,
      reminderTime: task.reminderTime || null,
      reminderEnabled: task.reminderEnabled !== undefined ? Boolean(task.reminderEnabled) : true,
      createdAt: now,
    };
    this.tasks.set(record.id, record);
    this.tombstones.delete(`task:${record.id}`);
    this._recordMeta('task', record.id, false, this.deviceId);
    return record;
  }

  deleteTask(taskId, deletedAt = new Date().toISOString()) {
    this.tasks.delete(taskId);
    const seq = this._recordMeta('task', taskId, true, this.deviceId);
    this.tombstones.set(`task:${taskId}`, {
      entityType: 'task',
      entityId: taskId,
      deletedAt,
      originDeviceId: this.deviceId,
      changeSeq: seq,
    });
  }

  addCompletion(comp) {
    const record = {
      id: comp.id || makeUuid('cmp'),
      taskId: comp.taskId,
      noteId: comp.noteId,
      recurrence: comp.recurrence || 'daily',
      periodKey: comp.periodKey,
      taskTitleSnapshot: comp.taskTitleSnapshot || 'Task',
      completedAt: comp.completedAt || new Date().toISOString(),
    };
    this.completions.set(record.id, record);
    this._recordMeta('completion', record.id, false, this.deviceId);
    return record;
  }

  pairWith(peerDeviceId, peerName) {
    this.peers.set(peerDeviceId, {
      peerDeviceId,
      peerName,
      revokedAt: null,
      initialSyncCompleted: false,
      lastPushedSeq: 0,
      lastPulledSeq: 0,
      lastSyncAt: null,
    });
  }

  revokePeer(peerDeviceId) {
    const p = this.peers.get(peerDeviceId);
    if (!p) return false;
    p.revokedAt = new Date().toISOString();
    return true;
  }

  createBackup(reason) {
    const id = makeUuid('bkp');
    this.backups.set(id, {
      id,
      reason,
      createdAt: new Date().toISOString(),
      snapshot: {
        notes: deepClone(Array.from(this.notes.values())),
        tasks: deepClone(Array.from(this.tasks.values())),
        completions: deepClone(Array.from(this.completions.values())),
        syncMeta: deepClone(Array.from(this.syncMeta.entries())),
        tombstones: deepClone(Array.from(this.tombstones.entries())),
        changeSeq: this.changeSeq,
      },
    });
    return id;
  }

  restoreBackup(backupId) {
    const b = this.backups.get(backupId);
    if (!b) throw new Error(`Backup ${backupId} not found.`);
    const snap = deepClone(b.snapshot);
    this.notes = new Map(snap.notes.map((n) => [n.id, n]));
    this.tasks = new Map(snap.tasks.map((t) => [t.id, t]));
    this.completions = new Map(snap.completions.map((c) => [c.id, c]));
    this.syncMeta = new Map(snap.syncMeta);
    this.tombstones = new Map(snap.tombstones);
    this.changeSeq = snap.changeSeq;
    this.conflicts.clear();
  }

  exportSnapshot() {
    return {
      protocolVersion: SYNC_PROTOCOL_VERSION,
      deviceId: this.deviceId,
      deviceName: this.deviceName,
      platform: this.platform,
      latestChangeSeq: this.changeSeq,
      notes: deepClone(Array.from(this.notes.values())),
      tasks: deepClone(Array.from(this.tasks.values())),
      completions: deepClone(Array.from(this.completions.values())),
      tombstones: deepClone(Array.from(this.tombstones.values())),
    };
  }

  /**
   * Atomically applies a resolved initial dataset with full rollback on error/interruption.
   */
  applyResolvedInitialDataset(dataset, peerDeviceId, remoteSeq, { simulateCrash = false } = {}) {
    validateDatasetSnapshot(dataset);
    const peer = this.peers.get(peerDeviceId);
    if (!peer || peer.revokedAt) {
      throw new Error('Unauthorized peer: device is not paired or has been revoked.');
    }

    // Rollback checkpoint (mirrors SQLite transaction)
    const txBackup = {
      notes: deepClone(Array.from(this.notes.entries())),
      tasks: deepClone(Array.from(this.tasks.entries())),
      completions: deepClone(Array.from(this.completions.entries())),
      syncMeta: deepClone(Array.from(this.syncMeta.entries())),
      tombstones: deepClone(Array.from(this.tombstones.entries())),
      changeSeq: this.changeSeq,
    };

    try {
      this.notes.clear();
      this.tasks.clear();
      this.completions.clear();
      this.syncMeta.clear();
      this.tombstones.clear();
      this.conflicts.clear();

      for (const n of dataset.notes) {
        this.notes.set(n.id, deepClone(n));
        const seq = this._nextSeq();
        this.syncMeta.set(`note:${n.id}`, {
          entityType: 'note',
          entityId: n.id,
          version: 1,
          lastSyncedVersion: 1,
          originDeviceId: peerDeviceId,
          modifiedAt: n.updatedAt || new Date().toISOString(),
          isDeleted: false,
          changeSeq: seq,
        });
      }

      if (simulateCrash) {
        throw new Error('Simulated mid-transaction crash / app termination');
      }

      for (const t of dataset.tasks) {
        this.tasks.set(t.id, deepClone(t));
        const seq = this._nextSeq();
        this.syncMeta.set(`task:${t.id}`, {
          entityType: 'task',
          entityId: t.id,
          version: 1,
          lastSyncedVersion: 1,
          originDeviceId: peerDeviceId,
          modifiedAt: t.createdAt || new Date().toISOString(),
          isDeleted: false,
          changeSeq: seq,
        });
      }

      for (const c of dataset.completions) {
        this.completions.set(c.id, deepClone(c));
        const seq = this._nextSeq();
        this.syncMeta.set(`completion:${c.id}`, {
          entityType: 'completion',
          entityId: c.id,
          version: 1,
          lastSyncedVersion: 1,
          originDeviceId: peerDeviceId,
          modifiedAt: c.completedAt || new Date().toISOString(),
          isDeleted: false,
          changeSeq: seq,
        });
      }

      for (const tb of dataset.tombstones || []) {
        const seq = this._nextSeq();
        this.tombstones.set(`${tb.entityType}:${tb.entityId}`, { ...deepClone(tb), changeSeq: seq });
      }

      peer.initialSyncCompleted = true;
      peer.lastPushedSeq = this.changeSeq;
      peer.lastPulledSeq = remoteSeq;
      peer.lastSyncAt = new Date().toISOString();
      return this.changeSeq;
    } catch (err) {
      // Full atomic rollback
      this.notes = new Map(txBackup.notes);
      this.tasks = new Map(txBackup.tasks);
      this.completions = new Map(txBackup.completions);
      this.syncMeta = new Map(txBackup.syncMeta);
      this.tombstones = new Map(txBackup.tombstones);
      this.changeSeq = txBackup.changeSeq;
      throw err;
    }
  }

  collectDeltaChangesSince(peerDeviceId, sinceSeq) {
    const peer = this.peers.get(peerDeviceId);
    if (!peer || peer.revokedAt) {
      throw new Error('Unauthorized peer: device is revoked.');
    }
    const changes = [];
    for (const meta of this.syncMeta.values()) {
      if (meta.changeSeq <= sinceSeq) continue;
      // Loop prevention: never bounce back changes originated by that same peer
      if (meta.originDeviceId === peerDeviceId) continue;

      let payload = null;
      if (!meta.isDeleted) {
        if (meta.entityType === 'note') payload = this.notes.get(meta.entityId) || null;
        else if (meta.entityType === 'task') payload = this.tasks.get(meta.entityId) || null;
        else if (meta.entityType === 'completion') payload = this.completions.get(meta.entityId) || null;
      }
      changes.push({
        entityType: meta.entityType,
        entityId: meta.entityId,
        version: meta.version,
        originDeviceId: meta.originDeviceId,
        modifiedAt: meta.modifiedAt,
        isDeleted: meta.isDeleted,
        changeSeq: meta.changeSeq,
        payload: payload ? deepClone(payload) : null,
      });
    }
    changes.sort((a, b) => a.changeSeq - b.changeSeq);
    return { latestSeq: this.changeSeq, changes };
  }

  applyDeltaChanges(peerDeviceId, changes) {
    const peer = this.peers.get(peerDeviceId);
    if (!peer || peer.revokedAt) {
      throw new Error('Unauthorized peer: device is revoked.');
    }
    if (!peer.initialSyncCompleted) {
      throw new Error('Initial synchronization must complete before delta sync.');
    }

    const stats = { added: 0, updated: 0, deleted: 0, conflicts: 0 };
    // FK order: notes first, then tasks, then completions
    const order = { note: 0, task: 1, completion: 2 };
    const sorted = [...changes].sort((a, b) => (order[a.entityType] ?? 9) - (order[b.entityType] ?? 9));

    for (const ch of sorted) {
      const key = `${ch.entityType}:${ch.entityId}`;
      const localMeta = this.syncMeta.get(key);
      const locallyModifiedSinceSync =
        localMeta && localMeta.version > localMeta.lastSyncedVersion;

      if (ch.entityType === 'note') {
        const localNote = this.notes.get(ch.entityId) || null;
        if (ch.isDeleted) {
          if (localNote && locallyModifiedSinceSync) {
            this.conflicts.set(`c-${key}`, {
              id: `c-${key}`,
              entityType: 'note',
              entityId: ch.entityId,
              conflictKind: 'deletion_vs_edit',
              localVersion: summarizeNote(localNote),
              remoteVersion: null,
            });
            stats.conflicts += 1;
            continue;
          }
          if (localNote) {
            this.notes.delete(ch.entityId);
            for (const [tid, t] of [...this.tasks.entries()]) {
              if (t.noteId === ch.entityId) this.tasks.delete(tid);
            }
            stats.deleted += 1;
          }
          const seq = this._recordMeta('note', ch.entityId, true, peerDeviceId, (localMeta?.version || 0) + 1);
          this.tombstones.set(key, {
            entityType: 'note',
            entityId: ch.entityId,
            deletedAt: ch.modifiedAt,
            originDeviceId: peerDeviceId,
            changeSeq: seq,
          });
        } else if (ch.payload) {
          if (localNote && locallyModifiedSinceSync && !notesContentEqual(localNote, ch.payload)) {
            this.conflicts.set(`c-${key}`, {
              id: `c-${key}`,
              entityType: 'note',
              entityId: ch.entityId,
              conflictKind: 'edit_vs_edit',
              localVersion: summarizeNote(localNote),
              remoteVersion: summarizeNote(ch.payload),
            });
            stats.conflicts += 1;
            continue;
          }
          if (!localNote) stats.added += 1;
          else if (!notesContentEqual(localNote, ch.payload)) stats.updated += 1;
          this.notes.set(ch.entityId, deepClone(ch.payload));
          this.tombstones.delete(key);
          const nextV = (localMeta?.version || 0) + 1;
          this._recordMeta('note', ch.entityId, false, peerDeviceId, nextV);
        }
      } else if (ch.entityType === 'task') {
        const localTask = this.tasks.get(ch.entityId) || null;
        if (ch.isDeleted) {
          if (localTask && locallyModifiedSinceSync) {
            this.conflicts.set(`c-${key}`, {
              id: `c-${key}`,
              entityType: 'task',
              entityId: ch.entityId,
              conflictKind: 'deletion_vs_edit',
              localVersion: summarizeTask(localTask),
              remoteVersion: null,
            });
            stats.conflicts += 1;
            continue;
          }
          if (localTask) {
            this.tasks.delete(ch.entityId);
            stats.deleted += 1;
          }
          const seq = this._recordMeta('task', ch.entityId, true, peerDeviceId, (localMeta?.version || 0) + 1);
          this.tombstones.set(key, {
            entityType: 'task',
            entityId: ch.entityId,
            deletedAt: ch.modifiedAt,
            originDeviceId: peerDeviceId,
            changeSeq: seq,
          });
        } else if (ch.payload && this.notes.has(ch.payload.noteId)) {
          if (localTask && locallyModifiedSinceSync && !tasksContentEqual(localTask, ch.payload)) {
            this.conflicts.set(`c-${key}`, {
              id: `c-${key}`,
              entityType: 'task',
              entityId: ch.entityId,
              conflictKind:
                Boolean(localTask.completed) !== Boolean(ch.payload.completed)
                  ? 'task_completion_conflict'
                  : 'edit_vs_edit',
              localVersion: summarizeTask(localTask),
              remoteVersion: summarizeTask(ch.payload),
            });
            stats.conflicts += 1;
            continue;
          }
          if (!localTask) stats.added += 1;
          else if (!tasksContentEqual(localTask, ch.payload)) stats.updated += 1;
          this.tasks.set(ch.entityId, deepClone(ch.payload));
          this.tombstones.delete(key);
          const nextV = (localMeta?.version || 0) + 1;
          this._recordMeta('task', ch.entityId, false, peerDeviceId, nextV);
        }
      } else if (ch.entityType === 'completion') {
        if (!ch.isDeleted && ch.payload && this.notes.has(ch.payload.noteId)) {
          const dup = Array.from(this.completions.values()).find(
            (c) => c.taskId === ch.payload.taskId && c.periodKey === ch.payload.periodKey
          );
          if (!dup) {
            this.completions.set(ch.entityId, deepClone(ch.payload));
            stats.added += 1;
            const nextV = (localMeta?.version || 0) + 1;
            this._recordMeta('completion', ch.entityId, false, peerDeviceId, nextV);
          }
        }
      }
    }
    return stats;
  }

  markPushedAndPruneTombstones(pushedSeq) {
    for (const meta of this.syncMeta.values()) {
      if (meta.changeSeq <= pushedSeq) {
        meta.lastSyncedVersion = meta.version;
      }
    }
    const activePeers = Array.from(this.peers.values()).filter((p) => !p.revokedAt);
    if (!activePeers.length) return 0;
    const minAckSeq = Math.min(...activePeers.map((p) => p.lastPushedSeq));
    let pruned = 0;
    for (const [k, tb] of [...this.tombstones.entries()]) {
      if (tb.changeSeq <= minAckSeq) {
        this.tombstones.delete(k);
        pruned += 1;
      }
    }
    return pruned;
  }
}

/**
 * Executes a full bidirectional incremental delta sync round between phone (client) and computer (server).
 * Supports simulating a mid-flight network disconnect to verify zero corruption and full recovery.
 */
export function runBidirectionalDeltaSync(computer, phone, { simulateNetworkDrop = false } = {}) {
  const cPeer = computer.peers.get(phone.deviceId);
  const pPeer = phone.peers.get(computer.deviceId);
  if (!cPeer || cPeer.revokedAt || !pPeer || pPeer.revokedAt) {
    throw new Error('Unauthorized: device pairing is missing or revoked.');
  }
  if (!cPeer.initialSyncCompleted || !pPeer.initialSyncCompleted) {
    throw new Error('Initial synchronization has not been completed.');
  }

  const phoneDelta = phone.collectDeltaChangesSince(computer.deviceId, pPeer.lastPushedSeq);
  if (simulateNetworkDrop) {
    throw new Error('Network disconnected during sync transfer.');
  }

  // Server applies phone's delta and prepares server delta
  const serverApply = computer.applyDeltaChanges(phone.deviceId, phoneDelta.changes);
  const serverDelta = computer.collectDeltaChangesSince(phone.deviceId, pPeer.lastPulledSeq);

  // Client applies server's delta
  const clientApply = phone.applyDeltaChanges(computer.deviceId, serverDelta.changes);

  // Update cursors on both sides & prune acknowledged tombstones
  cPeer.lastPulledSeq = phoneDelta.latestSeq;
  cPeer.lastPushedSeq = serverDelta.latestSeq;
  cPeer.lastSyncAt = new Date().toISOString();
  pPeer.lastPushedSeq = phoneDelta.latestSeq;
  pPeer.lastPulledSeq = serverDelta.latestSeq;
  pPeer.lastSyncAt = new Date().toISOString();

  computer.markPushedAndPruneTombstones(serverDelta.latestSeq);
  phone.markPushedAndPruneTombstones(phoneDelta.latestSeq);

  return {
    pushedFromPhone: phoneDelta.changes.length,
    pulledFromComputer: serverDelta.changes.length,
    serverApply,
    clientApply,
  };
}
