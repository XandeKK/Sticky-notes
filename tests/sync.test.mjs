import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CONFLICT_CHOICES,
  DeviceSyncStore,
  INITIAL_STRATEGIES,
  computeInitialSyncPreview,
  resolveInitialSyncDataset,
  runBidirectionalDeltaSync,
  validateDatasetSnapshot,
} from '../src/js/sync-engine.js';
import { parsePairingQrPayload } from '../src/js/sync-ui.js';

function createPairedDevices() {
  const computer = new DeviceSyncStore('dev-linux-1', 'Linux Desktop', 'linux', 'server');
  const phone = new DeviceSyncStore('dev-android-1', 'Android Phone', 'android', 'client');
  computer.pairWith(phone.deviceId, phone.deviceName);
  phone.pairWith(computer.deviceId, computer.deviceName);
  return { computer, phone };
}

function executeInitialOnBoth(computer, phone, strategy, resolutions = []) {
  const compSnap = computer.exportSnapshot();
  const phoneSnap = phone.exportSnapshot();
  const resolved = resolveInitialSyncDataset(compSnap, phoneSnap, strategy, resolutions);

  const compBackupId = computer.createBackup(`pre-initial-${strategy}`);
  const phoneBackupId = phone.createBackup(`pre-initial-${strategy}`);

  const compSeq = computer.applyResolvedInitialDataset(
    resolved,
    phone.deviceId,
    phoneSnap.latestChangeSeq
  );
  const phoneSeq = phone.applyResolvedInitialDataset(
    resolved,
    computer.deviceId,
    compSeq
  );
  // Align computer's cursor with phone's post-initial seq
  computer.peers.get(phone.deviceId).lastPulledSeq = phoneSeq;

  return { resolved, compBackupId, phoneBackupId };
}

// Scenario 1: Initial sync using Computer data only
test('01. Initial sync using Computer data only replaces phone user data while preserving preferences', () => {
  const { computer, phone } = createPairedDevices();
  computer.upsertNote({ id: 'n-c1', title: 'Linux Spec', content: 'Wayland rules' });
  phone.upsertNote({ id: 'n-p1', title: 'Old Phone Note', content: 'Will be replaced' });
  phone.preferences = { theme: 'dark', sidebarPosition: 'left' };

  const preview = computeInitialSyncPreview(
    computer.exportSnapshot(),
    phone.exportSnapshot(),
    INITIAL_STRATEGIES.USE_COMPUTER
  );
  assert.equal(preview.computerNotesCount, 1);
  assert.equal(preview.phoneNotesCount, 1);
  assert.equal(preview.newNotesFromComputer, 1);
  assert.equal(preview.conflicts.length, 0);
  assert.ok(preview.warnings.length > 0);

  executeInitialOnBoth(computer, phone, INITIAL_STRATEGIES.USE_COMPUTER);
  assert.equal(phone.notes.size, 1);
  assert.equal(phone.notes.get('n-c1')?.title, 'Linux Spec');
  assert.equal(phone.notes.has('n-p1'), false);
  // Device preferences are preserved
  assert.equal(phone.preferences.theme, 'dark');
});

// Scenario 2: Initial sync using Phone data only
test('02. Initial sync using Phone data only replaces computer user data while preserving desktop settings', () => {
  const { computer, phone } = createPairedDevices();
  computer.upsertNote({ id: 'n-c1', title: 'Old Desktop Note', content: 'Old' });
  computer.preferences = { theme: 'dark', sidebarPosition: 'right' };
  phone.upsertNote({ id: 'n-p1', title: 'Phone Priority Note', content: 'Keep me' });

  const preview = computeInitialSyncPreview(
    computer.exportSnapshot(),
    phone.exportSnapshot(),
    INITIAL_STRATEGIES.USE_PHONE
  );
  assert.equal(preview.newNotesFromPhone, 1);
  assert.ok(preview.warnings.length > 0);

  executeInitialOnBoth(computer, phone, INITIAL_STRATEGIES.USE_PHONE);
  assert.equal(computer.notes.size, 1);
  assert.equal(computer.notes.get('n-p1')?.title, 'Phone Priority Note');
  assert.equal(computer.notes.has('n-c1'), false);
  assert.equal(computer.preferences.sidebarPosition, 'right');
});

// Scenario 3: Initial merge when both devices contain different notes
test('03. Initial merge preserves unique notes from both computer and phone without duplicates', () => {
  const { computer, phone } = createPairedDevices();
  computer.upsertNote({ id: 'n-linux', title: 'Desktop Roadmap', content: 'Rust sync' });
  phone.upsertNote({ id: 'n-phone', title: 'Groceries', content: 'Coffee, oats' });

  const preview = computeInitialSyncPreview(
    computer.exportSnapshot(),
    phone.exportSnapshot(),
    INITIAL_STRATEGIES.MERGE_BOTH
  );
  assert.equal(preview.newNotesFromComputer, 1);
  assert.equal(preview.newNotesFromPhone, 1);
  assert.equal(preview.conflicts.length, 0);

  executeInitialOnBoth(computer, phone, INITIAL_STRATEGIES.MERGE_BOTH);
  assert.equal(computer.notes.size, 2);
  assert.equal(phone.notes.size, 2);
  assert.ok(computer.notes.has('n-linux') && computer.notes.has('n-phone'));
  assert.ok(phone.notes.has('n-linux') && phone.notes.has('n-phone'));
});

// Scenario 4: Initial merge when both devices contain identical notes with same UUID
test('04. Initial merge deduplicates identical records with the same UUID', () => {
  const { computer, phone } = createPairedDevices();
  const shared = {
    id: 'n-shared-1',
    title: 'Shared Note',
    kind: 'text',
    content: 'Exact same text',
    color: 'sage',
    pinned: true,
    archived: false,
  };
  computer.upsertNote(shared);
  phone.upsertNote(shared);

  const preview = computeInitialSyncPreview(
    computer.exportSnapshot(),
    phone.exportSnapshot(),
    INITIAL_STRATEGIES.MERGE_BOTH
  );
  assert.equal(preview.alreadyMatchingRecords, 1);
  assert.equal(preview.conflicts.length, 0);

  executeInitialOnBoth(computer, phone, INITIAL_STRATEGIES.MERGE_BOTH);
  assert.equal(computer.notes.size, 1);
  assert.equal(phone.notes.size, 1);
});

// Scenario 5: Initial merge when both devices contain conflicting edits for same UUID
test('05. Initial merge detects conflicting edits and supports Keep Both (new UUID) and Manual Merge', () => {
  const { computer, phone } = createPairedDevices();
  computer.upsertNote({ id: 'n-conf-1', title: 'Plan', content: 'Desktop version' });
  phone.upsertNote({ id: 'n-conf-1', title: 'Plan', content: 'Phone version' });

  const preview = computeInitialSyncPreview(
    computer.exportSnapshot(),
    phone.exportSnapshot(),
    INITIAL_STRATEGIES.MERGE_BOTH
  );
  assert.equal(preview.conflicts.length, 1);
  assert.equal(preview.conflicts[0].conflictKind, 'edit_vs_edit');

  // Cannot commit without explicit conflict resolution
  assert.throws(() =>
    resolveInitialSyncDataset(
      computer.exportSnapshot(),
      phone.exportSnapshot(),
      INITIAL_STRATEGIES.MERGE_BOTH,
      []
    )
  );

  // Test Keep Both -> creates a distinct UUID for the phone copy
  const keepBoth = resolveInitialSyncDataset(
    computer.exportSnapshot(),
    phone.exportSnapshot(),
    INITIAL_STRATEGIES.MERGE_BOTH,
    [{ conflictId: preview.conflicts[0].conflictId, choice: CONFLICT_CHOICES.KEEP_BOTH }]
  );
  assert.equal(keepBoth.notes.length, 2);
  assert.equal(new Set(keepBoth.notes.map((n) => n.id)).size, 2);

  // Test Manual Merge -> saves user-merged content under original UUID
  executeInitialOnBoth(computer, phone, INITIAL_STRATEGIES.MERGE_BOTH, [
    {
      conflictId: preview.conflicts[0].conflictId,
      choice: CONFLICT_CHOICES.MANUAL_MERGE,
      manual: { title: 'Merged Plan', content: 'Desktop version + Phone version' },
    },
  ]);
  assert.equal(computer.notes.size, 1);
  assert.equal(computer.notes.get('n-conf-1')?.content, 'Desktop version + Phone version');
  assert.equal(phone.notes.get('n-conf-1')?.content, 'Desktop version + Phone version');
});

// Scenario 6: Deletion propagation using tombstones
test('06. Deletion propagates via tombstones without resurrecting deleted notes and prunes after ack', () => {
  const { computer, phone } = createPairedDevices();
  computer.upsertNote({ id: 'n-del-1', title: 'Temp Note', content: 'Delete me later' });
  executeInitialOnBoth(computer, phone, INITIAL_STRATEGIES.MERGE_BOTH);

  // Delete on computer -> creates tombstone
  computer.deleteNote('n-del-1');
  assert.ok(computer.tombstones.has('note:n-del-1'));

  // Delta sync propagates deletion to phone
  const round = runBidirectionalDeltaSync(computer, phone);
  assert.equal(round.clientApply.deleted, 1);
  assert.equal(phone.notes.has('n-del-1'), false);
  // After peer acknowledges change_seq, tombstone is safely pruned
  assert.equal(computer.tombstones.has('note:n-del-1'), false);
});

// Scenario 7: Checklist synchronization with independent item additions/edits
test('07. Checklist sync merges independent task additions from both devices without duplication', () => {
  const { computer, phone } = createPairedDevices();
  computer.upsertNote({ id: 'cl-1', title: 'Regular List', kind: 'checklist', recurrence: null });
  computer.upsertTask({ id: 't-base', noteId: 'cl-1', title: 'Base item', position: 0 });
  executeInitialOnBoth(computer, phone, INITIAL_STRATEGIES.MERGE_BOTH);

  // Add independent items on each side
  computer.upsertTask({ id: 't-comp', noteId: 'cl-1', title: 'From Linux', position: 1 });
  phone.upsertTask({ id: 't-phone', noteId: 'cl-1', title: 'From Android', position: 2 });

  runBidirectionalDeltaSync(computer, phone);

  assert.equal(computer.tasks.size, 3);
  assert.equal(phone.tasks.size, 3);
  assert.ok(computer.tasks.has('t-phone') && phone.tasks.has('t-comp'));
});

// Scenario 8: Checklist item completion conflict
test('08. Checklist item completion divergence raises explicit task_completion_conflict (never silently marks completed)', () => {
  const { computer, phone } = createPairedDevices();
  computer.upsertNote({ id: 'cl-2', title: 'Errands', kind: 'checklist', recurrence: null });
  computer.upsertTask({
    id: 't-1',
    noteId: 'cl-2',
    title: 'Pay rent',
    completed: false,
    position: 0,
  });
  phone.upsertNote({ id: 'cl-2', title: 'Errands', kind: 'checklist', recurrence: null });
  phone.upsertTask({
    id: 't-1',
    noteId: 'cl-2',
    title: 'Pay rent',
    completed: true,
    position: 0,
  });

  const preview = computeInitialSyncPreview(
    computer.exportSnapshot(),
    phone.exportSnapshot(),
    INITIAL_STRATEGIES.MERGE_BOTH
  );
  assert.equal(preview.conflicts.length, 1);
  assert.equal(preview.conflicts[0].conflictKind, 'task_completion_conflict');

  // Choose Keep Computer (uncompleted) -> never blindly forced to completed
  executeInitialOnBoth(computer, phone, INITIAL_STRATEGIES.MERGE_BOTH, [
    { conflictId: preview.conflicts[0].conflictId, choice: CONFLICT_CHOICES.KEEP_COMPUTER },
  ]);
  assert.equal(computer.tasks.get('t-1')?.completed, false);
  assert.equal(phone.tasks.get('t-1')?.completed, false);
});

// Scenario 9: Recurring checklist history synchronization
test('09. Recurring checklist completion history merges as deduplicated union across periods', () => {
  const { computer, phone } = createPairedDevices();
  const dailyNote = { id: 'cl-daily', title: 'Daily Habits', kind: 'checklist', recurrence: 'daily' };
  const dailyTask = { id: 't-d1', noteId: 'cl-daily', title: 'Stretch', position: 0 };

  computer.upsertNote(dailyNote);
  computer.upsertTask(dailyTask);
  computer.addCompletion({
    id: 'cmp-1',
    taskId: 't-d1',
    noteId: 'cl-daily',
    recurrence: 'daily',
    periodKey: '2026-12-01',
    taskTitleSnapshot: 'Stretch',
  });

  phone.upsertNote(dailyNote);
  phone.upsertTask(dailyTask);
  phone.addCompletion({
    id: 'cmp-2',
    taskId: 't-d1',
    noteId: 'cl-daily',
    recurrence: 'daily',
    periodKey: '2026-12-02',
    taskTitleSnapshot: 'Stretch',
  });

  executeInitialOnBoth(computer, phone, INITIAL_STRATEGIES.MERGE_BOTH);
  assert.equal(computer.completions.size, 2);
  assert.equal(phone.completions.size, 2);
});

// Scenario 10: Network disconnection during synchronization
test('10. Network disconnect mid-sync leaves cursors and data intact and recovers cleanly on retry', () => {
  const { computer, phone } = createPairedDevices();
  computer.upsertNote({ id: 'n-1', title: 'Init', content: 'Start' });
  executeInitialOnBoth(computer, phone, INITIAL_STRATEGIES.MERGE_BOTH);

  phone.upsertNote({ id: 'n-offline', title: 'Created on phone', content: 'Pending push' });
  const prevPushed = phone.peers.get(computer.deviceId).lastPushedSeq;

  assert.throws(
    () => runBidirectionalDeltaSync(computer, phone, { simulateNetworkDrop: true }),
    /Network disconnected/
  );
  // Cursor did not advance and no partial corruption occurred
  assert.equal(phone.peers.get(computer.deviceId).lastPushedSeq, prevPushed);
  assert.equal(computer.notes.has('n-offline'), false);

  // Retry succeeds cleanly
  runBidirectionalDeltaSync(computer, phone);
  assert.equal(computer.notes.has('n-offline'), true);
});

// Scenario 11: Application closed during synchronization (atomic transaction rollback)
test('11. Simulated crash mid-commit rolls back atomically with zero partial corruption', () => {
  const { computer, phone } = createPairedDevices();
  computer.upsertNote({ id: 'n-orig', title: 'Original Desktop Data', content: 'Must survive crash' });
  phone.upsertNote({ id: 'n-new', title: 'Incoming Phone Data', content: 'Incoming' });

  const resolved = resolveInitialSyncDataset(
    computer.exportSnapshot(),
    phone.exportSnapshot(),
    INITIAL_STRATEGIES.USE_PHONE
  );

  assert.throws(
    () =>
      computer.applyResolvedInitialDataset(resolved, phone.deviceId, phone.changeSeq, {
        simulateCrash: true,
      }),
    /Simulated mid-transaction crash/
  );

  // Original computer state is 100% preserved
  assert.equal(computer.notes.size, 1);
  assert.equal(computer.notes.get('n-orig')?.title, 'Original Desktop Data');
  assert.equal(computer.notes.has('n-new'), false);
  assert.equal(computer.peers.get(phone.deviceId).initialSyncCompleted, false);
});

// Scenario 12: Canceling initial synchronization leaves both databases completely unchanged
test('12. Canceling initial sync after preview leaves both devices untouched', () => {
  const { computer, phone } = createPairedDevices();
  computer.upsertNote({ id: 'n-c', title: 'Computer Only', content: 'A' });
  phone.upsertNote({ id: 'n-p', title: 'Phone Only', content: 'B' });

  const beforeComp = JSON.stringify(computer.exportSnapshot());
  const beforePhone = JSON.stringify(phone.exportSnapshot());

  // User previews Option A, then cancels
  const preview = computeInitialSyncPreview(
    computer.exportSnapshot(),
    phone.exportSnapshot(),
    INITIAL_STRATEGIES.USE_COMPUTER
  );
  assert.equal(preview.newNotesFromComputer, 1);

  assert.equal(JSON.stringify(computer.exportSnapshot()), beforeComp);
  assert.equal(JSON.stringify(phone.exportSnapshot()), beforePhone);
  assert.equal(phone.peers.get(computer.deviceId).initialSyncCompleted, false);
});

// Scenario 13: Restoring backup after initial synchronization
test('13. Recoverable pre-sync backup restores exact prior state after destructive initial sync', () => {
  const { computer, phone } = createPairedDevices();
  computer.upsertNote({ id: 'n-comp', title: 'Computer Note', content: 'From Linux' });
  phone.upsertNote({ id: 'n-phone-precious', title: 'Precious Phone Note', content: 'Restore me' });

  const { phoneBackupId } = executeInitialOnBoth(
    computer,
    phone,
    INITIAL_STRATEGIES.USE_COMPUTER
  );
  assert.equal(phone.notes.has('n-phone-precious'), false);

  // Restore phone's pre-sync backup
  phone.restoreBackup(phoneBackupId);
  assert.equal(phone.notes.has('n-phone-precious'), true);
  assert.equal(phone.notes.get('n-phone-precious')?.content, 'Restore me');
});

// Scenario 14: Revoking a paired device blocks subsequent sync attempts
test('14. Revoking a paired device immediately blocks incremental synchronization', () => {
  const { computer, phone } = createPairedDevices();
  computer.upsertNote({ id: 'n-1', title: 'Shared', content: 'Hello' });
  executeInitialOnBoth(computer, phone, INITIAL_STRATEGIES.MERGE_BOTH);

  // Revoke phone on computer
  assert.equal(computer.revokePeer(phone.deviceId), true);
  phone.upsertNote({ id: 'n-unauth', title: 'Should Fail', content: 'Blocked' });

  assert.throws(() => runBidirectionalDeltaSync(computer, phone), /Unauthorized|revoked/);
  assert.equal(computer.notes.has('n-unauth'), false);
});

// Scenario 15 & 16: Offline changes on both devices + Reconnect and bidirectional convergence without loops
test('15 & 16. Offline edits on both sides converge cleanly after reconnect with zero infinite sync loops', () => {
  const { computer, phone } = createPairedDevices();
  computer.upsertNote({ id: 'n-base', title: 'Base', content: 'Shared' });
  executeInitialOnBoth(computer, phone, INITIAL_STRATEGIES.MERGE_BOTH);

  // Both devices go offline and make independent changes
  computer.upsertNote({ id: 'n-linux-offline', title: 'Linux Offline Edit', content: 'Offline L' });
  phone.upsertNote({ id: 'n-android-offline', title: 'Android Offline Edit', content: 'Offline A' });

  // Also test concurrent edit on same note while offline -> conflict detected (not silently overwritten)
  computer.upsertNote({ id: 'n-base', title: 'Base', content: 'Edited on Linux offline' });
  phone.upsertNote({ id: 'n-base', title: 'Base', content: 'Edited on Android offline' });

  const round1 = runBidirectionalDeltaSync(computer, phone);
  assert.equal(round1.serverApply.added, 1);
  assert.equal(round1.clientApply.added, 1);
  assert.equal(round1.serverApply.conflicts, 1);

  // Both independent offline notes converged on both devices
  assert.ok(computer.notes.has('n-android-offline'));
  assert.ok(phone.notes.has('n-linux-offline'));

  // Subsequent sync round transfers ZERO redundant changes (loop prevention verified!)
  const round2 = runBidirectionalDeltaSync(computer, phone);
  assert.equal(round2.pushedFromPhone, 0);
  assert.equal(round2.pulledFromComputer, 0);
});

// Additional integrity & QR payload parsing tests
test('Dataset validator rejects duplicate UUIDs and orphan tasks; QR parser handles JSON and URI', () => {
  assert.throws(
    () =>
      validateDatasetSnapshot({
        protocolVersion: 2,
        notes: [{ id: 'dup', kind: 'text' }, { id: 'dup', kind: 'text' }],
        tasks: [],
        completions: [],
      }),
    /Duplicate note UUID/
  );
  assert.throws(
    () =>
      validateDatasetSnapshot({
        protocolVersion: 2,
        notes: [],
        tasks: [{ id: 't1', noteId: 'missing-note' }],
        completions: [],
      }),
    /Orphan task/
  );

  const fromJson = parsePairingQrPayload(
    JSON.stringify({ host: '192.168.1.42', port: 45821, code: '654321', sessionId: 'ps-1' })
  );
  assert.deepEqual(fromJson, {
    host: '192.168.1.42',
    port: 45821,
    code: '654321',
    sessionId: 'ps-1',
  });

  const fromUri = parsePairingQrPayload(
    'smartstickynotes://pair?host=10.0.0.5&port=45821&code=112233&session=ps-2'
  );
  assert.deepEqual(fromUri, {
    host: '10.0.0.5',
    port: 45821,
    code: '112233',
    sessionId: 'ps-2',
  });
});
