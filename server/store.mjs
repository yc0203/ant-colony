// Zero-dependency SQLite store for Ant Colony v1.3 (Node 22.16+ / 24+ node:sqlite)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalizeRoleConfig } from "./routing.mjs";

// Suppress ExperimentalWarning on Node 22 before loading node:sqlite
const origEmitWarning = process.emitWarning.bind(process);
process.emitWarning = (warning, ...args) => {
  const msg = typeof warning === "string" ? warning : warning?.message || "";
  if (/SQLite is an experimental feature/i.test(msg)) return;
  return origEmitWarning(warning, ...args);
};

const { DatabaseSync } = await import("node:sqlite");

export const VALID_TASK_STATUSES = Object.freeze(["queued", "working", "done", "blocked", "error"]);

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

function summarizeText(text, maxChars = 280) {
  const clean = String(text || "").replace(/\r\n/g, "\n").trim();
  if (!clean) return "";
  const firstLines = clean.split("\n").map((l) => l.trim()).filter(Boolean).join(" | ");
  if (firstLines.length <= maxChars) return firstLines;
  return firstLines.slice(0, maxChars - 1) + "…";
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
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this._stmts = new Map();
    this._initSchema();
    this._migrateSchema();
    this._stmts.clear();
  }

  _stmt(sql) {
    let stmt = this._stmts.get(sql);
    if (!stmt) {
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

      CREATE INDEX IF NOT EXISTS idx_messages_colony_seq ON messages(colony_id, seq);
      CREATE INDEX IF NOT EXISTS idx_messages_colony_channel_seq ON messages(colony_id, channel, seq);
      CREATE INDEX IF NOT EXISTS idx_ants_colony_state ON ants(colony_id, state);
      CREATE INDEX IF NOT EXISTS idx_ants_engine_state ON ants(engine, state);
      CREATE INDEX IF NOT EXISTS idx_ants_colony_engine ON ants(colony_id, engine, updated_at);
      CREATE INDEX IF NOT EXISTS idx_tasks_colony_status ON tasks(colony_id, status);
      CREATE INDEX IF NOT EXISTS idx_tasks_colony_assignee ON tasks(colony_id, assignee);
      CREATE INDEX IF NOT EXISTS idx_tasks_colony_assignee_updated ON tasks(colony_id, assignee, updated_at DESC, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_colonies_updated_at ON colonies(updated_at DESC);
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
      CREATE INDEX IF NOT EXISTS idx_ants_engine_state ON ants(engine, state);
      CREATE INDEX IF NOT EXISTS idx_ants_colony_engine ON ants(colony_id, engine, updated_at);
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
  }

  close() {
    this._stmts?.clear();
    try {
      this.db?.close();
    } catch {}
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
    return this.getColony(colonyId);
  }

  recoverOrphanedCliAnts() {
    const now = Date.now();
    const errMsg = "MCP 服务已重启，前序 CLI 进程已中止，可重新唤醒或派发";
    const affected = this._stmt(
      "SELECT colony_id, name FROM ants WHERE engine IN ('codex', 'dsh') AND state IN ('working', 'queued')"
    ).all();
    if (affected.length === 0) {
      return { recoveredAnts: 0, recoveredTasks: 0, ants: [] };
    }

    this._stmt(
      "UPDATE ants SET state = 'error', last_error = ?, updated_at = ? WHERE engine IN ('codex', 'dsh') AND state IN ('working', 'queued')"
    ).run(errMsg, now);

    const updateTaskStmt = this._stmt(
      "UPDATE tasks SET status = 'error', updated_at = ? WHERE colony_id = ? AND assignee = ? AND status IN ('working', 'queued')"
    );
    const touchColonyStmt = this._stmt("UPDATE colonies SET updated_at = ? WHERE id = ?");

    let recoveredTasks = 0;
    const touchedColonies = new Set();
    for (const row of affected) {
      const res = updateTaskStmt.run(now, row.colony_id, row.name);
      recoveredTasks += Number(res?.changes || 0);
      if (!touchedColonies.has(row.colony_id)) {
        touchedColonies.add(row.colony_id);
        touchColonyStmt.run(now, row.colony_id);
      }
    }

    return {
      recoveredAnts: affected.length,
      recoveredTasks,
      ants: affected.map((r) => ({ colonyId: r.colony_id, name: r.name }))
    };
  }

  upsertAnt({
    colonyId,
    name,
    role,
    engine,
    model,
    effort = "",
    sandbox = "read-only",
    cwd = "",
    worktree = false,
    channel = "main",
    state = "idle",
    sessionId = ""
  }) {
    const now = Date.now();
    this._stmt(`
      INSERT INTO ants (colony_id, name, role, engine, model, effort, sandbox, cwd, worktree, channel, state, session_id, turns, last_duration_ms, last_error, total_tokens, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, '', 0, ?, ?)
      ON CONFLICT(colony_id, name) DO UPDATE SET
        role = excluded.role,
        engine = excluded.engine,
        model = excluded.model,
        effort = excluded.effort,
        sandbox = excluded.sandbox,
        cwd = excluded.cwd,
        worktree = excluded.worktree,
        channel = excluded.channel,
        state = excluded.state,
        updated_at = excluded.updated_at
    `).run(colonyId, name, role, engine, model, effort, sandbox, cwd, worktree ? 1 : 0, channel, state, sessionId, now, now);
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

    this._stmt(`
      UPDATE ants SET
        state = ?, model = ?, effort = ?, sandbox = ?, session_id = ?, turns = ?,
        last_duration_ms = ?, last_error = ?, total_tokens = ?, updated_at = ?
      WHERE colony_id = ? AND name = ?
    `).run(
      nextState,
      nextModel,
      nextEffort,
      nextSandbox,
      nextSessionId,
      nextTurns,
      nextDur,
      nextErr,
      nextTokens,
      now,
      colonyId,
      name
    );
    this._stmt("UPDATE colonies SET updated_at = ? WHERE id = ?").run(now, colonyId);
    return this.getAnt(colonyId, name);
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
    groupDesc = ""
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
    return this.getTask(colonyId, target.task_id);
  }

  getProgress(colonyId) {
    const taskRow = this._stmt(`
      SELECT
        COUNT(*) AS total,
        COALESCE(SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END), 0) AS completed,
        COALESCE(SUM(CASE WHEN status = 'working' THEN 1 ELSE 0 END), 0) AS working,
        COALESCE(SUM(CASE WHEN status = 'queued' THEN 1 ELSE 0 END), 0) AS queued,
        COALESCE(SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END), 0) AS error,
        COALESCE(SUM(CASE WHEN status = 'blocked' THEN 1 ELSE 0 END), 0) AS blocked
      FROM tasks WHERE colony_id = ?
    `).get(colonyId);

    const taskTotal = Number(taskRow?.total || 0);
    if (taskTotal > 0) {
      const completed = Number(taskRow.completed || 0);
      return {
        total: taskTotal,
        completed,
        working: Number(taskRow.working || 0),
        queued: Number(taskRow.queued || 0),
        error: Number(taskRow.error || 0),
        blocked: Number(taskRow.blocked || 0),
        pct: Math.round((completed / taskTotal) * 100),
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
    totalTokens = 0
  }) {
    const now = Date.now();
    const cleanSummary = summary || summarizeText(content);
    const refsJson = JSON.stringify(Array.isArray(refs) ? refs : []);
    const durMs = Math.max(0, Math.round(Number(durationMs) || 0));
    const tokCount = Math.max(0, Math.round(Number(totalTokens) || 0));

    const cleanContent = String(content || "");
    this.db.exec("BEGIN IMMEDIATE;");
    let nextSeq = 1;
    try {
      const maxRow = this._stmt("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM messages WHERE colony_id = ?").get(
        colonyId
      );
      nextSeq = Number(maxRow?.max_seq || 0) + 1;
      this._stmt(`
        INSERT INTO messages (colony_id, seq, channel, sender, sender_engine, sender_model, recipient, kind, summary, content, refs_json, duration_ms, total_tokens, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
        now
      );
      this._stmt("UPDATE colonies SET updated_at = ? WHERE id = ?").run(now, colonyId);
      this.db.exec("COMMIT;");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;");
      } catch {}
      throw err;
    }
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
    return this.db
      .prepare(`SELECT * FROM messages WHERE colony_id = ? AND seq IN (${placeholders}) ORDER BY seq ASC`)
      .all(colonyId, ...nums);
  }

  readBoard(colonyId, { since = 0, channel = "", limit = 30 } = {}) {
    const cap = Math.max(1, Math.min(100, Number(limit) || 30));
    if (channel && channel !== "*") {
      return this._stmt(
        "SELECT * FROM messages WHERE colony_id = ? AND seq > ? AND channel = ? ORDER BY seq ASC LIMIT ?"
      ).all(colonyId, Number(since) || 0, channel, cap);
    }
    return this._stmt("SELECT * FROM messages WHERE colony_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?").all(
      colonyId,
      Number(since) || 0,
      cap
    );
  }

  getLatestSeq(colonyId) {
    const row = this._stmt("SELECT MAX(seq) AS max_seq FROM messages WHERE colony_id = ?").get(colonyId);
    return Number(row?.max_seq || 0);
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
    return valStr;
  }

  getGlobalRoleConfig() {
    const raw = this.getSetting("colony_role_config", "");
    if (!raw) return normalizeRoleConfig(null);
    try {
      return normalizeRoleConfig(JSON.parse(raw));
    } catch {
      return normalizeRoleConfig(null);
    }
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
    const col = this.getColony(colonyId);
    if (!col) {
      return {
        confirmed: false,
        config: this.getGlobalRoleConfig()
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
    return {
      confirmed: Number(col.config_confirmed || 0) === 1,
      config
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
    return {
      colony: this.getColony(col.id),
      confirmed: Boolean(confirmed),
      config: baseCfg
    };
  }
}
