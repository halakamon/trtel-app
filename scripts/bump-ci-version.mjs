#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

/**
 * Unified automatic version & Android versionCode synchronizer for both:
 *   - Local builds (`scripts/build-install-android.sh` -> `--mode local`)
 *   - GitHub Actions builds (`.github/workflows/release-apk.yml` -> `--mode ci`)
 *
 * How it guarantees local <-> live system <-> GitHub Actions consistency:
 *   1. Reads local `app.json` (`expo.version`, `expo.android.versionCode`, `releasePolicy.minVersion`).
 *   2. Queries the live system (`trtel.orivex.eu/downloads/release.json` & `/api/health`)
 *      and the GitHub Release `latest` manifest (`release.json`) with a short timeout.
 *   3. Computes the highest existing semver + versionCode across all reachable sources.
 *   4. Auto-increments patch (+1) above the highest version (and considers `GITHUB_RUN_NUMBER` in CI)
 *      so every local and CI build is strictly monotonic and never blocked by live `forceUpdate`.
 *
 * Flags / Env:
 *   --mode local|ci     Force execution mode (auto-detected from GITHUB_ACTIONS otherwise)
 *   --sync-only         Sync up to at least the highest live version without incrementing +1
 *   --dry-run           Print resolved version without writing app.json
 *   SKIP_VERSION_BUMP=1 Equivalent to --sync-only
 *   TARTEEL_VERSION_API_BASE Override base URL (default: https://trtel.orivex.eu)
 */

const args = new Set(process.argv.slice(2));
const modeArgIndex = process.argv.indexOf("--mode");
const explicitMode =
  modeArgIndex !== -1 ? process.argv[modeArgIndex + 1] : undefined;
const mode =
  explicitMode === "ci" || explicitMode === "local"
    ? explicitMode
    : process.env.GITHUB_ACTIONS === "true"
      ? "ci"
      : "local";

const dryRun = args.has("--dry-run");
const syncOnly =
  args.has("--sync-only") || process.env.SKIP_VERSION_BUMP === "1";

const SITE_BASE = (
  process.env.TARTEEL_VERSION_API_BASE || "https://trtel.orivex.eu"
).replace(/\/+$/, "");
const GITHUB_REPO =
  process.env.GITHUB_REPOSITORY || "Hwai-technology/trtel-app";
const FETCH_TIMEOUT_MS = 5000;

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)$/;

function parseSemver(value) {
  if (typeof value !== "string") return null;
  const match = value.trim().match(SEMVER_RE);
  if (!match) return null;
  return {
    major: Number.parseInt(match[1], 10),
    minor: Number.parseInt(match[2], 10),
    patch: Number.parseInt(match[3], 10),
    raw: `${Number.parseInt(match[1], 10)}.${Number.parseInt(match[2], 10)}.${Number.parseInt(match[3], 10)}`,
  };
}

function compareSemver(a, b) {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  return a.patch - b.patch;
}

function parsePositiveInt(value) {
  const num = Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(num) && num > 0 ? num : null;
}

async function fetchJsonWithTimeout(url, headers = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: "GET",
      headers: {
        Accept: "application/json",
        "Cache-Control": "no-cache",
        "User-Agent": "tarteel-version-sync/1.0",
        ...headers,
      },
      redirect: "follow",
      signal: controller.signal,
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchRemoteSources() {
  const ghHeaders = {};
  const ghToken = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  if (ghToken) {
    ghHeaders.Authorization = `Bearer ${ghToken}`;
  }

  const [siteRelease, siteHealth, ghRelease] = await Promise.all([
    fetchJsonWithTimeout(`${SITE_BASE}/downloads/release.json`),
    fetchJsonWithTimeout(`${SITE_BASE}/api/health`),
    fetchJsonWithTimeout(
      `https://github.com/${GITHUB_REPO}/releases/download/latest/release.json`,
      ghHeaders,
    ),
  ]);

  const candidates = [];

  if (siteRelease && typeof siteRelease === "object") {
    const v =
      parseSemver(siteRelease.version) ||
      parseSemver(siteRelease.latestVersion) ||
      parseSemver(siteRelease.minVersion);
    const vc = parsePositiveInt(siteRelease.versionCode);
    if (v) candidates.push({ source: "site:release.json", version: v, versionCode: vc });
  }

  if (siteHealth?.appVersion && typeof siteHealth.appVersion === "object") {
    const av = siteHealth.appVersion;
    const latest = parseSemver(av.latestVersion);
    const min = parseSemver(av.minVersion);
    const best =
      latest && min
        ? compareSemver(latest, min) >= 0
          ? latest
          : min
        : (latest ?? min);
    if (best) candidates.push({ source: "site:api/health", version: best, versionCode: null });
  }

  if (ghRelease && typeof ghRelease === "object") {
    const v = parseSemver(ghRelease.version);
    const vc = parsePositiveInt(ghRelease.versionCode);
    if (v) candidates.push({ source: "github:latest", version: v, versionCode: vc });
  }

  return candidates;
}

async function main() {
  const appJsonPath = path.resolve(process.cwd(), "app.json");
  const raw = fs.readFileSync(appJsonPath, "utf8");
  const config = JSON.parse(raw);

  if (!config.expo || typeof config.expo !== "object") {
    throw new Error("[version-sync] Invalid app.json: missing expo object");
  }

  const localVersion = parseSemver(config.expo.version);
  if (!localVersion) {
    throw new Error(
      `[version-sync] Invalid expo.version in app.json: "${config.expo.version}" (expected major.minor.patch)`,
    );
  }
  const localVersionCode =
    parsePositiveInt(config.expo.android?.versionCode) ?? localVersion.patch;

  const remoteCandidates = await fetchRemoteSources();
  if (remoteCandidates.length === 0) {
    console.warn(
      `[version-sync] Remote version feeds unreachable (${SITE_BASE}) — proceeding with local app.json (${localVersion.raw}).`,
    );
  }

  let highestVersion = localVersion;
  let highestSource = "local:app.json";
  let highestVersionCode = localVersionCode;

  for (const item of remoteCandidates) {
    if (compareSemver(item.version, highestVersion) > 0) {
      highestVersion = item.version;
      highestSource = item.source;
    }
    if (item.versionCode && item.versionCode > highestVersionCode) {
      highestVersionCode = item.versionCode;
    }
  }

  // Also ensure versionCode is at least the highest patch number
  highestVersionCode = Math.max(highestVersionCode, highestVersion.patch);

  const runNumber =
    mode === "ci" ? parsePositiveInt(process.env.GITHUB_RUN_NUMBER) : null;

  let nextPatch;
  let nextVersionCode;

  if (syncOnly) {
    nextPatch = highestVersion.patch;
    nextVersionCode = highestVersionCode;
  } else if (mode === "ci" && runNumber) {
    nextPatch = Math.max(highestVersion.patch + 1, runNumber);
    nextVersionCode = Math.max(highestVersionCode + 1, nextPatch, runNumber);
  } else {
    nextPatch = highestVersion.patch + 1;
    nextVersionCode = Math.max(highestVersionCode + 1, nextPatch);
  }

  const nextVersion = `${highestVersion.major}.${highestVersion.minor}.${nextPatch}`;

  const summary = {
    mode,
    syncOnly,
    dryRun,
    localBefore: `${localVersion.raw} (code ${localVersionCode})`,
    highestDetected: `${highestVersion.raw} from ${highestSource} (max code ${highestVersionCode})`,
    ...(runNumber ? { githubRunNumber: runNumber } : {}),
    nextVersion,
    nextVersionCode,
  };

  if (dryRun) {
    console.log("[version-sync] DRY RUN:", JSON.stringify(summary, null, 2));
    return;
  }

  config.expo.version = nextVersion;
  config.expo.android = {
    ...(config.expo.android || {}),
    versionCode: nextVersionCode,
  };
  config.expo.extra = {
    ...(config.expo.extra || {}),
    releasePolicy: {
      ...(config.expo.extra?.releasePolicy || {}),
      minVersion: nextVersion,
      forceUpdate: true,
    },
  };

  fs.writeFileSync(appJsonPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  console.log(
    `[version-sync] (${mode}${syncOnly ? ":sync-only" : ""}) ${localVersion.raw} -> ${nextVersion} (versionCode=${nextVersionCode}, highest=${highestVersion.raw} from ${highestSource})`,
  );
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
