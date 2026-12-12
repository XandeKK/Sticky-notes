import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  evaluateDueReminders,
  formatTaskScheduleLabel,
  getEffectiveTaskPeriodKey,
  getEffectiveTaskRecurrence,
  isTaskCompletedForDate,
  isTaskScheduledForDate,
} from '../src/js/recurrence.js';
import {
  DeviceSyncStore,
  INITIAL_STRATEGIES,
  resolveInitialSyncDataset,
  runBidirectionalDeltaSync,
} from '../src/js/sync-engine.js';
import {
  configureAndroidBackground,
  patchMainActivityForBackground,
} from '../scripts/configure-android-background.mjs';
import { configureAndroidIcons } from '../scripts/configure-android-icons.mjs';
import { patchAndroidBuildGradle } from '../scripts/configure-android-signing.mjs';

test('Weekday-specific tasks: Trim nails (Mon) & Waxing (Tue)', () => {
  const note = { id: 'n-care', kind: 'checklist', recurrence: null };
  const trimNails = {
    id: 't-nails',
    noteId: note.id,
    title: 'Trim nails',
    scheduleDays: [1], // Monday
    scheduleDayOfMonth: null,
    scheduleRecurrence: null,
    reminderTime: '09:00',
    reminderEnabled: true,
    completed: false,
  };
  const waxing = {
    id: 't-wax',
    noteId: note.id,
    title: 'Waxing / hair removal',
    scheduleDays: [2], // Tuesday
    scheduleDayOfMonth: null,
    scheduleRecurrence: null,
    reminderTime: '18:30',
    reminderEnabled: true,
    completed: false,
  };

  // 2025-05-05 is Monday, 2025-05-06 is Tuesday, 2025-05-07 is Wednesday
  const mon = new Date(2025, 4, 5, 10, 0, 0);
  const tue = new Date(2025, 4, 6, 10, 0, 0);
  const wed = new Date(2025, 4, 7, 10, 0, 0);

  assert.equal(getEffectiveTaskRecurrence(note.recurrence, trimNails), 'weekly');
  assert.equal(getEffectiveTaskRecurrence(note.recurrence, waxing), 'weekly');
  assert.equal(formatTaskScheduleLabel(trimNails), 'Every Mon');
  assert.equal(formatTaskScheduleLabel(waxing), 'Every Tue');

  assert.equal(isTaskScheduledForDate(note.recurrence, trimNails, mon, 1), true);
  assert.equal(isTaskScheduledForDate(note.recurrence, trimNails, tue, 1), false);
  assert.equal(isTaskScheduledForDate(note.recurrence, waxing, mon, 1), false);
  assert.equal(isTaskScheduledForDate(note.recurrence, waxing, tue, 1), true);
  assert.equal(isTaskScheduledForDate(note.recurrence, waxing, wed, 1), false);

  // Completion resets on the next week
  const week1Key = getEffectiveTaskPeriodKey(note.recurrence, trimNails, mon, 1);
  const nextMon = new Date(2025, 4, 12, 10, 0, 0);
  const completions = [{ taskId: trimNails.id, noteId: note.id, periodKey: week1Key }];
  assert.equal(isTaskCompletedForDate(note, trimNails, completions, 1, mon), true);
  assert.equal(isTaskCompletedForDate(note, trimNails, completions, 1, nextMon), false);
});

test('Multi-day weekday task resets daily across scheduled days', () => {
  const task = {
    id: 't-multi',
    noteId: 'n1',
    title: 'Water plants',
    scheduleDays: [1, 4], // Mon & Thu
    scheduleDayOfMonth: null,
    scheduleRecurrence: null,
  };
  const mon = new Date(2025, 4, 5, 12, 0, 0);
  const thu = new Date(2025, 4, 8, 12, 0, 0);
  const fri = new Date(2025, 4, 9, 12, 0, 0);

  assert.equal(getEffectiveTaskRecurrence(null, task), 'daily');
  assert.equal(formatTaskScheduleLabel(task), 'Every Mon, Thu');
  assert.equal(isTaskScheduledForDate(null, task, mon, 1), true);
  assert.equal(isTaskScheduledForDate(null, task, thu, 1), true);
  assert.equal(isTaskScheduledForDate(null, task, fri, 1), false);
  assert.notEqual(
    getEffectiveTaskPeriodKey(null, task, mon, 1),
    getEffectiveTaskPeriodKey(null, task, thu, 1)
  );
});

test('Recurring monthly Haircut task & short-month day clamping', () => {
  const haircut = {
    id: 't-haircut',
    noteId: 'n-care',
    title: 'Haircut',
    scheduleDays: [],
    scheduleDayOfMonth: 15,
    scheduleRecurrence: 'monthly',
    reminderTime: '10:00',
    reminderEnabled: true,
  };
  assert.equal(getEffectiveTaskRecurrence(null, haircut), 'monthly');
  assert.equal(formatTaskScheduleLabel(haircut), 'Monthly (15th)');

  const may15 = new Date(2025, 4, 15, 11, 0, 0);
  const may16 = new Date(2025, 4, 16, 11, 0, 0);
  const jun15 = new Date(2025, 5, 15, 11, 0, 0);

  assert.equal(isTaskScheduledForDate(null, haircut, may15, 1), true);
  assert.equal(isTaskScheduledForDate(null, haircut, may16, 1), false);

  // Completed in May -> resets automatically in June
  const mayKey = getEffectiveTaskPeriodKey(null, haircut, may15, 1);
  const completions = [{ taskId: haircut.id, noteId: 'n-care', periodKey: mayKey }];
  assert.equal(isTaskCompletedForDate({ recurrence: null }, haircut, completions, 1, may15), true);
  assert.equal(isTaskCompletedForDate({ recurrence: null }, haircut, completions, 1, jun15), false);

  // Day 31 clamps cleanly to Feb 28 (non-leap), Feb 29 (leap), and Apr 30
  const monthEndTask = {
    id: 't-end',
    noteId: 'n-care',
    title: 'Month-end grooming',
    scheduleDays: [],
    scheduleDayOfMonth: 31,
    scheduleRecurrence: 'monthly',
  };
  assert.equal(isTaskScheduledForDate(null, monthEndTask, new Date(2025, 1, 28, 12, 0), 1), true);
  assert.equal(isTaskScheduledForDate(null, monthEndTask, new Date(2024, 1, 28, 12, 0), 1), false);
  assert.equal(isTaskScheduledForDate(null, monthEndTask, new Date(2024, 1, 29, 12, 0), 1), true);
  assert.equal(isTaskScheduledForDate(null, monthEndTask, new Date(2025, 3, 30, 12, 0), 1), true);
});

test('Due-reminder evaluator honors time gating, completions, mute, and deduplication', () => {
  const data = {
    preferences: {
      enableNotifications: true,
      notifyScheduledTasks: true,
      defaultReminderTime: '09:00',
      weeklyResetDay: 1,
    },
    notes: [
      { id: 'n1', title: 'Personal Care', kind: 'checklist', recurrence: null, archived: false },
    ],
    tasks: [
      {
        id: 't-nails',
        noteId: 'n1',
        title: 'Trim nails',
        scheduleDays: [1],
        scheduleDayOfMonth: null,
        scheduleRecurrence: null,
        reminderTime: null, // falls back to 09:00
        reminderEnabled: true,
      },
      {
        id: 't-wax',
        noteId: 'n1',
        title: 'Waxing',
        scheduleDays: [2],
        scheduleDayOfMonth: null,
        scheduleRecurrence: null,
        reminderTime: '18:00',
        reminderEnabled: true,
      },
      {
        id: 't-muted',
        noteId: 'n1',
        title: 'Muted Monday task',
        scheduleDays: [1],
        scheduleDayOfMonth: null,
        scheduleRecurrence: null,
        reminderTime: '08:00',
        reminderEnabled: false,
      },
    ],
    completions: [],
  };

  // Monday 08:59 -> before 09:00 default reminder time -> nothing due
  const monEarly = new Date(2025, 4, 5, 8, 59, 0);
  assert.equal(evaluateDueReminders(data, monEarly).length, 0);

  // Monday 09:00 -> Trim nails is due (Waxing is Tue, Muted is disabled)
  const monNine = new Date(2025, 4, 5, 9, 0, 0);
  const due1 = evaluateDueReminders(data, monNine);
  assert.equal(due1.length, 1);
  assert.equal(due1[0].taskId, 't-nails');
  assert.equal(due1[0].reminderTime, '09:00');
  assert.equal(due1[0].scheduleLabel, 'Every Mon');

  // Deduplication prevents duplicate notification for the same occurrence
  const delivered = new Set([due1[0].occurrenceKey]);
  assert.equal(evaluateDueReminders(data, monNine, delivered).length, 0);

  // Completed task never fires even with force=true
  const pk = getEffectiveTaskPeriodKey(null, data.tasks[0], monNine, 1);
  data.completions.push({ taskId: 't-nails', noteId: 'n1', periodKey: pk });
  assert.equal(evaluateDueReminders(data, monNine, new Set(), { force: true }).length, 0);
});

test('Bidirectional LAN delta sync preserves weekday & monthly task schedules across PC and phone', () => {
  const pc = new DeviceSyncStore('pc-1', 'Linux Desktop', 'linux', 'server');
  const phone = new DeviceSyncStore('phone-1', 'Android Phone', 'android', 'client');
  pc.pairWith(phone.deviceId, phone.deviceName);
  phone.pairWith(pc.deviceId, pc.deviceName);

  // Establish initial sync baseline so incremental delta sync is authorized
  const compSnap = pc.exportSnapshot();
  const phoneSnap = phone.exportSnapshot();
  const resolved = resolveInitialSyncDataset(compSnap, phoneSnap, INITIAL_STRATEGIES.MERGE_BOTH);
  const compSeq = pc.applyResolvedInitialDataset(resolved, phone.deviceId, phoneSnap.latestChangeSeq);
  const phoneSeq = phone.applyResolvedInitialDataset(resolved, pc.deviceId, compSeq);
  pc.peers.get(phone.deviceId).lastPulledSeq = phoneSeq;

  // Create checklist + weekday/monthly scheduled tasks on PC after pairing
  pc.upsertNote({
    id: 'n-care',
    title: 'Personal Care',
    kind: 'checklist',
    recurrence: null,
    color: 'sage',
  });
  pc.upsertTask({
    id: 't-nails',
    noteId: 'n-care',
    title: 'Trim nails',
    scheduleDays: [1],
    scheduleDayOfMonth: null,
    scheduleRecurrence: null,
    reminderTime: '09:30',
    reminderEnabled: true,
  });
  pc.upsertTask({
    id: 't-haircut',
    noteId: 'n-care',
    title: 'Haircut',
    scheduleDays: [],
    scheduleDayOfMonth: 15,
    scheduleRecurrence: 'monthly',
    reminderTime: '11:00',
    reminderEnabled: true,
  });

  // Phone performs incremental delta sync from PC
  const res = runBidirectionalDeltaSync(pc, phone);
  assert.equal(res.serverApply.conflicts, 0);
  assert.equal(res.clientApply.conflicts, 0);

  const syncedNails = phone.tasks.get('t-nails');
  const syncedHaircut = phone.tasks.get('t-haircut');
  assert.deepEqual(syncedNails.scheduleDays, [1]);
  assert.equal(syncedNails.reminderTime, '09:30');
  assert.equal(syncedNails.reminderEnabled, true);

  assert.equal(syncedHaircut.scheduleDayOfMonth, 15);
  assert.equal(syncedHaircut.scheduleRecurrence, 'monthly');
  assert.equal(syncedHaircut.reminderTime, '11:00');
});

test('configure-android-background.mjs patches Android Gradle/Manifest/MainActivity idempotently & coexists with AGP 9 signing', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssn-android-bg-test-'));
  try {
    const androidDir = path.join(tmpDir, 'src-tauri', 'gen', 'android');
    const appDir = path.join(androidDir, 'app');
    const mainDir = path.join(appDir, 'src', 'main');
    const kotlinPkgDir = path.join(mainDir, 'java', 'io', 'smartstickynotes', 'linux');
    fs.mkdirSync(kotlinPkgDir, { recursive: true });

    const gradlePath = path.join(appDir, 'build.gradle.kts');
    fs.writeFileSync(
      gradlePath,
      `import java.util.Properties
import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("rust")
}

android {
    namespace = "io.smartstickynotes.linux"
    compileSdk = 37
    buildTypes {
        getByName("debug") {
            isDebuggable = true
        }
        getByName("release") {
            optimization {
                enable = true
            }
        }
    }
}

dependencies {
    implementation("androidx.appcompat:appcompat:1.7.1")
}
`,
      'utf8'
    );

    fs.writeFileSync(
      path.join(mainDir, 'AndroidManifest.xml'),
      `<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android">
    <uses-permission android:name="android.permission.INTERNET" />
    <application android:label="Smart Sticky Notes">
        <activity android:name=".MainActivity" android:exported="true" />
    </application>
</manifest>
`,
      'utf8'
    );

    fs.writeFileSync(
      path.join(kotlinPkgDir, 'MainActivity.kt'),
      `package io.smartstickynotes.linux

import android.os.Bundle
import androidx.activity.enableEdgeToEdge

class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
  }
}
`,
      'utf8'
    );

    // Run AGP 9 signing patch + background worker setup (and re-run both for strict idempotency)
    fs.writeFileSync(gradlePath, patchAndroidBuildGradle(fs.readFileSync(gradlePath, 'utf8')), 'utf8');
    configureAndroidBackground(androidDir);
    fs.writeFileSync(gradlePath, patchAndroidBuildGradle(fs.readFileSync(gradlePath, 'utf8')), 'utf8');
    const secondBgRun = configureAndroidBackground(androidDir);
    assert.equal(secondBgRun.changedFiles.length, 0, 'Second background setup run must be a no-op');

    const gradle = fs.readFileSync(gradlePath, 'utf8');
    const manifest = fs.readFileSync(path.join(mainDir, 'AndroidManifest.xml'), 'utf8');
    const mainActivity = fs.readFileSync(path.join(kotlinPkgDir, 'MainActivity.kt'), 'utf8');

    assert.match(gradle, /androidx\.work:work-runtime-ktx:2\.10\.0/);
    assert.equal((gradle.match(/work-runtime-ktx/g) || []).length, 1);
    assert.match(gradle, /extensions\.configure<ApplicationExtension>\s*\{/);
    assert.match(gradle, /SMART-STICKY-NOTES RELEASE SIGNING CONFIG START/);
    assert.match(gradle, /^import java\.io\.File$/m);

    assert.match(manifest, /android\.permission\.POST_NOTIFICATIONS/);
    assert.match(manifest, /android\.permission\.RECEIVE_BOOT_COMPLETED/);
    assert.match(manifest, /android\.permission\.ACCESS_NETWORK_STATE/);
    assert.match(manifest, /android\.permission\.WAKE_LOCK/);
    assert.match(manifest, /android:name="io\.smartstickynotes\.linux\.BootReceiver"/);
    assert.equal((manifest.match(/BootReceiver/g) || []).length, 1);

    assert.match(mainActivity, /enableEdgeToEdge\(\)/);
    assert.match(mainActivity, /ReminderNotifier\.ensureChannel\(applicationContext\)/);
    assert.match(mainActivity, /Handler\(Looper\.getMainLooper\(\)\)\.post\s*\{/);
    assert.match(mainActivity, /BackgroundSyncWorker\.schedulePeriodic\(applicationContext\)/);
    assert.match(mainActivity, /catch\s*\(err:\s*Throwable\)/);
    assert.match(mainActivity, /POST_NOTIFICATIONS/);

    // Verify AGP 9 R8 / ProGuard keep rules file is generated and protects WorkManager, Room,
    // tauri-plugin-notification, and native JNI entrypoints from release stripping/obfuscation.
    const proguardPath = path.join(appDir, 'proguard-background-sync.pro');
    assert.equal(fs.existsSync(proguardPath), true, 'Expected app/proguard-background-sync.pro');
    const proguard = fs.readFileSync(proguardPath, 'utf8');
    assert.match(proguard, /-keep class io\.smartstickynotes\.linux\.\*\* \{ \*; \}/);
    assert.match(proguard, /native <methods>;/);
    assert.match(proguard, /-keep class androidx\.work\.impl\.WorkDatabase_Impl/);
    assert.match(proguard, /-keep class \* extends androidx\.room\.RoomDatabase/);
    assert.match(proguard, /-keep class \* extends androidx\.work\.ListenableWorker/);
    assert.match(proguard, /-keep class app\.tauri\.notification\.\*\* \{ \*; \}/);

    // Verify ReminderNotifier avoids adaptive launcher mipmaps and guards against runtime exceptions
    const notifierSrc = fs.readFileSync(path.join(kotlinPkgDir, 'ReminderNotifier.kt'), 'utf8');
    assert.match(notifierSrc, /android\.R\.drawable\.ic_popup_reminder/);
    assert.doesNotMatch(notifierSrc, /applicationInfo\.icon/);
    assert.match(notifierSrc, /catch\s*\(err:\s*Throwable\)/);

    // Verify upgrading a legacy unguarded MainActivity patch cleanly migrates to guarded/deferred init
    const legacyMainActivity = `package io.smartstickynotes.linux

import android.Manifest
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import androidx.activity.enableEdgeToEdge
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat

class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
        // >>> SMART-STICKY-NOTES BACKGROUND INIT START
        ReminderNotifier.ensureChannel(this)
        BackgroundSyncWorker.schedulePeriodic(this)
        // <<< SMART-STICKY-NOTES BACKGROUND INIT END
  }
}
`;
    const upgradedMainActivity = patchMainActivityForBackground(legacyMainActivity);
    assert.match(upgradedMainActivity, /^import android\.os\.Handler$/m);
    assert.match(upgradedMainActivity, /^import android\.os\.Looper$/m);
    assert.match(upgradedMainActivity, /^import android\.util\.Log$/m);
    assert.equal((upgradedMainActivity.match(/import android\.os\.Bundle/g) || []).length, 1);
    assert.match(upgradedMainActivity, /Handler\(Looper\.getMainLooper\(\)\)\.post/);
    assert.equal(
      patchMainActivityForBackground(upgradedMainActivity),
      upgradedMainActivity,
      'Upgraded MainActivity patching must be idempotent'
    );

    // Also verify empty MainActivity template patching works idempotently
    const emptyActivityPatched = patchMainActivityForBackground(
      'package io.smartstickynotes.linux\n\nclass MainActivity : TauriActivity()\n'
    );
    assert.equal(
      patchMainActivityForBackground(emptyActivityPatched),
      emptyActivityPatched,
      'Empty MainActivity patching must be idempotent'
    );
    assert.match(emptyActivityPatched, /override fun onCreate\(savedInstanceState: Bundle\?\)/);

    for (const file of [
      'BackgroundSyncBridge.kt',
      'ReminderNotifier.kt',
      'BackgroundSyncWorker.kt',
      'BootReceiver.kt',
    ]) {
      assert.equal(
        fs.existsSync(path.join(kotlinPkgDir, file)),
        true,
        `Expected generated Kotlin file ${file}`
      );
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('configure-android-icons.mjs installs adaptive, round, monochrome, legacy mipmaps, and notification icon idempotently', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssn-android-icons-test-'));
  try {
    const androidDir = path.join(tmpDir, 'src-tauri', 'gen', 'android');
    const mainDir = path.join(androidDir, 'app', 'src', 'main');
    const resDir = path.join(mainDir, 'res');
    fs.mkdirSync(path.join(resDir, 'drawable'), { recursive: true });
    fs.mkdirSync(path.join(resDir, 'drawable-v24'), { recursive: true });

    // Seed stale default Tauri template placeholder drawables & manifest without roundIcon
    fs.writeFileSync(path.join(resDir, 'drawable', 'ic_launcher_background.xml'), '<vector/>', 'utf8');
    fs.writeFileSync(path.join(resDir, 'drawable-v24', 'ic_launcher_foreground.xml'), '<vector/>', 'utf8');
    fs.writeFileSync(
      path.join(mainDir, 'AndroidManifest.xml'),
      `<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android">
    <application
        android:icon="@mipmap/ic_launcher"
        android:label="@string/app_name">
        <activity android:name=".MainActivity" android:exported="true" />
    </application>
</manifest>
`,
      'utf8'
    );

    const first = configureAndroidIcons(androidDir);
    assert.ok(first.totalAssets >= 24, 'Expected full set of Android mipmap, adaptive, and status-bar icon assets');
    assert.ok(first.changedFiles.length > 0, 'First icon run should install assets');

    const second = configureAndroidIcons(androidDir);
    assert.equal(second.changedFiles.length, 0, 'Second icon run must be a strict no-op');

    // Stale default Android robot vectors must be cleaned up
    assert.equal(fs.existsSync(path.join(resDir, 'drawable', 'ic_launcher_background.xml')), false);
    assert.equal(fs.existsSync(path.join(resDir, 'drawable-v24', 'ic_launcher_foreground.xml')), false);

    // Adaptive, round, background color, monochrome notification icon, and all densities must exist
    for (const rel of [
      'mipmap-anydpi-v26/ic_launcher.xml',
      'mipmap-anydpi-v26/ic_launcher_round.xml',
      'values/ic_launcher_background.xml',
      'drawable/ic_stat_sticky_note.xml',
      'mipmap-mdpi/ic_launcher.png',
      'mipmap-hdpi/ic_launcher.png',
      'mipmap-xhdpi/ic_launcher.png',
      'mipmap-xxhdpi/ic_launcher.png',
      'mipmap-xxxhdpi/ic_launcher.png',
      'mipmap-xxxhdpi/ic_launcher_round.png',
      'mipmap-xxxhdpi/ic_launcher_foreground.png',
      'mipmap-xxxhdpi/ic_launcher_monochrome.png',
    ]) {
      assert.equal(fs.existsSync(path.join(resDir, rel)), true, `Expected Android icon asset ${rel}`);
    }

    const manifest = fs.readFileSync(path.join(mainDir, 'AndroidManifest.xml'), 'utf8');
    assert.match(manifest, /android:icon="@mipmap\/ic_launcher"/);
    assert.match(manifest, /android:roundIcon="@mipmap\/ic_launcher_round"/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
