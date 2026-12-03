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
import org.jetbrains.kotlin.gradle.dsl.JvmTarget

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
    compileSdk = 37
    namespace = "io.smartstickynotes.linux"
    defaultConfig {
        manifestPlaceholders["usesCleartextTraffic"] = "false"
        applicationId = "io.smartstickynotes.linux"
        minSdk = 24
        targetSdk = 37
        versionCode = tauriProperties.getProperty("tauri.android.versionCode", "1").toInt()
        versionName = tauriProperties.getProperty("tauri.android.versionName", "0.1.0")
    }
    buildTypes {
        getByName("debug") {
            manifestPlaceholders["usesCleartextTraffic"] = "true"
            isDebuggable = true
            isJniDebuggable = true
            isMinifyEnabled = false
            packaging {
                jniLibs.keepDebugSymbols.add("*/arm64-v8a/*.so")
            }
        }
        getByName("release") {
            optimization {
                enable = true
            }
            proguardFiles(
                *fileTree(".") {
                    include("**/*.pro")
                    exclude("build/**")
                }.files.toTypedArray()
            )
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_1_8
        targetCompatibility = JavaVersion.VERSION_1_8
    }
    buildFeatures {
        buildConfig = true
    }
}

kotlin {
    compilerOptions {
        jvmTarget = JvmTarget.JVM_1_8
    }
}

rust {
    rootDirRel = "../../../"
}
`;

const LEGACY_PATCHED_BUILD_GRADLE = `import java.util.Properties
import org.jetbrains.kotlin.gradle.dsl.JvmTarget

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
    compileSdk = 37
    namespace = "io.smartstickynotes.linux"
    defaultConfig {
        applicationId = "io.smartstickynotes.linux"
        minSdk = 24
        targetSdk = 37
    }
    // >>> SMART-STICKY-NOTES RELEASE SIGNING CONFIG START
    val releaseKeystoreFile = releaseStorePath?.let { rawPath ->
        val candidate = java.io.File(rawPath)
        if (candidate.isAbsolute) candidate else rootProject.file(rawPath)
    }
    if (isReleaseTaskRequested && !hasReleaseSigningConfig) {
        throw org.gradle.api.GradleException("missing")
    }
    signingConfigs {
        if (hasReleaseSigningConfig) {
            create("release") {
                storeFile = releaseKeystoreFile
            }
        }
    }
    // <<< SMART-STICKY-NOTES RELEASE SIGNING CONFIG END

    buildTypes {
        getByName("debug") {
            isDebuggable = true
        }
        getByName("release") {
            // >>> SMART-STICKY-NOTES RELEASE SIGNING ASSIGN START
            if (hasReleaseSigningConfig) {
                signingConfig = signingConfigs.getByName("release")
            }
            // <<< SMART-STICKY-NOTES RELEASE SIGNING ASSIGN END
            optimization {
                enable = true
            }
        }
    }
}
`;

test('1. patchAndroidBuildGradle uses AGP 9 ApplicationExtension, explicit java.io.File import, and stays idempotent', () => {
  const once = patchAndroidBuildGradle(SAMPLE_TAURI_BUILD_GRADLE);
  const twice = patchAndroidBuildGradle(once);

  assert.equal(twice, once, 'Patching build.gradle.kts twice must be strictly idempotent');

  // Top-level imports appear before `plugins {`
  const pluginsIdx = once.indexOf('plugins {');
  assert.ok(pluginsIdx > 0, 'plugins block must remain after imports');
  const header = once.slice(0, pluginsIdx);
  for (const imp of [
    'import com.android.build.api.dsl.ApplicationExtension',
    'import java.io.File',
    'import java.util.Properties',
    'import org.gradle.api.GradleException',
    'import org.jetbrains.kotlin.gradle.dsl.JvmTarget',
  ]) {
    assert.ok(header.includes(imp), `Header must include ${imp}`);
    assert.equal(
      (once.match(new RegExp(imp.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')) || []).length,
      1,
      `Must not duplicate ${imp}`
    );
  }

  // No deprecated top-level `android {` and no shadowed `java.io.File` / `org.gradle.api.GradleException` in body
  assert.doesNotMatch(once, /^android\s*\{/m, 'Deprecated top-level android { must be migrated');
  assert.match(
    once,
    /^extensions\.configure<ApplicationExtension>\s*\{/m,
    'Must configure AGP 9 ApplicationExtension explicitly'
  );
  const body = once.slice(pluginsIdx);
  assert.ok(!body.includes('java.io.File'), 'Must not use fully-qualified java.io.File inside script body');
  assert.ok(!body.includes('org.gradle.api.GradleException'), 'Must use imported GradleException');
  assert.ok(body.includes('val candidate = File(expanded)'));
  assert.ok(body.includes('throw GradleException('));

  // Release signing config & assignment are wired properly
  assert.match(once, /signingConfigs\s*\{[\s\S]*maybeCreate\("release"\)\.apply\s*\{/);
  assert.match(once, /getByName\("release"\)\s*\{[\s\S]*signingConfig = signingConfigs\.getByName\("release"\)/);
  assert.ok(once.includes('applicationId = "io.smartstickynotes.linux"'));
  assert.ok(once.includes('minSdk = 24'));
  assert.ok(once.includes('tauri.android.versionCode'));
  assert.ok(once.includes('tauri.android.versionName'));
  assert.ok(once.includes('isDebuggable = true'));
  assert.ok(once.includes('optimization {'));

  // Ensure debug buildType was never given the release signingConfig
  const debugBlock = once.slice(once.indexOf('getByName("debug")'), once.indexOf('getByName("release")'));
  assert.ok(!debugBlock.includes('signingConfigs.getByName("release")'));
});

test('2. patchAndroidBuildGradle cleanly upgrades legacy patched build.gradle.kts and supports shorthand release block', () => {
  const upgraded = patchAndroidBuildGradle(LEGACY_PATCHED_BUILD_GRADLE);
  const upgradedAgain = patchAndroidBuildGradle(upgraded);
  assert.equal(upgradedAgain, upgraded, 'Upgraded legacy file must be strictly idempotent');
  assert.doesNotMatch(upgraded, /^android\s*\{/m);
  assert.match(upgraded, /^extensions\.configure<ApplicationExtension>\s*\{/m);
  assert.ok(!upgraded.slice(upgraded.indexOf('plugins {')).includes('java.io.File'));
  assert.ok(!upgraded.slice(upgraded.indexOf('plugins {')).includes('org.gradle.api.GradleException'));
  assert.equal(
    (upgraded.match(/SMART-STICKY-NOTES RELEASE SIGNING CONFIG START/g) || []).length,
    1,
    'Legacy signing config block must be replaced in place without duplication'
  );

  const minimal = `android {\n    buildTypes {\n        release {\n            isMinifyEnabled = false\n        }\n    }\n}\n`;
  const patched = patchAndroidBuildGradle(minimal);
  assert.ok(patched.includes('import com.android.build.api.dsl.ApplicationExtension\n'));
  assert.ok(patched.includes('import java.io.File\n'));
  assert.ok(patched.includes('import java.util.Properties\n'));
  assert.ok(patched.includes('import org.gradle.api.GradleException\n'));
  assert.match(patched, /^extensions\.configure<ApplicationExtension>\s*\{/m);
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
