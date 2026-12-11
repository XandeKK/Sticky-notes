#!/usr/bin/env node
/**
 * Idempotently configures native Android background synchronization and scheduled
 * task notifications inside Tauri 2's generated Android project (`src-tauri/gen/android`).
 *
 * What this enables (without requiring the user to manually open the phone app):
 * - Periodic Android WorkManager worker (`BackgroundSyncWorker`) running every 15 minutes
 *   even when the app is closed or swiped away.
 * - Direct Rust JNI bridge (`BackgroundSyncBridge`) invoking `libsmart_sticky_notes_lib.so`
 *   to perform encrypted LAN delta sync with the paired Linux PC and evaluate due reminders.
 * - Native Android notification channel & delivery (`ReminderNotifier`) for weekday-specific
 *   tasks (e.g. Monday "Trim nails", Tuesday "Waxing") and recurring monthly tasks ("Haircut").
 * - Automatic reboot recovery (`BootReceiver`) re-registering WorkManager on device boot.
 * - Android 13+ (API 33+) runtime `POST_NOTIFICATIONS` permission request in `MainActivity`.
 *
 * Usage:
 *   node scripts/configure-android-background.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE_NAME = 'io.smartstickynotes.linux';
const PACKAGE_REL_DIR = path.join('io', 'smartstickynotes', 'linux');

const GRADLE_DEP_START = '// >>> SMART-STICKY-NOTES BACKGROUND WORKER START';
const GRADLE_DEP_END = '// <<< SMART-STICKY-NOTES BACKGROUND WORKER END';

const MANIFEST_RECEIVER_START = '<!-- >>> SMART-STICKY-NOTES BACKGROUND RECEIVER START -->';
const MANIFEST_RECEIVER_END = '<!-- <<< SMART-STICKY-NOTES BACKGROUND RECEIVER END -->';

const MAIN_ACTIVITY_START = '// >>> SMART-STICKY-NOTES BACKGROUND INIT START';
const MAIN_ACTIVITY_END = '// <<< SMART-STICKY-NOTES BACKGROUND INIT END';

export const GRADLE_WORKMANAGER_BLOCK = `${GRADLE_DEP_START}
    implementation("androidx.work:work-runtime-ktx:2.10.0")
    ${GRADLE_DEP_END}`;

export const MANIFEST_RECEIVER_BLOCK = `${MANIFEST_RECEIVER_START}
        <receiver
            android:name="${PACKAGE_NAME}.BootReceiver"
            android:enabled="true"
            android:exported="false">
            <intent-filter>
                <action android:name="android.intent.action.BOOT_COMPLETED" />
                <action android:name="android.intent.action.MY_PACKAGE_REPLACED" />
            </intent-filter>
        </receiver>
        ${MANIFEST_RECEIVER_END}`;

const REQUIRED_PERMISSIONS = [
  'android.permission.POST_NOTIFICATIONS',
  'android.permission.RECEIVE_BOOT_COMPLETED',
  'android.permission.ACCESS_NETWORK_STATE',
  'android.permission.WAKE_LOCK',
];

export const KOTLIN_SOURCES = {
  'BackgroundSyncBridge.kt': `package ${PACKAGE_NAME}

/**
 * Direct JNI bridge into \`libsmart_sticky_notes_lib.so\`.
 * Allows Android WorkManager to run encrypted LAN incremental sync and evaluate due
 * scheduled reminders without launching the WebView or requiring the user to open the app.
 */
object BackgroundSyncBridge {
    @Volatile
    private var loaded = false

    private fun ensureLoaded() {
        if (!loaded) {
            synchronized(this) {
                if (!loaded) {
                    System.loadLibrary("smart_sticky_notes_lib")
                    loaded = true
                }
            }
        }
    }

    fun runBackgroundSyncAndReminders(dbPath: String): String {
        ensureLoaded()
        return nativeRunBackgroundSyncAndReminders(dbPath)
    }

    @JvmStatic
    private external fun nativeRunBackgroundSyncAndReminders(dbPath: String): String
}
`,

  'ReminderNotifier.kt': `package ${PACKAGE_NAME}

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import org.json.JSONObject

object ReminderNotifier {
    const val CHANNEL_ID = "smart_sticky_reminders"
    private const val CHANNEL_NAME = "Scheduled Tasks & Reminders"
    private const val CHANNEL_DESC = "Notifications for scheduled daily, weekday, and monthly checklist tasks"

    fun ensureChannel(context: Context) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
                ?: return
            val existing = manager.getNotificationChannel(CHANNEL_ID)
            if (existing == null) {
                val channel = NotificationChannel(
                    CHANNEL_ID,
                    CHANNEL_NAME,
                    NotificationManager.IMPORTANCE_HIGH
                ).apply {
                    description = CHANNEL_DESC
                    enableVibration(true)
                }
                manager.createNotificationChannel(channel)
            }
        }
    }

    fun hasNotificationPermission(context: Context): Boolean {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            ContextCompat.checkSelfPermission(
                context,
                Manifest.permission.POST_NOTIFICATIONS
            ) == PackageManager.PERMISSION_GRANTED
        } else {
            true
        }
    }

    fun dispatchFromOutcomeJson(context: Context, outcomeJson: String) {
        ensureChannel(context)
        if (!hasNotificationPermission(context)) {
            return
        }

        val root = try {
            JSONObject(outcomeJson)
        } catch (_: Exception) {
            return
        }

        val reminders = root.optJSONArray("reminders") ?: return
        if (reminders.length() == 0) return

        val launchIntent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val pendingFlags = PendingIntent.FLAG_UPDATE_CURRENT or
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) PendingIntent.FLAG_IMMUTABLE else 0
        val contentIntent = PendingIntent.getActivity(context, 0, launchIntent, pendingFlags)
        val iconRes = context.applicationInfo.icon.takeIf { it != 0 }
            ?: android.R.drawable.ic_popup_reminder
        val nm = NotificationManagerCompat.from(context)

        if (reminders.length() <= 3) {
            for (i in 0 until reminders.length()) {
                val item = reminders.optJSONObject(i) ?: continue
                val noteTitle = item.optString("noteTitle", "Checklist")
                val taskTitle = item.optString("taskTitle", "Scheduled task")
                val scheduleLabel = item.optString("scheduleLabel", "Scheduled")
                val reminderTime = item.optString("reminderTime", "")
                val occurrenceKey = item.optString("occurrenceKey", "rem-$i")
                val body = if (reminderTime.isNotEmpty()) {
                    "$taskTitle ($scheduleLabel · $reminderTime)"
                } else {
                    "$taskTitle ($scheduleLabel)"
                }

                val notification = NotificationCompat.Builder(context, CHANNEL_ID)
                    .setSmallIcon(iconRes)
                    .setContentTitle("Smart Sticky Notes · $noteTitle")
                    .setContentText(body)
                    .setStyle(NotificationCompat.BigTextStyle().bigText(body))
                    .setPriority(NotificationCompat.PRIORITY_HIGH)
                    .setAutoCancel(true)
                    .setContentIntent(contentIntent)
                    .build()

                try {
                    nm.notify(occurrenceKey.hashCode(), notification)
                } catch (_: SecurityException) {
                    // User revoked notification permission
                }
            }
        } else {
            val preview = mutableListOf<String>()
            for (i in 0 until minOf(3, reminders.length())) {
                val item = reminders.optJSONObject(i) ?: continue
                val taskTitle = item.optString("taskTitle", "")
                if (taskTitle.isNotEmpty()) preview.add(taskTitle)
            }
            val remaining = reminders.length() - preview.size
            val suffix = if (remaining == 1) "" else "s"
            val body = "\${preview.joinToString(", ")} + $remaining more scheduled task$suffix"

            val notification = NotificationCompat.Builder(context, CHANNEL_ID)
                .setSmallIcon(iconRes)
                .setContentTitle("Smart Sticky Notes (\${reminders.length()} tasks due today)")
                .setContentText(body)
                .setStyle(NotificationCompat.BigTextStyle().bigText(body))
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setAutoCancel(true)
                .setContentIntent(contentIntent)
                .build()

            try {
                nm.notify("smart-sticky-summary".hashCode(), notification)
            } catch (_: SecurityException) {
                // User revoked notification permission
            }
        }
    }
}
`,

  'BackgroundSyncWorker.kt': `package ${PACKAGE_NAME}

import android.content.Context
import android.util.Log
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.File
import java.util.concurrent.TimeUnit

/**
 * Periodic Android WorkManager worker that synchronizes with the paired Linux PC over LAN
 * (when on the same Wi-Fi) and evaluates due scheduled task reminders — without requiring
 * the user to open the Smart Sticky Notes app.
 */
class BackgroundSyncWorker(
    appContext: Context,
    workerParams: WorkerParameters
) : CoroutineWorker(appContext, workerParams) {

    override suspend fun doWork(): Result = withContext(Dispatchers.IO) {
        try {
            val dbFile = File(applicationContext.filesDir, "notes.db")
            if (!dbFile.exists()) {
                return@withContext Result.success()
            }
            val outcomeJson = BackgroundSyncBridge.runBackgroundSyncAndReminders(dbFile.absolutePath)
            ReminderNotifier.dispatchFromOutcomeJson(applicationContext, outcomeJson)
            Result.success()
        } catch (err: Throwable) {
            Log.w(TAG, "Background sync/reminder worker encountered error: \${err.message}")
            Result.retry()
        }
    }

    companion object {
        private const val TAG = "SmartStickyBgWorker"
        private const val PERIODIC_WORK_NAME = "smart_sticky_notes_periodic_bg_sync"
        private const val IMMEDIATE_WORK_NAME = "smart_sticky_notes_immediate_bg_sync"

        fun schedulePeriodic(context: Context) {
            val request = PeriodicWorkRequestBuilder<BackgroundSyncWorker>(
                15,
                TimeUnit.MINUTES
            ).build()
            WorkManager.getInstance(context).enqueueUniquePeriodicWork(
                PERIODIC_WORK_NAME,
                ExistingPeriodicWorkPolicy.KEEP,
                request
            )
        }

        fun enqueueImmediate(context: Context) {
            val request = OneTimeWorkRequestBuilder<BackgroundSyncWorker>().build()
            WorkManager.getInstance(context).enqueueUniqueWork(
                IMMEDIATE_WORK_NAME,
                ExistingWorkPolicy.REPLACE,
                request
            )
        }
    }
}
`,

  'BootReceiver.kt': `package ${PACKAGE_NAME}

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/**
 * Restores periodic background sync and scheduled reminder delivery automatically after
 * device reboot or app update without requiring the user to open the app.
 */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent?) {
        val action = intent?.action ?: return
        if (action == Intent.ACTION_BOOT_COMPLETED || action == Intent.ACTION_MY_PACKAGE_REPLACED) {
            ReminderNotifier.ensureChannel(context)
            BackgroundSyncWorker.schedulePeriodic(context)
            BackgroundSyncWorker.enqueueImmediate(context)
        }
    }
}
`,
};

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function replaceOrInsertBlock(content, startMarker, endMarker, replacement, insertFn) {
  const existingPattern = new RegExp(
    `${escapeRegExp(startMarker)}[\\s\\S]*?${escapeRegExp(endMarker)}`,
    'm'
  );
  if (existingPattern.test(content)) {
    return content.replace(existingPattern, replacement);
  }
  return insertFn(content, replacement);
}

/**
 * Idempotently adds `androidx.work:work-runtime-ktx` to `app/build.gradle.kts`.
 */
export function patchGradleForBackgroundWorker(gradleContent) {
  return replaceOrInsertBlock(
    gradleContent,
    GRADLE_DEP_START,
    GRADLE_DEP_END,
    GRADLE_WORKMANAGER_BLOCK,
    (src, block) => {
      const depMatch = /^dependencies\s*\{/m.exec(src);
      if (!depMatch) {
        throw new Error(
          'Could not locate `dependencies {` block in src-tauri/gen/android/app/build.gradle.kts.'
        );
      }
      const insertAt = depMatch.index + depMatch[0].length;
      return `${src.slice(0, insertAt)}\n    ${block}${src.slice(insertAt)}`;
    }
  );
}

/**
 * Idempotently adds required permissions (`POST_NOTIFICATIONS`, `RECEIVE_BOOT_COMPLETED`,
 * `ACCESS_NETWORK_STATE`, `WAKE_LOCK`) and registers `BootReceiver` in `AndroidManifest.xml`.
 */
export function patchAndroidManifestForBackground(manifestContent) {
  let updated = manifestContent;

  const missingPerms = REQUIRED_PERMISSIONS.filter(
    (perm) => !new RegExp(`android:name\\s*=\\s*["']${escapeRegExp(perm)}["']`).test(updated)
  );
  if (missingPerms.length > 0) {
    const appTagMatch = /^([ \t]*)<application\b/m.exec(updated);
    if (!appTagMatch) {
      throw new Error('Could not locate `<application` tag in AndroidManifest.xml.');
    }
    const permLines = missingPerms
      .map((p) => `    <uses-permission android:name="${p}" />`)
      .join('\n');
    updated = `${updated.slice(0, appTagMatch.index)}${permLines}\n\n${updated.slice(appTagMatch.index)}`;
  }

  updated = replaceOrInsertBlock(
    updated,
    MANIFEST_RECEIVER_START,
    MANIFEST_RECEIVER_END,
    MANIFEST_RECEIVER_BLOCK,
    (src, block) => {
      const closeIdx = src.lastIndexOf('</application>');
      if (closeIdx === -1) {
        throw new Error('Could not locate `</application>` closing tag in AndroidManifest.xml.');
      }
      return `${src.slice(0, closeIdx)}        ${block}\n    ${src.slice(closeIdx)}`;
    }
  );

  return updated;
}

/**
 * Idempotently patches `MainActivity.kt` so onCreate initializes the notification channel,
 * requests Android 13+ notification permission, and enqueues the periodic WorkManager worker.
 */
export function patchMainActivityForBackground(activityContent) {
  const requiredImports = [
    'import android.Manifest',
    'import android.content.pm.PackageManager',
    'import android.os.Build',
    'import android.os.Bundle',
    'import androidx.core.app.ActivityCompat',
    'import androidx.core.content.ContextCompat',
  ];

  let updated = activityContent;
  const missingImports = requiredImports.filter((imp) => {
    const fqcn = imp.replace(/^import\s+/, '');
    return !new RegExp(`^\\s*import\\s+${escapeRegExp(fqcn)}\\b`, 'm').test(updated);
  });

  if (missingImports.length > 0) {
    const pkgMatch = /^package\s+[^\n]+/m.exec(updated);
    if (pkgMatch) {
      const afterPkg = pkgMatch.index + pkgMatch[0].length;
      updated = `${updated.slice(0, afterPkg)}\n\n${missingImports.join('\n')}${updated.slice(afterPkg)}`;
    } else {
      updated = `${missingImports.join('\n')}\n\n${updated}`;
    }
  }

  const initSnippet = `${MAIN_ACTIVITY_START}
        ReminderNotifier.ensureChannel(this)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            ActivityCompat.requestPermissions(
                this,
                arrayOf(Manifest.permission.POST_NOTIFICATIONS),
                1001
            )
        }
        BackgroundSyncWorker.schedulePeriodic(this)
        ${MAIN_ACTIVITY_END}`;

  // If already patched, refresh the snippet in place
  const existingBlock = new RegExp(
    `${escapeRegExp(MAIN_ACTIVITY_START)}[\\s\\S]*?${escapeRegExp(MAIN_ACTIVITY_END)}`,
    'm'
  );
  if (existingBlock.test(updated)) {
    return updated.replace(existingBlock, initSnippet);
  }

  // Case 1: MainActivity already overrides `onCreate`
  const superOnCreateMatch = /super\.onCreate\s*\([^\)]*\)/.exec(updated);
  if (superOnCreateMatch) {
    const insertAt = superOnCreateMatch.index + superOnCreateMatch[0].length;
    return `${updated.slice(0, insertAt)}\n        ${initSnippet}${updated.slice(insertAt)}`;
  }

  // Case 2: Standard Tauri empty `class MainActivity : TauriActivity()` (with or without `{}`)
  const classWithBody = /(class\s+MainActivity\s*:\s*TauriActivity\(\s*\)\s*\{)/.exec(updated);
  if (classWithBody) {
    const insertAt = classWithBody.index + classWithBody[0].length;
    return `${updated.slice(0, insertAt)}\n    override fun onCreate(savedInstanceState: Bundle?) {\n        super.onCreate(savedInstanceState)\n        ${initSnippet}\n    }\n${updated.slice(insertAt)}`;
  }

  const classEmpty = /(class\s+MainActivity\s*:\s*TauriActivity\(\s*\))/.exec(updated);
  if (classEmpty) {
    const insertAt = classEmpty.index + classEmpty[0].length;
    return `${updated.slice(0, insertAt)} {\n    override fun onCreate(savedInstanceState: Bundle?) {\n        super.onCreate(savedInstanceState)\n        ${initSnippet}\n    }\n}${updated.slice(insertAt)}`;
  }

  throw new Error('Could not locate `class MainActivity : TauriActivity()` in MainActivity.kt.');
}

/**
 * Applies all Android background sync & notification patches to `androidDir`.
 */
export function configureAndroidBackground(androidDir) {
  const gradleFile = path.join(androidDir, 'app', 'build.gradle.kts');
  const manifestFile = path.join(androidDir, 'app', 'src', 'main', 'AndroidManifest.xml');
  const javaDir = path.join(androidDir, 'app', 'src', 'main', 'java', PACKAGE_REL_DIR);
  const mainActivityFile = path.join(javaDir, 'MainActivity.kt');

  if (!fs.existsSync(gradleFile)) {
    throw new Error(
      `Android Gradle project not found at ${gradleFile}. Run \`npm run tauri:android:init\` first.`
    );
  }

  const changedFiles = [];

  const origGradle = fs.readFileSync(gradleFile, 'utf8');
  const nextGradle = patchGradleForBackgroundWorker(origGradle);
  if (nextGradle !== origGradle) {
    fs.writeFileSync(gradleFile, nextGradle, 'utf8');
    changedFiles.push(gradleFile);
  }

  if (fs.existsSync(manifestFile)) {
    const origManifest = fs.readFileSync(manifestFile, 'utf8');
    const nextManifest = patchAndroidManifestForBackground(origManifest);
    if (nextManifest !== origManifest) {
      fs.writeFileSync(manifestFile, nextManifest, 'utf8');
      changedFiles.push(manifestFile);
    }
  }

  fs.mkdirSync(javaDir, { recursive: true });
  for (const [filename, content] of Object.entries(KOTLIN_SOURCES)) {
    const target = path.join(javaDir, filename);
    const existing = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : null;
    if (existing !== content) {
      fs.writeFileSync(target, content, 'utf8');
      changedFiles.push(target);
    }
  }

  if (fs.existsSync(mainActivityFile)) {
    const origActivity = fs.readFileSync(mainActivityFile, 'utf8');
    const nextActivity = patchMainActivityForBackground(origActivity);
    if (nextActivity !== origActivity) {
      fs.writeFileSync(mainActivityFile, nextActivity, 'utf8');
      changedFiles.push(mainActivityFile);
    }
  }

  return { changedFiles };
}

function runCli() {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const androidDir = path.join(repoRoot, 'src-tauri', 'gen', 'android');

  try {
    const { changedFiles } = configureAndroidBackground(androidDir);
    if (changedFiles.length > 0) {
      console.log(
        `[android-background] Configured native WorkManager sync & notifications (${changedFiles.length} file(s) updated).`
      );
    } else {
      console.log(
        '[android-background] Native Android WorkManager sync & notifications are already up to date.'
      );
    }
  } catch (err) {
    console.error(`[android-background] ${err.message}`);
    process.exit(1);
  }
}

const isDirectExecution =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  runCli();
}
