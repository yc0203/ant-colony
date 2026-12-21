// Zero-dependency SQLite store for Ant Colony v1.5.1 (Node 22.16+ / 24+ node:sqlite)
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalizeRoleConfig, sanitizeExpertTitle } from "./routing.mjs";

// Suppress ExperimentalWarning on Node 22 before loading node:sqlite
const origEmitWarning = process.emitWarning.bind(process);
process.emitWarning = (warning, ...args) => {
  const msg = typeof warning === "string" ? warning : warning?.message || "";
  if (/SQLite is an experimental feature/i.test(msg)) return;
  return origEmitWarning(warning, ...args);
};

const { DatabaseSync } = await import("node:sqlite");

export const VALID_TASK_STATUSES = Object.freeze(["queued", "working", "done", "blocked", "error", "recovered"]);

export function isPidAlive(pid) {
  const num = Math.trunc(Number(pid) || 0);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

const MAX_TASK_TITLE_LEN = 48;

export function sanitizeTaskTitle(raw, fallback = "") {
  const cleanOnce = (input) => {
    let text = String(input || "").replace(/\r\n?/g, "\n").trim();
    if (!text) return "";

    // Strip leading @mention and [engine:model] tags if a board brief was passed directly
    text = text.replace(/^(?:@[a-z0-9_-]+\s+)?(?:\[(?:codex|native|dsh):[^\]]+\]\s*)?/i, "");

    // Flatten markdown links [label](url) -> label, then strip markdown formatting chars (#, *, `)
    text = text.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");
    text = text.replace(/[#*`]+/g, "");

    // Strip leading list bullets / numbering per line
    text = text.replace(/^[ \t]*(?:[-•·]+|\d+[.)、])[ \t]+/gm, "");

    // Strip raw Windows paths (e.g. C:\..., E:\..., C:/...) while preserving trailing sentence punctuation
    text = text.replace(/[A-Za-z]:[\\/][^\s"'`<>()（）[\]【】,，。;；]+/g, (match) => {
      const trail = match.match(/[.!?:：]+$/);
      return trail ? trail[0] : " ";
    });

    // Repeatedly strip leading role-boilerplate sentences/clauses (CN & EN)
    for (let i = 0; i < 6; i++) {
      const prev = text;
      text = text.replace(/^[\s\-–—:：,，。;；!！?？]+/, "");
      // Chinese role intro: "你是...工程师，", "你作为...：", "作为...，"
      text = text.replace(/^(?:请?你(?:是|作为|扮演)|作为)[^，,。；;：:\n]{0,60}(?:[，,。；;：:\n]+|$)/, "");
      text = text.replace(
        /^你是[^\s，,。；;：:\n]{0,24}(?:工程师|架构师|开发者|开发|审查员|验收员|测试员|设计师|专家|助手|工蚁|规划蚁|执行蚁|润色蚁)[，,。；;：:\s]*/,
        ""
      );
      // Chinese file-ownership boilerplate: "你独占...", "你仅修改...", "你拥有..."
      text = text.replace(
        /^你(?:独占|仅独占|仅拥有|拥有|只修改|仅修改|仅负责文件|只负责文件|只读负责)[^，,。；;：:\n]{0,120}(?:[，,。；;：:\n]+|$)/,
        ""
      );
      // English role/ownership boilerplate: "You are ...", "You own ...", "Act as ..."
      text = text.replace(/^(?:you\s+are|you\s+own|act\s+as|acting\s+as)\b[^.,;:\n]{0,80}(?:[.,;:\n]+|$)/i, "");
      if (text === prev) break;
    }

    // Take the first non-empty line
    const firstLine =
      text
        .split("\n")
        .map((line) => line.replace(/\s+/g, " ").trim())
        .find((line) => line.length > 0) || "";
    if (!firstLine) return "";

    // Keep only the first concise actionable sentence/clause (avoid splitting decimals/extensions like v1.2 / store.mjs)
    let clause = firstLine.split(/[。！？；;]|(?:\.(?=\s|$))/)[0].trim();
    clause = clause.replace(/^[\s\-–—:：,，]+|[\s\-–—:：,，]+$/g, "");
    if (!clause) return "";

    // If still longer than max length, prefer splitting on comma when first sub-clause is informative
    if (clause.length > MAX_TASK_TITLE_LEN) {
      const firstSub = clause.split(/[，,]/)[0].trim();
      if (firstSub.length >= 10 && firstSub.length <= MAX_TASK_TITLE_LEN) {
        clause = firstSub;
      }
    }

    if (clause.length > MAX_TASK_TITLE_LEN) {
      clause = clause.slice(0, MAX_TASK_TITLE_LEN - 1).trimEnd() + "…";
    }
    return clause;
  };

  const result = cleanOnce(raw);
  if (result) return result;
  if (fallback) {
    const fb = cleanOnce(fallback);
    if (fb) return fb;
    const trimmedFb = String(fallback).replace(/\s+/g, " ").trim();
    if (trimmedFb.length > MAX_TASK_TITLE_LEN) {
      return trimmedFb.slice(0, MAX_TASK_TITLE_LEN - 1).trimEnd() + "…";
    }
    return trimmedFb;
  }
  return "";
}

export function resolveColonyDbPath() {
  if (process.env.ANT_COLONY_DB_PATH && process.env.ANT_COLONY_DB_PATH.trim()) {
    return path.resolve(process.env.ANT_COLONY_DB_PATH.trim());
  }
  return path.join(os.homedir(), ".gemini", "antigravity", "plugin_data", "ant-colony", "colony.db");
}

const FALSE_POSITIVE_ANCHOR_RE =
  /(?:\b0\s+(?:errors?|failed|failures?|fail)\b|\bfail(?:ed|s)?\s*[:=]?\s*0\b|\berrors?\s*[:=]?\s*0\b|PARSE_ERRORS\s*=\s*0|\bfail\s+0\b)/i;
const GENUINE_ANCHOR_RE =
  /(?:\b(?:FAIL|FAILED|AssertionError|TypeError|ReferenceError|SyntaxError|RangeError|Exception|EPERM|ENOENT|EACCES|ETIMEDOUT|timed?\s*out|ERR_[A-Z0-9_]+)\b|\bError\s*:|^\s*(?:✖|✗|not ok\b)|[A-Za-z0-9_.-]+\.(?:m?js|cjs|ts|tsx|py|ps1|html|go|rs|java|cpp|h):\d+)/i;

function isGenuineAnchorLine(line) {
  const s = String(line || "").trim();
  if (!s) return false;
  if (FALSE_POSITIVE_ANCHOR_RE.test(s)) {
    // Only keep if there is still a distinct fatal error token besides the "0 errors" phrase
    const stripped = s.replace(FALSE_POSITIVE_ANCHOR_RE, "");
    return /\b(?:AssertionError|TypeError|ReferenceError|SyntaxError|RangeError|Exception|EPERM|ENOENT|EACCES|ETIMEDOUT|timed?\s*out)\b|^\s*(?:✖|✗|not ok\b)/i.test(
      stripped
    );
  }
  return GENUINE_ANCHOR_RE.test(s);
}

/**
 * Error- & structure-anchored compaction:
 * Preserves head conclusion + +/-2 lines around genuine failure/verdict/file:line anchors
 * (ignoring "0 errors" / "0 failed" false positives) + tail verdict, strictly <= maxChars.
 */
export function compactWithAnchors(rawText, maxChars = 1600) {
  const text = String(rawText || "").replace(/\r\n/g, "\n").trim();
  const limit = Math.max(80, Math.trunc(Number(maxChars) || 1600));
  if (text.length <= limit) return text;

  const lines = text.split("\n");
  if (lines.length <= 2) {
    const headLen = Math.max(32, Math.floor((limit - 5) * 0.65));
    const tailLen = Math.max(16, limit - headLen - 5);
    return `${text.slice(0, headLen).trimEnd()}\n...\n${text.slice(-tailLen).trimStart()}`;
  }

  const headBudget = Math.max(40, Math.floor(limit * 0.34));
  const tailBudget = Math.max(32, Math.floor(limit * 0.24));
  const anchorBudget = Math.max(32, limit - headBudget - tailBudget - 36);

  const headLines = [];
  let headUsed = 0;
  let headEndIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    if (headUsed + ln.length + 1 > headBudget && headLines.length > 0) break;
    headLines.push(ln.length > headBudget ? `${ln.slice(0, Math.max(20, headBudget - 1))}…` : ln);
    headUsed += headLines[headLines.length - 1].length + 1;
    headEndIdx = i;
  }

  const tailLines = [];
  let tailUsed = 0;
  let tailStartIdx = lines.length;
  for (let i = lines.length - 1; i > headEndIdx; i--) {
    const ln = lines[i];
    if (tailUsed + ln.length + 1 > tailBudget && tailLines.length > 0) break;
    const clipped = ln.length > tailBudget ? `…${ln.slice(-Math.max(20, tailBudget - 1))}` : ln;
    tailLines.unshift(clipped);
    tailUsed += clipped.length + 1;
    tailStartIdx = i;
  }

  // Gather +/-2 line windows around genuine anchors in the middle section
  const anchorIntervals = [];
  for (let i = headEndIdx + 1; i < tailStartIdx; i++) {
    if (isGenuineAnchorLine(lines[i])) {
      const start = Math.max(headEndIdx + 1, i - 2);
      const end = Math.min(tailStartIdx - 1, i + 2);
      if (anchorIntervals.length > 0 && start <= anchorIntervals[anchorIntervals.length - 1][1] + 1) {
        anchorIntervals[anchorIntervals.length - 1][1] = Math.max(anchorIntervals[anchorIntervals.length - 1][1], end);
      } else {
        anchorIntervals.push([start, end]);
      }
    }
  }

  const anchorBlocks = [];
  let anchorUsed = 0;
  for (const [start, end] of anchorIntervals) {
    const blockLines = [];
    for (let i = start; i <= end; i++) {
      const ln = lines[i];
      if (anchorUsed + ln.length + 1 > anchorBudget) break;
      blockLines.push(ln);
      anchorUsed += ln.length + 1;
    }
    if (blockLines.length > 0) {
      anchorBlocks.push(blockLines.join("\n"));
    }
    if (anchorUsed >= anchorBudget) break;
  }

  const parts = [headLines.join("\n")];
  if (anchorBlocks.length > 0) {
    parts.push("... [anchors] ...");
    parts.push(anchorBlocks.join("\n...\n"));
  }
  if (tailLines.length > 0) {
    parts.push("...");
    parts.push(tailLines.join("\n"));
  }

  const assembled = parts.join("\n");
  if (assembled.length <= limit) return assembled;
  return `${assembled.slice(0, limit - 1).trimEnd()}…`;
}

export function readBoundedGitStatus(cwd, { maxLines = 20, timeoutMs = 2000 } = {}) {
  if (!cwd || typeof cwd !== "string") return "";
  try {
    if (!fs.existsSync(cwd)) return "";
    const res = spawnSync("git", ["status", "--short"], {
      cwd,
      encoding: "utf8",
      windowsHide: true,
      timeout: Math.max(300, Math.min(5000, Number(timeoutMs) || 2000))
    });
    if (res.error || res.status !== 0) return "";
    const lines = String(res.stdout || "")
      .split(/\r?\n/)
      .map((l) => l.trimEnd())
      .filter(Boolean);
    if (lines.length === 0) return "";
    const cap = Math.max(1, Math.min(50, Number(maxLines) || 20));
    if (lines.length <= cap) return lines.join("\n");
    return `${lines.slice(0, cap).join("\n")}\n... (+${lines.length - cap} more files)`;
  } catch {
    return "";
  }
}

function summarizeText(text, maxChars = 280) {
  const clean = String(text || "").replace(/\r\n/g, "\n").trim();
  if (!clean) return "";
  const firstLines = clean.split("\n").map((l) => l.trim()).filter(Boolean).join(" | ");
  if (firstLines.length <= maxChars) return firstLines;
  const compacted = compactWithAnchors(clean, maxChars);
  const flat = compacted.split("\n").map((l) => l.trim()).filter(Boolean).join(" | ");
  if (flat.length <= maxChars) return flat;
  return flat.slice(0, maxChars - 1) + "…";
}

function normalizeTaskStatus(status, fallback = "queued") {
  const s = String(status || "").trim().toLowerCase();
  if (VALID_TASK_STATUSES.includes(s)) return s;
  return fallback;
}

export class ColonyStore {
  constructor(dbPath = resolveColonyDbPath()) {
    this.dbPath = dbPath;
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec("PRAGMA temp_store = MEMORY;");
    this.db.exec("PRAGMA cache_size = -16000;");
    this.db.exec("PRAGMA journal_size_limit = 33554432;");
    this.db.exec("PRAGMA mmap_size = 67108864;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this._stmts = new Map();
    this._localWriteRev = 0;
    this._quotaWriteRev = 0;
    this._txDepth = 0;
    this._txSavepointSeq = 0;
    this._globalRoleConfigCache = { rev: "", value: null };
    this._colonyRoleConfigCache = new Map();
    this._initSchema();
    this._migrateSchema();
    this._stmts.clear();
  }

  _bumpWriteRev() {
    this._localWriteRev += 1;
    return this._localWriteRev;
  }

  getStoreRevision() {
    if (!this.db) return `${this._localWriteRev}:0`;
    const row = this._stmt("PRAGMA data_version").get();
    const dv = Number(row?.data_version ?? 0);
    return `${this._localWriteRev}:${dv}`;
  }

  withTransaction(fn) {
    if (typeof fn !== "function") {
      throw new TypeError("withTransaction requires a callback function");
    }
    if (this._txDepth === 0) {
      this.db.exec("BEGIN IMMEDIATE;");
      this._txDepth = 1;
      try {
        const result = fn();
        this.db.exec("COMMIT;");
        this._bumpWriteRev();
        return result;
      } catch (err) {
        try {
          this.db.exec("ROLLBACK;");
        } catch {}
        this._bumpWriteRev();
        throw err;
      } finally {
        this._txDepth = 0;
      }
    }

    const spName = `ac_sp_${++this._txSavepointSeq}`;
    this.db.exec(`SAVEPOINT ${spName};`);
    this._txDepth += 1;
    try {
      const result = fn();
      this.db.exec(`RELEASE SAVEPOINT ${spName};`);
      return result;
    } catch (err) {
      try {
        this.db.exec(`ROLLBACK TO SAVEPOINT ${spName};`);
        this.db.exec(`RELEASE SAVEPOINT ${spName};`);
      } catch {}
      throw err;
    } finally {
      this._txDepth -= 1;
    }
  }

  _stmt(sql) {
    let stmt = this._stmts.get(sql);
    if (!stmt) {
      if (this._stmts.size >= 256) {
        const oldestKey = this._stmts.keys().next().value;
        if (oldestKey !== undefined) this._stmts.delete(oldestKey);
      }
      stmt = this.db.prepare(sql);
      this._stmts.set(sql, stmt);
    }
    return stmt;
  }

  _initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS colonies (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        goal TEXT NOT NULL DEFAULT '',
        cwd TEXT NOT NULL DEFAULT '',
        max_codex_concurrency INTEGER NOT NULL DEFAULT 3,
        status TEXT NOT NULL DEFAULT 'active',
        conversation_id TEXT NOT NULL DEFAULT '',
        config_confirmed INTEGER NOT NULL DEFAULT 0,
        role_config_json TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS ants (
        colony_id TEXT NOT NULL,
        name TEXT NOT NULL,
        role TEXT NOT NULL,
        expert_title TEXT NOT NULL DEFAULT '',
        engine TEXT NOT NULL,
        model TEXT NOT NULL,
        effort TEXT NOT NULL DEFAULT '',
        sandbox TEXT NOT NULL DEFAULT 'read-only',
        cwd TEXT NOT NULL DEFAULT '',
        worktree INTEGER NOT NULL DEFAULT 0,
        channel TEXT NOT NULL DEFAULT 'main',
        state TEXT NOT NULL DEFAULT 'idle',
        session_id TEXT NOT NULL DEFAULT '',
        turns INTEGER NOT NULL DEFAULT 0,
        last_duration_ms INTEGER NOT NULL DEFAULT 0,
        last_error TEXT NOT NULL DEFAULT '',
        total_tokens INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        cached_input_tokens INTEGER NOT NULL DEFAULT 0,
        reasoning_tokens INTEGER NOT NULL DEFAULT 0,
        last_activity_at INTEGER NOT NULL DEFAULT 0,
        last_activity_summary TEXT NOT NULL DEFAULT '',
        injected_seqs_json TEXT NOT NULL DEFAULT '[]',
        owner_pid INTEGER NOT NULL DEFAULT 0,
        worker_pid INTEGER NOT NULL DEFAULT 0,
        native_conv_id TEXT NOT NULL DEFAULT '',
        codex_archived INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (colony_id, name)
      );

      CREATE TABLE IF NOT EXISTS messages (
        colony_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        channel TEXT NOT NULL DEFAULT 'main',
        sender TEXT NOT NULL,
        sender_engine TEXT NOT NULL DEFAULT '',
        sender_model TEXT NOT NULL DEFAULT '',
        recipient TEXT NOT NULL DEFAULT 'all',
        kind TEXT NOT NULL DEFAULT 'post',
        summary TEXT NOT NULL DEFAULT '',
        content TEXT NOT NULL,
        refs_json TEXT NOT NULL DEFAULT '[]',
        duration_ms INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        cached_input_tokens INTEGER NOT NULL DEFAULT 0,
        reasoning_tokens INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (colony_id, seq)
      );

      CREATE TABLE IF NOT EXISTS tasks (
        colony_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        title TEXT NOT NULL,
        assignee TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'queued',
        result_seq INTEGER NOT NULL DEFAULT 0,
        group_id TEXT NOT NULL DEFAULT '',
        group_title TEXT NOT NULL DEFAULT '',
        group_desc TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (colony_id, task_id)
      );

      CREATE TABLE IF NOT EXISTS quota_cache (
        provider TEXT PRIMARY KEY,
        payload_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS incidents (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        colony_id TEXT NOT NULL,
        severity TEXT NOT NULL DEFAULT 'warn',
        kind TEXT NOT NULL DEFAULT 'failover',
        failed_ant TEXT NOT NULL DEFAULT '',
        replacement_ant TEXT NOT NULL DEFAULT '',
        task_id TEXT NOT NULL DEFAULT '',
        message TEXT NOT NULL,
        resolved INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        resolved_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_messages_colony_seq ON messages(colony_id, seq);
      CREATE INDEX IF NOT EXISTS idx_messages_colony_channel_seq ON messages(colony_id, channel, seq);
      CREATE INDEX IF NOT EXISTS idx_messages_colony_sender_seq ON messages(colony_id, sender, seq DESC);
      CREATE INDEX IF NOT EXISTS idx_ants_colony_state ON ants(colony_id, state);
      CREATE INDEX IF NOT EXISTS idx_ants_colony_created ON ants(colony_id, created_at ASC);
      CREATE INDEX IF NOT EXISTS idx_ants_engine_state ON ants(engine, state);
      CREATE INDEX IF NOT EXISTS idx_ants_colony_engine ON ants(colony_id, engine, updated_at);
      CREATE INDEX IF NOT EXISTS idx_tasks_colony_status ON tasks(colony_id, status);
      CREATE INDEX IF NOT EXISTS idx_tasks_colony_created ON tasks(colony_id, created_at ASC, task_id ASC);
      CREATE INDEX IF NOT EXISTS idx_tasks_colony_assignee ON tasks(colony_id, assignee);
      CREATE INDEX IF NOT EXISTS idx_tasks_colony_assignee_updated ON tasks(colony_id, assignee, updated_at DESC, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_colonies_updated_at ON colonies(updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_incidents_colony_created ON incidents(colony_id, created_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_incidents_colony_resolved ON incidents(colony_id, resolved, task_id);
      CREATE INDEX IF NOT EXISTS idx_incidents_colony_rep ON incidents(colony_id, replacement_ant, id DESC);
    `);
  }

  _hasColumn(tableName, columnName) {
    const rows = this.db.prepare(`PRAGMA table_info(${tableName})`).all();
    return rows.some((r) => r && r.name === columnName);
  }

  _migrateSchema() {
    // Safely add v1.1 columns to pre-existing v1.0 databases
    if (!this._hasColumn("ants", "total_tokens")) {
      this.db.exec("ALTER TABLE ants ADD COLUMN total_tokens INTEGER NOT NULL DEFAULT 0;");
    }
    if (!this._hasColumn("messages", "total_tokens")) {
      this.db.exec("ALTER TABLE messages ADD COLUMN total_tokens INTEGER NOT NULL DEFAULT 0;");
    }
    // Migrate legacy global-AUTOINCREMENT messages(seq) to per-colony composite PRIMARY KEY (colony_id, seq)
    const msgCols = this.db.prepare("PRAGMA table_info(messages)").all();
    const colonyPk = Number(msgCols.find((c) => c.name === "colony_id")?.pk || 0);
    const seqPk = Number(msgCols.find((c) => c.name === "seq")?.pk || 0);
    if (!(colonyPk > 0 && seqPk > 0)) {
      this.db.exec("BEGIN IMMEDIATE;");
      try {
        this.db.exec(`
          DROP TABLE IF EXISTS messages_per_colony_tmp;
          CREATE TABLE messages_per_colony_tmp (
            colony_id TEXT NOT NULL,
            seq INTEGER NOT NULL,
            channel TEXT NOT NULL DEFAULT 'main',
            sender TEXT NOT NULL,
            sender_engine TEXT NOT NULL DEFAULT '',
            sender_model TEXT NOT NULL DEFAULT '',
            recipient TEXT NOT NULL DEFAULT 'all',
            kind TEXT NOT NULL DEFAULT 'post',
            summary TEXT NOT NULL DEFAULT '',
            content TEXT NOT NULL,
            refs_json TEXT NOT NULL DEFAULT '[]',
            duration_ms INTEGER NOT NULL DEFAULT 0,
            total_tokens INTEGER NOT NULL DEFAULT 0,
            created_at INTEGER NOT NULL,
            PRIMARY KEY (colony_id, seq)
          );
          INSERT INTO messages_per_colony_tmp (
            colony_id, seq, channel, sender, sender_engine, sender_model,
            recipient, kind, summary, content, refs_json, duration_ms, total_tokens, created_at
          )
          SELECT
            colony_id, seq, channel, sender, sender_engine, sender_model,
            recipient, kind, summary, content, refs_json, duration_ms, total_tokens, created_at
          FROM messages;
          DROP TABLE messages;
          ALTER TABLE messages_per_colony_tmp RENAME TO messages;
          CREATE INDEX IF NOT EXISTS idx_messages_colony_seq ON messages(colony_id, seq);
        `);
        this.db.exec("COMMIT;");
      } catch (err) {
        try {
          this.db.exec("ROLLBACK;");
        } catch {}
        throw err;
      }
    }
    // Safely add v1.2/v1.4 columns & indexes to pre-existing databases
    if (!this._hasColumn("colonies", "conversation_id")) {
      this.db.exec("ALTER TABLE colonies ADD COLUMN conversation_id TEXT NOT NULL DEFAULT '';");
    }
    if (!this._hasColumn("colonies", "config_confirmed")) {
      this.db.exec("ALTER TABLE colonies ADD COLUMN config_confirmed INTEGER NOT NULL DEFAULT 0;");
    }
    if (!this._hasColumn("colonies", "role_config_json")) {
      this.db.exec("ALTER TABLE colonies ADD COLUMN role_config_json TEXT NOT NULL DEFAULT '';");
    }
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_colonies_conv ON colonies(conversation_id, updated_at);
      CREATE INDEX IF NOT EXISTS idx_colonies_updated_at ON colonies(updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_messages_colony_channel_seq ON messages(colony_id, channel, seq);
      CREATE INDEX IF NOT EXISTS idx_messages_colony_sender_seq ON messages(colony_id, sender, seq DESC);
      CREATE INDEX IF NOT EXISTS idx_ants_colony_created ON ants(colony_id, created_at ASC);
      CREATE INDEX IF NOT EXISTS idx_ants_engine_state ON ants(engine, state);
      CREATE INDEX IF NOT EXISTS idx_ants_colony_engine ON ants(colony_id, engine, updated_at);
      CREATE INDEX IF NOT EXISTS idx_tasks_colony_created ON tasks(colony_id, created_at ASC, task_id ASC);
      CREATE INDEX IF NOT EXISTS idx_tasks_colony_assignee_updated ON tasks(colony_id, assignee, updated_at DESC, created_at DESC);
    `);
    if (!this._hasColumn("tasks", "group_id")) {
      this.db.exec("ALTER TABLE tasks ADD COLUMN group_id TEXT NOT NULL DEFAULT '';");
    }
    if (!this._hasColumn("tasks", "group_title")) {
      this.db.exec("ALTER TABLE tasks ADD COLUMN group_title TEXT NOT NULL DEFAULT '';");
    }
    if (!this._hasColumn("tasks", "group_desc")) {
      this.db.exec("ALTER TABLE tasks ADD COLUMN group_desc TEXT NOT NULL DEFAULT '';");
    }
    if (!this._hasColumn("ants", "last_activity_at")) {
      this.db.exec("ALTER TABLE ants ADD COLUMN last_activity_at INTEGER NOT NULL DEFAULT 0;");
    }
    if (!this._hasColumn("ants", "last_activity_summary")) {
      this.db.exec("ALTER TABLE ants ADD COLUMN last_activity_summary TEXT NOT NULL DEFAULT '';");
    }
    if (!this._hasColumn("ants", "injected_seqs_json")) {
      this.db.exec("ALTER TABLE ants ADD COLUMN injected_seqs_json TEXT NOT NULL DEFAULT '[]';");
    }
    if (!this._hasColumn("ants", "owner_pid")) {
      this.db.exec("ALTER TABLE ants ADD COLUMN owner_pid INTEGER NOT NULL DEFAULT 0;");
    }
    if (!this._hasColumn("ants", "worker_pid")) {
      this.db.exec("ALTER TABLE ants ADD COLUMN worker_pid INTEGER NOT NULL DEFAULT 0;");
    }
    if (!this._hasColumn("ants", "native_conv_id")) {
      this.db.exec("ALTER TABLE ants ADD COLUMN native_conv_id TEXT NOT NULL DEFAULT '';");
    }
    if (!this._hasColumn("ants", "codex_archived")) {
      this.db.exec("ALTER TABLE ants ADD COLUMN codex_archived INTEGER NOT NULL DEFAULT 0;");
    }
    if (!this._hasColumn("ants", "expert_title")) {
      this.db.exec("ALTER TABLE ants ADD COLUMN expert_title TEXT NOT NULL DEFAULT '';");
    }
    if (!this._hasColumn("ants", "input_tokens")) {
      this.db.exec("ALTER TABLE ants ADD COLUMN input_tokens INTEGER NOT NULL DEFAULT 0;");
    }
    if (!this._hasColumn("ants", "cached_input_tokens")) {
      this.db.exec("ALTER TABLE ants ADD COLUMN cached_input_tokens INTEGER NOT NULL DEFAULT 0;");
    }
    if (!this._hasColumn("ants", "reasoning_tokens")) {
      this.db.exec("ALTER TABLE ants ADD COLUMN reasoning_tokens INTEGER NOT NULL DEFAULT 0;");
    }
    if (!this._hasColumn("messages", "input_tokens")) {
      this.db.exec("ALTER TABLE messages ADD COLUMN input_tokens INTEGER NOT NULL DEFAULT 0;");
    }
    if (!this._hasColumn("messages", "cached_input_tokens")) {
      this.db.exec("ALTER TABLE messages ADD COLUMN cached_input_tokens INTEGER NOT NULL DEFAULT 0;");
    }
    if (!this._hasColumn("messages", "reasoning_tokens")) {
      this.db.exec("ALTER TABLE messages ADD COLUMN reasoning_tokens INTEGER NOT NULL DEFAULT 0;");
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS incidents (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        colony_id TEXT NOT NULL,
        severity TEXT NOT NULL DEFAULT 'warn',
        kind TEXT NOT NULL DEFAULT 'failover',
        failed_ant TEXT NOT NULL DEFAULT '',
        replacement_ant TEXT NOT NULL DEFAULT '',
        task_id TEXT NOT NULL DEFAULT '',
        message TEXT NOT NULL,
        resolved INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        resolved_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_incidents_colony_created ON incidents(colony_id, created_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_incidents_colony_resolved ON incidents(colony_id, resolved, task_id);
      CREATE INDEX IF NOT EXISTS idx_incidents_colony_rep ON incidents(colony_id, replacement_ant, id DESC);
    `);
    this._ensureMessagesFts();
  }

  _ensureMessagesFts() {
    try {
      this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
          colony_id UNINDEXED,
          seq UNINDEXED,
          channel UNINDEXED,
          sender,
          summary,
          content,
          tokenize = 'unicode61'
        );
      `);
      const msgCount = Number(this.db.prepare("SELECT COUNT(*) AS cnt FROM messages").get()?.cnt || 0);
      const ftsCount = Number(this.db.prepare("SELECT COUNT(*) AS cnt FROM messages_fts").get()?.cnt || 0);
      if (msgCount > ftsCount) {
        this.db.exec("DELETE FROM messages_fts;");
        this.db.exec(`
          INSERT INTO messages_fts (colony_id, seq, channel, sender, summary, content)
          SELECT colony_id, seq, channel, sender, summary, content FROM messages;
        `);
      }
      this._ftsAvailable = true;
    } catch {
      this._ftsAvailable = false;
    }
  }

  close() {
    this._stmts?.clear();
    this._colonyRoleConfigCache?.clear();
    this._globalRoleConfigCache = { rev: "", value: null };
    try {
      this.db?.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } catch {}
    try {
      this.db?.close();
    } catch {}
    this.db = null;
  }

  createColony({ id, title, goal = "", cwd = "", maxCodexConcurrency = 3, conversationId = "", configConfirmed = null, roleConfig = null }) {
    const now = Date.now();
    const rawConcurrency =
      maxCodexConcurrency === undefined || maxCodexConcurrency === null || maxCodexConcurrency === ""
        ? 3
        : Number(maxCodexConcurrency);
    const capped = Number.isFinite(rawConcurrency)
      ? Math.max(1, Math.min(4, Math.trunc(rawConcurrency)))
      : 3;
    const cleanConvId = typeof conversationId === "string" ? conversationId.trim() : String(conversationId || "").trim();
    let colonyId = id ? String(id).trim() : "";
    if (!colonyId) {
      const base = `colony-${now.toString(36)}`;
      colonyId = this.getColony(base) ? `${base}-${Math.random().toString(36).slice(2, 6)}` : base;
    }
    const existingCol = this.getColony(colonyId);
    const globalCfg = this.getGlobalRoleConfig();
    const defaultConfirmed =
      configConfirmed === true
        ? 1
        : configConfirmed === false
          ? 0
          : existingCol
            ? Number(existingCol.config_confirmed || 0)
            : globalCfg.requireConfirmEachNewColony === false && globalCfg.configuredOnce
              ? 1
              : 0;
    const initialRoleJson = roleConfig
      ? JSON.stringify(roleConfig)
      : existingCol?.role_config_json || JSON.stringify(globalCfg);

    this._stmt(`
      INSERT INTO colonies (id, title, goal, cwd, max_codex_concurrency, status, conversation_id, config_confirmed, role_config_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        title = excluded.title,
        goal = excluded.goal,
        cwd = CASE WHEN excluded.cwd != '' THEN excluded.cwd ELSE colonies.cwd END,
        max_codex_concurrency = excluded.max_codex_concurrency,
        conversation_id = CASE WHEN excluded.conversation_id != '' THEN excluded.conversation_id ELSE colonies.conversation_id END,
        status = 'active',
        updated_at = excluded.updated_at
    `).run(colonyId, title, goal, cwd, capped, cleanConvId, defaultConfirmed, initialRoleJson, now, now);
    this._bumpWriteRev();
    return this.getColony(colonyId);
  }

  getColony(colonyId) {
    if (!colonyId) {
      return this._stmt("SELECT * FROM colonies ORDER BY updated_at DESC LIMIT 1").get() || null;
    }
    return this._stmt("SELECT * FROM colonies WHERE id = ?").get(colonyId) || null;
  }

  getColonyByConversation(conversationId) {
    const cleanConv = typeof conversationId === "string" ? conversationId.trim() : "";
    if (!cleanConv) return null;
    return (
      this._stmt("SELECT * FROM colonies WHERE conversation_id = ? ORDER BY updated_at DESC LIMIT 1").get(cleanConv) ||
      null
    );
  }

  listColonies(limit = 30, opts = {}) {
    const cap = Math.max(1, Math.trunc(Number(limit) || 30));
    const cleanConv = typeof opts?.conversationId === "string" ? opts.conversationId.trim() : "";
    if (cleanConv) {
      return this._stmt("SELECT * FROM colonies WHERE conversation_id = ? ORDER BY updated_at DESC LIMIT ?").all(
        cleanConv,
        cap
      );
    }
    return this._stmt("SELECT * FROM colonies ORDER BY updated_at DESC LIMIT ?").all(cap);
  }

  updateColonyStatus(colonyId, status) {
    this._stmt("UPDATE colonies SET status = ?, updated_at = ? WHERE id = ?").run(status, Date.now(), colonyId);
    this._bumpWriteRev();
  }

  updateColony(colonyId, patch = {}) {
    const current = this.getColony(colonyId);
    if (!current) return null;
    const now = Date.now();
    const nextTitle =
      typeof patch.title === "string" && patch.title.trim() ? patch.title.trim() : current.title;
    const nextGoal =
      patch.goal !== undefined && patch.goal !== null && String(patch.goal).trim() !== ""
        ? String(patch.goal)
        : current.goal;
    const nextCwd =
      typeof patch.cwd === "string" && patch.cwd.trim() ? patch.cwd.trim() : current.cwd;
    const hasConcurrency =
      patch.maxCodexConcurrency !== undefined &&
      patch.maxCodexConcurrency !== null &&
      patch.maxCodexConcurrency !== "";
    const nextConcurrency = hasConcurrency
      ? Number.isFinite(Number(patch.maxCodexConcurrency))
        ? Math.max(1, Math.min(4, Math.trunc(Number(patch.maxCodexConcurrency))))
        : current.max_codex_concurrency
      : current.max_codex_concurrency;
    const nextStatus =
      typeof patch.status === "string" && patch.status.trim() ? patch.status.trim() : current.status;
    const nextConvId =
      typeof patch.conversationId === "string" && patch.conversationId.trim()
        ? patch.conversationId.trim()
        : current.conversation_id;

    this._stmt(`
      UPDATE colonies SET
        title = ?, goal = ?, cwd = ?, max_codex_concurrency = ?,
        status = ?, conversation_id = ?, updated_at = ?
      WHERE id = ?
    `).run(nextTitle, nextGoal, nextCwd, nextConcurrency, nextStatus, nextConvId, now, colonyId);
    this._bumpWriteRev();
    return this.getColony(colonyId);
  }

  recoverOrphanedCliAnts({ now = Date.now(), graceMs = 90_000, isPidAliveFn = isPidAlive } = {}) {
    const errMsg = "MCP 服务已重启，前序 CLI 进程已中止，可重新唤醒或派发";
    const candidates = this._stmt(
      "SELECT colony_id, name, owner_pid, worker_pid, last_activity_at FROM ants WHERE engine IN ('codex', 'dsh') AND state IN ('working', 'queued')"
    ).all();
    if (candidates.length === 0) {
      return { recoveredAnts: 0, recoveredTasks: 0, skippedLive: 0, ants: [] };
    }

    const orphans = [];
    let skippedLive = 0;
    for (const row of candidates) {
      const ownerAlive = isPidAliveFn(row.owner_pid);
      const workerAlive = isPidAliveFn(row.worker_pid);
      const lastAct = Number(row.last_activity_at || 0);
      const recentHeartbeat = lastAct > 0 && now - lastAct < graceMs;
      if (ownerAlive || workerAlive || recentHeartbeat) {
        skippedLive += 1;
        continue;
      }
      orphans.push(row);
    }

    if (orphans.length === 0) {
      return { recoveredAnts: 0, recoveredTasks: 0, skippedLive, ants: [] };
    }

    const updateAntStmt = this._stmt(
      "UPDATE ants SET state = 'error', last_error = ?, owner_pid = 0, worker_pid = 0, updated_at = ? WHERE colony_id = ? AND name = ? AND state IN ('working', 'queued')"
    );
    const updateTaskStmt = this._stmt(
      "UPDATE tasks SET status = 'error', updated_at = ? WHERE colony_id = ? AND assignee = ? AND status IN ('working', 'queued')"
    );
    const touchColonyStmt = this._stmt("UPDATE colonies SET updated_at = ? WHERE id = ?");

    let recoveredTasks = 0;
    const touchedColonies = new Set();
    const findTaskStmt = this._stmt(
      "SELECT task_id, title FROM tasks WHERE colony_id = ? AND assignee = ? ORDER BY updated_at DESC, created_at DESC LIMIT 1"
    );
    const recoveredList = [];
    this.withTransaction(() => {
      for (const row of orphans) {
        const antRes = updateAntStmt.run(errMsg, now, row.colony_id, row.name);
        if (Number(antRes?.changes || 0) === 0) continue;
        recoveredList.push({ colonyId: row.colony_id, name: row.name });
        const latestTask = findTaskStmt.get(row.colony_id, row.name) || null;
        const res = updateTaskStmt.run(now, row.colony_id, row.name);
        recoveredTasks += Number(res?.changes || 0);
        const taskHint = latestTask?.title ? ` on "${latestTask.title}"` : "";
        this.recordIncident({
          colonyId: row.colony_id,
          severity: "warn",
          kind: "zombie_recovery",
          failedAnt: row.name,
          taskId: latestTask?.task_id || "",
          message: `[zombie_recovery] @${row.name} CLI worker was interrupted by MCP restart${taskHint}; awaiting retry or replacement.`,
          resolved: false,
          createdAt: now
        });
        if (!touchedColonies.has(row.colony_id)) {
          touchedColonies.add(row.colony_id);
          touchColonyStmt.run(now, row.colony_id);
        }
      }
    });

    return {
      recoveredAnts: recoveredList.length,
      recoveredTasks,
      skippedLive,
      ants: recoveredList
    };
  }

  recordIncident({
    colonyId,
    severity = "warn",
    kind = "failover",
    failedAnt = "",
    replacementAnt = "",
    taskId = "",
    message = "",
    resolved = false,
    createdAt = Date.now(),
    resolvedAt = null
  } = {}) {
    const cleanColony = String(colonyId || "").trim();
    const cleanMsg = String(message || "").trim();
    if (!cleanColony || !cleanMsg) return null;
    const rawSev = String(severity || "warn").trim().toLowerCase();
    const cleanSev = rawSev === "error" || rawSev === "info" ? rawSev : "warn";
    const cleanKind = String(kind || "failover").trim() || "failover";
    const cleanFailed = String(failedAnt || "").trim();
    const cleanReplacement = String(replacementAnt || "").trim();
    const cleanTask = String(taskId || "").trim();
    const ts = Number.isFinite(Number(createdAt)) ? Math.trunc(Number(createdAt)) : Date.now();
    const isResolved = resolved ? 1 : 0;
    const resTs = isResolved
      ? Number.isFinite(Number(resolvedAt)) && Number(resolvedAt) > 0
        ? Math.trunc(Number(resolvedAt))
        : ts
      : null;

    const info = this._stmt(`
      INSERT INTO incidents (
        colony_id, severity, kind, failed_ant, replacement_ant, task_id, message, resolved, created_at, resolved_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(cleanColony, cleanSev, cleanKind, cleanFailed, cleanReplacement, cleanTask, cleanMsg, isResolved, ts, resTs);
    this._stmt("UPDATE colonies SET updated_at = ? WHERE id = ?").run(ts, cleanColony);
    this._bumpWriteRev();
    return this._stmt("SELECT * FROM incidents WHERE id = ?").get(Number(info.lastInsertRowid)) || null;
  }

  resolveIncident(id, { replacementAnt = "", message = "", kind = "", severity = "", resolvedAt = Date.now() } = {}) {
    const numId = Math.trunc(Number(id) || 0);
    if (numId <= 0) return null;
    const existing = this._stmt("SELECT * FROM incidents WHERE id = ?").get(numId);
    if (!existing) return null;
    const ts = Number.isFinite(Number(resolvedAt)) ? Math.trunc(Number(resolvedAt)) : Date.now();
    const cleanReplacement = String(replacementAnt || "").trim();
    const cleanMsg = String(message || "").trim();
    const cleanKind = String(kind || "").trim();
    const rawSev = String(severity || "").trim().toLowerCase();
    const cleanSev = rawSev === "error" || rawSev === "warn" || rawSev === "info" ? rawSev : "";

    this._stmt(`
      UPDATE incidents SET
        resolved = 1,
        resolved_at = ?,
        replacement_ant = CASE WHEN ? != '' THEN ? ELSE replacement_ant END,
        message = CASE WHEN ? != '' THEN ? ELSE message END,
        kind = CASE WHEN ? != '' THEN ? ELSE kind END,
        severity = CASE WHEN ? != '' THEN ? ELSE severity END
      WHERE id = ?
    `).run(
      ts,
      cleanReplacement,
      cleanReplacement,
      cleanMsg,
      cleanMsg,
      cleanKind,
      cleanKind,
      cleanSev,
      cleanSev,
      numId
    );
    this._stmt("UPDATE colonies SET updated_at = ? WHERE id = ?").run(ts, existing.colony_id);
    this._bumpWriteRev();
    return this._stmt("SELECT * FROM incidents WHERE id = ?").get(numId) || null;
  }

  resolveIncidentsByTarget({
    colonyId,
    taskId = "",
    failedAnt = "",
    replacementAnt = "",
    message = "",
    kind = "",
    severity = "warn",
    resolvedAt = Date.now(),
    createIfMissing = false
  } = {}) {
    const cleanColony = String(colonyId || "").trim();
    if (!cleanColony) return [];
    const cleanTask = String(taskId || "").trim();
    const cleanFailed = String(failedAnt || "").trim();
    const cleanReplacement = String(replacementAnt || "").trim();
    const cleanMsg = String(message || "").trim();
    const cleanKind = String(kind || "").trim();
    const ts = Number.isFinite(Number(resolvedAt)) ? Math.trunc(Number(resolvedAt)) : Date.now();

    let matches = [];
    if (cleanTask) {
      matches = this._stmt(
        "SELECT * FROM incidents WHERE colony_id = ? AND resolved = 0 AND task_id = ? ORDER BY id ASC"
      ).all(cleanColony, cleanTask);
    }
    if (matches.length === 0 && cleanFailed) {
      if (cleanTask) {
        matches = this._stmt(
          "SELECT * FROM incidents WHERE colony_id = ? AND resolved = 0 AND failed_ant = ? AND (task_id = '' OR task_id = ?) ORDER BY id ASC"
        ).all(cleanColony, cleanFailed, cleanTask);
      } else {
        matches = this._stmt(
          "SELECT * FROM incidents WHERE colony_id = ? AND resolved = 0 AND failed_ant = ? ORDER BY id ASC"
        ).all(cleanColony, cleanFailed);
      }
    }

    if (matches.length > 0) {
      return matches
        .map((row) =>
          this.resolveIncident(row.id, {
            replacementAnt: cleanReplacement,
            message: cleanMsg,
            kind: cleanKind,
            severity,
            resolvedAt: ts
          })
        )
        .filter(Boolean);
    }

    if (createIfMissing && cleanMsg) {
      const created = this.recordIncident({
        colonyId: cleanColony,
        severity,
        kind: cleanKind || "failover",
        failedAnt: cleanFailed,
        replacementAnt: cleanReplacement,
        taskId: cleanTask,
        message: cleanMsg,
        resolved: true,
        createdAt: ts,
        resolvedAt: ts
      });
      return created ? [created] : [];
    }

    return [];
  }

  listIncidents(colonyId, limit = 50) {
    const cleanColony = String(colonyId || "").trim();
    if (!cleanColony) return [];
    const cap = Math.max(1, Math.min(200, Math.trunc(Number(limit) || 50)));
    return this._stmt(
      "SELECT * FROM incidents WHERE colony_id = ? ORDER BY created_at DESC, id DESC LIMIT ?"
    ).all(cleanColony, cap);
  }

  listOpenIncidents(colonyId, limit = 20) {
    const cleanColony = String(colonyId || "").trim();
    if (!cleanColony) return [];
    const cap = Math.max(1, Math.min(100, Math.trunc(Number(limit) || 20)));
    return this._stmt(
      "SELECT * FROM incidents WHERE colony_id = ? AND resolved = 0 ORDER BY id DESC LIMIT ?"
    ).all(cleanColony, cap);
  }

  getLatestTaskForAssignee(colonyId, assignee) {
    if (!colonyId || !assignee) return null;
    return (
      this._stmt(
        "SELECT * FROM tasks WHERE colony_id = ? AND assignee = ? ORDER BY updated_at DESC, created_at DESC LIMIT 1"
      ).get(colonyId, assignee) || null
    );
  }

  clearStaleAntError(colonyId, antName, { markKilled = false } = {}) {
    const cleanName = String(antName || "").trim();
    if (!colonyId || !cleanName) return null;
    const ant = this.getAnt(colonyId, cleanName);
    if (!ant || ant.state !== "error") return ant;
    const row = this._stmt(
      "SELECT COUNT(*) AS cnt FROM tasks WHERE colony_id = ? AND assignee = ? AND status = 'error'"
    ).get(colonyId, cleanName);
    if (Number(row?.cnt || 0) > 0) return ant;
    return this.updateAntState(colonyId, cleanName, {
      state: markKilled ? "killed" : "waiting",
      lastError: ""
    });
  }

  _buildFailoverIncidentDetails(colonyId, { failedAnt = "", taskId = "", title = "", replacementAnt = "", completed = false } = {}) {
    const cleanFailed = String(failedAnt || "").trim();
    const cleanReplacement = String(replacementAnt || "").trim();
    const cleanTitle = String(title || taskId || "subtask").trim();
    const ant = cleanFailed ? this.getAnt(colonyId, cleanFailed) : null;
    const openInc = taskId
      ? this._stmt("SELECT * FROM incidents WHERE colony_id = ? AND resolved = 0 AND task_id = ? ORDER BY id DESC LIMIT 1").get(colonyId, taskId)
      : cleanFailed
        ? this._stmt("SELECT * FROM incidents WHERE colony_id = ? AND resolved = 0 AND failed_ant = ? ORDER BY id DESC LIMIT 1").get(colonyId, cleanFailed)
        : null;
    const errBasis = `${openInc?.kind || ""} ${openInc?.message || ""} ${ant?.last_error || ""}`;
    const isTimeout = /timed?\s*out|timeout|超时/i.test(errBasis);
    const secMatch = errBasis.match(/after\s+(\d+)s\b/i) || errBasis.match(/(\d+)\s*s\b/i) || errBasis.match(/(\d+)\s*秒/);
    const reasonText = isTimeout
      ? secMatch
        ? `timed out after ${secMatch[1]}s`
        : "timed out"
      : "failed";
    const kind = isTimeout ? "timeout_failover" : "failover";
    const who = cleanFailed ? `@${cleanFailed}` : "Previous worker";
    let message;
    if (cleanReplacement && completed) {
      message = `[${kind}] ${who} ${reasonText} on "${cleanTitle}"; replaced by @${cleanReplacement} and completed.`;
    } else if (cleanReplacement) {
      message = `[${kind}] ${who} ${reasonText} on "${cleanTitle}"; reassigned to @${cleanReplacement}.`;
    } else if (completed) {
      message = `[${kind}] ${who} ${reasonText} on "${cleanTitle}"; recovered and completed.`;
    } else {
      message = `[${kind}] ${who} ${reasonText} on "${cleanTitle}"; error recovered.`;
    }
    return { kind, message };
  }

  recoverTaskError(
    colonyId,
    {
      oldTaskId = "",
      failedAnt = "",
      recoveredFrom = "",
      replacementAnt = "",
      newTaskId = "",
      newTaskTitle = "",
      completed = false,
      includeBlocked = false
    } = {}
  ) {
    const cleanColony = String(colonyId || "").trim();
    if (!cleanColony) return { recoveredTasks: [], resolvedIncidents: [] };

    let targetTaskId = String(oldTaskId || "").trim();
    let targetFailedAnt = String(failedAnt || "").trim();
    const cleanFrom = String(recoveredFrom || "").trim();
    if (cleanFrom) {
      const fromTask = this.getTask(cleanColony, cleanFrom);
      if (fromTask && !targetTaskId) {
        targetTaskId = fromTask.task_id;
      } else if (!targetFailedAnt) {
        targetFailedAnt = cleanFrom.replace(/^@/, "");
      }
    }

    const cleanReplacement = String(replacementAnt || "").trim();
    const cleanNewTaskId = String(newTaskId || "").trim();
    const now = Date.now();
    const tasksToRecover = [];
    const seenTaskIds = new Set();

    if (targetTaskId) {
      const found = this.getTask(cleanColony, targetTaskId);
      if (found) {
        if (!targetFailedAnt && found.assignee) targetFailedAnt = found.assignee;
        if (
          found.task_id !== cleanNewTaskId &&
          (found.status === "error" || (includeBlocked && found.status === "blocked"))
        ) {
          seenTaskIds.add(found.task_id);
          tasksToRecover.push(found);
        }
      }
    }

    if (targetFailedAnt && tasksToRecover.length === 0) {
      const statuses = includeBlocked ? ["error", "blocked"] : ["error"];
      const placeholders = statuses.map(() => "?").join(",");
      const rows = this._stmt(
        `SELECT * FROM tasks WHERE colony_id = ? AND assignee = ? AND status IN (${placeholders})`
      ).all(cleanColony, targetFailedAnt, ...statuses);
      for (const row of rows) {
        if (row.task_id !== cleanNewTaskId && !seenTaskIds.has(row.task_id)) {
          seenTaskIds.add(row.task_id);
          tasksToRecover.push(row);
        }
      }
    }

    const recoveredTasks = [];
    const resolvedIncidents = [];
    const touchedAnts = new Set();

    for (const oldTask of tasksToRecover) {
      this._stmt("UPDATE tasks SET status = 'recovered', updated_at = ? WHERE colony_id = ? AND task_id = ?").run(
        now,
        cleanColony,
        oldTask.task_id
      );
      const updated = this.getTask(cleanColony, oldTask.task_id);
      if (updated) recoveredTasks.push(updated);
      const failedOwner = oldTask.assignee || targetFailedAnt;
      if (failedOwner) touchedAnts.add(failedOwner);

      const { kind, message } = this._buildFailoverIncidentDetails(cleanColony, {
        failedAnt: failedOwner,
        taskId: oldTask.task_id,
        title: oldTask.title || newTaskTitle || oldTask.task_id,
        replacementAnt: cleanReplacement,
        completed
      });
      const incList = this.resolveIncidentsByTarget({
        colonyId: cleanColony,
        taskId: oldTask.task_id,
        failedAnt: failedOwner,
        replacementAnt: cleanReplacement,
        kind,
        severity: "warn",
        message,
        resolvedAt: now,
        createIfMissing: true
      });
      resolvedIncidents.push(...incList);
    }

    // Even if the same task_id was updated in place (so tasksToRecover is empty), still resolve open incidents & clear stale ant error
    if (tasksToRecover.length === 0 && (targetTaskId || targetFailedAnt)) {
      if (targetFailedAnt) touchedAnts.add(targetFailedAnt);
      const refTask = targetTaskId ? this.getTask(cleanColony, targetTaskId) : null;
      const { kind, message } = this._buildFailoverIncidentDetails(cleanColony, {
        failedAnt: targetFailedAnt,
        taskId: targetTaskId,
        title: newTaskTitle || refTask?.title || targetTaskId || "subtask",
        replacementAnt: cleanReplacement,
        completed
      });
      const incList = this.resolveIncidentsByTarget({
        colonyId: cleanColony,
        taskId: targetTaskId,
        failedAnt: targetFailedAnt,
        replacementAnt: cleanReplacement,
        kind,
        severity: "warn",
        message,
        resolvedAt: now,
        createIfMissing: Boolean(targetFailedAnt && cleanReplacement && targetFailedAnt !== cleanReplacement)
      });
      resolvedIncidents.push(...incList);
    }

    for (const antName of touchedAnts) {
      this.clearStaleAntError(cleanColony, antName);
    }
    if (recoveredTasks.length > 0) {
      this._stmt("UPDATE colonies SET updated_at = ? WHERE id = ?").run(now, cleanColony);
      this._bumpWriteRev();
    }

    return { recoveredTasks, resolvedIncidents };
  }

  finalizeIncidentsForReplacement(colonyId, replacementAnt, { taskId = "", taskTitle = "" } = {}) {
    const cleanColony = String(colonyId || "").trim();
    const cleanRep = String(replacementAnt || "").trim();
    if (!cleanColony || !cleanRep) return [];
    const now = Date.now();
    const updated = [];

    // 1. Upgrade any failover incidents previously marked "reassigned to @rep." -> "replaced by @rep and completed."
    const repRows = this._stmt(
      "SELECT * FROM incidents WHERE colony_id = ? AND replacement_ant = ? ORDER BY id DESC LIMIT 10"
    ).all(cleanColony, cleanRep);
    const suffix = `reassigned to @${cleanRep}.`;
    for (const row of repRows) {
      const msg = String(row.message || "");
      if (msg.includes(suffix)) {
        const nextMsg = msg.replace(suffix, `replaced by @${cleanRep} and completed.`);
        const res = this.resolveIncident(row.id, {
          replacementAnt: cleanRep,
          message: nextMsg,
          resolvedAt: now
        });
        if (res) updated.push(res);
      } else if (Number(row.resolved || 0) === 0) {
        const res = this.resolveIncident(row.id, { replacementAnt: cleanRep, resolvedAt: now });
        if (res) updated.push(res);
      }
    }

    // 2. Also resolve any open incident on the same taskId or failed self-retry
    const cleanTaskId = String(taskId || "").trim();
    if (cleanTaskId) {
      const selfResolved = this.resolveIncidentsByTarget({
        colonyId: cleanColony,
        taskId: cleanTaskId,
        failedAnt: cleanRep,
        replacementAnt: cleanRep,
        kind: "retry_recovered",
        severity: "warn",
        message: `[retry_recovered] @${cleanRep} recovered and completed "${taskTitle || cleanTaskId}".`,
        resolvedAt: now,
        createIfMissing: false
      });
      updated.push(...selfResolved);
    } else {
      const selfOpen = this._stmt(
        "SELECT * FROM incidents WHERE colony_id = ? AND resolved = 0 AND failed_ant = ? ORDER BY id ASC"
      ).all(cleanColony, cleanRep);
      for (const row of selfOpen) {
        const t = row.task_id ? this.getTask(cleanColony, row.task_id) : null;
        const title = taskTitle || t?.title || row.task_id || "subtask";
        const res = this.resolveIncident(row.id, {
          replacementAnt: cleanRep,
          kind: "retry_recovered",
          severity: "warn",
          message: `[retry_recovered] @${cleanRep} recovered and completed "${title}".`,
          resolvedAt: now
        });
        if (res) updated.push(res);
      }
    }

    // 3. Auto-recover any superseded error task with exact same normalized title owned by a different ant
    const cleanTitle = String(taskTitle || "").trim();
    if (cleanTitle) {
      const dupErrors = this._stmt(
        "SELECT * FROM tasks WHERE colony_id = ? AND status = 'error' AND title = ? AND assignee != ?"
      ).all(cleanColony, cleanTitle, cleanRep);
      for (const dup of dupErrors) {
        const rec = this.recoverTaskError(cleanColony, {
          oldTaskId: dup.task_id,
          failedAnt: dup.assignee,
          replacementAnt: cleanRep,
          newTaskId: cleanTaskId,
          newTaskTitle: cleanTitle,
          completed: true
        });
        updated.push(...rec.resolvedIncidents);
      }
    }

    return updated;
  }

  upsertAnt({
    colonyId,
    name,
    role,
    expertTitle = "",
    engine,
    model,
    effort = "",
    sandbox = "read-only",
    cwd = "",
    worktree = false,
    channel = "main",
    state = "idle",
    sessionId = "",
    ownerPid = 0,
    workerPid = 0,
    nativeConvId = "",
    codexArchived = 0,
    addInputTokens = 0,
    addCachedInputTokens = 0,
    addReasoningTokens = 0
  }) {
    const now = Date.now();
    const cleanExpertTitle = sanitizeExpertTitle(expertTitle);
    const cleanOwnerPid = Math.max(0, Math.trunc(Number(ownerPid) || 0));
    const cleanWorkerPid = Math.max(0, Math.trunc(Number(workerPid) || 0));
    const cleanNativeConvId = typeof nativeConvId === "string" ? nativeConvId.trim() : "";
    const cleanArchived = codexArchived ? 1 : 0;
    const addInTok = Math.max(0, Math.round(Number(addInputTokens) || 0));
    const addCachedTok = Math.max(0, Math.round(Number(addCachedInputTokens) || 0));
    const addReasonTok = Math.max(0, Math.round(Number(addReasoningTokens) || 0));
    this._stmt(`
      INSERT INTO ants (colony_id, name, role, expert_title, engine, model, effort, sandbox, cwd, worktree, channel, state, session_id, turns, last_duration_ms, last_error, total_tokens, input_tokens, cached_input_tokens, reasoning_tokens, owner_pid, worker_pid, native_conv_id, codex_archived, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, '', 0, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(colony_id, name) DO UPDATE SET
        role = excluded.role,
        expert_title = CASE WHEN excluded.expert_title != '' THEN excluded.expert_title ELSE ants.expert_title END,
        engine = excluded.engine,
        model = excluded.model,
        effort = excluded.effort,
        sandbox = excluded.sandbox,
        cwd = excluded.cwd,
        worktree = excluded.worktree,
        channel = excluded.channel,
        state = excluded.state,
        input_tokens = ants.input_tokens + excluded.input_tokens,
        cached_input_tokens = ants.cached_input_tokens + excluded.cached_input_tokens,
        reasoning_tokens = ants.reasoning_tokens + excluded.reasoning_tokens,
        owner_pid = CASE WHEN excluded.owner_pid > 0 THEN excluded.owner_pid ELSE ants.owner_pid END,
        worker_pid = CASE WHEN excluded.worker_pid > 0 THEN excluded.worker_pid ELSE ants.worker_pid END,
        native_conv_id = CASE WHEN excluded.native_conv_id != '' THEN excluded.native_conv_id ELSE ants.native_conv_id END,
        updated_at = excluded.updated_at
    `).run(
      colonyId,
      name,
      role,
      cleanExpertTitle,
      engine,
      model,
      effort,
      sandbox,
      cwd,
      worktree ? 1 : 0,
      channel,
      state,
      sessionId,
      addInTok,
      addCachedTok,
      addReasonTok,
      cleanOwnerPid,
      cleanWorkerPid,
      cleanNativeConvId,
      cleanArchived,
      now,
      now
    );
    this._bumpWriteRev();
    return this.getAnt(colonyId, name);
  }

  getAnt(colonyId, name) {
    return this._stmt("SELECT * FROM ants WHERE colony_id = ? AND name = ?").get(colonyId, name) || null;
  }

  listAnts(colonyId) {
    return this._stmt("SELECT * FROM ants WHERE colony_id = ? ORDER BY created_at ASC").all(colonyId);
  }

  updateAntState(colonyId, name, patch = {}) {
    const current = this.getAnt(colonyId, name);
    if (!current) return null;
    const now = Date.now();
    const nextState = patch.state ?? current.state;
    const nextExpertTitle =
      patch.expertTitle !== undefined
        ? sanitizeExpertTitle(patch.expertTitle)
        : String(current.expert_title || "");
    const nextModel = patch.model ?? current.model;
    const nextEffort = patch.effort ?? current.effort;
    const nextSandbox = patch.sandbox !== undefined ? patch.sandbox : current.sandbox;
    const nextSessionId = patch.sessionId !== undefined ? patch.sessionId : current.session_id;
    const nextTurns = patch.incrementTurn ? current.turns + 1 : current.turns;
    const nextDur = patch.lastDurationMs !== undefined ? patch.lastDurationMs : current.last_duration_ms;
    const nextErr = patch.lastError !== undefined ? patch.lastError : current.last_error;
    const currentTokens = Number(current.total_tokens || 0);
    const addedTokens = Math.max(0, Math.round(Number(patch.addTokens) || 0));
    const nextTokens =
      patch.totalTokens !== undefined
        ? Math.max(0, Math.round(Number(patch.totalTokens) || 0))
        : currentTokens + addedTokens;
    const currentInputTokens = Number(current.input_tokens || 0);
    const addedInputTokens = Math.max(0, Math.round(Number(patch.addInputTokens) || 0));
    const nextInputTokens =
      patch.inputTokens !== undefined
        ? Math.max(0, Math.round(Number(patch.inputTokens) || 0))
        : currentInputTokens + addedInputTokens;
    const currentCachedInputTokens = Number(current.cached_input_tokens || 0);
    const addedCachedInputTokens = Math.max(0, Math.round(Number(patch.addCachedInputTokens) || 0));
    const nextCachedInputTokens =
      patch.cachedInputTokens !== undefined
        ? Math.max(0, Math.round(Number(patch.cachedInputTokens) || 0))
        : currentCachedInputTokens + addedCachedInputTokens;
    const currentReasoningTokens = Number(current.reasoning_tokens || 0);
    const addedReasoningTokens = Math.max(0, Math.round(Number(patch.addReasoningTokens) || 0));
    const nextReasoningTokens =
      patch.reasoningTokens !== undefined
        ? Math.max(0, Math.round(Number(patch.reasoningTokens) || 0))
        : currentReasoningTokens + addedReasoningTokens;
    const nextActivityAt =
      patch.lastActivityAt !== undefined
        ? Math.max(0, Math.trunc(Number(patch.lastActivityAt) || 0))
        : Number(current.last_activity_at || 0);
    const nextActivitySummary =
      patch.lastActivitySummary !== undefined
        ? String(patch.lastActivitySummary || "").slice(0, 120)
        : String(current.last_activity_summary || "");
    const sessionChanged =
      patch.sessionId !== undefined &&
      String(patch.sessionId || "") !== String(current.session_id || "") &&
      Boolean(current.session_id);
    const nextInjectedJson =
      patch.injectedSeqs !== undefined
        ? JSON.stringify(
            Array.from(
              new Set(
                (Array.isArray(patch.injectedSeqs) ? patch.injectedSeqs : [])
                  .map((n) => Math.trunc(Number(n)))
                  .filter((n) => Number.isInteger(n) && n > 0)
              )
            ).sort((a, b) => a - b)
          )
        : sessionChanged
          ? "[]"
          : String(current.injected_seqs_json || "[]");
    const nextOwnerPid =
      patch.ownerPid !== undefined
        ? Math.max(0, Math.trunc(Number(patch.ownerPid) || 0))
        : Number(current.owner_pid || 0);
    const nextWorkerPid =
      patch.workerPid !== undefined
        ? Math.max(0, Math.trunc(Number(patch.workerPid) || 0))
        : Number(current.worker_pid || 0);
    const nextNativeConvId =
      patch.nativeConvId !== undefined
        ? String(patch.nativeConvId || "").trim()
        : String(current.native_conv_id || "");
    const nextCodexArchived =
      patch.codexArchived !== undefined
        ? patch.codexArchived
          ? 1
          : 0
        : Number(current.codex_archived || 0);

    this._stmt(`
      UPDATE ants SET
        state = ?, expert_title = ?, model = ?, effort = ?, sandbox = ?, session_id = ?, turns = ?,
        last_duration_ms = ?, last_error = ?, total_tokens = ?,
        input_tokens = ?, cached_input_tokens = ?, reasoning_tokens = ?,
        last_activity_at = ?, last_activity_summary = ?, injected_seqs_json = ?,
        owner_pid = ?, worker_pid = ?, native_conv_id = ?, codex_archived = ?, updated_at = ?
      WHERE colony_id = ? AND name = ?
    `).run(
      nextState,
      nextExpertTitle,
      nextModel,
      nextEffort,
      nextSandbox,
      nextSessionId,
      nextTurns,
      nextDur,
      nextErr,
      nextTokens,
      nextInputTokens,
      nextCachedInputTokens,
      nextReasoningTokens,
      nextActivityAt,
      nextActivitySummary,
      nextInjectedJson,
      nextOwnerPid,
      nextWorkerPid,
      nextNativeConvId,
      nextCodexArchived,
      now,
      colonyId,
      name
    );
    this._stmt("UPDATE colonies SET updated_at = ? WHERE id = ?").run(now, colonyId);
    this._bumpWriteRev();
    return this.getAnt(colonyId, name);
  }

  updateAntActivity(colonyId, name, { lastActivityAt = Date.now(), lastActivitySummary = "" } = {}) {
    if (!colonyId || !name) return;
    const ts = Number.isFinite(Number(lastActivityAt)) ? Math.max(0, Math.trunc(Number(lastActivityAt))) : Date.now();
    const summary = String(lastActivitySummary || "").replace(/\s+/g, " ").trim().slice(0, 72);
    this._stmt(
      "UPDATE ants SET last_activity_at = ?, last_activity_summary = ?, updated_at = ? WHERE colony_id = ? AND name = ?"
    ).run(ts, summary, Date.now(), colonyId, name);
    this._bumpWriteRev();
  }

  getAntInjectedSeqs(colonyId, name) {
    const ant = this.getAnt(colonyId, name);
    if (!ant || !ant.injected_seqs_json) return [];
    try {
      const parsed = JSON.parse(ant.injected_seqs_json);
      if (!Array.isArray(parsed)) return [];
      return parsed.map((n) => Math.trunc(Number(n))).filter((n) => Number.isInteger(n) && n > 0);
    } catch {
      return [];
    }
  }

  recordAntInjectedSeqs(colonyId, name, seqs = []) {
    if (!colonyId || !name || !Array.isArray(seqs) || seqs.length === 0) return [];
    const existing = this.getAntInjectedSeqs(colonyId, name);
    const merged = Array.from(
      new Set([
        ...existing,
        ...seqs.map((s) => Math.trunc(Number(String(s).replace(/^#/, "")))).filter((n) => Number.isInteger(n) && n > 0)
      ])
    ).sort((a, b) => a - b);
    this._stmt("UPDATE ants SET injected_seqs_json = ? WHERE colony_id = ? AND name = ?").run(
      JSON.stringify(merged),
      colonyId,
      name
    );
    this._bumpWriteRev();
    return merged;
  }

  upsertTask({
    colonyId,
    taskId,
    title = "",
    assignee = "",
    status = "queued",
    resultSeq = 0,
    groupId = "",
    groupTitle = "",
    groupDesc = "",
    replacesTaskId = "",
    recoveredFrom = ""
  }) {
    const now = Date.now();
    const cleanTaskId = String(taskId || (assignee ? `task-${assignee}` : `task-${now.toString(36)}`)).trim();
    const cleanAssignee = String(assignee || "").trim();
    const rawTitle = String(title || "").trim();
    const cleanTitle = rawTitle ? sanitizeTaskTitle(rawTitle, cleanAssignee || cleanTaskId) : "";
    const insertTitle = cleanTitle || cleanAssignee || cleanTaskId;
    const cleanStatus = normalizeTaskStatus(status, "queued");
    const cleanResultSeq = Math.max(0, Math.trunc(Number(resultSeq) || 0));
    const cleanGroupId = String(groupId || "").trim();
    const cleanGroupTitle = String(groupTitle || "").trim();
    const cleanGroupDesc = String(groupDesc || "").trim();
    const prevTask = this.getTask(colonyId, cleanTaskId);

    this._stmt(`
      INSERT INTO tasks (colony_id, task_id, title, assignee, status, result_seq, group_id, group_title, group_desc, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(colony_id, task_id) DO UPDATE SET
        title = CASE WHEN ? != '' THEN ? ELSE tasks.title END,
        assignee = CASE WHEN excluded.assignee != '' THEN excluded.assignee ELSE tasks.assignee END,
        status = excluded.status,
        result_seq = CASE WHEN excluded.result_seq > 0 THEN excluded.result_seq ELSE tasks.result_seq END,
        group_id = CASE WHEN excluded.group_id != '' THEN excluded.group_id ELSE tasks.group_id END,
        group_title = CASE WHEN excluded.group_title != '' THEN excluded.group_title ELSE tasks.group_title END,
        group_desc = CASE WHEN excluded.group_desc != '' THEN excluded.group_desc ELSE tasks.group_desc END,
        updated_at = excluded.updated_at
    `).run(
      colonyId,
      cleanTaskId,
      insertTitle,
      cleanAssignee,
      cleanStatus,
      cleanResultSeq,
      cleanGroupId,
      cleanGroupTitle,
      cleanGroupDesc,
      now,
      now,
      cleanTitle,
      cleanTitle
    );
    this._stmt("UPDATE colonies SET updated_at = ? WHERE id = ?").run(now, colonyId);
    this._bumpWriteRev();
    const saved = this.getTask(colonyId, cleanTaskId);

    // Handle explicit replacesTaskId / recoveredFrom failover links
    if (replacesTaskId || recoveredFrom) {
      this.recoverTaskError(colonyId, {
        oldTaskId: replacesTaskId,
        recoveredFrom,
        replacementAnt: cleanAssignee || saved?.assignee || "",
        newTaskId: cleanTaskId,
        newTaskTitle: saved?.title || insertTitle,
        completed: cleanStatus === "done"
      });
    }

    // Handle in-place transition of an error task -> working/done/queued/recovered
    if (prevTask && prevTask.status === "error" && cleanStatus !== "error") {
      const effectiveAssignee = cleanAssignee || prevTask.assignee || "";
      if (cleanStatus === "recovered") {
        this.recoverTaskError(colonyId, {
          oldTaskId: cleanTaskId,
          failedAnt: prevTask.assignee || "",
          replacementAnt: effectiveAssignee !== prevTask.assignee ? effectiveAssignee : "",
          newTaskTitle: saved?.title || prevTask.title,
          completed: false
        });
      } else if (prevTask.assignee && effectiveAssignee && effectiveAssignee !== prevTask.assignee) {
        this.recoverTaskError(colonyId, {
          oldTaskId: cleanTaskId,
          failedAnt: prevTask.assignee,
          replacementAnt: effectiveAssignee,
          newTaskId: cleanTaskId,
          newTaskTitle: saved?.title || prevTask.title,
          completed: cleanStatus === "done"
        });
      } else if (cleanStatus === "done") {
        if (prevTask.assignee) this.clearStaleAntError(colonyId, prevTask.assignee);
        this.finalizeIncidentsForReplacement(colonyId, effectiveAssignee, {
          taskId: cleanTaskId,
          taskTitle: saved?.title || prevTask.title
        });
      }
    } else if (cleanStatus === "done" && (cleanAssignee || saved?.assignee)) {
      this.finalizeIncidentsForReplacement(colonyId, cleanAssignee || saved.assignee, {
        taskId: cleanTaskId,
        taskTitle: saved?.title || insertTitle
      });
    }

    return this.getTask(colonyId, cleanTaskId);
  }

  getTask(colonyId, taskId) {
    return this._stmt("SELECT * FROM tasks WHERE colony_id = ? AND task_id = ?").get(colonyId, taskId) || null;
  }

  listTasks(colonyId) {
    return this._stmt("SELECT * FROM tasks WHERE colony_id = ? ORDER BY created_at ASC, task_id ASC").all(colonyId);
  }

  updateTaskForAssignee(colonyId, assignee, { status, resultSeq = 0, taskId = "", onlyActive = false } = {}) {
    if (!assignee && !taskId) return null;
    const cleanStatus = normalizeTaskStatus(status, "working");
    const cleanResultSeq = Math.max(0, Math.trunc(Number(resultSeq) || 0));
    const now = Date.now();

    let target = null;
    if (taskId) {
      target = this.getTask(colonyId, taskId);
    }
    if (!target && assignee) {
      target =
        this._stmt(
          "SELECT * FROM tasks WHERE colony_id = ? AND assignee = ? ORDER BY updated_at DESC, created_at DESC LIMIT 1"
        ).get(colonyId, assignee) || null;
    }
    if (!target) return null;
    if (onlyActive && target.status !== "working" && target.status !== "queued") {
      return target;
    }

    this._stmt(`
      UPDATE tasks SET
        status = ?,
        result_seq = CASE WHEN ? > 0 THEN ? ELSE result_seq END,
        updated_at = ?
      WHERE colony_id = ? AND task_id = ?
    `).run(cleanStatus, cleanResultSeq, cleanResultSeq, now, colonyId, target.task_id);
    this._stmt("UPDATE colonies SET updated_at = ? WHERE id = ?").run(now, colonyId);
    this._bumpWriteRev();
    const updated = this.getTask(colonyId, target.task_id);
    if (cleanStatus === "done") {
      const doneAssignee = updated?.assignee || assignee || "";
      if (target.status === "error" && target.assignee) {
        this.clearStaleAntError(colonyId, target.assignee);
      }
      if (doneAssignee) {
        this.finalizeIncidentsForReplacement(colonyId, doneAssignee, {
          taskId: target.task_id,
          taskTitle: updated?.title || target.title || ""
        });
      }
    } else if (cleanStatus === "recovered" && target.assignee) {
      this.clearStaleAntError(colonyId, target.assignee);
    }
    return updated;
  }

  getProgress(colonyId) {
    const taskRow = this._stmt(`
      SELECT
        COUNT(*) AS raw_total,
        COALESCE(SUM(CASE WHEN status != 'recovered' THEN 1 ELSE 0 END), 0) AS total,
        COALESCE(SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END), 0) AS completed,
        COALESCE(SUM(CASE WHEN status = 'working' THEN 1 ELSE 0 END), 0) AS working,
        COALESCE(SUM(CASE WHEN status = 'queued' THEN 1 ELSE 0 END), 0) AS queued,
        COALESCE(SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END), 0) AS error,
        COALESCE(SUM(CASE WHEN status = 'blocked' THEN 1 ELSE 0 END), 0) AS blocked,
        COALESCE(SUM(CASE WHEN status = 'recovered' THEN 1 ELSE 0 END), 0) AS recovered
      FROM tasks WHERE colony_id = ?
    `).get(colonyId);

    const rawTotal = Number(taskRow?.raw_total || 0);
    if (rawTotal > 0) {
      const total = Number(taskRow.total || 0);
      const completed = Number(taskRow.completed || 0);
      const recovered = Number(taskRow.recovered || 0);
      return {
        total,
        completed,
        working: Number(taskRow.working || 0),
        queued: Number(taskRow.queued || 0),
        error: Number(taskRow.error || 0),
        blocked: Number(taskRow.blocked || 0),
        recovered,
        pct: total > 0 ? Math.round((completed / total) * 100) : recovered > 0 ? 100 : 0,
        derived: false
      };
    }

    // Backward-compatible fallback: derive progress from non-killed ants when no explicit tasks exist
    const antRow = this._stmt(`
      SELECT
        COUNT(*) AS total,
        COALESCE(SUM(CASE WHEN state = 'done' THEN 1 ELSE 0 END), 0) AS completed,
        COALESCE(SUM(CASE WHEN state = 'working' THEN 1 ELSE 0 END), 0) AS working,
        COALESCE(SUM(CASE WHEN state = 'queued' THEN 1 ELSE 0 END), 0) AS queued,
        COALESCE(SUM(CASE WHEN state = 'error' THEN 1 ELSE 0 END), 0) AS error
      FROM ants WHERE colony_id = ? AND state != 'killed'
    `).get(colonyId);
    const total = Number(antRow?.total || 0);
    const completed = Number(antRow?.completed || 0);
    return {
      total,
      completed,
      working: Number(antRow?.working || 0),
      queued: Number(antRow?.queued || 0),
      error: Number(antRow?.error || 0),
      blocked: 0,
      recovered: 0,
      pct: total > 0 ? Math.round((completed / total) * 100) : 0,
      derived: true
    };
  }

  setQuotaCache(provider, payload, updatedAt = Date.now()) {
    const cleanProvider = String(provider || "").trim();
    if (!cleanProvider) return null;
    const ts = Number.isFinite(Number(updatedAt)) ? Math.trunc(Number(updatedAt)) : Date.now();
    this._stmt(`
      INSERT INTO quota_cache (provider, payload_json, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(provider) DO UPDATE SET
        payload_json = excluded.payload_json,
        updated_at = excluded.updated_at
    `).run(cleanProvider, JSON.stringify(payload ?? {}), ts);
    this._quotaWriteRev += 1;
    this._bumpWriteRev();
    return { provider: cleanProvider, payload, updatedAt: ts };
  }

  getQuotaCache(provider) {
    const row = this._stmt("SELECT * FROM quota_cache WHERE provider = ?").get(String(provider || "").trim());
    if (!row) return null;
    try {
      return {
        provider: row.provider,
        payload: JSON.parse(row.payload_json || "{}"),
        updatedAt: Number(row.updated_at || 0)
      };
    } catch {
      return null;
    }
  }

  getAllQuotaCache() {
    const rows = this._stmt("SELECT * FROM quota_cache").all();
    const result = {};
    for (const row of rows) {
      try {
        result[row.provider] = {
          payload: JSON.parse(row.payload_json || "{}"),
          updatedAt: Number(row.updated_at || 0)
        };
      } catch {
        // ignore corrupted row
      }
    }
    return result;
  }

  getEngineUsageStats(engine, colonyId = null) {
    const eng = String(engine || "").trim();
    const totalRow =
      this._stmt(
        "SELECT COALESCE(SUM(turns), 0) AS calls, COALESCE(SUM(total_tokens), 0) AS tokens FROM ants WHERE engine = ?"
      ).get(eng) || {};
    let colonyCalls = 0;
    let colonyTokens = 0;
    let lastError = "";
    let lastUpdatedAt = 0;

    if (colonyId) {
      const colRow =
        this._stmt(
          "SELECT COALESCE(SUM(turns), 0) AS calls, COALESCE(SUM(total_tokens), 0) AS tokens, MAX(updated_at) AS updated_at FROM ants WHERE colony_id = ? AND engine = ?"
        ).get(colonyId, eng) || {};
      colonyCalls = Number(colRow.calls || 0);
      colonyTokens = Number(colRow.tokens || 0);
      lastUpdatedAt = Number(colRow.updated_at || 0);
      const errRow =
        this._stmt(
          "SELECT last_error, updated_at FROM ants WHERE colony_id = ? AND engine = ? ORDER BY updated_at DESC LIMIT 1"
        ).get(colonyId, eng) || null;
      if (errRow) {
        lastError = String(errRow.last_error || "");
        lastUpdatedAt = Math.max(lastUpdatedAt, Number(errRow.updated_at || 0));
      }
    } else {
      colonyCalls = Number(totalRow.calls || 0);
      colonyTokens = Number(totalRow.tokens || 0);
      const errRow =
        this._stmt("SELECT last_error, updated_at FROM ants WHERE engine = ? ORDER BY updated_at DESC LIMIT 1").get(
          eng
        ) || null;
      if (errRow) {
        lastError = String(errRow.last_error || "");
        lastUpdatedAt = Number(errRow.updated_at || 0);
      }
    }

    return {
      colonyCalls,
      colonyTokens,
      totalCalls: Number(totalRow.calls || 0),
      totalTokens: Number(totalRow.tokens || 0),
      lastError,
      lastUpdatedAt
    };
  }

  postMessage({
    colonyId,
    channel = "main",
    sender,
    senderEngine = "",
    senderModel = "",
    recipient = "all",
    kind = "post",
    content,
    summary = "",
    refs = [],
    durationMs = 0,
    totalTokens = 0,
    inputTokens = 0,
    cachedInputTokens = 0,
    reasoningTokens = 0
  }) {
    const now = Date.now();
    const cleanSummary = summary || summarizeText(content);
    const refsJson = JSON.stringify(Array.isArray(refs) ? refs : []);
    const durMs = Math.max(0, Math.round(Number(durationMs) || 0));
    const tokCount = Math.max(0, Math.round(Number(totalTokens) || 0));
    const inTokCount = Math.max(0, Math.round(Number(inputTokens) || 0));
    const cachedTokCount = Math.max(0, Math.round(Number(cachedInputTokens) || 0));
    const reasonTokCount = Math.max(0, Math.round(Number(reasoningTokens) || 0));

    const cleanContent = String(content || "");
    let nextSeq = 1;
    this.withTransaction(() => {
      const maxRow = this._stmt("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM messages WHERE colony_id = ?").get(
        colonyId
      );
      nextSeq = Number(maxRow?.max_seq || 0) + 1;
      this._stmt(`
        INSERT INTO messages (colony_id, seq, channel, sender, sender_engine, sender_model, recipient, kind, summary, content, refs_json, duration_ms, total_tokens, input_tokens, cached_input_tokens, reasoning_tokens, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        colonyId,
        nextSeq,
        channel,
        sender,
        senderEngine,
        senderModel,
        recipient,
        kind,
        cleanSummary,
        cleanContent,
        refsJson,
        durMs,
        tokCount,
        inTokCount,
        cachedTokCount,
        reasonTokCount,
        now
      );
      if (this._ftsAvailable) {
        try {
          this._stmt(`
            INSERT INTO messages_fts (colony_id, seq, channel, sender, summary, content)
            VALUES (?, ?, ?, ?, ?, ?)
          `).run(colonyId, nextSeq, channel, sender, cleanSummary, cleanContent);
        } catch {}
      }
      this._stmt("UPDATE colonies SET updated_at = ? WHERE id = ?").run(now, colonyId);
    });
    return {
      colony_id: colonyId,
      seq: nextSeq,
      channel,
      sender,
      sender_engine: senderEngine,
      sender_model: senderModel,
      recipient,
      kind,
      summary: cleanSummary,
      content: cleanContent,
      refs_json: refsJson,
      duration_ms: durMs,
      total_tokens: tokCount,
      input_tokens: inTokCount,
      cached_input_tokens: cachedTokCount,
      reasoning_tokens: reasonTokCount,
      created_at: now
    };
  }

  getMessageBySeq(colonyId, seq) {
    if (seq === undefined) {
      return this._stmt("SELECT * FROM messages WHERE seq = ? ORDER BY created_at DESC LIMIT 1").get(colonyId) || null;
    }
    return this._stmt("SELECT * FROM messages WHERE colony_id = ? AND seq = ?").get(colonyId, seq) || null;
  }

  getMessagesBySeqs(colonyId, seqs = []) {
    const nums = seqs.map((s) => Number(String(s).replace(/^#/, ""))).filter((n) => Number.isInteger(n) && n > 0);
    if (nums.length === 0) return [];
    const placeholders = nums.map(() => "?").join(",");
    return this._stmt(`SELECT * FROM messages WHERE colony_id = ? AND seq IN (${placeholders}) ORDER BY seq ASC`).all(
      colonyId,
      ...nums
    );
  }

  readBoard(colonyId, { since = 0, channel = "", limit = 30, includeContent = true } = {}) {
    const cap = Math.max(1, Math.min(100, Number(limit) || 30));
    const sinceNum = Number(since) || 0;
    if (includeContent === false) {
      if (channel && channel !== "*") {
        return this._stmt(`
          SELECT
            colony_id, seq, channel, sender, sender_engine, sender_model,
            recipient, kind, summary, SUBSTR(content, 1, 360) AS content, refs_json,
            duration_ms, total_tokens, input_tokens, cached_input_tokens, reasoning_tokens, created_at
          FROM messages
          WHERE colony_id = ? AND seq > ? AND channel = ?
          ORDER BY seq ASC LIMIT ?
        `).all(colonyId, sinceNum, channel, cap);
      }
      return this._stmt(`
        SELECT
          colony_id, seq, channel, sender, sender_engine, sender_model,
          recipient, kind, summary, SUBSTR(content, 1, 360) AS content, refs_json,
          duration_ms, total_tokens, input_tokens, cached_input_tokens, reasoning_tokens, created_at
        FROM messages
        WHERE colony_id = ? AND seq > ?
        ORDER BY seq ASC LIMIT ?
      `).all(colonyId, sinceNum, cap);
    }
    if (channel && channel !== "*") {
      return this._stmt(
        "SELECT * FROM messages WHERE colony_id = ? AND seq > ? AND channel = ? ORDER BY seq ASC LIMIT ?"
      ).all(colonyId, sinceNum, channel, cap);
    }
    return this._stmt("SELECT * FROM messages WHERE colony_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?").all(
      colonyId,
      sinceNum,
      cap
    );
  }

  getLatestSeq(colonyId) {
    const row = this._stmt("SELECT MAX(seq) AS max_seq FROM messages WHERE colony_id = ?").get(colonyId);
    return Number(row?.max_seq || 0);
  }

  searchMessages(colonyId, query, { channel = "", limit = 10 } = {}) {
    const cleanColony = String(colonyId || "").trim();
    const rawQuery = String(query || "").trim();
    if (!cleanColony || !rawQuery) return [];
    const cap = Math.max(1, Math.min(50, Math.trunc(Number(limit) || 10)));
    const cleanChannel = typeof channel === "string" && channel.trim() && channel.trim() !== "*" ? channel.trim() : "";

    const buildMatchSnippet = (text, needle, maxLen = 160) => {
      const flat = String(text || "").replace(/\s+/g, " ").trim();
      if (flat.length <= maxLen) return flat;
      const idx = flat.toLowerCase().indexOf(needle.toLowerCase());
      if (idx < 0) return `${flat.slice(0, maxLen - 1)}…`;
      const half = Math.floor((maxLen - needle.length) / 2);
      const start = Math.max(0, idx - Math.max(20, half));
      const end = Math.min(flat.length, start + maxLen);
      return `${start > 0 ? "…" : ""}${flat.slice(start, end).trim()}${end < flat.length ? "…" : ""}`;
    };

    // 1. Primary path: SQLite FTS5 BM25 search with match-centered snippets
    if (this._ftsAvailable) {
      const tokens = rawQuery
        .split(/\s+/)
        .map((t) => t.replace(/"/g, "").trim())
        .filter(Boolean)
        .slice(0, 8);
      if (tokens.length > 0) {
        const ftsMatchExpr = tokens.map((t) => `"${t}"`).join(" AND ");
        try {
          const rows = cleanChannel
            ? this._stmt(`
                SELECT m.*, snippet(messages_fts, 5, '«', '»', '…', 24) AS snippet, bm25(messages_fts) AS rank
                FROM messages_fts
                JOIN messages m ON m.colony_id = messages_fts.colony_id AND m.seq = messages_fts.seq
                WHERE messages_fts.colony_id = ? AND messages_fts.channel = ? AND messages_fts MATCH ?
                ORDER BY rank ASC, m.seq DESC
                LIMIT ?
              `).all(cleanColony, cleanChannel, ftsMatchExpr, cap)
            : this._stmt(`
                SELECT m.*, snippet(messages_fts, 5, '«', '»', '…', 24) AS snippet, bm25(messages_fts) AS rank
                FROM messages_fts
                JOIN messages m ON m.colony_id = messages_fts.colony_id AND m.seq = messages_fts.seq
                WHERE messages_fts.colony_id = ? AND messages_fts MATCH ?
                ORDER BY rank ASC, m.seq DESC
                LIMIT ?
              `).all(cleanColony, ftsMatchExpr, cap);
          if (rows.length > 0) {
            return rows.map((r) => ({
              ...r,
              snippet: String(r.snippet || "").trim() || buildMatchSnippet(r.content || r.summary, rawQuery, 160)
            }));
          }
        } catch {
          // Fall through to LIKE fallback on any FTS5 syntax quirk
        }
      }
    }

    // 2. Automatic LIKE substring fallback (handles CJK substrings without spaces & special chars)
    const escaped = rawQuery.replace(/[\\%_]/g, "\\$&");
    const likePattern = `%${escaped}%`;
    const rows = cleanChannel
      ? this._stmt(`
          SELECT * FROM messages
          WHERE colony_id = ? AND channel = ?
            AND (content LIKE ? ESCAPE '\\' OR summary LIKE ? ESCAPE '\\' OR sender LIKE ? ESCAPE '\\')
          ORDER BY seq DESC
          LIMIT ?
        `).all(cleanColony, cleanChannel, likePattern, likePattern, likePattern, cap)
      : this._stmt(`
          SELECT * FROM messages
          WHERE colony_id = ?
            AND (content LIKE ? ESCAPE '\\' OR summary LIKE ? ESCAPE '\\' OR sender LIKE ? ESCAPE '\\')
          ORDER BY seq DESC
          LIMIT ?
        `).all(cleanColony, likePattern, likePattern, likePattern, cap);

    return rows.map((r) => ({
      ...r,
      snippet: buildMatchSnippet(r.content || r.summary, rawQuery, 160)
    }));
  }

  buildColonyCheckpoint(colonyId, { cwd = "", maxChars = 4500 } = {}) {
    const col = this.getColony(colonyId);
    if (!col) return "";
    const limit = Math.max(600, Math.min(8000, Math.trunc(Number(maxChars) || 4500)));
    const progress = this.getProgress(col.id);
    const tasks = this.listTasks(col.id);
    const ants = this.listAnts(col.id);
    const incidents = this.listIncidents(col.id, 12);
    const keyMsgs = this._stmt(`
      SELECT seq, sender, kind, summary FROM messages
      WHERE colony_id = ? AND kind IN ('plan', 'decision', 'done', 'error')
      ORDER BY seq DESC LIMIT 6
    `)
      .all(col.id)
      .reverse();

    const sections = [
      `## Colony Checkpoint (${col.id})`,
      `- **Title**: ${col.title} | **Status**: ${col.status} | **Progress**: ${progress.completed}/${progress.total} (${progress.pct}%${progress.recovered ? `, recovered ${progress.recovered}` : ""}${progress.error ? `, error ${progress.error}` : ""})`,
      col.goal ? `- **Goal**: ${String(col.goal).replace(/\s+/g, " ").trim().slice(0, 320)}` : ""
    ].filter(Boolean);

    if (tasks.length > 0) {
      sections.push("### Tasks");
      for (const t of tasks.slice(0, 20)) {
        sections.push(`- [${t.status}] \`${t.task_id}\` ${t.title}${t.assignee ? ` (@${t.assignee})` : ""}`);
      }
      if (tasks.length > 20) sections.push(`- ... (+${tasks.length - 20} more tasks)`);
    }

    const warmAnts = ants.filter((a) => a.name !== "coordinator" && a.state !== "killed");
    if (warmAnts.length > 0) {
      sections.push("### Ants & Warm Sessions");
      for (const a of warmAnts.slice(0, 16)) {
        const warmTag = a.session_id ? "warm" : "cold";
        const act = a.last_activity_summary ? ` | live: ${a.last_activity_summary}` : "";
        sections.push(`- @${a.name} [${a.role} | ${a.engine}:${a.model} | ${a.state} | ${warmTag}${act}]`);
      }
    }

    if (incidents.length > 0) {
      sections.push("### Incidents");
      for (const inc of incidents.slice(0, 8)) {
        const badge = Number(inc.resolved) ? "RESOLVED" : "OPEN";
        sections.push(`- [${badge}] ${inc.message}`);
      }
    }

    if (keyMsgs.length > 0) {
      sections.push("### Key Board Seqs");
      for (const m of keyMsgs) {
        sections.push(`- #${m.seq} [${m.sender}/${m.kind}]: ${String(m.summary || "").slice(0, 160)}`);
      }
    }

    const effectiveCwd = cwd || col.cwd || "";
    const gitStatus = readBoundedGitStatus(effectiveCwd, { maxLines: 15 });
    if (gitStatus) {
      sections.push("### Workspace Git Status");
      sections.push("```");
      sections.push(gitStatus);
      sections.push("```");
    }

    return compactWithAnchors(sections.join("\n"), limit);
  }

  getSetting(key, fallback = null) {
    const k = String(key || "").trim();
    if (!k) return fallback;
    const row = this._stmt("SELECT value FROM settings WHERE key = ?").get(k);
    return row ? row.value : fallback;
  }

  setSetting(key, value) {
    const k = String(key || "").trim();
    if (!k) throw new Error("Setting key must not be empty");
    const now = Date.now();
    const valStr = String(value ?? "");
    this._stmt(
      `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    ).run(k, valStr, now);
    this._bumpWriteRev();
    return valStr;
  }

  _cloneRoleConfig(cfg) {
    if (!cfg || typeof cfg !== "object") return cfg;
    const roles = {};
    if (cfg.roles && typeof cfg.roles === "object") {
      for (const [k, v] of Object.entries(cfg.roles)) {
        roles[k] = v && typeof v === "object" ? { ...v } : v;
      }
    }
    return { ...cfg, roles };
  }

  getGlobalRoleConfig() {
    const revKey = `${this.getStoreRevision()}|${process.env.CODEX_HOME || ""}`;
    if (this._globalRoleConfigCache.rev === revKey && this._globalRoleConfigCache.value) {
      return this._cloneRoleConfig(this._globalRoleConfigCache.value);
    }
    const raw = this.getSetting("colony_role_config", "");
    let normalized;
    if (!raw) {
      normalized = normalizeRoleConfig(null);
    } else {
      try {
        normalized = normalizeRoleConfig(JSON.parse(raw));
      } catch {
        normalized = normalizeRoleConfig(null);
      }
    }
    this._globalRoleConfigCache = { rev: revKey, value: normalized };
    return this._cloneRoleConfig(normalized);
  }

  setGlobalRoleConfig(cfg) {
    const normalized = normalizeRoleConfig({
      ...(cfg || {}),
      configuredOnce: true,
      updatedAt: Date.now()
    });
    this.setSetting("colony_role_config", JSON.stringify(normalized));
    return normalized;
  }

  getColonyRoleConfig(colonyId) {
    const cleanId = typeof colonyId === "string" ? colonyId.trim() : "";
    const revKey = `${this.getStoreRevision()}|${process.env.CODEX_HOME || ""}`;
    if (cleanId) {
      const hit = this._colonyRoleConfigCache.get(cleanId);
      if (hit && hit.rev === revKey) {
        return {
          confirmed: hit.confirmed,
          config: this._cloneRoleConfig(hit.config)
        };
      }
    }
    const col = this.getColony(colonyId);
    if (!col) {
      return {
        confirmed: false,
        config: this.getGlobalRoleConfig()
      };
    }
    const cachedHit = this._colonyRoleConfigCache.get(col.id);
    if (cachedHit && cachedHit.rev === revKey) {
      return {
        confirmed: cachedHit.confirmed,
        config: this._cloneRoleConfig(cachedHit.config)
      };
    }
    let parsed = null;
    if (col.role_config_json) {
      try {
        parsed = JSON.parse(col.role_config_json);
      } catch {
        parsed = null;
      }
    }
    const config = parsed ? normalizeRoleConfig(parsed) : this.getGlobalRoleConfig();
    const confirmed = Number(col.config_confirmed || 0) === 1;
    if (this._colonyRoleConfigCache.size >= 64) {
      this._colonyRoleConfigCache.clear();
    }
    this._colonyRoleConfigCache.set(col.id, { rev: revKey, confirmed, config });
    return {
      confirmed,
      config: this._cloneRoleConfig(config)
    };
  }

  confirmColonyRoleConfig(colonyId, cfg = null, { confirmed = true } = {}) {
    const col = this.getColony(colonyId);
    if (!col) return null;
    const baseCfg = cfg
      ? normalizeRoleConfig({ ...cfg, configuredOnce: true, updatedAt: Date.now() })
      : this.getColonyRoleConfig(colonyId).config;
    const now = Date.now();
    this._stmt("UPDATE colonies SET config_confirmed = ?, role_config_json = ?, updated_at = ? WHERE id = ?").run(
      confirmed ? 1 : 0,
      JSON.stringify(baseCfg),
      now,
      col.id
    );
    this._bumpWriteRev();
    return {
      colony: this.getColony(col.id),
      confirmed: Boolean(confirmed),
      config: baseCfg
    };
  }
}
