#!/usr/bin/env node
/**
 * Idempotently configures Android release APK/AAB signing inside Tauri 2's
 * generated Gradle script (`src-tauri/gen/android/app/build.gradle.kts`).
 *
 * - Loads signing credentials from environment variables (`ANDROID_KEYSTORE_*`)
 *   or untracked `src-tauri/gen/android/keystore.properties`.
 * - Never hardcodes secrets and never generates a new keystore automatically.
 * - Keeps `debug` signing independent from `release` signing.
 * - Preserves `applicationId`, `versionCode`, `versionName`, flavors, and all
 *   existing Tauri 2 Gradle configuration.
 *
 * Usage:
 *   node scripts/configure-android-signing.mjs [--check-credentials]
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SIGNING_CONFIG_START = '// >>> SMART-STICKY-NOTES RELEASE SIGNING CONFIG START';
const SIGNING_CONFIG_END = '// <<< SMART-STICKY-NOTES RELEASE SIGNING CONFIG END';
const SIGNING_ASSIGN_START = '// >>> SMART-STICKY-NOTES RELEASE SIGNING ASSIGN START';
const SIGNING_ASSIGN_END = '// <<< SMART-STICKY-NOTES RELEASE SIGNING ASSIGN END';

export const RELEASE_SIGNING_CONFIG_BLOCK = `${SIGNING_CONFIG_START}
    val releaseKeystoreProps = Properties().apply {
        val propFile = rootProject.file("keystore.properties")
        if (propFile.exists()) {
            propFile.inputStream().use { load(it) }
        }
    }

    fun resolveReleaseSigningValue(envName: String, vararg propKeys: String): String? {
        val fromEnv = System.getenv(envName)?.trim()
        if (!fromEnv.isNullOrEmpty()) return fromEnv
        for (key in propKeys) {
            val fromProp = releaseKeystoreProps.getProperty(key)?.trim()
            if (!fromProp.isNullOrEmpty()) return fromProp
        }
        return null
    }

    val releaseStorePath = resolveReleaseSigningValue("ANDROID_KEYSTORE_PATH", "storeFile")
    val releaseStorePassword = resolveReleaseSigningValue("ANDROID_KEYSTORE_PASSWORD", "storePassword", "password")
    val releaseKeyAlias = resolveReleaseSigningValue("ANDROID_KEY_ALIAS", "keyAlias")
    val releaseKeyPassword =
        System.getenv("ANDROID_KEY_PASSWORD")?.trim()?.takeIf { it.isNotEmpty() }
            ?: System.getenv("ANDROID_KEYSTORE_PASSWORD")?.trim()?.takeIf { it.isNotEmpty() }
            ?: resolveReleaseSigningValue("ANDROID_KEY_PASSWORD", "keyPassword", "storePassword", "password")
            ?: releaseStorePassword
    val releaseKeystoreFile = releaseStorePath?.let { rawPath ->
        val expanded = if (rawPath.startsWith("~/")) {
            System.getProperty("user.home") + rawPath.substring(1)
        } else {
            rawPath
        }
        val candidate = java.io.File(expanded)
        if (candidate.isAbsolute) candidate else rootProject.file(expanded)
    }
    val hasReleaseSigningConfig =
        releaseKeystoreFile != null &&
        releaseKeystoreFile.exists() &&
        !releaseStorePassword.isNullOrEmpty() &&
        !releaseKeyAlias.isNullOrEmpty() &&
        !releaseKeyPassword.isNullOrEmpty()

    val isReleaseTaskRequested = gradle.startParameter.taskNames.any { task ->
        task.contains("Release", ignoreCase = true)
    }

    if (isReleaseTaskRequested && !hasReleaseSigningConfig) {
        throw org.gradle.api.GradleException(
            "Android release signing is not configured. Set ANDROID_KEYSTORE_PATH, " +
                "ANDROID_KEYSTORE_PASSWORD, ANDROID_KEY_ALIAS, and ANDROID_KEY_PASSWORD " +
                "environment variables OR create src-tauri/gen/android/keystore.properties " +
                "(see src-tauri/keystore.properties.example and ANDROID_SETUP.md)."
        )
    }

    signingConfigs {
        if (hasReleaseSigningConfig) {
            create("release") {
                storeFile = releaseKeystoreFile
                storePassword = releaseStorePassword
                keyAlias = releaseKeyAlias
                keyPassword = releaseKeyPassword
            }
        }
    }
    ${SIGNING_CONFIG_END}`;

export const RELEASE_SIGNING_ASSIGN_BLOCK = `${SIGNING_ASSIGN_START}
            if (hasReleaseSigningConfig) {
                signingConfig = signingConfigs.getByName("release")
            }
            ${SIGNING_ASSIGN_END}`;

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
 * Patches Tauri 2's generated `app/build.gradle.kts` content idempotently.
 */
export function patchAndroidBuildGradle(originalContent) {
  let updated = originalContent;

  // 1. Ensure `import java.util.Properties` exists at the top of the file.
  if (!/^\s*import\s+java\.util\.Properties\b/m.test(updated)) {
    updated = `import java.util.Properties\n\n${updated}`;
  }

  // 2. Insert or refresh the `signingConfigs` block right before `buildTypes {` inside `android {`.
  updated = replaceOrInsertBlock(
    updated,
    SIGNING_CONFIG_START,
    SIGNING_CONFIG_END,
    RELEASE_SIGNING_CONFIG_BLOCK,
    (src, block) => {
      const buildTypesMatch = /^([ \t]*)buildTypes\s*\{/m.exec(src);
      if (!buildTypesMatch) {
        throw new Error(
          'Could not locate `buildTypes {` block in src-tauri/gen/android/app/build.gradle.kts.'
        );
      }
      const idx = buildTypesMatch.index;
      return `${src.slice(0, idx)}    ${block}\n\n${src.slice(idx)}`;
    }
  );

  // 3. Insert or refresh `signingConfig = signingConfigs.getByName("release")` inside the release buildType.
  updated = replaceOrInsertBlock(
    updated,
    SIGNING_ASSIGN_START,
    SIGNING_ASSIGN_END,
    RELEASE_SIGNING_ASSIGN_BLOCK,
    (src, block) => {
      const releaseMatch = /^([ \t]*(?:getByName\(\s*"release"\s*\)|release)\s*\{)/m.exec(src);
      if (!releaseMatch) {
        throw new Error(
          'Could not locate `getByName("release") {` or `release {` block in buildTypes.'
        );
      }
      const insertAt = releaseMatch.index + releaseMatch[0].length;
      return `${src.slice(0, insertAt)}\n            ${block}${src.slice(insertAt)}`;
    }
  );

  return updated;
}

/**
 * Parses a standard Java `.properties` file into key-value pairs.
 */
export function parsePropertiesFile(rawText) {
  const result = {};
  for (const rawLine of String(rawText || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('!')) continue;
    const eqIdx = line.indexOf('=');
    const colonIdx = line.indexOf(':');
    let sepIdx = -1;
    if (eqIdx !== -1 && colonIdx !== -1) sepIdx = Math.min(eqIdx, colonIdx);
    else sepIdx = eqIdx !== -1 ? eqIdx : colonIdx;
    if (sepIdx === -1) continue;
    const key = line.slice(0, sepIdx).trim();
    const val = line.slice(sepIdx + 1).trim();
    if (key) result[key] = val;
  }
  return result;
}

/**
 * Resolves and validates Android release signing credentials from environment
 * variables or `src-tauri/gen/android/keystore.properties`.
 */
export function validateReleaseSigningCredentials({
  androidDir,
  env = process.env,
  homeDir = os.homedir(),
} = {}) {
  const propsPath = path.join(androidDir, 'keystore.properties');
  const props = fs.existsSync(propsPath)
    ? parsePropertiesFile(fs.readFileSync(propsPath, 'utf8'))
    : {};

  const pick = (envKey, ...propKeys) => {
    const fromEnv = env[envKey]?.trim();
    if (fromEnv) return { value: fromEnv, source: `env:${envKey}` };
    for (const key of propKeys) {
      const fromProp = props[key]?.trim();
      if (fromProp) return { value: fromProp, source: `keystore.properties:${key}` };
    }
    return { value: null, source: null };
  };

  const storePath = pick('ANDROID_KEYSTORE_PATH', 'storeFile');
  const storePassword = pick('ANDROID_KEYSTORE_PASSWORD', 'storePassword', 'password');
  const keyAlias = pick('ANDROID_KEY_ALIAS', 'keyAlias');
  const envKeyPassword = env.ANDROID_KEY_PASSWORD?.trim();
  const envStorePassword = env.ANDROID_KEYSTORE_PASSWORD?.trim();
  const keyPassword = envKeyPassword
    ? { value: envKeyPassword, source: 'env:ANDROID_KEY_PASSWORD' }
    : envStorePassword
      ? { value: envStorePassword, source: 'env:ANDROID_KEYSTORE_PASSWORD' }
      : pick('ANDROID_KEY_PASSWORD', 'keyPassword', 'storePassword', 'password');

  const missing = [];
  if (!storePath.value) missing.push('ANDROID_KEYSTORE_PATH (or storeFile)');
  if (!storePassword.value) missing.push('ANDROID_KEYSTORE_PASSWORD (or storePassword)');
  if (!keyAlias.value) missing.push('ANDROID_KEY_ALIAS (or keyAlias)');
  if (!keyPassword.value) missing.push('ANDROID_KEY_PASSWORD (or keyPassword)');

  let resolvedKeystorePath = null;
  if (storePath.value) {
    const expanded = storePath.value.startsWith('~/')
      ? path.join(homeDir, storePath.value.slice(2))
      : storePath.value;
    resolvedKeystorePath = path.isAbsolute(expanded)
      ? expanded
      : path.resolve(androidDir, expanded);
  }

  const keystoreExists = Boolean(resolvedKeystorePath && fs.existsSync(resolvedKeystorePath));
  const errors = [];

  if (missing.length > 0) {
    errors.push(`Missing release signing credentials: ${missing.join(', ')}.`);
  }
  if (resolvedKeystorePath && !keystoreExists) {
    errors.push(`Keystore file does not exist at: ${resolvedKeystorePath}`);
  }

  return {
    valid: errors.length === 0,
    errors,
    resolvedKeystorePath,
    keyAlias: keyAlias.value,
    sources: {
      storeFile: storePath.source,
      storePassword: storePassword.source,
      keyAlias: keyAlias.source,
      keyPassword: keyPassword.source,
    },
  };
}

function runCli() {
  const args = new Set(process.argv.slice(2));
  const checkCredentials = args.has('--check-credentials');
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const androidDir = path.join(repoRoot, 'src-tauri', 'gen', 'android');
  const gradleFile = path.join(androidDir, 'app', 'build.gradle.kts');

  if (!fs.existsSync(gradleFile)) {
    console.error(
      `[android-signing] Android Gradle project not found at ${path.relative(repoRoot, gradleFile)}.\n` +
        'Run `npm run tauri:android:init` first to generate src-tauri/gen/android.'
    );
    process.exit(1);
  }

  const original = fs.readFileSync(gradleFile, 'utf8');
  const patched = patchAndroidBuildGradle(original);
  if (patched !== original) {
    fs.writeFileSync(gradleFile, patched, 'utf8');
    console.log(
      `[android-signing] Configured release signing in ${path.relative(repoRoot, gradleFile)}.`
    );
  } else {
    console.log(
      `[android-signing] Release signing configuration is already up to date in ${path.relative(repoRoot, gradleFile)}.`
    );
  }

  if (checkCredentials) {
    const check = validateReleaseSigningCredentials({ androidDir });
    if (!check.valid) {
      console.error('[android-signing] Release build blocked to prevent generating an unsigned APK:');
      for (const err of check.errors) {
        console.error(`  - ${err}`);
      }
      console.error(
        '\nConfigure signing via environment variables (ANDROID_KEYSTORE_PATH, ANDROID_KEYSTORE_PASSWORD, ' +
          'ANDROID_KEY_ALIAS, ANDROID_KEY_PASSWORD) or copy src-tauri/keystore.properties.example to ' +
          'src-tauri/gen/android/keystore.properties. See ANDROID_SETUP.md for full keytool instructions.'
      );
      process.exit(1);
    }
    console.log(
      `[android-signing] Verified release keystore (${check.resolvedKeystorePath}, alias: ${check.keyAlias}).`
    );
  }
}

const isDirectExecution =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  runCli();
}
