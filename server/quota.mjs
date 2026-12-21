// Ant Colony v1.5.1 Silent 3-Engine Quota Collector (Singleflight + 5m TTL + SQLite quota_cache)
// STRICT POLICY: NEVER reads auth.json, .credentials.yaml, or any raw credentials/tokens.
// 1. Antigravity: Official local LS RPC GetCascadeModelConfigData (x-codeium-csrf-token from host env)
// 2. Codex CLI: Background auto-refresh reads read-only state_5.sqlite rollout JSONL (0 processes, 0 popups);
//               Manual force refresh or missing/stale (>30m) rollout spawns native codex.exe app-server silently
// 3. DSH (DeepSeek Flash): Honest metered usage stats (status + real tokens/calls, NEVER fake %)
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { computeQuotaAwareRouting, resolveCodexHome } from "./routing.mjs";
import { detectCliStatus, resolveCodexBin, resolveDshBin, resolveNativeCodexExe } from "./runners.mjs";

// Suppress ExperimentalWarning on Node 22 before loading node:sqlite
const origEmitWarning = process.emitWarning.bind(process);
process.emitWarning = (warning, ...args) => {
  const msg = typeof warning === "string" ? warning : warning?.message || "";
  if (/SQLite is an experimental feature/i.test(msg)) return;
  return origEmitWarning(warning, ...args);
};

const { DatabaseSync } = await import("node:sqlite");

export const QUOTA_TTL_MS = 300_000;
export const QUOTA_FAILURE_TTL_MS = 15_000;
const ROLLOUT_FRESH_MS = 30 * 60_000;
const DSH_QUOTA_ERROR_TTL_MS = 15 * 60_000;
const ROLLOUT_TAIL_BYTES = 256 * 1024;
const DB_REVISION_CHECK_INTERVAL_MS = 3_000;
const LOW_QUOTA_RESET_PENALTY_PCT = 25;

function createEmptyMemoryBucket() {
  return {
    antigravity: null,
    codex: null,
    dbAllCache: null,
    dbQuotaWriteRev: -1,
    dbStoreRev: "",
    dbCheckedAt: 0,
    updatedAt: 0,
    lastFailureAt: 0
  };
}

const _memoryCacheByPath = new Map();
let _weakStoreCache = new WeakMap();
let _defaultMemoryBucket = createEmptyMemoryBucket();
const _inFlightByKey = new Map();
const _rolloutFileCache = new Map();

function resolveStoreBucketKey(store) {
  const rawPath = typeof store?.dbPath === "string" ? store.dbPath.trim() : "";
  return rawPath ? path.resolve(rawPath) : "";
}

function getStoreScopedMemoryCache(store) {
  const key = resolveStoreBucketKey(store);
  if (key) {
    let bucket = _memoryCacheByPath.get(key);
    if (!bucket) {
      if (_memoryCacheByPath.size >= 16) {
        const oldest = _memoryCacheByPath.keys().next().value;
        if (oldest !== undefined) _memoryCacheByPath.delete(oldest);
      }
      bucket = createEmptyMemoryBucket();
      _memoryCacheByPath.set(key, bucket);
    }
    return bucket;
  }
  if (store && typeof store === "object") {
    let bucket = _weakStoreCache.get(store);
    if (!bucket) {
      bucket = createEmptyMemoryBucket();
      _weakStoreCache.set(store, bucket);
    }
    return bucket;
  }
  return _defaultMemoryBucket;
}

function isTimestampExpired(iso, now = Date.now()) {
  if (!iso || typeof iso !== "string") return false;
  const ts = Date.parse(iso);
  return Number.isFinite(ts) && ts <= now;
}

function isLowOrExhaustedPct(val, status = "") {
  if (status === "quota_exceeded") return true;
  if (val === null || val === undefined || !Number.isFinite(Number(val))) return false;
  return Number(val) < LOW_QUOTA_RESET_PENALTY_PCT;
}

function neutralizeAgPoolIfExpired(pool, now = Date.now()) {
  if (!pool || typeof pool !== "object") return { pool, expired: false };
  let primaryPct = pool.primaryRemainingPct ?? null;
  let weeklyPct = pool.weeklyRemainingPct ?? null;
  let remPct = pool.remainingPct ?? null;
  let expired = false;

  const primaryIso = pool.primaryResetAt || (pool.windowType !== "7d" ? pool.resetAt : null);
  if (
    (isLowOrExhaustedPct(primaryPct, pool.status) || (pool.windowType !== "7d" && isLowOrExhaustedPct(remPct, pool.status))) &&
    isTimestampExpired(primaryIso, now)
  ) {
    primaryPct = null;
    if (pool.windowType !== "7d") remPct = null;
    expired = true;
  }

  const weeklyIso = pool.weeklyResetAt || (pool.windowType === "7d" ? pool.resetAt : null);
  if (
    (isLowOrExhaustedPct(weeklyPct) || (pool.windowType === "7d" && isLowOrExhaustedPct(remPct, pool.status))) &&
    isTimestampExpired(weeklyIso, now)
  ) {
    weeklyPct = null;
    if (pool.windowType === "7d") remPct = null;
    expired = true;
  }

  if (!expired && isLowOrExhaustedPct(pool.effectiveRemainingPct, pool.status) && isTimestampExpired(pool.resetAt, now)) {
    primaryPct = null;
    remPct = null;
    expired = true;
  }

  if (!expired) return { pool, expired: false };

  const effectiveRemainingPct =
    primaryPct !== null && weeklyPct !== null
      ? Math.min(Number(primaryPct), Number(weeklyPct))
      : primaryPct !== null
        ? Number(primaryPct)
        : weeklyPct !== null
          ? Number(weeklyPct)
          : remPct !== null
            ? Number(remPct)
            : null;
  const windowType = primaryPct !== null ? "5h" : weeklyPct !== null ? "7d" : "unknown";
  const nextResetAt = primaryPct !== null ? pool.primaryResetAt : weeklyPct !== null ? pool.weeklyResetAt : null;

  return {
    expired: true,
    pool: {
      ...pool,
      remainingPct: effectiveRemainingPct,
      primaryRemainingPct: primaryPct,
      effectiveRemainingPct,
      weeklyRemainingPct: weeklyPct,
      weeklyKnown: weeklyPct !== null,
      windowType,
      resetAt: nextResetAt || null,
      windowResetExpired: true,
      status:
        effectiveRemainingPct === null
          ? "unavailable"
          : effectiveRemainingPct === 0
            ? "quota_exceeded"
            : "ok"
    }
  };
}

export function hasExpiredLowQuotaWindow(provider, data, now = Date.now()) {
  if (!data || typeof data !== "object") return false;
  if (provider === "antigravity") {
    return (
      neutralizeAgPoolIfExpired(data.gemini, now).expired ||
      neutralizeAgPoolIfExpired(data.claude, now).expired
    );
  }
  if (provider === "codex") {
    const pLow = isLowOrExhaustedPct(data.primaryRemainingPct, data.status) || data.ordinaryUsageAllowed === false;
    if (pLow && isTimestampExpired(data.primaryResetAt || data.resetAt, now)) return true;
    const sLow = isLowOrExhaustedPct(data.secondaryRemainingPct);
    if (sLow && isTimestampExpired(data.secondaryResetAt, now)) return true;
    if (isLowOrExhaustedPct(data.effectiveRemainingPct, data.status) && isTimestampExpired(data.primaryResetAt || data.resetAt, now)) {
      return true;
    }
  }
  return false;
}

function neutralizeExpiredQuotaSnapshot(provider, snapshot, now = Date.now()) {
  if (!snapshot || typeof snapshot !== "object") return snapshot;
  if (provider === "antigravity") {
    const gemRes = neutralizeAgPoolIfExpired(snapshot.gemini, now);
    const claRes = neutralizeAgPoolIfExpired(snapshot.claude, now);
    if (!gemRes.expired && !claRes.expired) return snapshot;
    const available =
      gemRes.pool?.effectiveRemainingPct !== null || claRes.pool?.effectiveRemainingPct !== null;
    return {
      ...snapshot,
      available,
      stale: true,
      windowResetExpired: true,
      gemini: gemRes.pool,
      claude: claRes.pool
    };
  }
  if (provider === "codex") {
    let primaryPct = snapshot.primaryRemainingPct ?? null;
    let secondaryPct = snapshot.secondaryRemainingPct ?? null;
    let ordinaryAllowed = snapshot.ordinaryUsageAllowed;
    let expired = false;

    if (
      (isLowOrExhaustedPct(primaryPct, snapshot.status) || ordinaryAllowed === false || isLowOrExhaustedPct(snapshot.effectiveRemainingPct, snapshot.status)) &&
      isTimestampExpired(snapshot.primaryResetAt || snapshot.resetAt, now)
    ) {
      primaryPct = null;
      if (ordinaryAllowed === false) ordinaryAllowed = true;
      expired = true;
    }
    if (isLowOrExhaustedPct(secondaryPct) && isTimestampExpired(snapshot.secondaryResetAt, now)) {
      secondaryPct = null;
      if (ordinaryAllowed === false) ordinaryAllowed = true;
      expired = true;
    }
    if (!expired) return snapshot;

    const effectiveRemainingPct =
      ordinaryAllowed === false
        ? 0
        : primaryPct !== null && secondaryPct !== null
          ? Math.min(Number(primaryPct), Number(secondaryPct))
          : primaryPct !== null
            ? Number(primaryPct)
            : secondaryPct !== null
              ? Number(secondaryPct)
              : null;
    return {
      ...snapshot,
      available: effectiveRemainingPct !== null,
      stale: true,
      windowResetExpired: true,
      ordinaryUsageAllowed: ordinaryAllowed,
      primaryRemainingPct: primaryPct,
      secondaryRemainingPct: secondaryPct,
      effectiveRemainingPct,
      status:
        effectiveRemainingPct === null
          ? "unavailable"
          : effectiveRemainingPct === 0
            ? "quota_exceeded"
            : "ok"
    };
  }
  return snapshot;
}

function hasValidAntigravityPct(data) {
  if (!data || typeof data !== "object") return false;
  const gem = data.gemini?.effectiveRemainingPct;
  const cla = data.claude?.effectiveRemainingPct;
  return (
    (gem !== null && gem !== undefined && Number.isFinite(Number(gem))) ||
    (cla !== null && cla !== undefined && Number.isFinite(Number(cla)))
  );
}

function hasValidCodexPct(data) {
  if (!data || typeof data !== "object") return false;
  const eff = data.effectiveRemainingPct;
  const primary = data.primaryRemainingPct;
  const secondary = data.secondaryRemainingPct;
  return (
    (eff !== null && eff !== undefined && Number.isFinite(Number(eff))) ||
    (primary !== null && primary !== undefined && Number.isFinite(Number(primary))) ||
    (secondary !== null && secondary !== undefined && Number.isFinite(Number(secondary)))
  );
}

function toIsoTimestamp(raw) {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      return Number.isFinite(n) ? new Date(n < 1e12 ? n * 1000 : n).toISOString() : null;
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : trimmed;
  }
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return null;
  return new Date(num < 1e12 ? num * 1000 : num).toISOString();
}

function clampPct(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(100, Math.round(n)));
}

function killProcSafe(child, { needsTreeKill = false } = {}) {
  if (!child) return;
  if (!needsTreeKill) {
    try {
      if (child.exitCode === null && !child.killed) {
        child.kill();
      }
      return;
    } catch {}
  }
  const pid = Number(child.pid || 0);
  if (process.platform === "win32" && Number.isInteger(pid) && pid > 0) {
    try {
      const killer = execFile(
        "taskkill",
        ["/pid", String(pid), "/T", "/F"],
        { windowsHide: true, timeout: 3000 },
        (err) => {
          if (err) {
            try {
              child.kill("SIGTERM");
            } catch {}
          }
        }
      );
      killer.unref?.();
      return;
    } catch {}
  }
  try {
    child.kill("SIGTERM");
  } catch {}
}

function inferAntigravityWindowType(resetIso, now = Date.now()) {
  if (!resetIso) return "unknown";
  const ts = Date.parse(resetIso);
  if (!Number.isFinite(ts)) return "unknown";
  const horizonHours = (ts - now) / 3_600_000;
  if (horizonHours > 24) return "7d";
  return "5h";
}

function emptyAntigravityQuota(source = "unavailable") {
  return {
    available: false,
    source,
    stale: source !== "live",
    updatedAt: null,
    gemini: {
      mode: "percent",
      remainingPct: null,
      primaryRemainingPct: null,
      primaryResetAt: null,
      effectiveRemainingPct: null,
      weeklyRemainingPct: null,
      weeklyResetAt: null,
      weeklyKnown: false,
      windowType: "unknown",
      resetAt: null,
      models: [],
      status: "unavailable"
    },
    claude: {
      mode: "percent",
      remainingPct: null,
      primaryRemainingPct: null,
      primaryResetAt: null,
      effectiveRemainingPct: null,
      weeklyRemainingPct: null,
      weeklyResetAt: null,
      weeklyKnown: false,
      windowType: "unknown",
      resetAt: null,
      models: [],
      status: "unavailable"
    }
  };
}

function emptyCodexQuota(source = "unavailable") {
  return {
    mode: "percent",
    available: false,
    source,
    stale: source !== "live",
    planType: null,
    ordinaryUsageAllowed: null,
    primaryRemainingPct: null,
    secondaryRemainingPct: null,
    effectiveRemainingPct: null,
    primaryResetAt: null,
    secondaryResetAt: null,
    resetCredits: null,
    asOf: null,
    updatedAt: null,
    status: "unavailable"
  };
}

export async function fetchAntigravityQuota({ timeoutMs = 4000, env = process.env } = {}) {
  const lsAddr = typeof env?.ANTIGRAVITY_LS_ADDRESS === "string" ? env.ANTIGRAVITY_LS_ADDRESS.trim() : "";
  const csrfToken = typeof env?.ANTIGRAVITY_CSRF_TOKEN === "string" ? env.ANTIGRAVITY_CSRF_TOKEN.trim() : "";
  if (!lsAddr || !csrfToken) {
    return null;
  }

  const baseUrl = /^https?:\/\//i.test(lsAddr) ? lsAddr.replace(/\/+$/, "") : `http://${lsAddr}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1000, Number(timeoutMs) || 4000));
  timer.unref?.();

  const postLs = async (methodName) => {
    try {
      const resp = await fetch(`${baseUrl}/exa.language_server_pb.LanguageServerService/${methodName}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-codeium-csrf-token": csrfToken
        },
        body: "{}",
        signal: controller.signal
      });
      if (!resp.ok) return null;
      return await resp.json();
    } catch {
      return null;
    }
  };

  try {
    // Query both GetUserStatus and GetCascadeModelConfigData so per-model quotas & weekly pools aren't missed
    const [cascadeData, userStatusData] = await Promise.all([
      postLs("GetCascadeModelConfigData"),
      postLs("GetUserStatus")
    ]);
    if (!cascadeData && !userStatusData) return null;

    const rawConfigs = [
      ...(Array.isArray(userStatusData?.userStatus?.cascadeModelConfigData?.clientModelConfigs)
        ? userStatusData.userStatus.cascadeModelConfigData.clientModelConfigs
        : []),
      ...(Array.isArray(cascadeData?.clientModelConfigs) ? cascadeData.clientModelConfigs : [])
    ];
    const seenConfigKeys = new Set();
    const configs = [];
    for (const cfg of rawConfigs) {
      if (!cfg || typeof cfg !== "object") continue;
      const modelKey = String(cfg?.modelOrAlias?.model || cfg?.model || cfg?.label || "").trim().toLowerCase();
      if (modelKey && seenConfigKeys.has(modelKey)) continue;
      if (modelKey) seenConfigKeys.add(modelKey);
      configs.push(cfg);
    }

    const now = Date.now();
    const createBucket = () => ({
      shortMinFrac: null,
      shortResetAt: null,
      weeklyMinFrac: null,
      weeklyResetAt: null,
      models: []
    });
    const geminiBucket = createBucket();
    const claudeBucket = createBucket();

    const toFraction = (rawVal, fallbackReset) => {
      if (typeof rawVal === "number" && Number.isFinite(rawVal)) return rawVal;
      if (typeof rawVal === "string" && rawVal.trim() !== "" && Number.isFinite(Number(rawVal))) {
        return Number(rawVal);
      }
      if (fallbackReset) return 0;
      return null;
    };

    const extractWeeklyInfo = (qi) => {
      const weeklyObj =
        qi?.weeklyQuotaInfo ||
        qi?.weekly_quota_info ||
        qi?.secondaryQuotaInfo ||
        qi?.secondary_quota_info ||
        qi?.weekly ||
        qi?.secondary ||
        null;
      let rawFrac =
        qi?.weeklyRemainingFraction ??
        qi?.weekly_remaining_fraction ??
        qi?.secondaryRemainingFraction ??
        qi?.secondary_remaining_fraction ??
        weeklyObj?.remainingFraction ??
        weeklyObj?.remaining_fraction;
      let rawReset =
        qi?.weeklyResetTime ??
        qi?.weekly_reset_time ??
        qi?.secondaryResetTime ??
        qi?.secondary_reset_time ??
        weeklyObj?.resetTime ??
        weeklyObj?.reset_time ??
        weeklyObj?.resetsAt ??
        weeklyObj?.resets_at;

      if (rawFrac === undefined && rawReset === undefined) {
        const winList = Array.isArray(qi?.windows) ? qi.windows : Array.isArray(qi?.quotas) ? qi.quotas : [];
        const weeklyEntry = winList.find((w) => {
          if (!w || typeof w !== "object") return false;
          const secs = Number(w.windowSeconds ?? w.window_seconds ?? w.durationSeconds ?? w.duration_seconds ?? 0);
          const kind = String(w.type || w.name || w.window || "").toLowerCase();
          return secs > 86400 || /week|7d|secondary/.test(kind);
        });
        if (weeklyEntry) {
          rawFrac = weeklyEntry.remainingFraction ?? weeklyEntry.remaining_fraction;
          rawReset = weeklyEntry.resetTime ?? weeklyEntry.reset_time ?? weeklyEntry.resetsAt ?? weeklyEntry.resets_at;
        }
      }

      const resetIso = toIsoTimestamp(rawReset);
      return { frac: toFraction(rawFrac, resetIso), resetIso };
    };

    const recordIntoBucket = (bucket, { labelText, modelId, frac, resetIso, weekly }) => {
      const winType = inferAntigravityWindowType(resetIso, now);
      if (frac !== null) {
        if (winType === "7d") {
          if (bucket.weeklyMinFrac === null || frac < bucket.weeklyMinFrac) {
            bucket.weeklyMinFrac = frac;
            if (resetIso) bucket.weeklyResetAt = resetIso;
          } else if (!bucket.weeklyResetAt && resetIso) {
            bucket.weeklyResetAt = resetIso;
          }
        } else {
          if (bucket.shortMinFrac === null || frac < bucket.shortMinFrac) {
            bucket.shortMinFrac = frac;
            if (resetIso) bucket.shortResetAt = resetIso;
          } else if (!bucket.shortResetAt && resetIso) {
            bucket.shortResetAt = resetIso;
          }
        }
        if (bucket.models.length < 16) {
          bucket.models.push({
            label: labelText,
            modelId,
            pct: clampPct(frac * 100),
            weeklyPct: weekly.frac !== null ? clampPct(weekly.frac * 100) : null,
            resetAt: resetIso,
            windowType: winType
          });
        }
      }
      if (weekly.frac !== null) {
        if (bucket.weeklyMinFrac === null || weekly.frac < bucket.weeklyMinFrac) {
          bucket.weeklyMinFrac = weekly.frac;
          if (weekly.resetIso) bucket.weeklyResetAt = weekly.resetIso;
        } else if (!bucket.weeklyResetAt && weekly.resetIso) {
          bucket.weeklyResetAt = weekly.resetIso;
        }
      }
    };

    for (const cfg of configs) {
      const qi = cfg?.quotaInfo || cfg?.quota_info;
      if (!qi || typeof qi !== "object") continue;

      const rawReset = qi.resetTime ?? qi.reset_time;
      const resetIso = toIsoTimestamp(rawReset);
      const frac = toFraction(qi.remainingFraction ?? qi.remaining_fraction, resetIso);
      const weekly = extractWeeklyInfo(qi);
      if (frac === null && weekly.frac === null) continue;

      const rawLabel = String(cfg?.label || cfg?.modelOrAlias?.model || cfg?.model || "").trim();
      const modelId = String(cfg?.modelOrAlias?.model || cfg?.model || "").toLowerCase();
      const label = rawLabel.toLowerCase();
      const haystack = `${label} ${modelId}`;

      // Exclude non-Claude models such as gpt-oss from Claude pool to keep Claude accuracy clean
      if (/gemini|carbon|neon|hydrogen|orchestrator/.test(haystack)) {
        recordIntoBucket(geminiBucket, { labelText: rawLabel || "Gemini", modelId, frac, resetIso, weekly });
      } else if (/claude|opus|sonnet|haiku|anthropic/.test(haystack)) {
        recordIntoBucket(claudeBucket, { labelText: rawLabel || "Claude", modelId, frac, resetIso, weekly });
      }
    }

    const buildAgPool = (bucket) => {
      const primaryRemainingPct = bucket.shortMinFrac !== null ? clampPct(bucket.shortMinFrac * 100) : null;
      const weeklyRemainingPct = bucket.weeklyMinFrac !== null ? clampPct(bucket.weeklyMinFrac * 100) : null;
      const effectiveRemainingPct =
        primaryRemainingPct !== null && weeklyRemainingPct !== null
          ? Math.min(primaryRemainingPct, weeklyRemainingPct)
          : primaryRemainingPct ?? weeklyRemainingPct;
      const windowType =
        primaryRemainingPct !== null
          ? "5h"
          : weeklyRemainingPct !== null
            ? "7d"
            : "unknown";
      const resetAt =
        effectiveRemainingPct !== null &&
        weeklyRemainingPct !== null &&
        (primaryRemainingPct === null || weeklyRemainingPct < primaryRemainingPct)
          ? bucket.weeklyResetAt || bucket.shortResetAt
          : bucket.shortResetAt || bucket.weeklyResetAt;
      return {
        mode: "percent",
        remainingPct: effectiveRemainingPct,
        primaryRemainingPct,
        primaryResetAt: bucket.shortResetAt,
        effectiveRemainingPct,
        weeklyRemainingPct,
        weeklyResetAt: bucket.weeklyResetAt,
        weeklyKnown: weeklyRemainingPct !== null,
        windowType,
        resetAt,
        models: bucket.models,
        status:
          effectiveRemainingPct === null
            ? "unavailable"
            : effectiveRemainingPct === 0
              ? "quota_exceeded"
              : "ok"
      };
    };

    const geminiPool = buildAgPool(geminiBucket);
    const claudePool = buildAgPool(claudeBucket);

    return {
      available: geminiPool.effectiveRemainingPct !== null || claudePool.effectiveRemainingPct !== null,
      source: "live",
      stale: false,
      updatedAt: now,
      gemini: geminiPool,
      claude: claudePool
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function normalizeCodexRateLimits(
  raw,
  { source = "live", stale = false, staleFallback = false, asOf = null, updatedAt = null } = {}
) {
  const ordinaryUsageAllowed =
    raw?.ordinaryUsageAllowed !== undefined ? Boolean(raw.ordinaryUsageAllowed) : true;
  const rl = raw?.rateLimits || raw?.rate_limits || raw || {};
  const primary = rl?.primary || null;
  const secondary = rl?.secondary || null;

  const primaryUsed = primary?.usedPercent ?? primary?.used_percent;
  const secondaryUsed = secondary?.usedPercent ?? secondary?.used_percent;

  const primaryRemainingPct =
    primaryUsed !== undefined && primaryUsed !== null && Number.isFinite(Number(primaryUsed))
      ? clampPct(100 - Number(primaryUsed))
      : null;
  const secondaryRemainingPct =
    secondaryUsed !== undefined && secondaryUsed !== null && Number.isFinite(Number(secondaryUsed))
      ? clampPct(100 - Number(secondaryUsed))
      : null;

  let effectiveRemainingPct = null;
  if (ordinaryUsageAllowed === false) {
    effectiveRemainingPct = 0;
  } else if (primaryRemainingPct !== null && secondaryRemainingPct !== null) {
    effectiveRemainingPct = Math.min(primaryRemainingPct, secondaryRemainingPct);
  } else if (primaryRemainingPct !== null) {
    effectiveRemainingPct = primaryRemainingPct;
  } else if (secondaryRemainingPct !== null) {
    effectiveRemainingPct = secondaryRemainingPct;
  }

  const resetCreditsRaw = raw?.rateLimitResetCredits?.availableCount;
  const resetCredits =
    resetCreditsRaw !== undefined && resetCreditsRaw !== null && Number.isFinite(Number(resetCreditsRaw))
      ? Number(resetCreditsRaw)
      : null;

  const now = Date.now();
  const resolvedUpdatedAt =
    updatedAt !== null && updatedAt !== undefined && Number.isFinite(Number(updatedAt))
      ? Math.trunc(Number(updatedAt))
      : now;
  const resolvedAsOf = asOf || (source === "live" ? new Date(now).toISOString() : null);
  return {
    mode: "percent",
    available: effectiveRemainingPct !== null,
    source,
    stale,
    ...(staleFallback ? { staleFallback: true } : {}),
    planType: rl?.planType || rl?.plan_type || null,
    ordinaryUsageAllowed,
    primaryRemainingPct,
    secondaryRemainingPct,
    effectiveRemainingPct,
    primaryResetAt: toIsoTimestamp(primary?.resetsAt ?? primary?.resets_at),
    secondaryResetAt: toIsoTimestamp(secondary?.resetsAt ?? secondary?.resets_at),
    resetCredits,
    asOf: resolvedAsOf,
    updatedAt: resolvedUpdatedAt,
    status:
      effectiveRemainingPct === null
        ? "unavailable"
        : effectiveRemainingPct === 0
          ? "quota_exceeded"
          : "ok"
  };
}

function readTailText(filePath, maxBytes = ROLLOUT_TAIL_BYTES, knownSize = null) {
  let fd = null;
  try {
    const size = knownSize !== null ? knownSize : fs.statSync(filePath).size;
    if (size <= 0) return "";
    const readBytes = Math.min(size, maxBytes);
    const offset = Math.max(0, size - readBytes);
    const buf = Buffer.alloc(readBytes);
    fd = fs.openSync(filePath, "r");
    fs.readSync(fd, buf, 0, readBytes, offset);
    return buf.toString("utf8");
  } catch {
    return "";
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

export function readCodexRolloutFallback(codexHome = resolveCodexHome()) {
  const stateDbPath = path.join(codexHome, "state_5.sqlite");
  if (!fs.existsSync(stateDbPath)) return null;

  let db = null;
  let rows = [];
  try {
    db = new DatabaseSync(stateDbPath, { readOnly: true });
    rows = db
      .prepare(
        "SELECT rollout_path, updated_at FROM threads WHERE rollout_path IS NOT NULL AND rollout_path != '' ORDER BY updated_at DESC LIMIT 8"
      )
      .all();
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {}
  }

  for (const row of rows) {
    const rolloutPath = String(row?.rollout_path || "").trim();
    if (!rolloutPath) continue;
    let stat;
    try {
      stat = fs.statSync(rolloutPath);
    } catch {
      continue;
    }
    if (!stat.isFile() || stat.size <= 0) continue;

    let cachedEntry = _rolloutFileCache.get(rolloutPath);
    if (!cachedEntry || cachedEntry.mtimeMs !== stat.mtimeMs || cachedEntry.size !== stat.size) {
      const tail = readTailText(rolloutPath, ROLLOUT_TAIL_BYTES, stat.size);
      let foundEvent = null;
      if (tail) {
        const lines = tail.split(/\r?\n/);
        for (let i = lines.length - 1; i >= 0; i--) {
          const trimmed = lines[i].trim();
          if (!trimmed || !trimmed.startsWith("{")) continue;
          try {
            const obj = JSON.parse(trimmed);
            const payload = obj?.payload;
            if (payload && payload.type === "token_count" && payload.rate_limits) {
              const eventIso = toIsoTimestamp(obj.timestamp ?? payload.timestamp ?? obj.created_at);
              foundEvent = {
                rateLimits: payload.rate_limits,
                eventIso
              };
              break;
            }
          } catch {
            // ignore partial/malformed lines
          }
        }
      }
      if (_rolloutFileCache.size >= 32) {
        const oldestKey = _rolloutFileCache.keys().next().value;
        if (oldestKey !== undefined) _rolloutFileCache.delete(oldestKey);
      }
      cachedEntry = { mtimeMs: stat.mtimeMs, size: stat.size, event: foundEvent };
      _rolloutFileCache.set(rolloutPath, cachedEntry);
    }

    if (!cachedEntry.event) continue;
    const { rateLimits, eventIso } = cachedEntry.event;
    const hasEventTs = Boolean(eventIso && Number.isFinite(Date.parse(eventIso)));
    const asOf = hasEventTs ? eventIso : toIsoTimestamp(row?.updated_at) || null;
    const parsedTs = asOf ? Date.parse(asOf) : NaN;
    const eventUpdatedAt = Number.isFinite(parsedTs) ? parsedTs : 0;
    const normalized = normalizeCodexRateLimits(
      { rate_limits: rateLimits },
      {
        source: "rollout_cache",
        stale: true,
        staleFallback: !hasEventTs,
        asOf,
        updatedAt: eventUpdatedAt
      }
    );
    if (normalized.available) return normalized;
  }
  return null;
}

export function fetchCodexQuotaLive({
  timeoutMs = 5000,
  codexBin = resolveNativeCodexExe() || resolveCodexBin(),
  codexHome = resolveCodexHome()
} = {}) {
  return new Promise((resolve) => {
    if (!codexBin) {
      resolve(null);
      return;
    }

    const isJsEntry = /\.(m?js|cjs)$/i.test(codexBin);
    const isWinCmd = !isJsEntry && process.platform === "win32" && /\.(cmd|bat)$/i.test(codexBin);
    if ((isJsEntry || isWinCmd || path.isAbsolute(codexBin)) && !fs.existsSync(codexBin)) {
      resolve(null);
      return;
    }

    const spawnCmd = isJsEntry ? process.execPath : isWinCmd ? "cmd.exe" : codexBin;
    const spawnArgs = isJsEntry
      ? [codexBin, "app-server"]
      : isWinCmd
        ? ["/d", "/s", "/c", codexBin, "app-server"]
        : ["app-server"];

    let child;
    try {
      child = spawn(spawnCmd, spawnArgs, {
        env: {
          ...process.env,
          CODEX_HOME: codexHome,
          FORCE_COLOR: "0",
          NO_COLOR: "1"
        },
        windowsHide: true,
        stdio: ["pipe", "pipe", "ignore"]
      });
    } catch {
      resolve(null);
      return;
    }

    let settled = false;
    let rl = null;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        rl?.close();
      } catch {}
      try {
        child.stdin?.end();
      } catch {}
      killProcSafe(child, { needsTreeKill: isJsEntry || isWinCmd });
      resolve(val);
    };

    const timer = setTimeout(() => finish(null), Math.max(1000, Number(timeoutMs) || 5000));
    timer.unref?.();

    const sendRpc = (obj) => {
      try {
        child.stdin.write(JSON.stringify(obj) + "\n", "utf8");
      } catch {
        finish(null);
      }
    };

    rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith("{")) return;
      try {
        const msg = JSON.parse(trimmed);
        if (msg.id === 1) {
          if (msg.error) {
            finish(null);
            return;
          }
          sendRpc({ jsonrpc: "2.0", method: "initialized", params: {} });
          sendRpc({ jsonrpc: "2.0", id: 2, method: "account/rateLimits/read", params: {} });
        } else if (msg.id === 2) {
          if (msg.error || !msg.result) {
            finish(null);
            return;
          }
          finish(normalizeCodexRateLimits(msg.result, { source: "live", stale: false }));
        }
      } catch {
        // ignore non-JSON output lines
      }
    });

    child.on("error", () => finish(null));
    child.on("close", () => finish(null));

    sendRpc({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        clientInfo: {
          name: "ant-colony",
          version: "1.5.1"
        }
      }
    });
  });
}

function isRolloutSnapshotFresh(snapshot, maxAgeMs = ROLLOUT_FRESH_MS) {
  if (!snapshot || !snapshot.available || snapshot.staleFallback) return false;
  const ts = snapshot.asOf ? Date.parse(snapshot.asOf) : NaN;
  if (!Number.isFinite(ts) || Date.now() - ts > maxAgeMs) return false;
  if (hasExpiredLowQuotaWindow("codex", snapshot)) return false;
  return true;
}

export async function fetchCodexQuota({
  force = false,
  timeoutMs = 5000,
  codexBin = resolveNativeCodexExe() || resolveCodexBin(),
  codexHome = resolveCodexHome(),
  skipLive = process.env.ANT_COLONY_SKIP_LIVE_QUOTA === "1"
} = {}) {
  // Background auto-refresh (force === false): zero-process local rollout read first (0 child procs, 0 popups!)
  if (!force) {
    const rollout = readCodexRolloutFallback(codexHome);
    if (rollout && rollout.available) {
      if (isRolloutSnapshotFresh(rollout)) {
        return { ...rollout, stale: false };
      }
      if (skipLive) return { ...rollout, stale: true, staleFallback: true };
      const live = await fetchCodexQuotaLive({ timeoutMs, codexBin, codexHome });
      if (live && live.available) return live;
      return { ...rollout, stale: true, staleFallback: true };
    }
    if (!skipLive) {
      const live = await fetchCodexQuotaLive({ timeoutMs, codexBin, codexHome });
      if (live && live.available) return live;
    }
    return null;
  }

  // Manual/forced refresh (force === true): query native codex.exe app-server silently, fallback to rollout
  if (!skipLive) {
    const live = await fetchCodexQuotaLive({ timeoutMs, codexBin, codexHome });
    if (live && live.available) return live;
  }
  const fallback = readCodexRolloutFallback(codexHome);
  if (fallback && fallback.available) return { ...fallback, stale: true, staleFallback: true };
  return null;
}

export function recordDshQuotaStatus(store, { status = "ok", lastError = "" } = {}) {
  if (!store || typeof store.setQuotaCache !== "function") return;
  try {
    store.setQuotaCache("dsh", {
      status: status === "quota_exceeded" ? "quota_exceeded" : "ok",
      lastError: String(lastError || "").slice(0, 400),
      updatedAt: Date.now()
    });
  } catch {
    // non-fatal
  }
}

export function buildDshQuotaSnapshot(store, colonyId = null, preloadedCache = undefined) {
  const now = Date.now();
  const usage =
    store && typeof store.getEngineUsageStats === "function"
      ? store.getEngineUsageStats("dsh", colonyId)
      : { colonyCalls: 0, colonyTokens: 0, totalCalls: 0, totalTokens: 0, lastError: "", lastUpdatedAt: 0 };

  const cached =
    preloadedCache !== undefined
      ? preloadedCache
      : store && typeof store.getQuotaCache === "function"
        ? store.getQuotaCache("dsh")
        : null;
  const cachedStatus = cached?.payload?.status || "";
  const cachedFresh = cached && now - cached.updatedAt < DSH_QUOTA_ERROR_TTL_MS;

  const cliState = detectCliStatus("dsh", { checkHealth: false });
  const installed = Boolean(cliState.installed);
  let status = installed ? "ok" : "not_installed";
  let lastError = usage.lastError || "";

  if (cachedStatus === "quota_exceeded" && cachedFresh) {
    status = "quota_exceeded";
    lastError = cached?.payload?.lastError || lastError;
  } else if (/ACCOUNT_QUOTA_EXCEEDED|\b429\b/i.test(lastError) && usage.lastUpdatedAt && now - usage.lastUpdatedAt < DSH_QUOTA_ERROR_TTL_MS) {
    status = "quota_exceeded";
  }

  return {
    mode: "metered",
    installed,
    usable: installed,
    available: status === "ok",
    status,
    colonyCalls: usage.colonyCalls,
    colonyTokens: usage.colonyTokens,
    totalCalls: usage.totalCalls,
    totalTokens: usage.totalTokens,
    lastError: lastError || null,
    updatedAt: now,
    note: !installed
      ? "未检测到 DSH CLI：阶段 1 自动由 Antigravity 原生模型替代（不报错），仅展示已有统计"
      : "DSH CLI 未暴露钱包余额子命令（插件严守不读取凭据红线），当前展示按量状态与本群真实 Token 消耗"
  };
}

function readDbQuotaCacheWithFastPath(store, mem, preloadedCache = null) {
  if (preloadedCache !== null) return preloadedCache;
  if (!store || typeof store.getAllQuotaCache !== "function") return null;
  const now = Date.now();
  const curQuotaWriteRev = Number(store._quotaWriteRev ?? 0);
  if (mem.dbAllCache !== null && mem.dbQuotaWriteRev === curQuotaWriteRev) {
    if ((mem.updatedAt && now - mem.updatedAt < QUOTA_TTL_MS) || now - mem.dbCheckedAt < DB_REVISION_CHECK_INTERVAL_MS) {
      return mem.dbAllCache;
    }
    if (typeof store.getStoreRevision === "function") {
      const curRev = store.getStoreRevision();
      if (curRev === mem.dbStoreRev) {
        mem.dbCheckedAt = now;
        return mem.dbAllCache;
      }
    }
  }
  const loaded = store.getAllQuotaCache();
  mem.dbAllCache = loaded;
  mem.dbQuotaWriteRev = curQuotaWriteRev;
  mem.dbStoreRev = typeof store.getStoreRevision === "function" ? store.getStoreRevision() : "";
  mem.dbCheckedAt = now;
  return loaded;
}

function hydrateProviderFromStore(store, provider, memEntry, preloadedAll = null) {
  const now = Date.now();
  const dbEntry =
    preloadedAll !== null
      ? preloadedAll[provider] || null
      : store && typeof store.getQuotaCache === "function"
        ? store.getQuotaCache(provider)
        : null;

  let chosen = null;
  let chosenAt = 0;

  if (memEntry && Number(memEntry.updatedAt || 0) >= Number(dbEntry?.updatedAt || 0)) {
    chosen = memEntry;
    chosenAt = Number(memEntry.updatedAt || 0);
  } else if (dbEntry && dbEntry.payload) {
    chosen = {
      ...dbEntry.payload,
      source: dbEntry.payload.source === "live" && now - dbEntry.updatedAt > QUOTA_TTL_MS ? "cache" : dbEntry.payload.source || "cache",
      updatedAt: dbEntry.updatedAt
    };
    chosenAt = dbEntry.updatedAt;
  }

  if (!chosen) return null;
  const neutralized = neutralizeExpiredQuotaSnapshot(provider, chosen, now);
  return {
    ...neutralized,
    stale: Boolean(neutralized.stale || neutralized.staleFallback || now - chosenAt > QUOTA_TTL_MS)
  };
}

export function getCachedQuotas(store, { colonyId = null, preloadedCache = null } = {}) {
  const mem = getStoreScopedMemoryCache(store);
  const allDbCache = readDbQuotaCacheWithFastPath(store, mem, preloadedCache);
  const inFlightKey = resolveStoreBucketKey(store) || "__default__";
  const antigravity =
    hydrateProviderFromStore(store, "antigravity", mem.antigravity, allDbCache) || emptyAntigravityQuota("unavailable");
  const codexCli = detectCliStatus("codex", { checkHealth: false });
  const rawCodex = hydrateProviderFromStore(store, "codex", mem.codex, allDbCache);
  const codex = rawCodex
    ? { ...rawCodex, installed: codexCli.installed }
    : {
        ...emptyCodexQuota("unavailable"),
        installed: codexCli.installed,
        status: codexCli.installed ? "unavailable" : "not_installed"
      };
  const dsh = buildDshQuotaSnapshot(store, colonyId, allDbCache ? allDbCache.dsh || null : undefined);

  const updatedAt = Math.max(
    Number(antigravity.updatedAt || 0),
    Number(codex.updatedAt || 0),
    Number(mem.updatedAt || 0)
  );

  const effectiveUpdatedAt = updatedAt || null;

  return {
    updatedAt: effectiveUpdatedAt,
    ttlMs: QUOTA_TTL_MS,
    nextRefreshAt: effectiveUpdatedAt ? effectiveUpdatedAt + QUOTA_TTL_MS : null,
    refreshing: _inFlightByKey.has(inFlightKey),
    antigravity,
    codex,
    dsh
  };
}

function isCacheFresh(store, preloadedCache = null) {
  const now = Date.now();
  const mem = getStoreScopedMemoryCache(store);
  if (mem.lastFailureAt && now - mem.lastFailureAt < QUOTA_FAILURE_TTL_MS) {
    return true;
  }
  const all = readDbQuotaCacheWithFastPath(store, mem, preloadedCache);
  const agCandidate =
    mem.antigravity && Number(mem.antigravity.updatedAt || 0) >= Number(all?.antigravity?.updatedAt || 0)
      ? mem.antigravity
      : all?.antigravity?.payload || null;
  const cxCandidate =
    mem.codex && Number(mem.codex.updatedAt || 0) >= Number(all?.codex?.updatedAt || 0)
      ? mem.codex
      : all?.codex?.payload || null;

  if (hasExpiredLowQuotaWindow("antigravity", agCandidate, now) || hasExpiredLowQuotaWindow("codex", cxCandidate, now)) {
    return false;
  }

  if (mem.updatedAt && now - mem.updatedAt < QUOTA_TTL_MS) {
    return true;
  }
  if (!all) return false;
  const agFresh =
    all.antigravity &&
    hasValidAntigravityPct(all.antigravity.payload) &&
    !all.antigravity.payload?.staleFallback &&
    now - all.antigravity.updatedAt < QUOTA_TTL_MS;
  const cxFresh =
    all.codex &&
    hasValidCodexPct(all.codex.payload) &&
    !all.codex.payload?.staleFallback &&
    now - all.codex.updatedAt < QUOTA_TTL_MS;
  // If both providers (or codex when LS env is absent) are fresh in SQLite, avoid redundant polling
  const hasLsEnv = Boolean(process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN);
  return hasLsEnv ? Boolean(agFresh && cxFresh) : Boolean(cxFresh);
}

export async function refreshQuotas(
  store,
  { force = false, colonyId = null, timeoutMs = 5000 } = {}
) {
  const mem = getStoreScopedMemoryCache(store);
  if (!force) {
    const allDbCache = readDbQuotaCacheWithFastPath(store, mem, null);
    if (isCacheFresh(store, allDbCache)) {
      return getCachedQuotas(store, { colonyId, preloadedCache: allDbCache });
    }
  }

  const inFlightKey = resolveStoreBucketKey(store) || "__default__";
  const existingFlight = _inFlightByKey.get(inFlightKey);
  if (existingFlight) {
    await existingFlight;
    return getCachedQuotas(store, { colonyId });
  }

  const runPromise = (async () => {
    const now = Date.now();
    const skipLive = process.env.ANT_COLONY_SKIP_LIVE_QUOTA === "1";

    const [agRes, codexRes] = await Promise.allSettled([
      skipLive ? Promise.resolve(null) : fetchAntigravityQuota({ timeoutMs: Math.min(4000, timeoutMs) }),
      fetchCodexQuota({ force, timeoutMs, skipLive })
    ]);

    const agData = agRes.status === "fulfilled" ? agRes.value : null;
    const codexData = codexRes.status === "fulfilled" ? codexRes.value : null;

    const agValid = hasValidAntigravityPct(agData);
    const codexValid = hasValidCodexPct(codexData);
    const codexIsStaleFallback = Boolean(codexData?.staleFallback || codexData?.stale);

    if (agValid) {
      mem.antigravity = agData;
      try {
        store?.setQuotaCache?.("antigravity", agData, agData.updatedAt || now);
      } catch {}
    }

    if (codexValid) {
      if (!codexIsStaleFallback) {
        const persistedTs = now;
        const freshCodex = { ...codexData, updatedAt: codexData.updatedAt || persistedTs };
        mem.codex = freshCodex;
        try {
          store?.setQuotaCache?.("codex", freshCodex, persistedTs);
        } catch {}
      } else {
        const prevDbCodex = store?.getQuotaCache?.("codex") || null;
        const prevUpdatedAt = Math.max(Number(mem.codex?.updatedAt || 0), Number(prevDbCodex?.updatedAt || 0));
        const fallbackTs = Number(codexData.updatedAt || 0);
        if (!prevUpdatedAt || fallbackTs >= prevUpdatedAt) {
          mem.codex = codexData;
          try {
            store?.setQuotaCache?.("codex", codexData, fallbackTs);
          } catch {}
        }
      }
    }

    const finishedAt = Date.now();
    const hasLsEnv = Boolean(process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN);
    const codexInstalled = detectCliStatus("codex", { checkHealth: false }).installed;
    const agSucceeded = agValid && !agData?.stale;
    const codexSucceeded = codexValid && !codexIsStaleFallback;

    if (codexIsStaleFallback || (!agSucceeded && !codexSucceeded)) {
      mem.lastFailureAt = finishedAt;
      if (!agSucceeded && !codexSucceeded) {
        // preserve prior updatedAt without forging a fresh 5m lock
      }
    } else if ((hasLsEnv ? agSucceeded : true) && (codexInstalled ? codexSucceeded : agSucceeded || codexSucceeded)) {
      mem.updatedAt = finishedAt;
      mem.lastFailureAt = 0;
    } else if (agSucceeded || codexSucceeded) {
      mem.updatedAt = finishedAt;
      mem.lastFailureAt = 0;
    } else {
      mem.lastFailureAt = finishedAt;
    }
  })();

  _inFlightByKey.set(inFlightKey, runPromise);
  try {
    await runPromise;
  } finally {
    if (_inFlightByKey.get(inFlightKey) === runPromise) {
      _inFlightByKey.delete(inFlightKey);
    }
  }

  return getCachedQuotas(store, { colonyId });
}

export function triggerQuotaRefresh(
  store,
  { force = false, colonyId = null, timeoutMs = 5000, preloadedCache = null } = {}
) {
  const inFlightKey = resolveStoreBucketKey(store) || "__default__";
  const inFlight = _inFlightByKey.has(inFlightKey);
  if (!force && (inFlight || isCacheFresh(store, preloadedCache))) {
    return inFlight;
  }
  refreshQuotas(store, { force, colonyId, timeoutMs }).catch(() => {});
  return true;
}

export async function getQuotasWithAdvice(
  store,
  { force = false, colonyId = null, blocking = false, timeoutMs = 5000, roleConfig = null } = {}
) {
  let quotas;
  if (blocking) {
    quotas = await refreshQuotas(store, { force, colonyId, timeoutMs });
  } else {
    const mem = getStoreScopedMemoryCache(store);
    const allDbCache = readDbQuotaCacheWithFastPath(store, mem, null);
    triggerQuotaRefresh(store, { force, colonyId, timeoutMs, preloadedCache: allDbCache });
    quotas = getCachedQuotas(store, { colonyId, preloadedCache: allDbCache });
  }
  const roleCfg =
    roleConfig ||
    (store && typeof store.getColonyRoleConfig === "function"
      ? colonyId
        ? store.getColonyRoleConfig(colonyId).config
        : store.getGlobalRoleConfig()
      : null);
  const quotaRoutingAdvice = computeQuotaAwareRouting(quotas, roleCfg);
  return { quotas, quotaRoutingAdvice };
}

export function resetQuotaMemoryCache() {
  _memoryCacheByPath.clear();
  _weakStoreCache = new WeakMap();
  _defaultMemoryBucket = createEmptyMemoryBucket();
  _inFlightByKey.clear();
  _rolloutFileCache.clear();
}
