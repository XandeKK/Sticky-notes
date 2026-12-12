#!/usr/bin/env node
/**
 * Idempotently installs the Smart Sticky Notes Android launcher icon (adaptive, round,
 * Material You monochrome, and legacy mdpi–xxxhdpi mipmaps) plus the monochrome status-bar
 * notification icon into Tauri 2's generated Android project (`src-tauri/gen/android`).
 *
 * Usage:
 *   node scripts/configure-android-icons.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_ICON_RES_DIR = path.resolve(
  SCRIPT_DIR,
  '..',
  'src-tauri',
  'icons',
  'android-res'
);

// Stale Tauri template placeholder vectors that should be removed so Android never falls back to them.
const STALE_DEFAULT_DRAWABLES = [
  path.join('drawable', 'ic_launcher_background.xml'),
  path.join('drawable-v24', 'ic_launcher_foreground.xml'),
];

function listFilesRecursive(rootDir, relDir = '') {
  const entries = fs.readdirSync(path.join(rootDir, relDir), { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const relPath = relDir ? path.join(relDir, entry.name) : entry.name;
    if (entry.isDirectory()) {
      files.push(...listFilesRecursive(rootDir, relPath));
    } else if (entry.isFile()) {
      files.push(relPath);
    }
  }
  return files.sort();
}

/**
 * Ensures `<application>` in `AndroidManifest.xml` declares both `android:icon="@mipmap/ic_launcher"`
 * and `android:roundIcon="@mipmap/ic_launcher_round"`.
 */
export function patchAndroidManifestForIcons(manifestContent) {
  const appTagMatch = /<application\b([^>]*)>/m.exec(manifestContent);
  if (!appTagMatch) {
    throw new Error('Could not locate `<application ...>` tag in AndroidManifest.xml.');
  }

  const fullTag = appTagMatch[0];
  let attrs = appTagMatch[1];

  if (/android:icon\s*=/.test(attrs)) {
    attrs = attrs.replace(/android:icon\s*=\s*["'][^"']*["']/, 'android:icon="@mipmap/ic_launcher"');
  } else {
    attrs = `${attrs}\n        android:icon="@mipmap/ic_launcher"`;
  }

  if (/android:roundIcon\s*=/.test(attrs)) {
    attrs = attrs.replace(
      /android:roundIcon\s*=\s*["'][^"']*["']/,
      'android:roundIcon="@mipmap/ic_launcher_round"'
    );
  } else {
    attrs = attrs.replace(
      /(android:icon="@mipmap\/ic_launcher")/,
      '$1\n        android:roundIcon="@mipmap/ic_launcher_round"'
    );
  }

  const updatedTag = `<application${attrs}>`;
  if (updatedTag === fullTag) {
    return manifestContent;
  }

  return (
    manifestContent.slice(0, appTagMatch.index) +
    updatedTag +
    manifestContent.slice(appTagMatch.index + fullTag.length)
  );
}

/**
 * Copies all Android icon resources from `iconResDir` into `androidDir/app/src/main/res`
 * and updates `AndroidManifest.xml` idempotently.
 */
export function configureAndroidIcons(androidDir, iconResDir = DEFAULT_ICON_RES_DIR) {
  const appMainDir = path.join(androidDir, 'app', 'src', 'main');
  const resDir = path.join(appMainDir, 'res');
  const manifestFile = path.join(appMainDir, 'AndroidManifest.xml');

  if (!fs.existsSync(appMainDir)) {
    throw new Error(
      `Android project not found at ${appMainDir}. Run \`npm run tauri:android:init\` first.`
    );
  }
  if (!fs.existsSync(iconResDir)) {
    throw new Error(`Android icon source directory not found at ${iconResDir}.`);
  }

  const changedFiles = [];
  const sourceFiles = listFilesRecursive(iconResDir);

  for (const relPath of sourceFiles) {
    const srcPath = path.join(iconResDir, relPath);
    const destPath = path.join(resDir, relPath);
    const srcBuf = fs.readFileSync(srcPath);
    const destExists = fs.existsSync(destPath);
    const sameContent = destExists && fs.readFileSync(destPath).equals(srcBuf);
    if (!sameContent) {
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      fs.writeFileSync(destPath, srcBuf);
      changedFiles.push(destPath);
    }
  }

  for (const staleRel of STALE_DEFAULT_DRAWABLES) {
    const stalePath = path.join(resDir, staleRel);
    if (fs.existsSync(stalePath)) {
      fs.unlinkSync(stalePath);
      changedFiles.push(stalePath);
    }
  }

  if (fs.existsSync(manifestFile)) {
    const origManifest = fs.readFileSync(manifestFile, 'utf8');
    const nextManifest = patchAndroidManifestForIcons(origManifest);
    if (nextManifest !== origManifest) {
      fs.writeFileSync(manifestFile, nextManifest, 'utf8');
      changedFiles.push(manifestFile);
    }
  }

  return { changedFiles, totalAssets: sourceFiles.length };
}

function runCli() {
  const repoRoot = path.resolve(SCRIPT_DIR, '..');
  const androidDir = path.join(repoRoot, 'src-tauri', 'gen', 'android');

  try {
    const { changedFiles, totalAssets } = configureAndroidIcons(androidDir);
    if (changedFiles.length > 0) {
      console.log(
        `[android-icons] Installed Smart Sticky Notes Android icons (${changedFiles.length} file(s) updated across ${totalAssets} icon assets).`
      );
    } else {
      console.log('[android-icons] Smart Sticky Notes Android icons are already up to date.');
    }
  } catch (err) {
    console.error(`[android-icons] ${err.message}`);
    process.exit(1);
  }
}

const isDirectExecution =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  runCli();
}
