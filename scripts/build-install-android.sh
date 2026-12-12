#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
MODE="${1:-debug}"

# Auto-detect Java 21 if JAVA_HOME is not explicitly provided
if [ -z "${JAVA_HOME:-}" ] || [ ! -x "${JAVA_HOME}/bin/java" ]; then
  if [ -x "$HOME/.jdk/jdk-21.0.6+7/bin/java" ]; then
    export JAVA_HOME="$HOME/.jdk/jdk-21.0.6+7"
  elif [ -x "/usr/lib/jvm/java-21-temurin-jdk/bin/java" ]; then
    export JAVA_HOME="/usr/lib/jvm/java-21-temurin-jdk"
  fi
fi

export ANDROID_HOME="${ANDROID_HOME:-$HOME/Android/Sdk}"
export ANDROID_SDK_ROOT="$ANDROID_HOME"
export PATH="${JAVA_HOME:+$JAVA_HOME/bin:}$ANDROID_HOME/cmdline-tools/latest/bin:$ANDROID_HOME/platform-tools:$ANDROID_HOME/emulator:$PATH"
BACKEND_PORT="${PORT:-4100}"
PACKAGE_NAME="com.hwaitechnology.tarteel"
OUTPUT_DIR="$ROOT_DIR/output"

# Load root .env if present (so EXPO_PUBLIC_MONGO_GATEWAY_URL is bundled into the APK)
if [ -f "$ROOT_DIR/.env" ]; then
  set -a
  # shellcheck disable=SC1091
  source "$ROOT_DIR/.env"
  set +a
fi

# Auto-sync & auto-increment app.json version with the live system & GitHub Releases
# (Set SKIP_VERSION_BUMP=1 to sync without incrementing +1)
(cd "$ROOT_DIR" && node "$ROOT_DIR/scripts/bump-ci-version.mjs" --mode local)

# Read updated app version & versionCode from app.json
APP_VERSION="$(node -e "console.log(require('$ROOT_DIR/app.json').expo.version || '1.0.0')")"
APP_VERSION_CODE="$(node -e "console.log((require('$ROOT_DIR/app.json').expo.android && require('$ROOT_DIR/app.json').expo.android.versionCode) || 1)")"

# Ensure native android directory exists
if [ ! -d "$ROOT_DIR/android" ]; then
  echo "[tarteel] Generating native Android project via Expo prebuild..."
  (cd "$ROOT_DIR" && CI=1 npx expo prebuild --platform android --no-install)
fi

# Always sync android/app/build.gradle versionCode & versionName with app.json
if [ -f "$ROOT_DIR/android/app/build.gradle" ]; then
  sed -i -E "s/^([[:space:]]*versionCode)[[:space:]]+[0-9]+/\1 ${APP_VERSION_CODE}/" "$ROOT_DIR/android/app/build.gradle"
  sed -i -E "s/^([[:space:]]*versionName)[[:space:]]+\"[^\"]+\"/\1 \"${APP_VERSION}\"/" "$ROOT_DIR/android/app/build.gradle"
fi

if [ -d "$ANDROID_HOME" ]; then
  echo "sdk.dir=$ANDROID_HOME" > "$ROOT_DIR/android/local.properties"
fi

# Ensure custom Arabic fonts are always bundled natively in Android assets
mkdir -p "$ROOT_DIR/android/app/src/main/assets/fonts"
cp -f "$ROOT_DIR/src/assets/fonts/"*.ttf "$ROOT_DIR/android/app/src/main/assets/fonts/"

# 1. Regenerate all icon densities so the APK always carries the latest unified icon
if command -v convert >/dev/null 2>&1; then
  bash "$ROOT_DIR/scripts/generate-icons.sh"
fi

# 2. Build native Android APK
# Always clear cached JS bundle so latest .env values are guaranteed to be bundled
rm -rf "$ROOT_DIR/android/app/build/generated/assets/react" "$ROOT_DIR/android/app/build/intermediates/assets/release"

cd "$ROOT_DIR/android"
if [ "$MODE" = "release" ]; then
  echo "[tarteel] Building Android Release APK (v${APP_VERSION})..."
  ./gradlew assembleRelease --no-daemon
  GRADLE_APK="$ROOT_DIR/android/app/build/outputs/apk/release/app-release.apk"
  OUTPUT_APK="$OUTPUT_DIR/tarteel-v${APP_VERSION}-release.apk"
else
  echo "[tarteel] Building Android Debug APK (v${APP_VERSION})..."
  ./gradlew assembleDebug --no-daemon
  GRADLE_APK="$ROOT_DIR/android/app/build/outputs/apk/debug/app-debug.apk"
  OUTPUT_APK="$OUTPUT_DIR/tarteel-v${APP_VERSION}-debug.apk"
fi

if [ ! -f "$GRADLE_APK" ]; then
  echo "[tarteel] APK not found at $GRADLE_APK"
  exit 1
fi

# 3. Copy final APK to root output/ folder & update website download metadata
mkdir -p "$OUTPUT_DIR"
cp -f "$GRADLE_APK" "$OUTPUT_APK"
chmod 644 "$OUTPUT_APK"
echo "[tarteel] Built APK saved to: $OUTPUT_APK"

if [ "$MODE" = "release" ]; then
  LATEST_APK="$OUTPUT_DIR/tarteel-latest.apk"
  cp -f "$OUTPUT_APK" "$LATEST_APK"
  chmod 644 "$LATEST_APK"
  APK_SHA="$(sha256sum "$LATEST_APK" | awk '{print $1}')"
  APK_BYTES="$(stat -c%s "$LATEST_APK")"
  APK_MB="$(awk "BEGIN {printf \"%.1f\", ${APK_BYTES} / 1048576}")"
  GIT_SHA="$(git -C "$ROOT_DIR" rev-parse --short HEAD 2>/dev/null || echo "local")"
  BUILT_AT="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"
  ROOT_DIR="$ROOT_DIR" OUTPUT_DIR="$OUTPUT_DIR" APK_SHA="$APK_SHA" APK_BYTES="$APK_BYTES" APK_MB="$APK_MB" GIT_SHA="$GIT_SHA" BUILT_AT="$BUILT_AT" node -e '
    const fs = require("fs");
    const path = require("path");
    const app = require(path.join(process.env.ROOT_DIR, "app.json")).expo || {};
    const policy = (app.extra && app.extra.releasePolicy) || {};
    const manifest = {
      appName: "Tarteel",
      version: app.version || "1.0.0",
      versionCode: Number((app.android && app.android.versionCode) || 1),
      minVersion: policy.minVersion || "1.0.0",
      forceUpdate: Boolean(policy.forceUpdate),
      releaseNotesAr: policy.releaseNotesAr || "",
      releaseNotesEn: policy.releaseNotesEn || "",
      fileName: "tarteel-latest.apk",
      downloadUrl: "/downloads/tarteel-latest.apk",
      sizeBytes: Number(process.env.APK_BYTES),
      sizeMB: `${process.env.APK_MB} MB`,
      sha256: process.env.APK_SHA,
      minAndroid: "Android 8.0+",
      signedBy: "Orivex Technology",
      commit: process.env.GIT_SHA,
      builtAt: process.env.BUILT_AT,
    };
    fs.writeFileSync(path.join(process.env.OUTPUT_DIR, "release.json"), JSON.stringify(manifest, null, 2) + "\n");
  '
  chmod 644 "$OUTPUT_DIR/release.json"
  echo "[tarteel] Updated website download feed: $LATEST_APK + $OUTPUT_DIR/release.json"
fi

# 4. Install & launch on ALL connected Android devices / emulators (1 or 2+ phones)
if ! command -v adb >/dev/null 2>&1; then
  echo "[tarteel] adb not found. APK is ready at: $OUTPUT_APK"
  exit 0
fi

DEVICES="$(adb devices | awk 'NR>1 && $2=="device" {print $1}')"
if [ -z "$DEVICES" ]; then
  echo "[tarteel] No running Android devices/emulators found. APK is ready at: $OUTPUT_APK"
  exit 0
fi

for serial in $DEVICES; do
  echo "[tarteel] Installing Tarteel onto $serial..."
  adb -s "$serial" install -r "$OUTPUT_APK"
  if [ "$MODE" != "release" ]; then
    adb -s "$serial" reverse tcp:8081 tcp:8081 >/dev/null 2>&1 || true
    adb -s "$serial" reverse "tcp:${BACKEND_PORT}" "tcp:${BACKEND_PORT}" >/dev/null 2>&1 || true
  fi
  echo "[tarteel] Launching $PACKAGE_NAME on $serial..."
  adb -s "$serial" shell monkey -p "$PACKAGE_NAME" -c android.intent.category.LAUNCHER 1 >/dev/null 2>&1 || true
done

echo "[tarteel] Installed & launched Tarteel on all connected devices!"
