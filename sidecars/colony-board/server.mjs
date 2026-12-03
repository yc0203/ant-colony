// Ant Colony Board Sidecar Server v1.3 (Zero-dependency ESM: SidecarApp + Standalone 127.0.0.1 HTTP dual mode)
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

const storeModule = await import("../../server/store.mjs");
const { ColonyStore, resolveColonyDbPath } = storeModule;
const storeSanitizeTaskTitle =
  typeof storeModule.sanitizeTaskTitle === "function" ? storeModule.sanitizeTaskTitle : null;
const {
  CONFIG_STAGES,
  RECOMMENDED_CHOICES_BY_MODE,
  RECOMMENDED_PRESETS,
  ROLE_SHORT_TAGS,
  buildDefaultRoleConfig,
  computeQuotaAwareRouting,
  getConfigurableModelCatalog,
  normalizeRoleConfig
} = await import("../../server/routing.mjs");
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

const __selfPath = path.resolve(fileURLToPath(import.meta.url));
const __dirname = path.dirname(__selfPath);
const PLUGIN_ROOT = path.resolve(__dirname, "../..");
const HTML_FILE = path.join(__dirname, "index.html");
const MAX_REQUEST_BODY_BYTES = 64 * 1024;
const HARD_MAX_CODEX_CONCURRENCY = 4;
const DEFAULT_MAX_CODEX_CONCURRENCY = 3;
const DEFAULT_STANDALONE_PORT = 39420;
const QUOTA_MANUAL_TIMEOUT_MS = 7_500;
const AUTO_UPDATE_SETTING_KEY = "auto_update_enabled";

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
let _cachedHtml = "";
let _cachedHtmlMtimeMs = -1;
let _lastHtmlMtimeMs = -1;
let _htmlMtimeCheckedAt = 0;
let _cachedPluginVersion = "";
let _pluginVersionCheckedAt = 0;
let _pluginJsonMtimeMs = -1;
let _cachedModelCatalog = null;
let _cachedModelCatalogKey = "";
let _cachedModelCatalogAt = 0;
const _schemaCheckCache = new WeakMap();

const HTML_MTIME_TTL_MS = 500;
const PLUGIN_VERSION_TTL_MS = 2000;
const MODEL_CATALOG_TTL_MS = 10_000;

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
  _cachedPluginVersion = readLocalVersion(PLUGIN_ROOT) || "1.3.6";
  return _cachedPluginVersion;
}

function getCachedModelCatalog() {
  const now = Date.now();
  const key = String(process.env.CODEX_HOME || "");
  if (_cachedModelCatalog && _cachedModelCatalogKey === key && now - _cachedModelCatalogAt < MODEL_CATALOG_TTL_MS) {
    return _cachedModelCatalog;
  }
  _cachedModelCatalog = getConfigurableModelCatalog();
  _cachedModelCatalogKey = key;
  _cachedModelCatalogAt = now;
  return _cachedModelCatalog;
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
  return store.db.prepare(sql);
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
  if (_runtimeStore) {
    try {
      _runtimeStore.close();
    } catch {}
    _runtimeStore = null;
  }
}

function getHtmlContent() {
  try {
    const stat = fs.statSync(HTML_FILE);
    if (stat.mtimeMs !== _cachedHtmlMtimeMs || !_cachedHtml) {
      _cachedHtml = fs.readFileSync(HTML_FILE, "utf8");
      _cachedHtmlMtimeMs = stat.mtimeMs;
    }
    return _cachedHtml;
  } catch (err) {
    return `<!DOCTYPE html><html lang="zh-CN"><body><pre>Failed to load index.html: ${String(err?.message || err)}</pre></body></html>`;
  }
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
  const cache = getStoreSchemaCache(store);
  const key = `col:${tableName}:${columnName}`;
  if (cache.has(key)) return cache.get(key);
  try {
    const rows = store.db.prepare(`PRAGMA table_info(${tableName})`).all();
    const exists = rows.some((r) => r && r.name === columnName);
    cache.set(key, exists);
    return exists;
  } catch {
    return false;
  }
}

function cleanTaskTitle(raw, fallback = "执行子任务") {
  const fb = String(fallback || "执行子任务").trim() || "执行子任务";
  let s = String(raw || "");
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

  if (!s) return fb;
  const firstClause = s.split(/\n|[。！？;；]|(?:\.\s+)/)[0]?.trim() || s;
  const clean = firstClause.replace(/^[-•·\d.)\s]+/, "").trim() || fb;
  return clean.length > 48 ? `${clean.slice(0, 47)}…` : clean;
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
      const placeholders = ids.map(() => "?").join(",");
      const antRows = store.db
        .prepare(
          `SELECT colony_id, COUNT(*) AS total, SUM(CASE WHEN state IN ('working', 'queued') THEN 1 ELSE 0 END) AS busy, SUM(CASE WHEN state = 'done' THEN 1 ELSE 0 END) AS done FROM ants WHERE colony_id IN (${placeholders}) GROUP BY colony_id`
        )
        .all(...ids);
      for (const r of antRows) {
        antCounts.set(r.colony_id, Number(r.total || 0));
        workingCounts.set(r.colony_id, Number(r.busy || 0));
        doneCounts.set(r.colony_id, Number(r.done || 0));
      }
      const msgRows = store.db
        .prepare(`SELECT colony_id, COUNT(*) AS total FROM messages WHERE colony_id IN (${placeholders}) GROUP BY colony_id`)
        .all(...ids);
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
      const row = store.db
        .prepare("SELECT * FROM colonies WHERE conversation_id = ? ORDER BY updated_at DESC LIMIT 1")
        .get(convId);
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

function queryColonyMessages(store, colonyId, { channel = "", limit = 200, sinceHead = 0 } = {}) {
  const cap = Math.max(1, Math.min(500, Number(limit) || 200));
  const since = Math.max(0, Math.trunc(Number(sinceHead) || 0));
  let rows;
  if (since > 0) {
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
      rawTasks = store.db
        .prepare("SELECT * FROM tasks WHERE colony_id = ? ORDER BY created_at ASC")
        .all(colonyId);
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
      return {
        task_id: String(t.task_id ?? t.id ?? ""),
        colony_id: t.colony_id || colonyId,
        title: cleanTaskTitle(t.title, roleFallback),
        assignee,
        channel,
        group_id: String(t.group_id || "").trim() || defGroup.group_id,
        group_title: String(t.group_title || "").trim() || defGroup.group_title,
        group_desc: String(t.group_desc || "").trim() || defGroup.group_desc,
        status: String(t.status || "queued"),
        result_seq: Number(t.result_seq || 0) || null,
        created_at: Number(t.created_at || 0),
        updated_at: Number(t.updated_at || 0)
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
      return {
        task_id: `ant:${a.name}`,
        colony_id: colonyId,
        title: cleanTaskTitle(`${a.role || "worker"} · @${a.name}`, `@${a.name}`),
        assignee: a.name,
        channel,
        group_id: defGroup.group_id,
        group_title: defGroup.group_title,
        group_desc: defGroup.group_desc,
        status: st,
        result_seq: st === "done" ? lastSeqBySender.get(a.name) || null : null,
        created_at: Number(a.created_at || 0),
        updated_at: Number(a.updated_at || 0)
      };
    });
}

function computeColonyProgress(store, colonyId, tasks = [], ants = []) {
  // Compute directly in a single O(n) pass when tasks or ants are already hydrated, avoiding redundant SQL queries
  if (Array.isArray(tasks) && tasks.length > 0) {
    const total = tasks.length;
    let completed = 0;
    let working = 0;
    let queued = 0;
    let error = 0;
    let blocked = 0;
    for (const t of tasks) {
      const st = String(t.status || "").toLowerCase();
      if (st === "done" || st === "completed") completed += 1;
      else if (st === "working" || st === "running") working += 1;
      else if (st === "error" || st === "failed") error += 1;
      else if (st === "blocked") blocked += 1;
      else queued += 1;
    }
    return { total, completed, working, queued, error, blocked, pct: Math.round((completed / total) * 100) };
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
        const pct =
          p.pct !== undefined && Number.isFinite(Number(p.pct))
            ? Math.max(0, Math.min(100, Math.round(Number(p.pct))))
            : total > 0
              ? Math.round((completed / total) * 100)
              : 0;
        return { total, completed, working, queued, error, blocked, pct };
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
  return { total, completed, working, queued, error, blocked: 0, pct };
}

function classifyAntEngine(ant) {
  const e = String(ant?.engine || "").trim().toLowerCase();
  const m = String(ant?.model || "").trim().toLowerCase();
  if (e === "codex" || m.startsWith("gpt-")) return "codex";
  if (e === "dsh" || m.includes("deepseek")) return "dsh";
  return "native";
}

function getEngineTokenStats(store, quotas, workerAnts = null) {
  const stats = {
    native: { colonyTokens: 0, colonyCalls: 0, totalTokens: 0 },
    codex: { colonyTokens: 0, colonyCalls: 0, totalTokens: 0 },
    dsh: { colonyTokens: 0, colonyCalls: 0, totalTokens: 0 }
  };
  const totals = prepareStoreStmt(
    store, "SELECT engine, SUM(COALESCE(total_tokens, 0)) AS tok FROM ants GROUP BY engine"
  ).all();
  for (const row of totals) stats[classifyAntEngine(row)].totalTokens += Number(row.tok || 0);
  for (const ant of workerAnts || []) {
    const engine = stats[classifyAntEngine(ant)];
    engine.colonyTokens += Number(ant.total_tokens || 0);
    engine.colonyCalls += Number(ant.turns || 0);
  }
  if (workerAnts) {
    stats.dsh.colonyTokens = Math.max(stats.dsh.colonyTokens, Number(quotas.dsh?.colonyTokens || 0));
    stats.dsh.colonyCalls = Math.max(stats.dsh.colonyCalls, Number(quotas.dsh?.colonyCalls || 0));
  }
  stats.dsh.totalTokens = Math.max(stats.dsh.totalTokens, Number(quotas.dsh?.totalTokens || 0));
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

  // Strict embedded isolation: in sidecar mode without conversationId, REFUSE global fallback!
  if (missingConversationId) {
    const quotas = readCurrentQuotasNonBlocking(store, null);
    const roleConfig = store.getGlobalRoleConfig();
    const quotaRoutingAdvice = buildQuotaRoutingAdvice(quotas, roleConfig);
    return {
      ok: true,
      timestamp: Date.now(),
      uiMtime: getHtmlMtimeMs(),
      pluginVersion: getCachedPluginVersion(),
      autoUpdateEnabled: readAutoUpdateEnabled(store),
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
      configStages: CONFIG_STAGES,
      recommendedPresets: RECOMMENDED_PRESETS,
      recommendedChoicesByMode: RECOMMENDED_CHOICES_BY_MODE,
      modelCatalog: getCachedModelCatalog(),
      ants: [],
      tasks: [],
      progress: { total: 0, completed: 0, working: 0, queued: 0, error: 0, blocked: 0, pct: 0 },
      messages: [],
      channels: [],
      head: 0,
      nextCursor: 0,
      hasMore: false,
      incremental: false,
      unchanged: false,
      quotas,
      engineTokenStats: getEngineTokenStats(store, quotas),
      quotaRoutingAdvice,
      roleShortTags: ROLE_SHORT_TAGS || {},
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

  const requestedId =
    typeof data.colonyId === "string" && data.colonyId.trim() && data.colonyId.trim() !== "latest"
      ? data.colonyId.trim()
      : null;

  let activeColony = null;
  let acceptedRequestedId = null;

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
      activeColony = resolveColonyByConversation(store, convId, colonies);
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

  if (!activeColony) {
    const quotas = readCurrentQuotasNonBlocking(store, null);
    const roleConfig = store.getGlobalRoleConfig();
    const quotaRoutingAdvice = buildQuotaRoutingAdvice(quotas, roleConfig);
    return {
      ok: true,
      timestamp: Date.now(),
      uiMtime: getHtmlMtimeMs(),
      pluginVersion: getCachedPluginVersion(),
      autoUpdateEnabled: readAutoUpdateEnabled(store),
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
      configStages: CONFIG_STAGES,
      recommendedPresets: RECOMMENDED_PRESETS,
      recommendedChoicesByMode: RECOMMENDED_CHOICES_BY_MODE,
      modelCatalog: getCachedModelCatalog(),
      ants: [],
      tasks: [],
      progress: { total: 0, completed: 0, working: 0, queued: 0, error: 0, blocked: 0, pct: 0 },
      messages: [],
      channels: [],
      head: 0,
      nextCursor: 0,
      hasMore: false,
      incremental: false,
      unchanged: false,
      quotas,
      engineTokenStats: getEngineTokenStats(store, quotas),
      quotaRoutingAdvice,
      roleShortTags: ROLE_SHORT_TAGS || {},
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
  const channelFilter = typeof data.channel === "string" ? data.channel.trim() : "";
  const rawLimit = Number.isFinite(Number(data.limit)) ? Math.trunc(Number(data.limit)) : 200;
  const limit = Math.max(1, Math.min(500, rawLimit || 200));
  const head = store.getLatestSeq(activeColony.id);

  // Support lightweight incremental message polling via sinceHead with safe nextCursor / hasMore paging
  const rawSinceHead = data.sinceHead;
  const parsedSinceHead =
    rawSinceHead !== undefined && rawSinceHead !== null && rawSinceHead !== ""
      ? Math.trunc(Number(rawSinceHead))
      : 0;
  const clientColonyId = typeof data.clientColonyId === "string" ? data.clientColonyId.trim() : "";
  const canIncremental =
    Number.isInteger(parsedSinceHead) &&
    parsedSinceHead > 0 &&
    (!clientColonyId || clientColonyId === activeColony.id);

  let messages = [];
  let incremental = false;
  let unchanged = false;
  let hasMore = false;
  let nextCursor = head;

  if (canIncremental) {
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
    else if (st === "error") errorAnts += 1;
    else if (st === "killed") killedAnts += 1;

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
  const engineTokenStats = getEngineTokenStats(store, quotas, workerAnts);
  const latestMessageTokens = getLatestMessageTokensByAnt(store, activeColony.id);
  const roleState = store.getColonyRoleConfig(activeColony.id);
  const quotaRoutingAdvice = buildQuotaRoutingAdvice(quotas, roleState.config);

  return {
    ok: true,
    timestamp: Date.now(),
    uiMtime: getHtmlMtimeMs(),
    pluginVersion: getCachedPluginVersion(),
    autoUpdateEnabled: readAutoUpdateEnabled(store),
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
    configStages: CONFIG_STAGES,
    recommendedPresets: RECOMMENDED_PRESETS,
    recommendedChoicesByMode: RECOMMENDED_CHOICES_BY_MODE,
    modelCatalog: getCachedModelCatalog(),
    ants: ants.map((ant) => {
      if (ant.name === "coordinator") return ant;
      const colonyTokens = Number(ant.total_tokens || 0);
      return { ...ant, currentTaskTokens: latestMessageTokens.get(ant.name) ?? colonyTokens, colonyTokens };
    }),
    tasks,
    progress,
    messages,
    channels: mergedChannels,
    head,
    nextCursor,
    hasMore,
    incremental,
    unchanged,
    quotas,
    engineTokenStats,
    quotaRoutingAdvice,
    roleShortTags: ROLE_SHORT_TAGS || {},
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
  const rawId = data.colonyId;
  if (rawId === undefined || rawId === null || rawId === "" || rawId === "latest") {
    return getStatePayload({ conversationId: convId }, { mode });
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
  return getStatePayload({ colonyId: found.id, conversationId: convId }, { mode });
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

  const quotas = enrichQuotaPools(refreshed || getCachedQuotas(store, { colonyId }));
  const roleCfg = colonyId ? store.getColonyRoleConfig(colonyId).config : store.getGlobalRoleConfig();
  const quotaRoutingAdvice = buildQuotaRoutingAdvice(quotas, roleCfg);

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

  const quotas = readCurrentQuotasNonBlocking(s, targetColony?.id || null);
  const quotaRoutingAdvice = buildQuotaRoutingAdvice(quotas, nextCfg);

  return {
    ok: true,
    colonyId: targetColony?.id || null,
    configConfirmed: confirmed,
    roleConfig: nextCfg,
    configStages: CONFIG_STAGES,
    recommendedPresets: RECOMMENDED_PRESETS,
    recommendedChoicesByMode: RECOMMENDED_CHOICES_BY_MODE,
    modelCatalog: getCachedModelCatalog(),
    quotaRoutingAdvice
  };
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

export function registerSidecarRoutes(app, SidecarResponse = null) {
  const makeError = (status, error) =>
    SidecarResponse
      ? new SidecarResponse(JSON.stringify({ ok: false, error }), {
          contentType: "application/json; charset=utf-8",
          status
        })
      : { ok: false, status, error };

  app.page("/", () => {
    const html = getHtmlContent();
    if (SidecarResponse) {
      return new SidecarResponse(html, {
        contentType: "text/html; charset=utf-8",
        status: 200,
        headers: {
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy": HTML_CSP
        }
      });
    }
    return html;
  });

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

export function createStandaloneServer() {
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

      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "X-Content-Type-Options": "nosniff",
          "Cache-Control": "no-store",
          "Content-Security-Policy": HTML_CSP
        });
        res.end(getHtmlContent());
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
          mode: "standalone",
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
        url.pathname === "/api/role-config"
      ) {
        if (req.method !== "POST") {
          sendJson(res, 405, { ok: false, error: "Method Not Allowed: use POST" }, { Allow: "POST" });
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
          sendJson(res, 200, getStatePayload(parsed.data, { mode: "standalone" }));
          return;
        }
        if (url.pathname === "/api/select") {
          const selectRes = handleSelectColony(parsed.data, { mode: "standalone" });
          sendJson(res, selectRes.ok === false && selectRes.status ? selectRes.status : 200, selectRes);
          return;
        }
        if (url.pathname === "/api/refresh-quotas") {
          const refreshRes = await handleRefreshQuotas(parsed.data, { mode: "standalone" });
          sendJson(res, 200, refreshRes);
          return;
        }
        if (url.pathname === "/api/version") {
          const verRes = await handleVersionCheck(parsed.data);
          sendJson(res, 200, verRes);
          return;
        }
        if (url.pathname === "/api/auto-update") {
          const toggleRes = handleAutoUpdateToggle(parsed.data);
          sendJson(res, toggleRes.ok === false && toggleRes.status ? toggleRes.status : 200, toggleRes);
          return;
        }
        if (url.pathname === "/api/update") {
          const updRes = await handlePluginUpdate();
          sendJson(res, 200, updRes);
          return;
        }
        if (url.pathname === "/api/role-config") {
          const cfgRes = handleRoleConfigUpdate(parsed.data, { mode: "standalone" });
          sendJson(res, cfgRes.ok === false && cfgRes.status ? cfgRes.status : 200, cfgRes);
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

  srv.on("close", () => {
    closeRuntimeStore();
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
      closeRuntimeStore();
      try {
        await app.close?.();
      } catch {}
      process.exit(code);
    };
    process.once("SIGTERM", () => void shutdownCleanly(0));
    process.once("SIGINT", () => void shutdownCleanly(0));

    await app.run();
    console.log("[ant-colony sidecar] registered and running");
  } else {
    const port = resolveStandalonePort(process.env);
    const server = createStandaloneServer();

    let shuttingDown = false;
    const shutdownCleanly = () => {
      if (shuttingDown) return;
      shuttingDown = true;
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
