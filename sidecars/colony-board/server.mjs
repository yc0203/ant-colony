// Ant Colony Board Sidecar Server v1.5.0 (Zero-dependency ESM: SidecarApp + Standalone 127.0.0.1 HTTP dual mode)
// Suppress Node 22 SQLite ExperimentalWarning BEFORE importing node:sqlite or store.mjs
const origEmitWarning = process.emitWarning.bind(process);
process.emitWarning = (warning, ...args) => {
  const msg = typeof warning === "string" ? warning : warning?.message || "";
  if (/SQLite is an experimental feature/i.test(msg)) return;
  return origEmitWarning(warning, ...args);
};

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";

const storeModule = await import("../../server/store.mjs");
const { ColonyStore, resolveColonyDbPath } = storeModule;
const storeSanitizeTaskTitle =
  typeof storeModule.sanitizeTaskTitle === "function" ? storeModule.sanitizeTaskTitle : null;
const routingModule = await import("../../server/routing.mjs");
const {
  CONFIG_STAGES,
  RECOMMENDED_CHOICES_BY_MODE,
  RECOMMENDED_PRESETS,
  ROLE_SHORT_TAGS,
  buildDefaultRoleConfig,
  computeQuotaAwareRouting,
  getConfigurableModelCatalog,
  normalizeRoleConfig
} = routingModule;
const FALLBACK_ROLE_EXPERT_TITLES = Object.freeze({
  coordinator: "总控架构蚁后",
  "prompt-refiner": "需求梳理专家",
  architect: "架构规划专家",
  "coder-neon": "原生全栈专家",
  "coder-sol": "核心编码专家",
  "deep-solver": "疑难攻坚专家",
  "light-task": "轻量快跑专家",
  "vision-ui": "视觉UI专家",
  verifier: "独立终审专家",
  "image-gen": "视觉生图专家"
});
const ROLE_EXPERT_TITLES = routingModule.ROLE_EXPERT_TITLES || FALLBACK_ROLE_EXPERT_TITLES;
function resolveAntExpertTitle(ant) {
  const raw = typeof ant?.expertTitle === "string" && ant.expertTitle.trim()
    ? ant.expertTitle.trim()
    : typeof ant?.expert_title === "string"
      ? ant.expert_title.trim()
      : "";
  if (typeof routingModule.resolveExpertTitle === "function") {
    return routingModule.resolveExpertTitle(ant?.name === "coordinator" ? "coordinator" : ant?.role, raw);
  }
  if (raw) {
    const clean = raw.replace(/[\x00-\x1f\x7f\r\n]+/g, " ").replace(/\s+/g, " ").trim();
    if (clean) return clean.slice(0, 20);
  }
  const key = String(ant?.name === "coordinator" ? "coordinator" : ant?.role || "").trim().toLowerCase();
  return ROLE_EXPERT_TITLES[key] || FALLBACK_ROLE_EXPERT_TITLES[key] || "协作专家";
}
function emptyCacheStats() {
  return { inputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, hitRatePct: null };
}
function computeCacheStats(ants = []) {
  let inputTokens = 0;
  let cachedInputTokens = 0;
  let reasoningTokens = 0;
  for (const a of ants || []) {
    inputTokens += Math.max(0, Number(a?.input_tokens ?? a?.inputTokens ?? 0) || 0);
    cachedInputTokens += Math.max(0, Number(a?.cached_input_tokens ?? a?.cachedInputTokens ?? 0) || 0);
    reasoningTokens += Math.max(0, Number(a?.reasoning_tokens ?? a?.reasoningTokens ?? 0) || 0);
  }
  const hitRatePct = inputTokens > 0
    ? Math.max(0, Math.min(100, Math.round((cachedInputTokens / inputTokens) * 100)))
    : null;
  return { inputTokens, cachedInputTokens, reasoningTokens, hitRatePct };
}
function enrichAntPayload(ant, latestMessageTokens = null) {
  const expertTitle = resolveAntExpertTitle(ant);
  const input_tokens = Math.max(0, Number(ant?.input_tokens ?? ant?.inputTokens ?? 0) || 0);
  const cached_input_tokens = Math.max(0, Number(ant?.cached_input_tokens ?? ant?.cachedInputTokens ?? 0) || 0);
  const reasoning_tokens = Math.max(0, Number(ant?.reasoning_tokens ?? ant?.reasoningTokens ?? 0) || 0);
  const base = {
    ...ant,
    expert_title: expertTitle,
    expertTitle,
    input_tokens,
    cached_input_tokens,
    reasoning_tokens
  };
  if (ant?.name === "coordinator" || !latestMessageTokens) return base;
  const colonyTokens = Number(ant.total_tokens || 0);
  return { ...base, currentTaskTokens: latestMessageTokens.get(ant.name) ?? colonyTokens, colonyTokens };
}
const {
  getCachedQuotas,
  triggerQuotaRefresh,
  refreshQuotas
} = await import("../../server/quota.mjs");
const {
  readLocalVersion,
  createVersionChecker,
  applyPluginUpdate
} = await import("../../server/updater.mjs");
const {
  closeActiveHudProcess,
  closeHudHttpBridge,
  ensureHudHttpBridge,
  launchFloatingHud,
  normalizeHudSkin,
  normalizeHudTheme,
  sanitizeHudColonyId
} = await import("./hud-launcher.mjs");

const __selfPath = path.resolve(fileURLToPath(import.meta.url));
const __dirname = path.dirname(__selfPath);
const PLUGIN_ROOT = path.resolve(__dirname, "../..");
const HTML_FILE = path.join(__dirname, "index.html");
const HUD_HTML_FILE = path.join(__dirname, "hud.html");
const HUD_WORKER_FILE = path.join(__dirname, "hud-worker.js");
const ASSETS_DIR = path.join(__dirname, "assets");
const ASSET_MIME_TYPES = Object.freeze({
  ".webp": "image/webp",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg"
});
const ASSET_HEADERS = Object.freeze({
  "X-Content-Type-Options": "nosniff",
  "Cache-Control": "public, max-age=3600"
});
const MAX_REQUEST_BODY_BYTES = 64 * 1024;
const HARD_MAX_CODEX_CONCURRENCY = 4;
const DEFAULT_MAX_CODEX_CONCURRENCY = 3;
const DEFAULT_STANDALONE_PORT = 39420;
const QUOTA_MANUAL_TIMEOUT_MS = 7_500;
const AUTO_UPDATE_SETTING_KEY = "auto_update_enabled";
const LOCAL_FALLBACK_VERSION = "1.5.0";
export const HUD_STREAM_MAX_CLIENTS = 8;
export const HUD_STREAM_POLL_MS = 2500;
export const HUD_STREAM_KEEPALIVE_MS = 15_000;
export const STATE_STREAM_MAX_CLIENTS = 16;
export const STATE_STREAM_POLL_MS = 2500;
export const STATE_STREAM_KEEPALIVE_MS = 15_000;
export const DB_WAL_WATCH_DEBOUNCE_MS = 40;

const defaultVersionChecker = createVersionChecker({ pluginRoot: PLUGIN_ROOT });
let _autoUpdateLastAttemptAt = 0;
let _restartScheduled = false;

function readAutoUpdateEnabled(store) {
  try {
    return store?.getSetting?.(AUTO_UPDATE_SETTING_KEY, "false") === "true";
  } catch {
    return false;
  }
}

function readCodexAutoArchiveEnabled(store) {
  try {
    return store?.getSetting?.("codex_auto_archive", "true") !== "false";
  } catch {
    return true;
  }
}

function readCodexBackpressureActive(store) {
  try {
    const raw = store?.getSetting?.("codex_backpressure_until", "0");
    const until = Number(raw || 0);
    return Number.isFinite(until) && until > Date.now();
  } catch {
    return false;
  }
}

const HTML_CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'"
].join("; ");

const DEFAULT_TASK_GROUPS = Object.freeze({
  plan: {
    group_id: "plan",
    group_title: "需求润色与方案规划",
    group_desc: "重构原始需求并拆分无冲突任务边界"
  },
  code: {
    group_id: "code",
    group_title: "并行研发与执行",
    group_desc: "按引擎额度与特长并行落地子任务"
  },
  verify: {
    group_id: "verify",
    group_title: "质量核验与交付",
    group_desc: "交叉核验改动质量并收口验收"
  },
  main: {
    group_id: "main",
    group_title: "总控协作",
    group_desc: "全局协调与跨频道同步"
  }
});

let _runtimeStore = null;
let _htmlBundle = null;
let _hudHtmlBundle = null;
let _hudWorkerBundle = null;
const _assetBundleCache = new Map();
const ASSET_BUNDLE_CACHE_MAX = 64;
let _lastSidecarHostFocus = { conversationId: "", colonyId: "", ts: 0 };
const _hudStreamClients = new Set();
let _hudStreamTimer = null;
const _stateStreamClients = new Set();
let _stateStreamTimer = null;
let _dbDirWatcher = null;
let _dbWatcherDir = "";
let _dbWatcherBase = "";
let _dbWatchDebounceTimer = null;
let _dbWalProbeTimer = null;
let _lastProbedStoreRev = "";
let _lastHtmlMtimeMs = -1;
let _htmlMtimeCheckedAt = 0;
let _cachedPluginVersion = "";
let _pluginVersionCheckedAt = 0;
let _pluginJsonMtimeMs = -1;
let _cachedModelCatalog = null;
let _cachedModelCatalogSig = "";
let _cachedModelCatalogKey = "";
let _cachedModelCatalogAt = 0;
let _localSidecarWriteRev = 0;
let _localQuotaWriteRev = 0;
let _lastBgQuotaRefreshAt = 0;
const _schemaCheckCache = new WeakMap();
const _fallbackStmtCache = new WeakMap();
const _inPlaceholdersCache = new Map();
const _taskTitleMemo = new Map();
const _hudStateMemo = new Map();

const HTML_MTIME_TTL_MS = 500;
const PLUGIN_VERSION_TTL_MS = 2000;
const MODEL_CATALOG_TTL_MS = 10_000;
const BG_QUOTA_REFRESH_MIN_INTERVAL_MS = 15_000;
const TASK_TITLE_CACHE_MAX = 500;
const HUD_STATE_MEMO_MAX = 16;
const SAFE_STREAM_CONV_ID_RE = /^[a-zA-Z0-9._:-]{1,128}$/;

function bumpLocalSidecarWriteRev() {
  _localSidecarWriteRev += 1;
  _hudStateMemo.clear();
}

function getInPlaceholders(count) {
  const n = Math.max(1, Math.trunc(Number(count) || 1));
  let hit = _inPlaceholdersCache.get(n);
  if (!hit) {
    hit = Array.from({ length: n }, () => "?").join(",");
    _inPlaceholdersCache.set(n, hit);
  }
  return hit;
}

function getHtmlMtimeMs() {
  const now = Date.now();
  if (_lastHtmlMtimeMs >= 0 && now - _htmlMtimeCheckedAt < HTML_MTIME_TTL_MS) {
    return _lastHtmlMtimeMs;
  }
  _htmlMtimeCheckedAt = now;
  try {
    _lastHtmlMtimeMs = Math.trunc(fs.statSync(HTML_FILE).mtimeMs);
    return _lastHtmlMtimeMs;
  } catch {
    return _lastHtmlMtimeMs > 0 ? _lastHtmlMtimeMs : 0;
  }
}

function getCachedPluginVersion() {
  const now = Date.now();
  if (_cachedPluginVersion && now - _pluginVersionCheckedAt < PLUGIN_VERSION_TTL_MS) {
    return _cachedPluginVersion;
  }
  _pluginVersionCheckedAt = now;
  try {
    const manifestPath = path.join(PLUGIN_ROOT, "plugin.json");
    const mtime = fs.statSync(manifestPath).mtimeMs;
    if (_cachedPluginVersion && mtime === _pluginJsonMtimeMs) {
      return _cachedPluginVersion;
    }
    _pluginJsonMtimeMs = mtime;
  } catch {
    // fall through to readLocalVersion
  }
  _cachedPluginVersion = readLocalVersion(PLUGIN_ROOT) || LOCAL_FALLBACK_VERSION;
  return _cachedPluginVersion;
}

function computeModelCatalogSignature(catalog) {
  if (!catalog || typeof catalog !== "object") return "empty";
  try {
    if (Array.isArray(catalog)) {
      return catalog.map((m) => `${m?.engine || ""}:${m?.id || m?.model || ""}:${(m?.efforts || []).join(",")}`).join("|");
    }
    const parts = [];
    for (const [k, v] of Object.entries(catalog)) {
      if (Array.isArray(v)) {
        parts.push(
          `${k}=[${v.map((m) => `${m?.id || m?.model || ""}:${m?.available === false ? 0 : 1}`).join(",")}]`
        );
      } else if (v && typeof v === "object") {
        parts.push(`${k}:${JSON.stringify(v).length}`);
      } else {
        parts.push(`${k}:${String(v)}`);
      }
    }
    return parts.join(";");
  } catch {
    return "sig";
  }
}

function getCachedModelCatalog() {
  const now = Date.now();
  const key = String(process.env.CODEX_HOME || "");
  if (_cachedModelCatalog && _cachedModelCatalogKey === key && now - _cachedModelCatalogAt < MODEL_CATALOG_TTL_MS) {
    return _cachedModelCatalog;
  }
  _cachedModelCatalog = getConfigurableModelCatalog();
  _cachedModelCatalogSig = computeModelCatalogSignature(_cachedModelCatalog);
  _cachedModelCatalogKey = key;
  _cachedModelCatalogAt = now;
  return _cachedModelCatalog;
}

function getStaticRevision(localVersion = getCachedPluginVersion()) {
  getCachedModelCatalog();
  return `${localVersion}:${_cachedModelCatalogSig}`;
}

function getStoreSchemaCache(store) {
  let map = _schemaCheckCache.get(store);
  if (!map) {
    map = new Map();
    _schemaCheckCache.set(store, map);
  }
  return map;
}

function prepareStoreStmt(store, sql) {
  if (typeof store._stmt === "function") return store._stmt(sql);
  let map = _fallbackStmtCache.get(store);
  if (!map) {
    map = new Map();
    _fallbackStmtCache.set(store, map);
  }
  let stmt = map.get(sql);
  if (!stmt) {
    stmt = store.db.prepare(sql);
    map.set(sql, stmt);
  }
  return stmt;
}

function readStoreRevision(store) {
  if (!store) return `0:${_localSidecarWriteRev}`;
  if (typeof store.getStoreRevision === "function") {
    try {
      const rev = store.getStoreRevision();
      if (rev !== undefined && rev !== null && rev !== "") {
        return `${rev}:${_localSidecarWriteRev}`;
      }
    } catch {}
  }
  let dataVer = 0;
  try {
    const row = prepareStoreStmt(store, "PRAGMA data_version").get();
    dataVer = Number(row?.data_version ?? 0) || 0;
  } catch {}
  return `${dataVer}:${_localSidecarWriteRev}`;
}

function readQuotaRevision(store) {
  const bp = readCodexBackpressureActive(store) ? 1 : 0;
  if (!store) return `0:0:${bp}:${_localQuotaWriteRev}`;
  try {
    const row = prepareStoreStmt(
      store,
      "SELECT COUNT(*) AS cnt, COALESCE(MAX(updated_at), 0) AS max_ts FROM quota_cache"
    ).get();
    return `${Number(row?.cnt || 0)}:${Number(row?.max_ts || 0)}:${bp}:${_localQuotaWriteRev}`;
  } catch {
    return `0:0:${bp}:${_localQuotaWriteRev}`;
  }
}

function maybeTriggerBackgroundQuotaRefresh(store, colonyId = null) {
  const now = Date.now();
  if (now - _lastBgQuotaRefreshAt < BG_QUOTA_REFRESH_MIN_INTERVAL_MS) return;
  _lastBgQuotaRefreshAt = now;
  try {
    triggerQuotaRefresh(store, { force: false, colonyId, timeoutMs: 5000 });
  } catch {}
}

function buildStateRev({
  mode,
  convId,
  activeColonyId,
  acceptedRequestedId,
  channelFilter,
  storeRevision,
  quotaRevision,
  uiMtime,
  autoUpdateEnabled,
  codexAutoArchive
}) {
  return `${mode}|${convId}|${activeColonyId}|${acceptedRequestedId}|${channelFilter}|s:${storeRevision}|q:${quotaRevision}|u:${uiMtime}|au:${autoUpdateEnabled ? 1 : 0}|ca:${codexAutoArchive ? 1 : 0}`;
}

export function getRuntimeStore() {
  const targetPath = resolveColonyDbPath();
  if (_runtimeStore && _runtimeStore.dbPath === targetPath) {
    return _runtimeStore;
  }
  closeRuntimeStore();
  _runtimeStore = new ColonyStore(targetPath);
  return _runtimeStore;
}

export function closeRuntimeStore() {
  stopDbWalWatcher();
  _hudStateMemo.clear();
  if (_runtimeStore) {
    try {
      _runtimeStore.close();
    } catch {}
    _runtimeStore = null;
  }
}

function makeWeakEtag(byteLength, mtimeMs) {
  return `W/"${Math.max(0, Number(byteLength) || 0).toString(16)}-${Math.max(0, Math.trunc(Number(mtimeMs) || 0)).toString(16)}"`;
}

function getTextFileBundle(filePath, currentCache, { compress = true, fallbackFn = null } = {}) {
  try {
    const stat = fs.statSync(filePath);
    if (currentCache && currentCache.mtimeMs === stat.mtimeMs && currentCache.rawBuf) {
      return currentCache;
    }
    const rawBuf = fs.readFileSync(filePath);
    const text = rawBuf.toString("utf8");
    const gzipBuf = compress ? gzipSync(rawBuf, { level: 6 }) : null;
    const etag = makeWeakEtag(rawBuf.length, stat.mtimeMs);
    return { mtimeMs: stat.mtimeMs, text, rawBuf, gzipBuf, etag };
  } catch (err) {
    const fallbackText = typeof fallbackFn === "function" ? fallbackFn(err) : "";
    const rawBuf = Buffer.from(fallbackText, "utf8");
    return { mtimeMs: -1, text: fallbackText, rawBuf, gzipBuf: null, etag: null };
  }
}

function getHtmlBundle() {
  _htmlBundle = getTextFileBundle(HTML_FILE, _htmlBundle, {
    compress: true,
    fallbackFn: (err) =>
      `<!DOCTYPE html><html lang="zh-CN"><body><pre>Failed to load index.html: ${String(err?.message || err)}</pre></body></html>`
  });
  if (_htmlBundle.mtimeMs >= 0) {
    _lastHtmlMtimeMs = Math.trunc(_htmlBundle.mtimeMs);
    _htmlMtimeCheckedAt = Date.now();
  }
  return _htmlBundle;
}

function getHudHtmlBundle() {
  _hudHtmlBundle = getTextFileBundle(HUD_HTML_FILE, _hudHtmlBundle, {
    compress: true,
    fallbackFn: (err) =>
      `<!DOCTYPE html><html lang="zh-CN"><body><pre>Failed to load hud.html: ${String(err?.message || err)}</pre></body></html>`
  });
  return _hudHtmlBundle;
}

const FALLBACK_HUD_WORKER_JS =
  'let _t = null;\nfunction start(ms) { if (_t) clearInterval(_t); const iv = Math.max(250, Number(ms) || 1000); _t = setInterval(() => postMessage({ type: "tick", now: Date.now() }), iv); }\naddEventListener("message", (e) => { if (e.data?.type === "stop") { if (_t) { clearInterval(_t); _t = null; } } else if (e.data?.type === "start") { start(e.data.intervalMs); } });\nstart(1000);\n';

function getHudWorkerBundle() {
  _hudWorkerBundle = getTextFileBundle(HUD_WORKER_FILE, _hudWorkerBundle, {
    compress: true,
    fallbackFn: () => FALLBACK_HUD_WORKER_JS
  });
  return _hudWorkerBundle;
}

function getHtmlContent() {
  return getHtmlBundle().text;
}

function getHudHtmlContent() {
  return getHudHtmlBundle().text;
}

function getHudWorkerContent() {
  return getHudWorkerBundle().text;
}

function getCachedAssetEntry(absPath) {
  try {
    const stat = fs.statSync(absPath);
    if (!stat.isFile()) return null;
    const hit = _assetBundleCache.get(absPath);
    if (hit && hit.mtimeMs === stat.mtimeMs && hit.buf) {
      return hit;
    }
    const buf = fs.readFileSync(absPath);
    const entry = {
      buf,
      etag: makeWeakEtag(buf.length, stat.mtimeMs),
      mtimeMs: stat.mtimeMs
    };
    if (_assetBundleCache.size >= ASSET_BUNDLE_CACHE_MAX && !_assetBundleCache.has(absPath)) {
      const oldestKey = _assetBundleCache.keys().next().value;
      if (oldestKey !== undefined) _assetBundleCache.delete(oldestKey);
    }
    _assetBundleCache.set(absPath, entry);
    return entry;
  } catch {
    return null;
  }
}

function matchesIfNoneMatch(ifNoneMatchHeader, etag) {
  if (!ifNoneMatchHeader || !etag) return false;
  const raw = String(ifNoneMatchHeader).trim();
  if (!raw) return false;
  if (raw === "*") return true;
  const cleanTarget = etag.replace(/^W\//i, "").trim();
  return raw
    .split(",")
    .map((part) => part.trim())
    .some((candidate) => candidate === etag || candidate.replace(/^W\//i, "").trim() === cleanTarget);
}

function acceptsGzip(req) {
  const ae = String(req?.headers?.["accept-encoding"] || "");
  if (!ae) return false;
  for (const part of ae.split(",")) {
    const [coding, ...params] = part.trim().toLowerCase().split(";");
    const cleanCoding = coding.trim();
    if (cleanCoding === "gzip") {
      const qParam = params.map((p) => p.trim()).find((p) => p.startsWith("q="));
      if (qParam) {
        const q = Number(qParam.slice(2));
        if (Number.isFinite(q) && q <= 0) return false;
      }
      return true;
    }
  }
  return false;
}

function serveBufferedWithEtag(req, res, { rawBuf, gzipBuf = null, etag = null, contentType, headers = {} }) {
  const varyHeaders = gzipBuf ? { Vary: "Accept-Encoding" } : {};
  const etagHeaders = etag ? { ETag: etag } : {};
  if (etag && matchesIfNoneMatch(req.headers["if-none-match"], etag)) {
    res.writeHead(304, {
      ...headers,
      ...etagHeaders,
      ...varyHeaders
    });
    res.end();
    return;
  }
  if (gzipBuf && acceptsGzip(req)) {
    res.writeHead(200, {
      "Content-Type": contentType,
      ...headers,
      ...etagHeaders,
      ...varyHeaders,
      "Content-Encoding": "gzip",
      "Content-Length": gzipBuf.length
    });
    res.end(gzipBuf);
    return;
  }
  res.writeHead(200, {
    "Content-Type": contentType,
    ...headers,
    ...etagHeaders,
    ...varyHeaders,
    "Content-Length": rawBuf.length
  });
  res.end(rawBuf);
}

export function recordSidecarHostFocus({ conversationId = "", colonyId = "", now = Date.now() } = {}) {
  const cleanConv = typeof conversationId === "string" ? conversationId.trim() : "";
  const cleanColony = typeof colonyId === "string" ? colonyId.trim() : "";
  if (!cleanConv && !cleanColony) return _lastSidecarHostFocus;
  _lastSidecarHostFocus = {
    conversationId: cleanConv,
    colonyId: cleanColony,
    ts: Number.isFinite(Number(now)) ? Number(now) : Date.now()
  };
  _hudStateMemo.clear();
  return _lastSidecarHostFocus;
}

export function getLastSidecarHostFocus() {
  return { ..._lastSidecarHostFocus };
}

export function resetSidecarHostFocus() {
  _lastSidecarHostFocus = { conversationId: "", colonyId: "", ts: 0 };
  _hudStateMemo.clear();
}

function stopDbWalWatcher() {
  if (_dbWatchDebounceTimer) {
    clearTimeout(_dbWatchDebounceTimer);
    _dbWatchDebounceTimer = null;
  }
  if (_dbWalProbeTimer) {
    clearInterval(_dbWalProbeTimer);
    _dbWalProbeTimer = null;
  }
  if (_dbDirWatcher) {
    try {
      _dbDirWatcher.close();
    } catch {}
    _dbDirWatcher = null;
  }
  _dbWatcherDir = "";
  _dbWatcherBase = "";
  _lastProbedStoreRev = "";
}

function maybeStopDbWalWatcherIfIdle() {
  if (_hudStreamClients.size === 0 && _stateStreamClients.size === 0) {
    stopDbWalWatcher();
  }
}

function scheduleWalDebouncedBroadcast() {
  if (_dbWatchDebounceTimer) return;
  _dbWatchDebounceTimer = setTimeout(() => {
    _dbWatchDebounceTimer = null;
    broadcastRealtimeStreams();
  }, DB_WAL_WATCH_DEBOUNCE_MS);
  _dbWatchDebounceTimer.unref?.();
}

function ensureDbWalWatcher() {
  if (_hudStreamClients.size === 0 && _stateStreamClients.size === 0) return;
  try {
    const dbPath = resolveColonyDbPath();
    const dbDir = path.dirname(dbPath);
    const dbBase = path.basename(dbPath);
    if (_dbDirWatcher && _dbWatcherDir === dbDir && _dbWatcherBase === dbBase) {
      return;
    }
    stopDbWalWatcher();
    if (!fs.existsSync(dbDir)) return;
    const watcher = fs.watch(dbDir, { persistent: false }, (_eventType, filename) => {
      if (filename) {
        const name = String(filename);
        if (name && name !== dbBase && !name.startsWith(`${dbBase}-`)) return;
      }
      scheduleWalDebouncedBroadcast();
    });
    watcher.on("error", () => {
      stopDbWalWatcher();
    });
    watcher.unref?.();
    _dbDirWatcher = watcher;
    _dbWatcherDir = dbDir;
    _dbWatcherBase = dbBase;

    // On Windows NTFS, SQLite WAL with PRAGMA synchronous=NORMAL writes frames without FlushFileBuffers,
    // which may not trigger ReadDirectoryChangesW when overwriting pre-allocated WAL pages.
    // Pair fs.watch with an O(1) mmap data_version integer check (zero table SQL, ~1.5us) while SSE is active.
    if (process.platform === "win32") {
      _lastProbedStoreRev = readStoreRevision(_runtimeStore);
      _dbWalProbeTimer = setInterval(() => {
        if (_hudStreamClients.size === 0 && _stateStreamClients.size === 0) {
          stopDbWalWatcher();
          return;
        }
        if (!_runtimeStore) return;
        const curRev = readStoreRevision(_runtimeStore);
        if (curRev !== _lastProbedStoreRev) {
          _lastProbedStoreRev = curRev;
          broadcastRealtimeStreams();
        }
      }, DB_WAL_WATCH_DEBOUNCE_MS);
      _dbWalProbeTimer.unref?.();
    }
  } catch {
    stopDbWalWatcher();
  }
}

function computeHudStateSignature(payload) {
  try {
    return JSON.stringify({ ...payload, serverTime: 0 });
  } catch {
    return "";
  }
}

function removeHudStreamClient(client) {
  if (!client || !_hudStreamClients.has(client)) return;
  _hudStreamClients.delete(client);
  try {
    if (client.res && !client.res.writableEnded) {
      client.res.end();
    }
  } catch {}
  if (_hudStreamClients.size === 0 && _hudStreamTimer) {
    clearInterval(_hudStreamTimer);
    _hudStreamTimer = null;
  }
  maybeStopDbWalWatcherIfIdle();
}

function pushHudStreamClient(client, now = Date.now(), { force = false } = {}) {
  if (!client || !client.res || client.res.writableEnded || client.res.destroyed) {
    removeHudStreamClient(client);
    return;
  }
  try {
    const payload = getHudStatePayload(client.params, { mode: client.mode });
    const sig = computeHudStateSignature(payload);
    if (force || sig !== client.lastSignature) {
      client.res.write(`event: state\ndata: ${JSON.stringify(payload)}\n\n`);
      client.lastSignature = sig;
      client.lastSentAt = now;
    } else if (now - client.lastSentAt >= HUD_STREAM_KEEPALIVE_MS) {
      client.res.write(": keepalive\n\n");
      client.lastSentAt = now;
    }
  } catch {
    removeHudStreamClient(client);
  }
}

export function broadcastHudStreamUpdate() {
  if (_hudStreamClients.size === 0) return;
  const now = Date.now();
  for (const client of Array.from(_hudStreamClients)) {
    pushHudStreamClient(client, now, { force: false });
  }
}

function ensureHudStreamTimer() {
  if (_hudStreamTimer || _hudStreamClients.size === 0) return;
  _hudStreamTimer = setInterval(() => {
    ensureDbWalWatcher();
    broadcastHudStreamUpdate();
  }, HUD_STREAM_POLL_MS);
  _hudStreamTimer.unref?.();
}

function removeStateStreamClient(client) {
  if (!client || !_stateStreamClients.has(client)) return;
  _stateStreamClients.delete(client);
  try {
    if (client.res && !client.res.writableEnded) {
      client.res.end();
    }
  } catch {}
  if (_stateStreamClients.size === 0 && _stateStreamTimer) {
    clearInterval(_stateStreamTimer);
    _stateStreamTimer = null;
  }
  maybeStopDbWalWatcherIfIdle();
}

function getStateStreamPayload(params = {}, { mode = "standalone" } = {}) {
  const store = getRuntimeStore();
  const convId = typeof params.conversationId === "string" ? params.conversationId.trim() : "";
  const requestedId =
    typeof params.colonyId === "string" && params.colonyId.trim() && params.colonyId.trim() !== "latest"
      ? params.colonyId.trim()
      : null;
  const channelFilter = typeof params.channel === "string" ? params.channel.trim() : "";
  const missingConversationId = mode === "sidecar" && !convId;
  const isolatedByConversation = Boolean(convId) || mode === "sidecar";

  let activeColony = null;
  let acceptedRequestedId = null;
  if (!missingConversationId) {
    if (isolatedByConversation) {
      if (requestedId) {
        const found = store.getColony(requestedId);
        if (found && String(found.conversation_id || "") === convId) {
          activeColony = found;
          acceptedRequestedId = found.id;
        }
      }
      if (!activeColony) {
        activeColony = resolveColonyByConversation(store, convId);
      }
    } else {
      if (requestedId) {
        const found = store.getColony(requestedId);
        if (found) {
          activeColony = found;
          acceptedRequestedId = found.id;
        }
      }
      if (!activeColony) {
        activeColony = store.getColony(null);
      }
    }
  }

  const localVersion = getCachedPluginVersion();
  const uiMtime = getHtmlMtimeMs();
  const autoUpdateEnabled = readAutoUpdateEnabled(store);
  const codexAutoArchive = readCodexAutoArchiveEnabled(store);
  const storeRevision = readStoreRevision(store);
  const quotaRevision = readQuotaRevision(store);
  const stateRev = buildStateRev({
    mode,
    convId,
    activeColonyId: activeColony?.id || "none",
    acceptedRequestedId: acceptedRequestedId || "auto",
    channelFilter,
    storeRevision,
    quotaRevision,
    uiMtime,
    autoUpdateEnabled,
    codexAutoArchive
  });
  const staticRev = getStaticRevision(localVersion);
  const head = activeColony ? store.getLatestSeq(activeColony.id) : 0;
  const nowMs = Date.now();
  return {
    ok: true,
    mode,
    conversationId: convId,
    colonyId: activeColony?.id || null,
    selectedColonyId: acceptedRequestedId,
    head,
    stateRev,
    staticRev,
    storeRevision,
    uiMtime,
    pluginVersion: localVersion,
    timestamp: new Date(nowMs).toISOString(),
    serverTime: nowMs
  };
}

function pushStateStreamClient(client, now = Date.now(), { force = false } = {}) {
  if (!client || !client.res || client.res.writableEnded || client.res.destroyed) {
    removeStateStreamClient(client);
    return;
  }
  try {
    const payload = getStateStreamPayload(client.params, { mode: client.mode });
    if (force || payload.stateRev !== client.lastStateRev) {
      client.res.write(`event: state\ndata: ${JSON.stringify(payload)}\n\n`);
      client.lastStateRev = payload.stateRev;
      client.lastSentAt = now;
    } else if (now - client.lastSentAt >= STATE_STREAM_KEEPALIVE_MS) {
      client.res.write(": keepalive\n\n");
      client.lastSentAt = now;
    }
  } catch {
    removeStateStreamClient(client);
  }
}

export function broadcastStateStreamUpdate() {
  if (_stateStreamClients.size === 0) return;
  const now = Date.now();
  for (const client of Array.from(_stateStreamClients)) {
    pushStateStreamClient(client, now, { force: false });
  }
}

export function broadcastRealtimeStreams() {
  broadcastHudStreamUpdate();
  broadcastStateStreamUpdate();
}

function ensureStateStreamTimer() {
  if (_stateStreamTimer || _stateStreamClients.size === 0) return;
  _stateStreamTimer = setInterval(() => {
    ensureDbWalWatcher();
    broadcastStateStreamUpdate();
  }, STATE_STREAM_POLL_MS);
  _stateStreamTimer.unref?.();
}

function closeStreamClientsForServer(srv) {
  for (const client of Array.from(_hudStreamClients)) {
    if (client.srv === srv) {
      removeHudStreamClient(client);
    }
  }
  for (const client of Array.from(_stateStreamClients)) {
    if (client.srv === srv) {
      removeStateStreamClient(client);
    }
  }
}

export function closeAllStateStreamClients() {
  for (const client of Array.from(_stateStreamClients)) {
    removeStateStreamClient(client);
  }
}

export function getStateStreamClientCount() {
  return _stateStreamClients.size;
}

export function closeAllHudStreamClients() {
  for (const client of Array.from(_hudStreamClients)) {
    removeHudStreamClient(client);
  }
  for (const client of Array.from(_stateStreamClients)) {
    removeStateStreamClient(client);
  }
  stopDbWalWatcher();
}

export function getHudStreamClientCount() {
  return _hudStreamClients.size;
}

function safeParseRefs(refsJson) {
  if (Array.isArray(refsJson)) return refsJson.map((r) => String(r));
  try {
    const parsed = JSON.parse(refsJson || "[]");
    return Array.isArray(parsed) ? parsed.map((r) => String(r)) : [];
  } catch {
    return [];
  }
}

function tableExists(store, tableName) {
  const cache = getStoreSchemaCache(store);
  const key = `table:${tableName}`;
  if (cache.has(key)) return cache.get(key);
  try {
    const row = prepareStoreStmt(store, "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(
      tableName
    );
    const exists = Boolean(row && row.name === tableName);
    cache.set(key, exists);
    return exists;
  } catch {
    return false;
  }
}

function hasColumn(store, tableName, columnName) {
  if (!/^[a-zA-Z0-9_]+$/.test(String(tableName || ""))) return false;
  const cache = getStoreSchemaCache(store);
  const key = `col:${tableName}:${columnName}`;
  if (cache.has(key)) return cache.get(key);
  try {
    const rows = prepareStoreStmt(store, `PRAGMA table_info(${tableName})`).all();
    const exists = rows.some((r) => r && r.name === columnName);
    cache.set(key, exists);
    return exists;
  } catch {
    return false;
  }
}

function cleanTaskTitle(raw, fallback = "执行子任务", cacheMeta = null) {
  const fb = String(fallback || "执行子任务").trim() || "执行子任务";
  const rawStr = String(raw || "");
  const taskIdKey = cacheMeta && cacheMeta.taskId !== undefined ? String(cacheMeta.taskId) : "";
  const updatedAtKey = cacheMeta && cacheMeta.updatedAt !== undefined ? Number(cacheMeta.updatedAt || 0) : 0;
  const memoKey = `${taskIdKey}:${updatedAtKey}:${rawStr}\u0000${fb}`;
  const cached = _taskTitleMemo.get(memoKey);
  if (cached !== undefined) return cached;

  let s = rawStr;
  if (storeSanitizeTaskTitle) {
    try {
      const fromStore = storeSanitizeTaskTitle(s, fb);
      if (typeof fromStore === "string" && fromStore.trim()) {
        s = fromStore;
      }
    } catch {
      // Fall through to local sanitizer
    }
  }
  s = s
    .replace(/\r\n/g, "\n")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/[A-Za-z]:\\[^\s"'`,，。;；)）】\]]+/g, "")
    .replace(/[#*`]+/g, " ")
    .replace(/^\s*(?:你是|作为|扮演)[^，,。:：\n]{1,36}(?:工程师|专家|架构师|设计师|审查员|助手|工蚁|agent|worker|engineer)?[，,。:：\s]*/i, "")
    .replace(/^\s*(?:你独占|你负责|请负责|你需要|请帮我|请协助|请完成|负责)[，,。:：\s]*/i, "")
    .replace(/^\s*you\s+are\s+[^.,:\n]{1,48}[.,:\s]*/i, "")
    .replace(/\s+/g, " ")
    .trim();

  let result = fb;
  if (s) {
    const firstClause = s.split(/\n|[。！？;；]|(?:\.\s+)/)[0]?.trim() || s;
    const clean = firstClause.replace(/^[-•·\d.)\s]+/, "").trim() || fb;
    result = clean.length > 48 ? `${clean.slice(0, 47)}…` : clean;
  }

  if (_taskTitleMemo.size >= TASK_TITLE_CACHE_MAX) {
    const oldest = _taskTitleMemo.keys().next().value;
    if (oldest !== undefined) _taskTitleMemo.delete(oldest);
  }
  _taskTitleMemo.set(memoKey, result);
  return result;
}

function inferTaskChannel(task, antByName) {
  const assignee = String(task?.assignee || "").trim();
  const ant = assignee ? antByName.get(assignee) : null;
  if (ant && ant.channel && String(ant.channel).trim()) {
    return String(ant.channel).trim().toLowerCase();
  }
  const gid = String(task?.group_id || "").trim().toLowerCase();
  if (gid === "plan" || gid === "code" || gid === "verify" || gid === "main") {
    return gid;
  }
  const hay = `${assignee} ${ant?.role || ""} ${task?.title || ""}`.toLowerCase();
  if (/refin|prompt|arch|plan|润色|规划|架构|需求/.test(hay)) return "plan";
  if (/verif|review|qa|test|audit|验收|核验|审查|测试/.test(hay)) return "verify";
  if (/coord|main|总控|协调/.test(hay)) return "main";
  return "code";
}

function pctTier(pct) {
  if (!Number.isFinite(pct)) return "unknown";
  if (pct >= 60) return "abundant";
  if (pct >= 25) return "moderate";
  return "tight";
}

function enrichQuotaPools(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const ag = src.antigravity || {};
  const gemini = ag.gemini || { mode: "percent", remainingPct: null, resetAt: null, status: "unavailable" };
  const claude = ag.claude || { mode: "percent", remainingPct: null, resetAt: null, status: "unavailable" };
  const codex = src.codex || {
    mode: "percent",
    available: false,
    source: "unavailable",
    primaryRemainingPct: null,
    secondaryRemainingPct: null,
    effectiveRemainingPct: null,
    primaryResetAt: null,
    secondaryResetAt: null
  };
  const dsh = src.dsh || {
    mode: "metered",
    available: true,
    status: "ok",
    colonyCalls: 0,
    colonyTokens: 0,
    note: "不读钱包余额：DSH CLI 未暴露余额命令且不读本地凭据，仅按量记录真实调用与 Token 消耗（仅用于提示词润色）。"
  };

  const ttlMs = Number(src.ttlMs) > 0 ? Number(src.ttlMs) : 300_000;
  const updatedAt = src.updatedAt || null;
  const nextRefreshAt = src.nextRefreshAt || (updatedAt ? Number(updatedAt) + ttlMs : null);

  return {
    ...src,
    ttlMs,
    updatedAt,
    nextRefreshAt,
    refreshing: Boolean(src.refreshing),
    antigravity: {
      ...ag,
      available: Boolean(ag.available),
      source: ag.source || (ag.available ? "live" : "unavailable"),
      gemini: {
        ...gemini,
        mode: "percent",
        primaryRemainingPct: gemini.primaryRemainingPct ?? (gemini.windowType === "7d" ? null : gemini.remainingPct ?? null),
        primaryResetAt: gemini.primaryResetAt ?? (gemini.windowType === "7d" ? null : gemini.resetAt ?? null),
        effectiveRemainingPct: gemini.effectiveRemainingPct ?? gemini.remainingPct ?? null,
        weeklyRemainingPct: gemini.weeklyRemainingPct ?? (gemini.windowType === "7d" ? gemini.remainingPct ?? null : null),
        weeklyResetAt: gemini.weeklyResetAt ?? (gemini.windowType === "7d" ? gemini.resetAt ?? null : null),
        weeklyKnown: Boolean(
          gemini.weeklyKnown ||
            (gemini.weeklyRemainingPct !== null && gemini.weeklyRemainingPct !== undefined) ||
            (gemini.windowType === "7d" && gemini.remainingPct !== null && gemini.remainingPct !== undefined)
        ),
        windowType: gemini.windowType || "unknown",
        models: Array.isArray(gemini.models) ? gemini.models : [],
        tier: pctTier(gemini.effectiveRemainingPct ?? gemini.remainingPct)
      },
      claude: {
        ...claude,
        mode: "percent",
        primaryRemainingPct: claude.primaryRemainingPct ?? (claude.windowType === "7d" ? null : claude.remainingPct ?? null),
        primaryResetAt: claude.primaryResetAt ?? (claude.windowType === "7d" ? null : claude.resetAt ?? null),
        effectiveRemainingPct: claude.effectiveRemainingPct ?? claude.remainingPct ?? null,
        weeklyRemainingPct: claude.weeklyRemainingPct ?? (claude.windowType === "7d" ? claude.remainingPct ?? null : null),
        weeklyResetAt: claude.weeklyResetAt ?? (claude.windowType === "7d" ? claude.resetAt ?? null : null),
        weeklyKnown: Boolean(
          claude.weeklyKnown ||
            (claude.weeklyRemainingPct !== null && claude.weeklyRemainingPct !== undefined) ||
            (claude.windowType === "7d" && claude.remainingPct !== null && claude.remainingPct !== undefined)
        ),
        windowType: claude.windowType || "unknown",
        models: Array.isArray(claude.models) ? claude.models : [],
        tier: pctTier(claude.effectiveRemainingPct ?? claude.remainingPct)
      }
    },
    codex: {
      ...codex,
      mode: "percent",
      available: Boolean(codex.available),
      source: codex.source || (codex.available ? "live" : "unavailable"),
      tier: pctTier(codex.effectiveRemainingPct)
    },
    dsh: {
      ...dsh,
      mode: "metered",
      colonyCalls: Math.max(0, Number(dsh.colonyCalls || 0)),
      colonyTokens: Math.max(0, Number(dsh.colonyTokens || 0))
    }
  };
}

function buildQuotaRoutingAdvice(quotas, roleConfig = null) {
  const base = computeQuotaAwareRouting(quotas, roleConfig);
  const poolsObj = base?.pools && typeof base.pools === "object" ? base.pools : {};
  const abundantPools = [];
  const tightPools = [];
  for (const id of ["gemini", "claude", "codex"]) {
    const tier = poolsObj[id]?.tier;
    if (tier === "abundant") abundantPools.push(id);
    else if (tier === "tight") tightPools.push(id);
  }
  return {
    ...base,
    abundantPools,
    tightPools,
    summary: base?.summary || base?.recommendations?.[0] || "额度感知调度就绪：余量充裕引擎优先承接并行子任务"
  };
}

function readCurrentQuotasNonBlocking(store, colonyId = null) {
  // Always synchronous & non-blocking inside /api/state; single SQLite read shared with triggerQuotaRefresh
  const preloadedCache =
    store && typeof store.getAllQuotaCache === "function" ? store.getAllQuotaCache() : null;
  const raw = getCachedQuotas(store, { colonyId, preloadedCache });
  try {
    triggerQuotaRefresh(store, { force: false, colonyId, timeoutMs: 5000, preloadedCache });
  } catch {
    // Non-fatal
  }
  return enrichQuotaPools(raw);
}

function listColoniesWithCounts(store, limit = 30, { conversationId = "" } = {}) {
  const convId = typeof conversationId === "string" ? conversationId.trim() : "";
  let colonies = [];

  if (convId) {
    if (!hasColumn(store, "colonies", "conversation_id")) {
      return [];
    }
    try {
      if (typeof store.getColonyByConversation === "function") {
        colonies = (store.listColonies(limit, { conversationId: convId }) || []).filter(
          (c) => String(c.conversation_id || "") === convId
        );
      } else {
        colonies = prepareStoreStmt(
          store,
          "SELECT * FROM colonies WHERE conversation_id = ? ORDER BY updated_at DESC LIMIT ?"
        ).all(convId, limit);
      }
    } catch {
      colonies = [];
    }
  } else {
    colonies = store.listColonies(limit) || [];
  }

  if (!colonies.length) return [];

  const antCounts = new Map();
  const workingCounts = new Map();
  const doneCounts = new Map();
  const msgCounts = new Map();

  try {
    const ids = colonies.map((c) => c.id);
    if (ids.length === 1) {
      const antRow = prepareStoreStmt(
        store,
        "SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN state IN ('working', 'queued') THEN 1 ELSE 0 END), 0) AS busy, COALESCE(SUM(CASE WHEN state = 'done' THEN 1 ELSE 0 END), 0) AS done FROM ants WHERE colony_id = ?"
      ).get(ids[0]);
      if (antRow) {
        antCounts.set(ids[0], Number(antRow.total || 0));
        workingCounts.set(ids[0], Number(antRow.busy || 0));
        doneCounts.set(ids[0], Number(antRow.done || 0));
      }
      const msgRow = prepareStoreStmt(store, "SELECT COUNT(*) AS total FROM messages WHERE colony_id = ?").get(ids[0]);
      if (msgRow) {
        msgCounts.set(ids[0], Number(msgRow.total || 0));
      }
    } else {
      const placeholders = getInPlaceholders(ids.length);
      const antRows = prepareStoreStmt(
        store,
        `SELECT colony_id, COUNT(*) AS total, SUM(CASE WHEN state IN ('working', 'queued') THEN 1 ELSE 0 END) AS busy, SUM(CASE WHEN state = 'done' THEN 1 ELSE 0 END) AS done FROM ants WHERE colony_id IN (${placeholders}) GROUP BY colony_id`
      ).all(...ids);
      for (const r of antRows) {
        antCounts.set(r.colony_id, Number(r.total || 0));
        workingCounts.set(r.colony_id, Number(r.busy || 0));
        doneCounts.set(r.colony_id, Number(r.done || 0));
      }
      const msgRows = prepareStoreStmt(
        store,
        `SELECT colony_id, COUNT(*) AS total FROM messages WHERE colony_id IN (${placeholders}) GROUP BY colony_id`
      ).all(...ids);
      for (const r of msgRows) {
        msgCounts.set(r.colony_id, Number(r.total || 0));
      }
    }
  } catch {
    // Fallback gracefully if aggregate query fails
  }

  return colonies.map((c) => ({
    ...c,
    ant_count: antCounts.get(c.id) || 0,
    busy_ant_count: workingCounts.get(c.id) || 0,
    done_ant_count: doneCounts.get(c.id) || 0,
    message_count: msgCounts.get(c.id) || 0
  }));
}

function resolveColonyByConversation(store, convId, scopedColonies = []) {
  if (!convId || !hasColumn(store, "colonies", "conversation_id")) return null;
  try {
    if (typeof store.getColonyByConversation === "function") {
      const found = store.getColonyByConversation(convId);
      if (found && String(found.conversation_id || "") === convId) return found;
    } else {
      const row = prepareStoreStmt(
        store,
        "SELECT * FROM colonies WHERE conversation_id = ? ORDER BY updated_at DESC LIMIT 1"
      ).get(convId);
      if (row) return row;
    }
  } catch {
    // Fall back to already-scoped list
  }
  return scopedColonies[0] || null;
}

function mapMessageRow(r) {
  return {
    seq: r.seq,
    colony_id: r.colony_id,
    channel: r.channel || "main",
    sender: r.sender,
    sender_engine: r.sender_engine || "",
    sender_model: r.sender_model || "",
    recipient: r.recipient || "all",
    kind: r.kind || "post",
    summary: r.summary || "",
    content: r.content || "",
    refs: safeParseRefs(r.refs_json),
    duration_ms: Number(r.duration_ms || 0),
    total_tokens: Number(r.total_tokens || 0),
    created_at: Number(r.created_at || 0)
  };
}

function queryColonyMessages(store, colonyId, { channel = "", limit = 200, sinceHead = 0, beforeSeq = 0 } = {}) {
  const cap = Math.max(1, Math.min(500, Number(limit) || 200));
  const since = Math.max(0, Math.trunc(Number(sinceHead) || 0));
  const before = Math.max(0, Math.trunc(Number(beforeSeq) || 0));
  let rows;
  if (before > 0) {
    if (channel && channel !== "*" && channel !== "all") {
      rows = prepareStoreStmt(
        store,
        "SELECT * FROM (SELECT * FROM messages WHERE colony_id = ? AND channel = ? AND seq < ? ORDER BY seq DESC LIMIT ?) ORDER BY seq ASC"
      ).all(colonyId, channel, before, cap);
    } else {
      rows = prepareStoreStmt(
        store,
        "SELECT * FROM (SELECT * FROM messages WHERE colony_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?) ORDER BY seq ASC"
      ).all(colonyId, before, cap);
    }
  } else if (since > 0) {
    if (channel && channel !== "*" && channel !== "all") {
      rows = prepareStoreStmt(
        store,
        "SELECT * FROM messages WHERE colony_id = ? AND channel = ? AND seq > ? ORDER BY seq ASC LIMIT ?"
      ).all(colonyId, channel, since, cap);
    } else {
      rows = prepareStoreStmt(
        store,
        "SELECT * FROM messages WHERE colony_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?"
      ).all(colonyId, since, cap);
    }
  } else if (channel && channel !== "*" && channel !== "all") {
    rows = prepareStoreStmt(
      store,
      "SELECT * FROM (SELECT * FROM messages WHERE colony_id = ? AND channel = ? ORDER BY seq DESC LIMIT ?) ORDER BY seq ASC"
    ).all(colonyId, channel, cap);
  } else {
    rows = prepareStoreStmt(
      store,
      "SELECT * FROM (SELECT * FROM messages WHERE colony_id = ? ORDER BY seq DESC LIMIT ?) ORDER BY seq ASC"
    ).all(colonyId, cap);
  }
  return rows.map(mapMessageRow);
}

function queryHudMessages(store, colonyId, limit = 20) {
  const cap = Math.max(1, Math.min(50, Number(limit) || 20));
  const rows = prepareStoreStmt(
    store,
    `SELECT seq, colony_id, channel, sender, sender_engine, sender_model, recipient, kind,
            SUBSTR(COALESCE(summary, ''), 1, 160) AS summary,
            SUBSTR(COALESCE(content, ''), 1, 240) AS content,
            refs_json, duration_ms, total_tokens, created_at
     FROM (SELECT * FROM messages WHERE colony_id = ? ORDER BY seq DESC LIMIT ?)
     ORDER BY seq ASC`
  ).all(colonyId, cap);
  return rows.map(mapMessageRow);
}

function queryChannelCounts(store, colonyId) {
  try {
    const rows = prepareStoreStmt(
      store,
      "SELECT channel, COUNT(*) AS count FROM messages WHERE colony_id = ? GROUP BY channel ORDER BY count DESC, channel ASC"
    ).all(colonyId);
    return rows.map((r) => ({
      name: r.channel || "main",
      count: Number(r.count || 0)
    }));
  } catch {
    return [];
  }
}

function queryColonyTasks(store, colonyId, ants = [], messages = []) {
  const antByName = new Map(ants.map((a) => [a.name, a]));
  let rawTasks = [];
  try {
    if (typeof store.listTasks === "function") {
      rawTasks = store.listTasks(colonyId) || [];
    } else if (tableExists(store, "tasks")) {
      rawTasks = prepareStoreStmt(store, "SELECT * FROM tasks WHERE colony_id = ? ORDER BY created_at ASC").all(
        colonyId
      );
    }
  } catch {
    rawTasks = [];
  }

  if (Array.isArray(rawTasks) && rawTasks.length > 0) {
    return rawTasks.map((t) => {
      const channel = inferTaskChannel(t, antByName);
      const defGroup = DEFAULT_TASK_GROUPS[channel] || DEFAULT_TASK_GROUPS.main;
      const assignee = String(t.assignee || "");
      const ant = assignee ? antByName.get(assignee) : null;
      const roleFallback = ant?.role ? `${ant.role} · @${assignee}` : assignee ? `@${assignee} 子任务` : "未命名子任务";
      const taskId = String(t.task_id ?? t.id ?? "");
      const updatedAt = Number(t.updated_at || 0);
      return {
        task_id: taskId,
        colony_id: t.colony_id || colonyId,
        title: cleanTaskTitle(t.title, roleFallback, { taskId, updatedAt }),
        assignee,
        channel,
        group_id: String(t.group_id || "").trim() || defGroup.group_id,
        group_title: String(t.group_title || "").trim() || defGroup.group_title,
        group_desc: String(t.group_desc || "").trim() || defGroup.group_desc,
        status: String(t.status || "queued"),
        result_seq: Number(t.result_seq || 0) || null,
        created_at: Number(t.created_at || 0),
        updated_at: updatedAt
      };
    });
  }

  // Fallback: derive task list from non-killed worker ants for compatibility with pre-v1.1 colonies
  const lastSeqBySender = new Map();
  for (const m of messages) {
    if (m.sender) lastSeqBySender.set(m.sender, m.seq);
  }

  return ants
    .filter((a) => a.name !== "coordinator" && a.state !== "killed")
    .map((a) => {
      const st =
        a.state === "done"
          ? "done"
          : a.state === "working"
          ? "working"
          : a.state === "queued"
          ? "queued"
          : a.state === "error"
          ? "error"
          : "queued";
      const channel = String(a.channel || "code").trim().toLowerCase() || "code";
      const defGroup = DEFAULT_TASK_GROUPS[channel] || DEFAULT_TASK_GROUPS.main;
      const taskId = `ant:${a.name}`;
      const updatedAt = Number(a.updated_at || 0);
      return {
        task_id: taskId,
        colony_id: colonyId,
        title: cleanTaskTitle(`${a.role || "worker"} · @${a.name}`, `@${a.name}`, { taskId, updatedAt }),
        assignee: a.name,
        channel,
        group_id: defGroup.group_id,
        group_title: defGroup.group_title,
        group_desc: defGroup.group_desc,
        status: st,
        result_seq: st === "done" ? lastSeqBySender.get(a.name) || null : null,
        created_at: Number(a.created_at || 0),
        updated_at: updatedAt
      };
    });
}

function computeColonyProgress(store, colonyId, tasks = [], ants = []) {
  // Compute directly in a single O(n) pass when tasks or ants are already hydrated, avoiding redundant SQL queries
  if (Array.isArray(tasks) && tasks.length > 0) {
    let total = 0;
    let completed = 0;
    let working = 0;
    let queued = 0;
    let error = 0;
    let blocked = 0;
    let recovered = 0;
    for (const t of tasks) {
      const st = String(t.status || "").toLowerCase();
      if (st === "recovered") {
        recovered += 1;
        continue;
      }
      total += 1;
      if (st === "done" || st === "completed") completed += 1;
      else if (st === "working" || st === "running") working += 1;
      else if (st === "error" || st === "failed") error += 1;
      else if (st === "blocked") blocked += 1;
      else queued += 1;
    }
    const pct = total > 0 ? Math.round((completed / total) * 100) : recovered > 0 ? 100 : 0;
    return { total, completed, working, queued, error, blocked, recovered, pct };
  }

  try {
    if (typeof store.getProgress === "function") {
      const p = store.getProgress(colonyId);
      if (p && typeof p === "object") {
        const total = Math.max(0, Number(p.total || 0));
        const completed = Math.max(0, Number(p.completed ?? p.done ?? 0));
        const working = Math.max(0, Number(p.working || 0));
        const queued = Math.max(0, Number(p.queued || 0));
        const error = Math.max(0, Number(p.error || 0));
        const blocked = Math.max(0, Number(p.blocked || 0));
        const recovered = Math.max(0, Number(p.recovered || 0));
        const pct =
          p.pct !== undefined && Number.isFinite(Number(p.pct))
            ? Math.max(0, Math.min(100, Math.round(Number(p.pct))))
            : total > 0
              ? Math.round((completed / total) * 100)
              : recovered > 0
                ? 100
                : 0;
        return { total, completed, working, queued, error, blocked, recovered, pct };
      }
    }
  } catch {
    // Fall through to local derivation
  }

  let total = 0;
  let completed = 0;
  let working = 0;
  let queued = 0;
  let error = 0;
  for (const a of ants) {
    if (a.name === "coordinator" || a.state === "killed") continue;
    total += 1;
    const st = String(a.state || "").toLowerCase();
    if (st === "done" || st === "completed") completed += 1;
    else if (st === "working" || st === "running") working += 1;
    else if (st === "error" || st === "failed") error += 1;
    else queued += 1;
  }

  const pct = total > 0 ? Math.round((completed / total) * 100) : 0;
  return { total, completed, working, queued, error, blocked: 0, recovered: 0, pct };
}

function getRecoveredOnlyAntNames(tasks = []) {
  const activeErrorAssignees = new Set();
  const recoveredAssignees = new Set();
  for (const t of tasks || []) {
    const assignee = String(t?.assignee || "").trim();
    if (!assignee) continue;
    const st = String(t.status || "").toLowerCase();
    if (st === "error" || st === "failed") activeErrorAssignees.add(assignee);
    else if (st === "recovered") recoveredAssignees.add(assignee);
  }
  const resolvedOnly = new Set();
  for (const name of recoveredAssignees) {
    if (!activeErrorAssignees.has(name)) resolvedOnly.add(name);
  }
  return resolvedOnly;
}

function queryColonyIncidents(store, colonyId, limit = 50) {
  if (!store || !colonyId) return [];
  try {
    if (typeof store.listIncidents === "function") {
      return store.listIncidents(colonyId, limit) || [];
    }
    if (!tableExists(store, "incidents")) return [];
    return prepareStoreStmt(
      store,
      "SELECT * FROM incidents WHERE colony_id = ? ORDER BY created_at DESC, id DESC LIMIT ?"
    ).all(colonyId, limit);
  } catch {
    return [];
  }
}

function classifyAntEngine(ant) {
  const e = String(ant?.engine || "").trim().toLowerCase();
  const m = String(ant?.model || "").trim().toLowerCase();
  if (e === "codex" || m.startsWith("gpt-")) return "codex";
  if (e === "dsh" || m.includes("deepseek")) return "dsh";
  return "native";
}

function getEngineTokenStats(store, quotas, workerAnts = null, colonyId = null) {
  const cleanColonyId =
    typeof colonyId === "string" && colonyId.trim()
      ? colonyId.trim()
      : typeof quotas === "string" && quotas.trim()
        ? quotas.trim()
        : "";
  const effectiveQuotas = quotas && typeof quotas === "object" ? quotas : {};
  const stats = {
    native: { colonyTokens: 0, colonyCalls: 0, totalTokens: 0 },
    codex: { colonyTokens: 0, colonyCalls: 0, totalTokens: 0 },
    dsh: { colonyTokens: 0, colonyCalls: 0, totalTokens: 0 }
  };
  const totals = cleanColonyId
    ? prepareStoreStmt(
        store,
        "SELECT engine, model, SUM(COALESCE(total_tokens, 0)) AS tok FROM ants WHERE colony_id = ? GROUP BY engine, model"
      ).all(cleanColonyId)
    : prepareStoreStmt(
        store,
        "SELECT engine, model, SUM(COALESCE(total_tokens, 0)) AS tok FROM ants GROUP BY engine, model"
      ).all();
  for (const row of totals) stats[classifyAntEngine(row)].totalTokens += Number(row.tok || 0);
  for (const ant of workerAnts || []) {
    const engine = stats[classifyAntEngine(ant)];
    engine.colonyTokens += Number(ant.total_tokens || 0);
    engine.colonyCalls += Number(ant.turns || 0);
  }
  if (workerAnts) {
    stats.dsh.colonyTokens = Math.max(stats.dsh.colonyTokens, Number(effectiveQuotas.dsh?.colonyTokens || 0));
    stats.dsh.colonyCalls = Math.max(stats.dsh.colonyCalls, Number(effectiveQuotas.dsh?.colonyCalls || 0));
  }
  stats.dsh.totalTokens = Math.max(stats.dsh.totalTokens, Number(effectiveQuotas.dsh?.totalTokens || 0));
  return stats;
}

function getLatestMessageTokensByAnt(store, colonyId) {
  // SQLite takes total_tokens from the row with MAX(seq), which is unique within the colony.
  const rows = prepareStoreStmt(store, `
    SELECT sender, total_tokens, MAX(seq)
    FROM messages
    WHERE colony_id = ? AND total_tokens > 0
    GROUP BY sender
  `).all(colonyId);
  return new Map(rows.map((row) => [row.sender, Number(row.total_tokens)]));
}

function buildEmptyEngineSlots(maxCodex = DEFAULT_MAX_CODEX_CONCURRENCY) {
  return {
    native: { active: 0, unlimited: true, activeAnts: [] },
    codex: {
      active: 0,
      queued: 0,
      max: maxCodex,
      hardMax: HARD_MAX_CODEX_CONCURRENCY,
      activeAnts: [],
      queuedAnts: []
    },
    dsh: { active: 0, unlimited: true, activeAnts: [] }
  };
}

export function getStatePayload(data = {}, { mode = "standalone" } = {}) {
  const store = getRuntimeStore();
  const convId = typeof data.conversationId === "string" ? data.conversationId.trim() : "";
  const missingConversationId = mode === "sidecar" && !convId;
  const isolatedByConversation = Boolean(convId) || mode === "sidecar";
  const channelFilter = typeof data.channel === "string" ? data.channel.trim() : "";
  const requestedId =
    typeof data.colonyId === "string" && data.colonyId.trim() && data.colonyId.trim() !== "latest"
      ? data.colonyId.trim()
      : null;

  let activeColony = null;
  let acceptedRequestedId = null;

  if (!missingConversationId) {
    if (isolatedByConversation) {
      // Strict per-conversation isolation: NEVER leak colonies/messages from another conversation
      if (requestedId) {
        const found = store.getColony(requestedId);
        if (found && String(found.conversation_id || "") === convId) {
          activeColony = found;
          acceptedRequestedId = found.id;
        }
      }
      if (!activeColony) {
        activeColony = resolveColonyByConversation(store, convId);
      }
    } else {
      // Standalone browser mode (no conversationId): keep global fallback for dev/testing
      if (requestedId) {
        const found = store.getColony(requestedId);
        if (found) {
          activeColony = found;
          acceptedRequestedId = found.id;
        }
      }
      if (!activeColony) {
        activeColony = store.getColony(null);
      }
    }
  }

  // Process hostFocusEvent BEFORE clientStateRev short-circuit so focus switches are never swallowed!
  if (!missingConversationId && data?.hostFocusEvent === true) {
    if (activeColony) {
      recordSidecarHostFocus({
        conversationId: convId || String(activeColony.conversation_id || ""),
        colonyId: activeColony.id
      });
      broadcastRealtimeStreams();
    } else if (convId) {
      recordSidecarHostFocus({ conversationId: convId, colonyId: "" });
      broadcastRealtimeStreams();
    }
  }

  const localVersion = getCachedPluginVersion();
  const uiMtime = getHtmlMtimeMs();
  const autoUpdateEnabled = readAutoUpdateEnabled(store);
  const codexAutoArchive = readCodexAutoArchiveEnabled(store);
  const storeRevision = readStoreRevision(store);
  const quotaRevision = readQuotaRevision(store);
  const stateRev = buildStateRev({
    mode,
    convId,
    activeColonyId: activeColony?.id || "none",
    acceptedRequestedId: acceptedRequestedId || "auto",
    channelFilter,
    storeRevision,
    quotaRevision,
    uiMtime,
    autoUpdateEnabled,
    codexAutoArchive
  });
  const staticRev = getStaticRevision(localVersion);

  const rawBeforeSeq = data?.beforeSeq;
  const parsedBeforeSeq =
    rawBeforeSeq !== undefined && rawBeforeSeq !== null && rawBeforeSeq !== ""
      ? Math.trunc(Number(rawBeforeSeq))
      : 0;
  const hasBeforeSeq = Number.isInteger(parsedBeforeSeq) && parsedBeforeSeq > 0;
  const clientStateRev = typeof data?.clientStateRev === "string" ? data.clientStateRev.trim() : "";

  if (clientStateRev && clientStateRev === stateRev && !hasBeforeSeq) {
    maybeTriggerBackgroundQuotaRefresh(store, activeColony?.id || null);
    const nowMs = Date.now();
    return {
      ok: true,
      unchanged: true,
      stateRev,
      staticRev,
      pluginVersion: localVersion,
      uiMtime,
      timestamp: new Date(nowMs).toISOString(),
      serverTime: nowMs
    };
  }

  const clientStaticRev = typeof data?.clientStaticRev === "string" ? data.clientStaticRev.trim() : "";
  const omitStatic = Boolean(clientStaticRev && clientStaticRev === staticRev);
  const staticFields = omitStatic
    ? { staticOmitted: true }
    : {
        configStages: CONFIG_STAGES,
        recommendedPresets: RECOMMENDED_PRESETS,
        recommendedChoicesByMode: RECOMMENDED_CHOICES_BY_MODE,
        modelCatalog: getCachedModelCatalog(),
        roleShortTags: ROLE_SHORT_TAGS || {},
        roleExpertTitles: ROLE_EXPERT_TITLES
      };

  // Strict embedded isolation: in sidecar mode without conversationId, REFUSE global fallback!
  if (missingConversationId) {
    const quotas = readCurrentQuotasNonBlocking(store, null);
    const roleConfig = store.getGlobalRoleConfig();
    const quotaRoutingAdvice = buildQuotaRoutingAdvice(quotas, roleConfig);
    const nowMs = Date.now();
    return {
      ok: true,
      timestamp: nowMs,
      serverTime: nowMs,
      stateRev,
      staticRev,
      uiMtime,
      pluginVersion: localVersion,
      autoUpdateEnabled,
      codexAutoArchive,
      mode,
      dbPath: store.dbPath,
      conversationId: "",
      isolatedByConversation: true,
      missingConversationId: true,
      selectedColonyId: null,
      followingLatest: true,
      colonies: [],
      colony: null,
      configConfirmed: false,
      roleConfig,
      ...staticFields,
      ants: [],
      tasks: [],
      progress: { total: 0, completed: 0, working: 0, queued: 0, error: 0, blocked: 0, recovered: 0, pct: 0 },
      incidents: [],
      messages: [],
      channels: [],
      head: 0,
      nextCursor: 0,
      hasMore: false,
      incremental: false,
      unchanged: false,
      quotas,
      cacheStats: emptyCacheStats(),
      engineTokenStats: getEngineTokenStats(store, quotas),
      quotaRoutingAdvice,
      codexBackpressure: readCodexBackpressureActive(store),
      codexConcurrency: {
        activeCodex: 0,
        queuedCodex: 0,
        maxCodexConcurrency: DEFAULT_MAX_CODEX_CONCURRENCY,
        hardMax: HARD_MAX_CODEX_CONCURRENCY,
        activeAnts: [],
        queuedAnts: []
      },
      engineSlots: buildEmptyEngineSlots(DEFAULT_MAX_CODEX_CONCURRENCY),
      summary: {
        totalAnts: 0,
        workingAnts: 0,
        queuedAnts: 0,
        waitingAnts: 0,
        doneAnts: 0,
        errorAnts: 0,
        killedAnts: 0,
        totalMessages: 0,
        totalTokens: 0
      }
    };
  }

  const colonies = listColoniesWithCounts(store, 30, { conversationId: convId });
  if (!activeColony && isolatedByConversation && colonies.length > 0) {
    activeColony = colonies[0];
  }

  if (!activeColony) {
    const quotas = readCurrentQuotasNonBlocking(store, null);
    const roleConfig = store.getGlobalRoleConfig();
    const quotaRoutingAdvice = buildQuotaRoutingAdvice(quotas, roleConfig);
    const nowMs = Date.now();
    return {
      ok: true,
      timestamp: nowMs,
      serverTime: nowMs,
      stateRev,
      staticRev,
      uiMtime,
      pluginVersion: localVersion,
      autoUpdateEnabled,
      codexAutoArchive,
      mode,
      dbPath: store.dbPath,
      conversationId: convId,
      isolatedByConversation,
      missingConversationId: false,
      selectedColonyId: null,
      followingLatest: true,
      colonies: isolatedByConversation ? [] : colonies,
      colony: null,
      configConfirmed: false,
      roleConfig,
      ...staticFields,
      ants: [],
      tasks: [],
      progress: { total: 0, completed: 0, working: 0, queued: 0, error: 0, blocked: 0, recovered: 0, pct: 0 },
      incidents: [],
      messages: [],
      channels: [],
      head: 0,
      nextCursor: 0,
      hasMore: false,
      incremental: false,
      unchanged: false,
      quotas,
      cacheStats: emptyCacheStats(),
      engineTokenStats: getEngineTokenStats(store, quotas),
      quotaRoutingAdvice,
      codexBackpressure: readCodexBackpressureActive(store),
      codexConcurrency: {
        activeCodex: 0,
        queuedCodex: 0,
        maxCodexConcurrency: DEFAULT_MAX_CODEX_CONCURRENCY,
        hardMax: HARD_MAX_CODEX_CONCURRENCY,
        activeAnts: [],
        queuedAnts: []
      },
      engineSlots: buildEmptyEngineSlots(DEFAULT_MAX_CODEX_CONCURRENCY),
      summary: {
        totalAnts: 0,
        workingAnts: 0,
        queuedAnts: 0,
        waitingAnts: 0,
        doneAnts: 0,
        errorAnts: 0,
        killedAnts: 0,
        totalMessages: 0,
        totalTokens: 0
      }
    };
  }

  const ants = store.listAnts(activeColony.id);
  const rawLimit = Number.isFinite(Number(data.limit)) ? Math.trunc(Number(data.limit)) : 200;
  const limit = Math.max(1, Math.min(500, rawLimit || 200));
  const head = store.getLatestSeq(activeColony.id);

  // Support lightweight incremental message polling via sinceHead & history paging via beforeSeq
  const rawSinceHead = data.sinceHead;
  const parsedSinceHead =
    rawSinceHead !== undefined && rawSinceHead !== null && rawSinceHead !== ""
      ? Math.trunc(Number(rawSinceHead))
      : 0;
  const clientColonyId = typeof data.clientColonyId === "string" ? data.clientColonyId.trim() : "";
  const canIncremental =
    !hasBeforeSeq &&
    Number.isInteger(parsedSinceHead) &&
    parsedSinceHead > 0 &&
    (!clientColonyId || clientColonyId === activeColony.id);

  let messages = [];
  let incremental = false;
  let unchanged = false;
  let hasMore = false;
  let nextCursor = head;

  if (hasBeforeSeq) {
    messages = queryColonyMessages(store, activeColony.id, {
      channel: channelFilter,
      limit,
      beforeSeq: parsedBeforeSeq
    });
    const firstSeq = messages.length ? Number(messages[0].seq || 0) : 0;
    hasMore = messages.length >= limit && firstSeq > 1;
    nextCursor = head;
  } else if (canIncremental) {
    incremental = true;
    if (head <= parsedSinceHead) {
      messages = [];
      unchanged = head === parsedSinceHead;
      hasMore = false;
      nextCursor = head;
    } else {
      messages = queryColonyMessages(store, activeColony.id, {
        channel: channelFilter,
        limit,
        sinceHead: parsedSinceHead
      });
      const lastReturnedSeq = messages.length ? Number(messages[messages.length - 1].seq || 0) : parsedSinceHead;
      hasMore = messages.length >= limit && lastReturnedSeq < head;
      nextCursor = hasMore ? lastReturnedSeq : head;
    }
  } else {
    messages = queryColonyMessages(store, activeColony.id, { channel: channelFilter, limit });
    const lastReturnedSeq = messages.length ? Number(messages[messages.length - 1].seq || 0) : 0;
    hasMore = false;
    nextCursor = Math.max(head, lastReturnedSeq);
  }

  const channels = queryChannelCounts(store, activeColony.id);
  const channelMap = new Map(channels.map((c) => [c.name, c.count]));
  for (const a of ants) {
    const ch = a.channel || "main";
    if (!channelMap.has(ch)) channelMap.set(ch, 0);
  }
  const mergedChannels = Array.from(channelMap.entries())
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => {
      if (a.name === "main") return -1;
      if (b.name === "main") return 1;
      return b.count - a.count || a.name.localeCompare(b.name);
    });

  const tasks = queryColonyTasks(store, activeColony.id, ants, messages);
  const progress = computeColonyProgress(store, activeColony.id, tasks, ants);
  const incidents = queryColonyIncidents(store, activeColony.id, 50);
  const recoveredOnlyAnts = getRecoveredOnlyAntNames(tasks);

  const maxCodexConcurrency = Math.max(
    1,
    Math.min(HARD_MAX_CODEX_CONCURRENCY, Number(activeColony.max_codex_concurrency) || DEFAULT_MAX_CODEX_CONCURRENCY)
  );

  // Single-pass aggregation over ants for slots, tokens, and state counters
  const activeNativeNames = [];
  const activeCodexNames = [];
  const queuedCodexNames = [];
  const activeDshNames = [];
  let totalTokens = 0;
  let workingAnts = 0;
  let queuedAnts = 0;
  let waitingAnts = 0;
  let doneAnts = 0;
  let errorAnts = 0;
  let killedAnts = 0;

  for (const a of ants) {
    totalTokens += Math.max(0, Number(a.total_tokens || 0));
    const st = a.state;
    if (st === "working") workingAnts += 1;
    else if (st === "queued") queuedAnts += 1;
    else if (st === "waiting") waitingAnts += 1;
    else if (st === "done") doneAnts += 1;
    else if (st === "error") {
      if (!recoveredOnlyAnts.has(a.name)) errorAnts += 1;
      else waitingAnts += 1;
    } else if (st === "killed") killedAnts += 1;

    if (a.name !== "coordinator") {
      const eng = classifyAntEngine(a);
      if (eng === "native" && st === "working") activeNativeNames.push(a.name);
      else if (eng === "codex" && st === "working") activeCodexNames.push(a.name);
      else if (eng === "codex" && st === "queued") queuedCodexNames.push(a.name);
      else if (eng === "dsh" && st === "working") activeDshNames.push(a.name);
    }
  }

  let totalMessages = 0;
  for (const c of channels) totalMessages += c.count;

  const quotas = readCurrentQuotasNonBlocking(store, activeColony.id);
  const workerAnts = ants.filter((ant) => ant.name !== "coordinator");
  const engineTokenStats = getEngineTokenStats(store, quotas, workerAnts, activeColony.id);
  const latestMessageTokens = getLatestMessageTokensByAnt(store, activeColony.id);
  const cacheStats = computeCacheStats(ants);
  const roleState = store.getColonyRoleConfig(activeColony.id);
  const quotaRoutingAdvice = buildQuotaRoutingAdvice(quotas, roleState.config);
  const nowMs = Date.now();

  return {
    ok: true,
    timestamp: nowMs,
    serverTime: nowMs,
    stateRev,
    staticRev,
    uiMtime,
    pluginVersion: localVersion,
    autoUpdateEnabled,
    codexAutoArchive,
    mode,
    dbPath: store.dbPath,
    conversationId: convId,
    isolatedByConversation,
    missingConversationId: false,
    selectedColonyId: acceptedRequestedId,
    followingLatest: !acceptedRequestedId,
    colonies,
    colony: activeColony,
    configConfirmed: roleState.confirmed,
    roleConfig: roleState.config,
    ...staticFields,
    ants: ants.map((ant) => enrichAntPayload(ant, latestMessageTokens)),
    tasks,
    progress,
    incidents,
    messages,
    channels: mergedChannels,
    head,
    nextCursor,
    hasMore,
    incremental,
    unchanged,
    quotas,
    cacheStats,
    engineTokenStats,
    quotaRoutingAdvice,
    codexBackpressure: readCodexBackpressureActive(store),
    codexConcurrency: {
      activeCodex: activeCodexNames.length,
      queuedCodex: queuedCodexNames.length,
      maxCodexConcurrency,
      hardMax: HARD_MAX_CODEX_CONCURRENCY,
      activeAnts: activeCodexNames,
      queuedAnts: queuedCodexNames
    },
    engineSlots: {
      native: {
        active: activeNativeNames.length,
        unlimited: true,
        activeAnts: activeNativeNames
      },
      codex: {
        active: activeCodexNames.length,
        queued: queuedCodexNames.length,
        max: maxCodexConcurrency,
        hardMax: HARD_MAX_CODEX_CONCURRENCY,
        activeAnts: activeCodexNames,
        queuedAnts: queuedCodexNames
      },
      dsh: {
        active: activeDshNames.length,
        unlimited: true,
        activeAnts: activeDshNames
      }
    },
    summary: {
      totalAnts: ants.length,
      workingAnts,
      queuedAnts,
      waitingAnts,
      doneAnts,
      errorAnts,
      killedAnts,
      totalMessages,
      totalTokens
    }
  };
}

export function handleSelectColony(data = {}, { mode = "standalone" } = {}) {
  const convId = typeof data.conversationId === "string" ? data.conversationId.trim() : "";
  const hostFocusEvent = data?.hostFocusEvent === true;
  const rawId = data.colonyId;
  if (rawId === undefined || rawId === null || rawId === "" || rawId === "latest") {
    return getStatePayload({ conversationId: convId, hostFocusEvent }, { mode });
  }
  if (mode === "sidecar" && !convId) {
    return { ok: false, status: 403, error: "Missing conversationId in embedded sidecar mode" };
  }
  if (typeof rawId !== "string") {
    return { ok: false, status: 400, error: "Field 'colonyId' must be a string" };
  }
  const trimmed = rawId.trim();
  const store = getRuntimeStore();
  const found = store.getColony(trimmed);
  if (!found) {
    return { ok: false, status: 404, error: `Colony '${trimmed}' not found` };
  }
  if (convId && String(found.conversation_id || "") !== convId) {
    return { ok: false, status: 403, error: `Colony '${trimmed}' does not belong to this conversation` };
  }
  return getStatePayload({ colonyId: found.id, conversationId: convId, hostFocusEvent }, { mode });
}

export async function handleRefreshQuotas(data = {}, { mode = "standalone" } = {}) {
  const store = getRuntimeStore();
  const convId = typeof data.conversationId === "string" ? data.conversationId.trim() : "";
  const requestedId = typeof data.colonyId === "string" && data.colonyId.trim() ? data.colonyId.trim() : null;

  let colonyId = null;
  if (convId) {
    if (requestedId) {
      const found = store.getColony(requestedId);
      if (found && String(found.conversation_id || "") === convId) {
        colonyId = found.id;
      }
    }
    if (!colonyId) {
      colonyId = resolveColonyByConversation(store, convId)?.id || null;
    }
  } else if (mode !== "sidecar") {
    colonyId = requestedId || store.getColony(null)?.id || null;
  }

  let timedOut = false;
  let refreshed = null;
  let timer = null;
  try {
    refreshed = await Promise.race([
      refreshQuotas(store, { force: true, colonyId, timeoutMs: 5000 }).catch(() => null),
      new Promise((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve(null);
        }, QUOTA_MANUAL_TIMEOUT_MS);
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }

  _localQuotaWriteRev += 1;
  _hudStateMemo.clear();
  const quotas = enrichQuotaPools(refreshed || getCachedQuotas(store, { colonyId }));
  const roleCfg = colonyId ? store.getColonyRoleConfig(colonyId).config : store.getGlobalRoleConfig();
  const quotaRoutingAdvice = buildQuotaRoutingAdvice(quotas, roleCfg);
  broadcastRealtimeStreams();

  return {
    ok: true,
    mode,
    timestamp: Date.now(),
    timedOut,
    quotas,
    quotaRoutingAdvice
  };
}

function scheduleSidecarRestart(result, mode) {
  if (result.status !== "updated" || result.reloadMode !== "hot_sidecar" ||
      mode !== "sidecar" || process.env.SIDECAR_FORCE_HTTP === "1") return result;
  if (!_restartScheduled) {
    _restartScheduled = true;
    setTimeout(() => {
      closeAllHudStreamClients();
      closeActiveHudProcess();
      closeRuntimeStore();
      process.exit(0);
    }, 400).unref?.();
  }
  return { ...result, autoRestarting: true };
}

export async function handleVersionCheck(
  data = {},
  { mode = "standalone", store = null, versionChecker = defaultVersionChecker, pluginRoot = PLUGIN_ROOT } = {}
) {
  const s = store || getRuntimeStore();
  const checkMode = data?.mode === "auto" ? "auto" : "manual";
  const fresh = Boolean(data?.fresh);
  const check = await versionChecker(checkMode, { fresh });
  const autoUpdateEnabled = readAutoUpdateEnabled(s);

  let autoUpdateResult = null;
  if (
    autoUpdateEnabled &&
    check?.status === "update" &&
    Date.now() - _autoUpdateLastAttemptAt > 10 * 60_000
  ) {
    _autoUpdateLastAttemptAt = Date.now();
    autoUpdateResult = await handlePluginUpdate({ mode, pluginRoot, versionChecker });
  }

  return {
    ...check,
    autoUpdateEnabled,
    ...(autoUpdateResult ? { autoUpdateResult } : {})
  };
}

export function handleAutoUpdateToggle(data = {}, { store = null } = {}) {
  const s = store || getRuntimeStore();
  if (typeof data?.enabled !== "boolean") {
    return { ok: false, status: 400, error: "Field 'enabled' must be a boolean" };
  }
  s.setSetting(AUTO_UPDATE_SETTING_KEY, data.enabled ? "true" : "false");
  bumpLocalSidecarWriteRev();
  broadcastRealtimeStreams();
  return { ok: true, enabled: readAutoUpdateEnabled(s) };
}

export async function handlePluginUpdate({
  mode = "standalone", versionChecker = defaultVersionChecker, pluginRoot = PLUGIN_ROOT
} = {}) {
  const result = await applyPluginUpdate({ pluginRoot, checkVersion: versionChecker });
  return scheduleSidecarRestart(result, mode);
}

export function handleRoleConfigUpdate(data = {}, { mode = "standalone", store: injectedStore = null } = {}) {
  const s = injectedStore || getRuntimeStore();
  const convId = typeof data.conversationId === "string" ? data.conversationId.trim() : "";
  const requestedId = typeof data.colonyId === "string" && data.colonyId.trim() ? data.colonyId.trim() : null;

  if (mode === "sidecar" && !convId) {
    return { ok: false, status: 403, error: "Missing conversationId in embedded sidecar mode" };
  }

  let targetColony = null;
  if (convId) {
    if (requestedId) {
      const found = s.getColony(requestedId);
      if (found) {
        if (String(found.conversation_id || "") !== convId) {
          return { ok: false, status: 403, error: `Colony '${requestedId}' does not belong to this conversation` };
        }
        targetColony = found;
      }
    }
    if (!targetColony) {
      targetColony = typeof s.getColonyByConversation === "function" ? s.getColonyByConversation(convId) : null;
    }
  } else if (requestedId) {
    const found = s.getColony(requestedId);
    if (!found) {
      return { ok: false, status: 404, error: `Colony '${requestedId}' not found` };
    }
    targetColony = found;
  } else {
    targetColony = s.getColony(null);
  }

  const baseCfg = targetColony ? s.getColonyRoleConfig(targetColony.id).config : s.getGlobalRoleConfig();
  const nextMode =
    data.mode !== undefined
      ? String(data.mode).trim().toLowerCase() === "performance"
        ? "performance"
        : "economy"
      : baseCfg.mode;
  const shouldApplyPreset = Boolean(data.applyPreset);
  const presetBase = shouldApplyPreset ? buildDefaultRoleConfig(nextMode) : baseCfg;
  const mergedRoles = { ...(presetBase.roles || {}) };
  if (data.roles && typeof data.roles === "object" && !Array.isArray(data.roles)) {
    for (const [stageId, val] of Object.entries(data.roles)) {
      if (val && typeof val === "object") {
        mergedRoles[stageId] = val;
      }
    }
  }
  const nextCfg = normalizeRoleConfig({
    mode: nextMode,
    lowQuotaFallback:
      data.lowQuotaFallback !== undefined ? Boolean(data.lowQuotaFallback) : baseCfg.lowQuotaFallback,
    requireConfirmEachNewColony:
      data.requireConfirmEachNewColony !== undefined
        ? Boolean(data.requireConfirmEachNewColony)
        : baseCfg.requireConfirmEachNewColony,
    configuredOnce: true,
    updatedAt: Date.now(),
    roles: mergedRoles
  });

  if (typeof data.codexAutoArchive === "boolean" && typeof s.setSetting === "function") {
    s.setSetting("codex_auto_archive", data.codexAutoArchive ? "true" : "false");
  }

  if (data.saveAsDefault !== false) {
    s.setGlobalRoleConfig(nextCfg);
  }

  let confirmed = false;
  if (targetColony) {
    const shouldConfirm = data.confirm !== false;
    const res = s.confirmColonyRoleConfig(targetColony.id, nextCfg, { confirmed: shouldConfirm });
    confirmed = Boolean(res?.confirmed);
    if (confirmed && typeof s.postMessage === "function") {
      const r = nextCfg.roles;
      s.postMessage({
        colonyId: targetColony.id,
        channel: "main",
        sender: "coordinator",
        senderEngine: "native",
        senderModel: "Antigravity Coordinator",
        recipient: "all",
        kind: "decision",
        content: `[看板配置] 已更新并确认工蚁模型配置（${nextCfg.mode === "performance" ? "性能优先" : "节省优先"}${shouldApplyPreset ? " · 一键推荐" : ""}）：架构 ${r.architect.model} | 编码 ${r["coder-native"].model} + ${r["coder-codex"].model} | 终审 ${r["verifier-native"].model} + ${r["verifier-codex"].model}`
      });
    }
  }

  bumpLocalSidecarWriteRev();
  const quotas = readCurrentQuotasNonBlocking(s, targetColony?.id || null);
  const quotaRoutingAdvice = buildQuotaRoutingAdvice(quotas, nextCfg);
  broadcastRealtimeStreams();

  return {
    ok: true,
    colonyId: targetColony?.id || null,
    configConfirmed: confirmed,
    codexAutoArchive: readCodexAutoArchiveEnabled(s),
    roleConfig: nextCfg,
    configStages: CONFIG_STAGES,
    recommendedPresets: RECOMMENDED_PRESETS,
    recommendedChoicesByMode: RECOMMENDED_CHOICES_BY_MODE,
    modelCatalog: getCachedModelCatalog(),
    quotaRoutingAdvice
  };
}

function buildEmptyEngineTokenStats() {
  return {
    native: { tokens: 0, active: 0, queued: 0, error: 0, total: 0 },
    codex: { tokens: 0, active: 0, queued: 0, error: 0, total: 0 },
    dsh: { tokens: 0, active: 0, queued: 0, error: 0, total: 0 },
    totalTokens: 0
  };
}

function computeEngineTokenStats(ants = [], tasks = []) {
  const stats = buildEmptyEngineTokenStats();
  const recoveredOnlyAnts = getRecoveredOnlyAntNames(tasks);
  for (const a of ants) {
    const tok = Math.max(0, Number(a.total_tokens || 0));
    stats.totalTokens += tok;
    const eng = classifyAntEngine(a);
    const bucket = stats[eng] || stats.native;
    bucket.tokens += tok;
    if (a.name !== "coordinator" && a.state !== "killed") {
      bucket.total += 1;
      if (a.state === "working") bucket.active += 1;
      else if (a.state === "queued") bucket.queued += 1;
      else if (a.state === "error" && !recoveredOnlyAnts.has(a.name)) bucket.error += 1;
    }
  }
  return stats;
}

function listHudColoniesWithActivity(store, limit = 30) {
  const rawColonies = store.listColonies(limit) || [];
  if (!rawColonies.length) return [];

  const ids = rawColonies.map((c) => c.id);
  const placeholders = getInPlaceholders(ids.length);

  const antStats = new Map();
  const taskStats = new Map();
  const msgStats = new Map();

  try {
    const antRows = prepareStoreStmt(
      store,
      `SELECT colony_id,
        COALESCE(SUM(CASE WHEN name != 'coordinator' AND state = 'working' THEN 1 ELSE 0 END), 0) AS working_cnt,
        COALESCE(SUM(CASE WHEN name != 'coordinator' AND state = 'queued' THEN 1 ELSE 0 END), 0) AS queued_cnt,
        COALESCE(SUM(CASE WHEN name != 'coordinator' AND state = 'error' THEN 1 ELSE 0 END), 0) AS error_cnt,
        COALESCE(MAX(updated_at), 0) AS max_updated_at
      FROM ants WHERE colony_id IN (${placeholders}) GROUP BY colony_id`
    ).all(...ids);
    for (const r of antRows) {
      antStats.set(r.colony_id, {
        workingCount: Number(r.working_cnt || 0),
        queuedCount: Number(r.queued_cnt || 0),
        errorCount: Number(r.error_cnt || 0),
        maxUpdatedAt: Number(r.max_updated_at || 0)
      });
    }
  } catch {}

  if (tableExists(store, "tasks")) {
    try {
      const taskRows = prepareStoreStmt(
        store,
        `SELECT colony_id,
          COALESCE(SUM(CASE WHEN status != 'recovered' THEN 1 ELSE 0 END), 0) AS total_cnt,
          COALESCE(SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END), 0) AS done_cnt,
          COALESCE(SUM(CASE WHEN status = 'working' THEN 1 ELSE 0 END), 0) AS working_cnt,
          COALESCE(SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END), 0) AS error_cnt,
          COALESCE(SUM(CASE WHEN status = 'recovered' THEN 1 ELSE 0 END), 0) AS recovered_cnt,
          COALESCE(MAX(updated_at), 0) AS max_updated_at
        FROM tasks WHERE colony_id IN (${placeholders}) GROUP BY colony_id`
      ).all(...ids);
      for (const r of taskRows) {
        taskStats.set(r.colony_id, {
          totalTasks: Number(r.total_cnt || 0),
          completedTasks: Number(r.done_cnt || 0),
          workingTasks: Number(r.working_cnt || 0),
          errorTasks: Number(r.error_cnt || 0),
          recoveredTasks: Number(r.recovered_cnt || 0),
          maxUpdatedAt: Number(r.max_updated_at || 0)
        });
      }
    } catch {}
  }

  try {
    const msgRows = prepareStoreStmt(
      store,
      `SELECT colony_id, COALESCE(MAX(created_at), 0) AS max_created_at FROM messages WHERE colony_id IN (${placeholders}) GROUP BY colony_id`
    ).all(...ids);
    for (const r of msgRows) {
      msgStats.set(r.colony_id, Number(r.max_created_at || 0));
    }
  } catch {}

  const summaries = rawColonies.map((c) => {
    const a = antStats.get(c.id) || { workingCount: 0, queuedCount: 0, errorCount: 0, maxUpdatedAt: 0 };
    const t = taskStats.get(c.id) || {
      totalTasks: 0,
      completedTasks: 0,
      workingTasks: 0,
      errorTasks: 0,
      recoveredTasks: 0,
      maxUpdatedAt: 0
    };
    const mAt = msgStats.get(c.id) || 0;
    const lastActivityAt = Math.max(Number(c.updated_at || 0), a.maxUpdatedAt, t.maxUpdatedAt, mAt);
    const effectiveErrorCount = t.totalTasks > 0 || t.recoveredTasks > 0 ? t.errorTasks : a.errorCount;
    return {
      raw: c,
      isWorking: a.workingCount > 0 || t.workingTasks > 0,
      summary: {
        id: c.id,
        title: c.title,
        goal: c.goal || "",
        conversationId: c.conversation_id || "",
        status: c.status || "active",
        configConfirmed: Number(c.config_confirmed || 0) === 1,
        updatedAt: lastActivityAt,
        workingCount: a.workingCount,
        queuedCount: a.queuedCount,
        errorCount: effectiveErrorCount,
        completedTasks: t.completedTasks,
        totalTasks: t.totalTasks,
        recoveredTasks: t.recoveredTasks
      }
    };
  });

  summaries.sort((x, y) => {
    const xActive = x.isWorking ? 1 : 0;
    const yActive = y.isWorking ? 1 : 0;
    if (xActive !== yActive) return yActive - xActive;
    return y.summary.updatedAt - x.summary.updatedAt;
  });

  return summaries;
}

export function getHudPingPayload({ mode = "standalone" } = {}) {
  return {
    ok: true,
    version: getCachedPluginVersion(),
    pid: process.pid,
    mode,
    serverTime: Date.now()
  };
}

export function getHudStatePayload(data = {}, { mode = "standalone" } = {}) {
  const store = getRuntimeStore();
  const requestedMode = String(data?.followMode || "auto").trim().toLowerCase() === "locked" ? "locked" : "auto";
  const requestedColonyId = typeof data?.colonyId === "string" ? data.colonyId.trim() : "";
  const requestedConvId = typeof data?.conversationId === "string" ? data.conversationId.trim() : "";
  const focusConvId = _lastSidecarHostFocus.conversationId || "";
  const focusColonyId = _lastSidecarHostFocus.colonyId || "";
  const storeRevision = readStoreRevision(store);
  const quotaRevision = readQuotaRevision(store);
  const pluginVersion = getCachedPluginVersion();

  const memoKey = `${store.dbPath}|${requestedMode}|${requestedColonyId}|${requestedConvId}|${focusConvId}|${focusColonyId}|s:${storeRevision}|q:${quotaRevision}|v:${pluginVersion}`;
  const memoHit = _hudStateMemo.get(memoKey);
  if (memoHit) {
    maybeTriggerBackgroundQuotaRefresh(store, memoHit.followedColonyId || null);
    return {
      ...memoHit,
      serverTime: Date.now()
    };
  }

  const ranked = listHudColoniesWithActivity(store, 30);
  const colonies = ranked.map((r) => r.summary);

  let effectiveFollowMode = "auto";
  let activeColony = null;

  if (requestedMode === "locked" && requestedColonyId) {
    const found = store.getColony(requestedColonyId);
    if (found) {
      activeColony = found;
      effectiveFollowMode = "locked";
    }
  }

  if (!activeColony && ranked.length > 0) {
    // Auto-follow priority:
    // (1) colonies with active working ants/tasks first (tie-break by latest activity, then focused conversation)
    // (2) else focused conversation's colony from lastSidecarHostFocus if valid
    // (3) else most recently updated colony
    let chosen = ranked[0];
    if (chosen.isWorking) {
      const tieConvId = requestedConvId || focusConvId;
      if (tieConvId) {
        const samePriorityConv = ranked.find(
          (item) =>
            item.isWorking &&
            item.summary.updatedAt === chosen.summary.updatedAt &&
            item.summary.conversationId === tieConvId
        );
        if (samePriorityConv) chosen = samePriorityConv;
      }
    } else {
      let focusedMatch = null;
      if (focusColonyId) {
        focusedMatch =
          ranked.find(
            (item) =>
              item.summary.id === focusColonyId &&
              (!focusConvId || item.summary.conversationId === focusConvId)
          ) || null;
      }
      if (!focusedMatch && focusConvId) {
        focusedMatch = ranked.find((item) => item.summary.conversationId === focusConvId) || null;
      }
      if (!focusedMatch && requestedConvId) {
        focusedMatch = ranked.find((item) => item.summary.conversationId === requestedConvId) || null;
      }
      if (focusedMatch) chosen = focusedMatch;
    }
    activeColony = chosen.raw;
    effectiveFollowMode = "auto";
  }

  const serverTime = Date.now();
  let result;

  if (!activeColony) {
    result = {
      ok: true,
      followMode: "auto",
      followedColonyId: null,
      followedTitle: "",
      configConfirmed: false,
      pluginVersion,
      serverTime,
      colony: null,
      progress: { total: 0, completed: 0, working: 0, queued: 0, error: 0, blocked: 0, recovered: 0, pct: 0 },
      incidents: [],
      codexBackpressure: readCodexBackpressureActive(store),
      ants: [],
      tasks: [],
      messages: [],
      quotas: readCurrentQuotasNonBlocking(store, null),
      cacheStats: emptyCacheStats(),
      engineTokenStats: buildEmptyEngineTokenStats(),
      colonies: []
    };
  } else {
    const ants = store.listAnts(activeColony.id);
    const messages = queryHudMessages(store, activeColony.id, 20);
    const tasks = queryColonyTasks(store, activeColony.id, ants, messages);
    const progress = computeColonyProgress(store, activeColony.id, tasks, ants);
    const incidents = queryColonyIncidents(store, activeColony.id, 5);
    const quotas = readCurrentQuotasNonBlocking(store, activeColony.id);
    const cacheStats = computeCacheStats(ants);
    const engineTokenStats = computeEngineTokenStats(ants, tasks);
    const recoveredOnlyAnts = getRecoveredOnlyAntNames(tasks);

    if (!colonies.some((c) => c.id === activeColony.id)) {
      colonies.unshift({
        id: activeColony.id,
        title: activeColony.title,
        goal: activeColony.goal || "",
        conversationId: activeColony.conversation_id || "",
        status: activeColony.status || "active",
        configConfirmed: Number(activeColony.config_confirmed || 0) === 1,
        updatedAt: Number(activeColony.updated_at || serverTime),
        workingCount: ants.filter((a) => a.name !== "coordinator" && a.state === "working").length,
        queuedCount: ants.filter((a) => a.name !== "coordinator" && a.state === "queued").length,
        errorCount:
          progress.total > 0 || progress.recovered > 0
            ? progress.error
            : ants.filter((a) => a.name !== "coordinator" && a.state === "error" && !recoveredOnlyAnts.has(a.name)).length,
        completedTasks: progress.completed,
        totalTasks: progress.total,
        recoveredTasks: progress.recovered
      });
    }

    result = {
      ok: true,
      followMode: effectiveFollowMode,
      followedColonyId: activeColony.id,
      followedTitle: activeColony.title || activeColony.id,
      configConfirmed: Number(activeColony.config_confirmed || 0) === 1,
      pluginVersion,
      serverTime,
      colony: activeColony,
      progress,
      incidents,
      codexBackpressure: readCodexBackpressureActive(store),
      ants: ants.map((ant) => enrichAntPayload(ant)),
      tasks,
      messages,
      quotas,
      cacheStats,
      engineTokenStats,
      colonies
    };
  }

  if (_hudStateMemo.size >= HUD_STATE_MEMO_MAX) {
    const oldest = _hudStateMemo.keys().next().value;
    if (oldest !== undefined) _hudStateMemo.delete(oldest);
  }
  _hudStateMemo.set(memoKey, result);
  return result;
}

export async function handleHudLaunch(
  data = {},
  { mode = "standalone", apiBase = "", launcher = launchFloatingHud, ensureBridge = ensureHudHttpBridge } = {}
) {
  const store = getRuntimeStore();
  let colonyId = sanitizeHudColonyId(data?.colonyId);
  if (!colonyId && typeof data?.conversationId === "string" && data.conversationId.trim()) {
    const col = resolveColonyByConversation(store, data.conversationId.trim());
    if (col?.id) colonyId = sanitizeHudColonyId(col.id);
  }
  const theme = normalizeHudTheme(data?.theme);
  const skin = normalizeHudSkin(data?.skin);

  let effectiveApiBase = typeof apiBase === "string" ? apiBase.trim() : "";
  if (!effectiveApiBase) {
    const bridge = await ensureBridge({
      createServer: () => createStandaloneServer({ closeStoreOnClose: false })
    });
    effectiveApiBase = bridge.apiBase;
  }

  return launcher({
    apiBase: effectiveApiBase,
    colonyId,
    theme,
    skin,
    preferBrowser: Boolean(data?.preferBrowser)
  });
}

export function shouldUseSidecarApp(env = process.env, hasSdk = false) {
  if (!hasSdk) return false;
  if (env.SIDECAR_FORCE_HTTP === "1") return false;
  return Boolean(
    typeof env.ANTIGRAVITY_LS_ADDRESS === "string" &&
      env.ANTIGRAVITY_LS_ADDRESS.trim() &&
      typeof env.ANTIGRAVITY_CSRF_TOKEN === "string" &&
      env.ANTIGRAVITY_CSRF_TOKEN.trim() &&
      typeof env.ANTIGRAVITY_SIDECAR_WEB_PORT === "string" &&
      env.ANTIGRAVITY_SIDECAR_WEB_PORT.trim()
  );
}

export function resolveStandalonePort(env = process.env) {
  const candidates = [env.ANT_COLONY_PORT, env.PORT, env.ANTIGRAVITY_SIDECAR_WEB_PORT];
  for (const raw of candidates) {
    if (raw !== undefined && String(raw).trim() !== "") {
      const n = Number(raw);
      if (Number.isInteger(n) && n >= 0 && n <= 65535) return n;
    }
  }
  return DEFAULT_STANDALONE_PORT;
}

function normalizeBodyObject(raw) {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) return null;
  return raw;
}

function resolveSafeAssetPath(urlPathname) {
  if (!urlPathname.startsWith("/assets/")) return null;
  let relativePath;
  try {
    relativePath = decodeURIComponent(urlPathname.slice("/assets/".length));
  } catch {
    return null;
  }
  if (/[\0\\]/.test(relativePath) ||
      relativePath.split("/").some((segment) => segment === ".." || segment === ".") ||
      (process.platform === "win32" && relativePath.includes(":"))) {
    return { forbidden: true };
  }
  const contentType = ASSET_MIME_TYPES[path.extname(relativePath).toLowerCase()];
  if (!contentType) return null;
  const candidate = path.resolve(ASSETS_DIR, relativePath);
  if (!candidate.startsWith(ASSETS_DIR + path.sep)) return { forbidden: true };

  try {
    const realAssetsRoot = fs.realpathSync(ASSETS_DIR);
    const absPath = fs.realpathSync(candidate);
    if (!absPath.startsWith(realAssetsRoot + path.sep)) return { forbidden: true };
    return fs.statSync(absPath).isFile() ? { absPath, contentType } : null;
  } catch {
    return null;
  }
}

function* listAssetRoutes(directory = ASSETS_DIR, prefix = "/assets/") {
  let entries;
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true });
  } catch (err) {
    if (err?.code === "ENOENT") return;
    throw err;
  }
  // Walk directory entries explicitly because recursive readdir follows Windows junctions.
  for (const entry of entries) {
    const route = prefix + encodeURIComponent(entry.name);
    if (entry.isDirectory()) {
      yield* listAssetRoutes(path.join(directory, entry.name), route + "/");
    } else if (entry.isFile() && ASSET_MIME_TYPES[path.extname(entry.name).toLowerCase()]) {
      yield route;
    }
  }
}

export function registerSidecarRoutes(app, SidecarResponse = null) {
  const makeError = (status, error) =>
    SidecarResponse
      ? new SidecarResponse(JSON.stringify({ ok: false, error }), {
          contentType: "application/json; charset=utf-8",
          status
        })
      : { ok: false, status, error };

  app.page("/", () => {
    const bundle = getHtmlBundle();
    if (SidecarResponse) {
      return new SidecarResponse(bundle.text, {
        contentType: "text/html; charset=utf-8",
        status: 200,
        headers: {
          "Cache-Control": "no-cache",
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy": HTML_CSP,
          ...(bundle.etag ? { ETag: bundle.etag } : {})
        }
      });
    }
    return bundle.text;
  });

  app.page("/hud", () => {
    const bundle = getHudHtmlBundle();
    if (SidecarResponse) {
      return new SidecarResponse(bundle.text, {
        contentType: "text/html; charset=utf-8",
        status: 200,
        headers: {
          "Cache-Control": "no-cache",
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy": HTML_CSP,
          ...(bundle.etag ? { ETag: bundle.etag } : {})
        }
      });
    }
    return bundle.text;
  });

  app.page("/hud-worker.js", () => {
    const bundle = getHudWorkerBundle();
    if (SidecarResponse) {
      return new SidecarResponse(bundle.text, {
        contentType: "application/javascript; charset=utf-8",
        status: 200,
        headers: {
          "Cache-Control": "no-cache",
          "X-Content-Type-Options": "nosniff",
          ...(bundle.etag ? { ETag: bundle.etag } : {})
        }
      });
    }
    return bundle.text;
  });

  if (SidecarResponse) {
    for (const route of listAssetRoutes()) {
      app.page(route, () => {
        const asset = resolveSafeAssetPath(route);
        if (asset?.forbidden) return makeError(403, "Forbidden asset path");
        if (!asset) return makeError(404, "Asset not found");
        const entry = getCachedAssetEntry(asset.absPath);
        if (!entry) return makeError(404, "Asset not found");
        return new SidecarResponse(entry.buf, {
          contentType: asset.contentType,
          status: 200,
          headers: { ...ASSET_HEADERS, ETag: entry.etag }
        });
      });
    }
  }

  app.api("/api/hud/ping", () => getHudPingPayload({ mode: "sidecar" }), "GET");

  // POST-only /api/* routes so sidecar_sdk enforces X-Sidecar-Token authentication
  app.api(
    "/api/state",
    (rawData) => {
      const data = normalizeBodyObject(rawData);
      if (!data) return makeError(400, "Request body must be a JSON object");
      return getStatePayload(data, { mode: "sidecar" });
    },
    "POST"
  );

  app.api(
    "/api/select",
    (rawData) => {
      const data = normalizeBodyObject(rawData);
      if (!data) return makeError(400, "Request body must be a JSON object");
      const res = handleSelectColony(data, { mode: "sidecar" });
      if (res.ok === false && res.status) return makeError(res.status, res.error);
      return res;
    },
    "POST"
  );

  app.api(
    "/api/refresh-quotas",
    async (rawData) => {
      const data = normalizeBodyObject(rawData);
      if (!data) return makeError(400, "Request body must be a JSON object");
      return await handleRefreshQuotas(data, { mode: "sidecar" });
    },
    "POST"
  );

  app.api(
    "/api/version",
    async (rawData) => {
      const data = normalizeBodyObject(rawData);
      if (!data) return makeError(400, "Request body must be a JSON object");
      return await handleVersionCheck(data, { mode: "sidecar" });
    },
    "POST"
  );

  app.api(
    "/api/auto-update",
    (rawData) => {
      const data = normalizeBodyObject(rawData);
      if (!data) return makeError(400, "Request body must be a JSON object");
      const res = handleAutoUpdateToggle(data);
      if (res.ok === false && res.status) return makeError(res.status, res.error);
      return res;
    },
    "POST"
  );

  app.api(
    "/api/update",
    async (rawData) => {
      const data = normalizeBodyObject(rawData);
      if (!data) return makeError(400, "Request body must be a JSON object");
      return await handlePluginUpdate({ mode: "sidecar" });
    },
    "POST"
  );

  app.api(
    "/api/role-config",
    (rawData) => {
      const data = normalizeBodyObject(rawData);
      if (!data) return makeError(400, "Request body must be a JSON object");
      const res = handleRoleConfigUpdate(data, { mode: "sidecar" });
      if (res.ok === false && res.status) return makeError(res.status, res.error);
      return res;
    },
    "POST"
  );

  app.api(
    "/api/hud/state",
    (rawData) => {
      const data = normalizeBodyObject(rawData);
      if (!data) return makeError(400, "Request body must be a JSON object");
      return getHudStatePayload(data, { mode: "sidecar" });
    },
    "POST"
  );

  app.api(
    "/api/hud/launch",
    async (rawData) => {
      const data = normalizeBodyObject(rawData);
      if (!data) return makeError(400, "Request body must be a JSON object");
      const res = await handleHudLaunch(data, { mode: "sidecar" });
      if (res.ok === false) return makeError(res.status || 500, res.error || "Failed to launch Floating HUD");
      return res;
    },
    "POST"
  );
}

function parseHostHeader(hostHeader) {
  if (!hostHeader || typeof hostHeader !== "string") return null;
  const trimmed = hostHeader.trim().toLowerCase();
  if (!trimmed) return null;

  // Match [::1] or [::1]:port
  const ipv6 = trimmed.match(/^\[(::1)\](?::(\d+))?$/);
  if (ipv6) {
    const port = ipv6[2] || "80";
    const portNum = Number(port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return null;
    return { hostname: "::1", port: String(portNum) };
  }

  // Match 127.0.0.1[:port] or localhost[:port]
  const v4 = trimmed.match(/^(127\.0\.0\.1|localhost)(?::(\d+))?$/);
  if (v4) {
    const port = v4[2] || "80";
    const portNum = Number(port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return null;
    return { hostname: v4[1], port: String(portNum) };
  }

  return null;
}

export function isAllowedLoopbackHost(hostHeader) {
  return parseHostHeader(hostHeader) !== null;
}

export function isAllowedOrigin(originHeader, hostHeader) {
  if (!originHeader) return true;
  if (typeof originHeader !== "string") return false;
  const hostInfo = parseHostHeader(hostHeader);
  if (!hostInfo) return false;
  try {
    const u = new URL(originHeader);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    const originHost = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (originHost !== "127.0.0.1" && originHost !== "localhost" && originHost !== "::1") {
      return false;
    }
    const originPort = u.port || (u.protocol === "https:" ? "443" : "80");
    return originHost === hostInfo.hostname && originPort === hostInfo.port;
  } catch {
    return false;
  }
}

function isJsonContentType(req) {
  const ct = String(req.headers["content-type"] || "");
  return /^\s*application\/json(?:\s*;.*)?$/i.test(ct);
}

function sendJson(res, status, payload, extraHeaders = {}) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
    ...extraHeaders
  });
  res.end(JSON.stringify(payload));
}

function readBoundedJsonBody(req, res, maxBytes = MAX_REQUEST_BODY_BYTES) {
  return new Promise((resolve) => {
    const chunks = [];
    let bytes = 0;
    let settled = false;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const onData = (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buf.length;
      if (bytes > maxBytes) {
        req.off("data", onData);
        if (res && !res.headersSent) {
          res.writeHead(413, {
            "Content-Type": "application/json; charset=utf-8",
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "no-store",
            Connection: "close"
          });
          res.end(JSON.stringify({ ok: false, error: "Request body too large" }), () => {
            try {
              req.destroy();
            } catch {}
          });
        } else {
          try {
            req.destroy();
          } catch {}
        }
        finish({ ok: false, status: 413, error: "Request body too large", handled: true });
        return;
      }
      chunks.push(buf);
    };

    req.on("data", onData);

    req.on("end", () => {
      if (settled) return;
      const rawText = Buffer.concat(chunks).toString("utf8").trim();
      if (!rawText) {
        finish({ ok: true, data: {} });
        return;
      }
      try {
        const parsed = JSON.parse(rawText);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          finish({ ok: false, status: 400, error: "Request body must be a JSON object" });
          return;
        }
        finish({ ok: true, data: parsed });
      } catch {
        finish({ ok: false, status: 400, error: "Invalid JSON body" });
      }
    });

    req.on("error", () => {
      finish({ ok: false, status: 400, error: "Failed to read request body" });
    });
  });
}

function validateSidecarStreamToken(req, url, expectedToken) {
  const cleanExpected = typeof expectedToken === "string" ? expectedToken.trim() : "";
  if (!cleanExpected) return true;
  const direct = String(req.headers["x-sidecar-token"] || url.searchParams.get("token") || "").trim();
  if (direct && direct === cleanExpected) return true;
  const referer = req.headers.referer;
  if (typeof referer === "string" && referer.trim()) {
    try {
      const refUrl = new URL(referer);
      if (isAllowedOrigin(refUrl.origin, req.headers.host)) {
        const refTok = String(refUrl.searchParams.get("token") || "").trim();
        if (refTok && refTok === cleanExpected) return true;
      }
    } catch {}
  }
  return false;
}

function handleStaticAndStreamHttpRoutes(
  req,
  res,
  url,
  rawPathname,
  { srv, mode = "standalone", sidecarToken = "" } = {}
) {
  if (/^\/assets[/\\]/.test(rawPathname) || url.pathname.startsWith("/assets/")) {
    if (req.method !== "GET") {
      sendJson(res, 405, { ok: false, error: "Method Not Allowed: use GET" }, { Allow: "GET" });
      return true;
    }
    const asset = resolveSafeAssetPath(rawPathname);
    if (asset?.forbidden) {
      sendJson(res, 403, { ok: false, error: "Forbidden asset path" });
      return true;
    }
    const entry = asset ? getCachedAssetEntry(asset.absPath) : null;
    if (!entry) {
      sendJson(res, 404, { ok: false, error: "Asset not found" });
      return true;
    }
    serveBufferedWithEtag(req, res, {
      rawBuf: entry.buf,
      gzipBuf: null,
      etag: entry.etag,
      contentType: asset.contentType,
      headers: ASSET_HEADERS
    });
    return true;
  }

  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
    const bundle = getHtmlBundle();
    serveBufferedWithEtag(req, res, {
      rawBuf: bundle.rawBuf,
      gzipBuf: bundle.gzipBuf,
      etag: bundle.etag,
      contentType: "text/html; charset=utf-8",
      headers: {
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-cache",
        "Content-Security-Policy": HTML_CSP
      }
    });
    return true;
  }

  if (req.method === "GET" && (url.pathname === "/hud" || url.pathname === "/hud.html")) {
    const bundle = getHudHtmlBundle();
    serveBufferedWithEtag(req, res, {
      rawBuf: bundle.rawBuf,
      gzipBuf: bundle.gzipBuf,
      etag: bundle.etag,
      contentType: "text/html; charset=utf-8",
      headers: {
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-cache",
        "Content-Security-Policy": HTML_CSP
      }
    });
    return true;
  }

  if (req.method === "GET" && url.pathname === "/hud-worker.js") {
    const bundle = getHudWorkerBundle();
    serveBufferedWithEtag(req, res, {
      rawBuf: bundle.rawBuf,
      gzipBuf: bundle.gzipBuf,
      etag: bundle.etag,
      contentType: "application/javascript; charset=utf-8",
      headers: {
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-cache"
      }
    });
    return true;
  }

  if (url.pathname === "/api/state/stream") {
    if (req.method !== "GET") {
      sendJson(res, 405, { ok: false, error: "Method Not Allowed: use GET" }, { Allow: "GET" });
      return true;
    }
    if (!validateSidecarStreamToken(req, url, sidecarToken)) {
      sendJson(res, 401, { ok: false, error: "Unauthorized: invalid or missing sidecar token" });
      return true;
    }
    const convId = String(url.searchParams.get("conversationId") || "").trim();
    if (mode === "sidecar") {
      if (!convId || !SAFE_STREAM_CONV_ID_RE.test(convId)) {
        sendJson(res, 403, { ok: false, error: "Missing or invalid conversationId in embedded sidecar mode" });
        return true;
      }
    } else if (convId && !SAFE_STREAM_CONV_ID_RE.test(convId)) {
      sendJson(res, 400, { ok: false, error: "Invalid conversationId parameter" });
      return true;
    }
    if (_stateStreamClients.size >= STATE_STREAM_MAX_CLIENTS) {
      sendJson(res, 503, { ok: false, error: "Too many state stream clients" });
      return true;
    }
    const streamParams = {
      conversationId: convId,
      colonyId: sanitizeHudColonyId(url.searchParams.get("colonyId") || ""),
      channel: String(url.searchParams.get("channel") || "").trim()
    };
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-store, must-revalidate",
      Connection: "keep-alive",
      "X-Content-Type-Options": "nosniff",
      "X-Accel-Buffering": "no"
    });
    res.flushHeaders?.();
    const client = {
      srv,
      res,
      mode,
      params: streamParams,
      lastStateRev: "",
      lastSentAt: 0
    };
    _stateStreamClients.add(client);
    const cleanup = () => removeStateStreamClient(client);
    req.on("close", cleanup);
    res.on("close", cleanup);
    res.on("error", cleanup);
    pushStateStreamClient(client, Date.now(), { force: true });
    ensureStateStreamTimer();
    ensureDbWalWatcher();
    return true;
  }

  if (url.pathname === "/api/hud/stream") {
    if (req.method !== "GET") {
      sendJson(res, 405, { ok: false, error: "Method Not Allowed: use GET" }, { Allow: "GET" });
      return true;
    }
    if (mode === "sidecar" && !validateSidecarStreamToken(req, url, sidecarToken)) {
      sendJson(res, 401, { ok: false, error: "Unauthorized: invalid or missing sidecar token" });
      return true;
    }
    if (_hudStreamClients.size >= HUD_STREAM_MAX_CLIENTS) {
      sendJson(res, 503, { ok: false, error: "Too many HUD stream clients" });
      return true;
    }
    const streamParams = {
      followMode: url.searchParams.get("followMode") || "auto",
      colonyId: sanitizeHudColonyId(url.searchParams.get("colonyId") || ""),
      conversationId: String(url.searchParams.get("conversationId") || "").trim()
    };
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-store, must-revalidate",
      Connection: "keep-alive",
      "X-Content-Type-Options": "nosniff",
      "X-Accel-Buffering": "no"
    });
    res.flushHeaders?.();
    const client = {
      srv,
      res,
      mode,
      params: streamParams,
      lastSignature: "",
      lastSentAt: 0
    };
    _hudStreamClients.add(client);
    const cleanup = () => removeHudStreamClient(client);
    req.on("close", cleanup);
    res.on("close", cleanup);
    res.on("error", cleanup);
    pushHudStreamClient(client, Date.now(), { force: true });
    ensureHudStreamTimer();
    ensureDbWalWatcher();
    return true;
  }

  return false;
}

export function attachSidecarHttpEnhancements(
  srv,
  { mode = "sidecar", sidecarToken = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || "" } = {}
) {
  if (!srv || typeof srv.listeners !== "function") return srv;
  const baseListeners = srv.listeners("request");
  srv.removeAllListeners("request");
  srv.on("request", (req, res) => {
    try {
      if (!isAllowedLoopbackHost(req.headers.host)) {
        sendJson(res, 403, { ok: false, error: "Forbidden host header" });
        return;
      }
      if (!isAllowedOrigin(req.headers.origin, req.headers.host)) {
        sendJson(res, 403, { ok: false, error: "Cross-origin request blocked" });
        return;
      }
      let url;
      try {
        url = new URL(req.url || "/", `http://${req.headers.host}`);
      } catch {
        sendJson(res, 400, { ok: false, error: "Invalid request URL" });
        return;
      }
      const rawPathname = (req.url || "/").replace(/^https?:\/\/[^/\\?#]+/i, "").split(/[?#]/, 1)[0];
      if (handleStaticAndStreamHttpRoutes(req, res, url, rawPathname, { srv, mode, sidecarToken })) {
        return;
      }
      for (const listener of baseListeners) {
        listener.call(srv, req, res);
      }
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, error: err?.message || "Internal server error" });
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });
  srv.on("close", () => {
    closeStreamClientsForServer(srv);
  });
  return srv;
}

export function createStandaloneServer({
  closeStoreOnClose = true,
  mode = "standalone",
  sidecarToken = ""
} = {}) {
  getRuntimeStore();
  const srv = http.createServer(async (req, res) => {
    try {
      if (!isAllowedLoopbackHost(req.headers.host)) {
        sendJson(res, 403, { ok: false, error: "Forbidden host header" });
        return;
      }
      if (!isAllowedOrigin(req.headers.origin, req.headers.host)) {
        sendJson(res, 403, { ok: false, error: "Cross-origin request blocked" });
        return;
      }

      let url;
      try {
        url = new URL(req.url || "/", `http://${req.headers.host}`);
      } catch {
        sendJson(res, 400, { ok: false, error: "Invalid request URL" });
        return;
      }

      // WHATWG URL normalizes dot segments before routing. Inspect the original target as well.
      const rawPathname = (req.url || "/").replace(/^https?:\/\/[^/\\?#]+/i, "").split(/[?#]/, 1)[0];
      if (handleStaticAndStreamHttpRoutes(req, res, url, rawPathname, { srv, mode, sidecarToken })) {
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/hud/ping") {
        sendJson(res, 200, getHudPingPayload({ mode }));
        return;
      }

      if (req.method === "GET" && url.pathname === "/preload.js") {
        res.writeHead(200, {
          "Content-Type": "application/javascript; charset=utf-8",
          "X-Content-Type-Options": "nosniff",
          "Cache-Control": "no-store"
        });
        res.end("/* standalone http mode */\n");
        return;
      }

      if (req.method === "GET" && url.pathname === "/health") {
        sendJson(res, 200, {
          ok: true,
          mode,
          version: getCachedPluginVersion(),
          autoUpdateEnabled: readAutoUpdateEnabled(getRuntimeStore()),
          dbPath: getRuntimeStore().dbPath
        });
        return;
      }

      if (
        url.pathname === "/api/state" ||
        url.pathname === "/api/select" ||
        url.pathname === "/api/refresh-quotas" ||
        url.pathname === "/api/version" ||
        url.pathname === "/api/auto-update" ||
        url.pathname === "/api/update" ||
        url.pathname === "/api/role-config" ||
        url.pathname === "/api/hud/state" ||
        url.pathname === "/api/hud/launch"
      ) {
        if (req.method !== "POST") {
          sendJson(res, 405, { ok: false, error: "Method Not Allowed: use POST" }, { Allow: "POST" });
          return;
        }
        if (mode === "sidecar" && !validateSidecarStreamToken(req, url, sidecarToken)) {
          sendJson(res, 401, { ok: false, error: "Unauthorized: invalid or missing sidecar token" });
          return;
        }
        if (!isJsonContentType(req)) {
          sendJson(res, 415, { ok: false, error: "Unsupported Media Type: Content-Type must be application/json" });
          return;
        }
        const parsed = await readBoundedJsonBody(req, res);
        if (!parsed.ok) {
          if (!parsed.handled && !res.headersSent) {
            sendJson(res, parsed.status, { ok: false, error: parsed.error });
          }
          return;
        }
        if (url.pathname === "/api/state") {
          sendJson(res, 200, getStatePayload(parsed.data, { mode }));
          return;
        }
        if (url.pathname === "/api/select") {
          const selectRes = handleSelectColony(parsed.data, { mode });
          sendJson(res, selectRes.ok === false && selectRes.status ? selectRes.status : 200, selectRes);
          return;
        }
        if (url.pathname === "/api/refresh-quotas") {
          const refreshRes = await handleRefreshQuotas(parsed.data, { mode });
          sendJson(res, 200, refreshRes);
          return;
        }
        if (url.pathname === "/api/version") {
          const verRes = await handleVersionCheck(parsed.data, { mode });
          sendJson(res, 200, verRes);
          return;
        }
        if (url.pathname === "/api/auto-update") {
          const toggleRes = handleAutoUpdateToggle(parsed.data);
          sendJson(res, toggleRes.ok === false && toggleRes.status ? toggleRes.status : 200, toggleRes);
          return;
        }
        if (url.pathname === "/api/update") {
          const updRes = await handlePluginUpdate({ mode });
          sendJson(res, 200, updRes);
          return;
        }
        if (url.pathname === "/api/role-config") {
          const cfgRes = handleRoleConfigUpdate(parsed.data, { mode });
          sendJson(res, cfgRes.ok === false && cfgRes.status ? cfgRes.status : 200, cfgRes);
          return;
        }
        if (url.pathname === "/api/hud/state") {
          sendJson(res, 200, getHudStatePayload(parsed.data, { mode }));
          return;
        }
        if (url.pathname === "/api/hud/launch") {
          const hostInfo = parseHostHeader(req.headers.host);
          const reqHost = hostInfo
            ? `${hostInfo.hostname === "::1" ? "[::1]" : hostInfo.hostname}:${hostInfo.port}`
            : String(req.headers.host || "").trim();
          const launchRes = await handleHudLaunch(parsed.data, {
            mode,
            apiBase: mode === "standalone" ? `http://${reqHost}` : ""
          });
          sendJson(res, launchRes.ok === false ? launchRes.status || 500 : 200, launchRes);
          return;
        }
      }

      sendJson(res, 404, { ok: false, error: "Not Found" });
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, error: err?.message || "Internal server error" });
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });

  const origSrvClose = srv.close.bind(srv);
  srv.close = (cb) => {
    closeStreamClientsForServer(srv);
    return origSrvClose(cb);
  };

  srv.on("close", () => {
    closeStreamClientsForServer(srv);
    if (closeStoreOnClose) {
      closeRuntimeStore();
    }
  });

  return srv;
}

// NTFS Junction / symlink canonical path check (preserve!)
function canonicalPath(p) {
  const resolved = path.resolve(String(p || ""));
  try {
    return fs.realpathSync(resolved).toLowerCase();
  } catch {
    return resolved.toLowerCase();
  }
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  canonicalPath(process.argv[1]) === canonicalPath(__selfPath);

if (isDirectRun) {
  let SidecarApp = null;
  let SidecarResponse = null;

  try {
    const userSdkPath = path.join(os.homedir(), ".gemini", "config", "node_modules", "sidecar_sdk", "index.mjs");
    const sdkModule = await import(pathToFileURL(userSdkPath).href);
    SidecarApp = sdkModule.SidecarApp || null;
    SidecarResponse = sdkModule.Response || null;
  } catch {
    try {
      const sdkModule = await import("sidecar_sdk");
      SidecarApp = sdkModule.SidecarApp || null;
      SidecarResponse = sdkModule.Response || null;
    } catch {
      // Standalone HTTP fallback
    }
  }

  const useSidecar = shouldUseSidecarApp(process.env, Boolean(SidecarApp));

  if (useSidecar) {
    getRuntimeStore();
    const app = new SidecarApp();
    registerSidecarRoutes(app, SidecarResponse);

    let shuttingDown = false;
    const shutdownCleanly = async (code = 0) => {
      if (shuttingDown) return;
      shuttingDown = true;
      closeAllHudStreamClients();
      closeActiveHudProcess();
      try {
        await closeHudHttpBridge();
      } catch {}
      closeRuntimeStore();
      try {
        await app.close?.();
      } catch {}
      process.exit(code);
    };
    process.once("SIGTERM", () => void shutdownCleanly(0));
    process.once("SIGINT", () => void shutdownCleanly(0));

    const sidecarServer = await app.run();
    attachSidecarHttpEnhancements(sidecarServer, {
      mode: "sidecar",
      sidecarToken: process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || ""
    });
    console.log("[ant-colony sidecar] registered and running");
  } else {
    const port = resolveStandalonePort(process.env);
    const server = createStandaloneServer();

    let shuttingDown = false;
    const shutdownCleanly = () => {
      if (shuttingDown) return;
      shuttingDown = true;
      closeAllHudStreamClients();
      closeActiveHudProcess();
      server.close(() => {
        closeRuntimeStore();
        process.exit(0);
      });
    };
    process.once("SIGTERM", shutdownCleanly);
    process.once("SIGINT", shutdownCleanly);

    server.listen(port, "127.0.0.1", () => {
      const addr = server.address();
      const boundPort = typeof addr === "object" && addr ? addr.port : port;
      console.log(`[ant-colony board] standalone server listening at http://127.0.0.1:${boundPort}`);
    });
  }
}
