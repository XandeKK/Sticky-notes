import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  parsePropertiesFile,
  patchAndroidBuildGradle,
  validateReleaseSigningCredentials,
} from '../scripts/configure-android-signing.mjs';

const SAMPLE_TAURI_BUILD_GRADLE = `import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("rust")
}

val tauriProperties = Properties().apply {
    val propFile = file("tauri.properties")
    if (propFile.exists()) {
        propFile.inputStream().use { load(it) }
    }
}

android {
    compileSdk = 35
    namespace = "io.smartstickynotes.linux"
    defaultConfig {
        manifestPlaceholders["usesCleartextTraffic"] = "false"
        applicationId = "io.smartstickynotes.linux"
        minSdk = 24
        targetSdk = 35
        versionCode = tauriProperties.getProperty("tauri.android.versionCode", "1").toInt()
        versionName = tauriProperties.getProperty("tauri.android.versionName", "0.1.0")
    }
    buildTypes {
        getByName("debug") {
            manifestPlaceholders["usesCleartextTraffic"] = "true"
            isDebuggable = true
            isJniDebuggable = true
            isMinifyEnabled = false
        }
        getByName("release") {
            isMinifyEnabled = true
            proguardFiles(
                *fileTree(".") { include("**/*.pro") }
                    .plus(getDefaultProguardFile("proguard-android-optimize.txt"))
                    .toList().toTypedArray()
            )
        }
    }
}
`;

test('1. patchAndroidBuildGradle injects release signing config idempotently without altering app metadata or debug signing', () => {
  const once = patchAndroidBuildGradle(SAMPLE_TAURI_BUILD_GRADLE);
  const twice = patchAndroidBuildGradle(once);

  assert.equal(twice, once, 'Patching build.gradle.kts twice must be strictly idempotent');
  assert.match(once, /signingConfigs\s*\{[\s\S]*create\("release"\)/);
  assert.match(once, /getByName\("release"\)\s*\{[\s\S]*signingConfig = signingConfigs\.getByName\("release"\)/);
  assert.ok(once.includes('applicationId = "io.smartstickynotes.linux"'));
  assert.ok(once.includes('minSdk = 24'));
  assert.ok(once.includes('tauri.android.versionCode'));
  assert.ok(once.includes('tauri.android.versionName'));
  assert.ok(once.includes('isDebuggable = true'));
  assert.equal(
    (once.match(/import java\.util\.Properties/g) || []).length,
    1,
    'Should not duplicate import java.util.Properties'
  );
  // Ensure debug buildType was never given the release signingConfig
  const debugBlock = once.slice(once.indexOf('getByName("debug")'), once.indexOf('getByName("release")'));
  assert.ok(!debugBlock.includes('signingConfigs.getByName("release")'));
});

test('2. patchAndroidBuildGradle adds Properties import when missing and supports shorthand release block', () => {
  const minimal = `android {\n    buildTypes {\n        release {\n            isMinifyEnabled = false\n        }\n    }\n}\n`;
  const patched = patchAndroidBuildGradle(minimal);
  assert.ok(patched.startsWith('import java.util.Properties\n'));
  assert.match(patched, /release\s*\{[\s\S]*signingConfig = signingConfigs\.getByName\("release"\)/);
});

test('3. validateReleaseSigningCredentials loads from keystore.properties and resolves relative & tilde paths', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssn-signing-test-'));
  try {
    const androidDir = path.join(tmpDir, 'android');
    const fakeHome = path.join(tmpDir, 'home');
    fs.mkdirSync(androidDir, { recursive: true });
    fs.mkdirSync(path.join(fakeHome, 'keys'), { recursive: true });

    const relativeKs = path.join(androidDir, 'release.jks');
    fs.writeFileSync(relativeKs, 'placeholder-keystore-bytes');
    fs.writeFileSync(
      path.join(androidDir, 'keystore.properties'),
      `storeFile=release.jks\nstorePassword=secret-store\nkeyAlias=smart-sticky-notes\nkeyPassword=secret-key\n`
    );

    const resRel = validateReleaseSigningCredentials({ androidDir, env: {}, homeDir: fakeHome });
    assert.equal(resRel.valid, true);
    assert.equal(resRel.resolvedKeystorePath, relativeKs);
    assert.equal(resRel.keyAlias, 'smart-sticky-notes');

    // Environment variables override keystore.properties and expand ~/
    const homeKs = path.join(fakeHome, 'keys', 'prod.jks');
    fs.writeFileSync(homeKs, 'placeholder-keystore-bytes');
    const resEnv = validateReleaseSigningCredentials({
      androidDir,
      env: {
        ANDROID_KEYSTORE_PATH: '~/keys/prod.jks',
        ANDROID_KEYSTORE_PASSWORD: 'env-store-password',
        ANDROID_KEY_ALIAS: 'prod-alias',
      },
      homeDir: fakeHome,
    });
    assert.equal(resEnv.valid, true);
    assert.equal(resEnv.resolvedKeystorePath, homeKs);
    assert.equal(resEnv.keyAlias, 'prod-alias');
    assert.equal(resEnv.sources.keyPassword, 'env:ANDROID_KEYSTORE_PASSWORD');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('4. validateReleaseSigningCredentials fails clearly when credentials or keystore file are missing', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssn-signing-missing-'));
  try {
    const missingAll = validateReleaseSigningCredentials({ androidDir: tmpDir, env: {} });
    assert.equal(missingAll.valid, false);
    assert.ok(missingAll.errors.some((e) => e.includes('Missing release signing credentials')));

    const missingFile = validateReleaseSigningCredentials({
      androidDir: tmpDir,
      env: {
        ANDROID_KEYSTORE_PATH: path.join(tmpDir, 'nonexistent.jks'),
        ANDROID_KEYSTORE_PASSWORD: 'pw',
        ANDROID_KEY_ALIAS: 'alias',
        ANDROID_KEY_PASSWORD: 'pw',
      },
    });
    assert.equal(missingFile.valid, false);
    assert.ok(missingFile.errors.some((e) => e.includes('Keystore file does not exist')));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('5. .gitignore, package.json, and example template enforce secret hygiene and debug/release isolation', () => {
  const gitignore = fs.readFileSync(path.resolve('.gitignore'), 'utf8');
  const pkg = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8'));
  const exampleProps = parsePropertiesFile(
    fs.readFileSync(path.resolve('src-tauri/keystore.properties.example'), 'utf8')
  );

  for (const rule of ['*.jks', '*.keystore', 'keystore.properties']) {
    assert.ok(gitignore.includes(rule), `.gitignore must ignore ${rule}`);
  }

  assert.ok(pkg.scripts['tauri:android:build:apk'].includes('--check-credentials'));
  assert.ok(pkg.scripts['tauri:android:build'].includes('--check-credentials'));
  assert.ok(
    !pkg.scripts['tauri:android:build:debug'].includes('--check-credentials'),
    'Debug APK builds must remain independent from release signing credentials'
  );
  assert.ok(exampleProps.storeFile && exampleProps.keyAlias);
});
