#!/usr/bin/env node
// Ant Colony v1.5.1 MCP Stdio Server (Zero-dependency JSON-RPC 2.0 over newline-delimited stdio)
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import {
  ColonyStore,
  compactWithAnchors,
  readBoundedGitStatus,
  resolveColonyDbPath,
  sanitizeTaskTitle
} from "./store.mjs";
import {
  CONFIG_STAGES,
  DEFAULT_MAX_CODEX_CONCURRENCY,
  HARD_MAX_CODEX_CONCURRENCY,
  QUOTA_REPLACE_THRESHOLDS,
  RECOMMENDED_CHOICES_BY_MODE,
  RECOMMENDED_PRESETS,
  ROLE_ROUTING_TABLE,
  buildArchitectInstruction,
  buildDefaultRoleConfig,
  buildPromptRefinerInstruction,
  buildRoleIdentityConstraint,
  composeNativeModelId,
  getConfigurableModelCatalog,
  loadCodexModelCatalog,
  normalizeRoleConfig,
  resolveCodexHome,
  resolveEffectiveRoles,
  resolveExpertTitle,
  resolveModelWithQuotaFallback,
  sanitizeExpertTitle
} from "./routing.mjs";
import {
  ColonyRunner,
  assertValidEffort,
  assertValidSandbox,
  composeIsolatedPrompt,
  detectCliStatus,
  detectInstalledCliSummary,
  isCodexImageGenModel,
  resolveCodexBin,
  resolveDshBin,
  runCodexArchiveCmd
} from "./runners.mjs";
import { getQuotasWithAdvice } from "./quota.mjs";

const SERVER_INFO = {
  name: "ant-colony",
  version: "1.5.1"
};

const OPEN_BOARD_LINK = "[Open Ant Colony Board](sidecar://ant-colony/colony-board/)";

const DEFAULT_TASK_GROUPS = Object.freeze({
  plan: Object.freeze({
    groupId: "plan",
    groupTitle: "需求润色与方案规划",
    groupDesc: "重构原始需求并拆分无冲突任务边界"
  }),
  code: Object.freeze({
    groupId: "code",
    groupTitle: "并行研发与执行",
    groupDesc: "按引擎额度与特长并行落地子任务"
  }),
  verify: Object.freeze({
    groupId: "verify",
    groupTitle: "质量核验与交付",
    groupDesc: "交叉核验改动质量并收口验收"
  }),
  main: Object.freeze({
    groupId: "main",
    groupTitle: "总控协作",
    groupDesc: "全局协调与跨频道同步"
  })
});

const store = new ColonyStore(resolveColonyDbPath());
// P0-1: Recover any orphaned CLI ants left in working/queued after a prior MCP server restart
store.recoverOrphanedCliAnts();
const runner = new ColonyRunner(store);
const _startingAnts = new Set();

// Wave 3: Automatically record English incidents on CLI timeouts / errors
runner.on("ant-finished", (ev) => {
  if (!ev || !ev.colonyId || !ev.name) return;
  try {
    if (ev.ok === false && !ev.killed && !ev.fromColonyPost) {
      const errText = String(ev.error || "").trim();
      const task = store.getLatestTaskForAssignee?.(ev.colonyId, ev.name) || null;
      const isTimeout = /timed?\s*out|timeout|超时/i.test(errText);
      const secMatch = errText.match(/after\s+(\d+)\s*s\b/i) || errText.match(/(\d+)\s*s\b/i) || errText.match(/(\d+)\s*秒/);
      const timeoutLabel = secMatch ? ` after ${secMatch[1]}s` : "";
      const taskLabel = task?.title ? ` on "${task.title}"` : "";
      const kind = isTimeout ? "timeout" : "worker_error";
      const shortErr = errText.replace(/\s+/g, " ").slice(0, 140);
      const message = isTimeout
        ? `[timeout] @${ev.name} timed out${timeoutLabel}${taskLabel}; awaiting replacement.`
        : `[worker_error] @${ev.name} failed${taskLabel}${shortErr ? ` (${shortErr})` : ""}; awaiting replacement.`;
      store.recordIncident({
        colonyId: ev.colonyId,
        severity: "error",
        kind,
        failedAnt: ev.name,
        taskId: task?.task_id || "",
        message,
        resolved: false
      });
    }
  } catch {
    // Incident logging must never disrupt runner completion flow
  }
});

function normalizeConversationId(val) {
  return typeof val === "string" ? val.trim() : "";
}

function normalizeRealPath(dirPath) {
  const resolved = path.resolve(String(dirPath));
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function validateDirectoryPath(rawPath, { rootDir = "", label = "cwd" } = {}) {
  const trimmed = typeof rawPath === "string" ? rawPath.trim() : "";
  if (!trimmed) {
    throw new Error(`Invalid ${label}: directory path must be a non-empty string.`);
  }
  const baseForRelative = rootDir ? path.resolve(rootDir) : process.cwd();
  const resolved = path.resolve(baseForRelative, trimmed);
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch {
    throw new Error(`Invalid ${label} '${rawPath}': directory does not exist.`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`Invalid ${label} '${rawPath}': path is not a directory.`);
  }
  if (rootDir) {
    const realRoot = normalizeRealPath(rootDir);
    const realTarget = normalizeRealPath(resolved);
    const cmpRoot = process.platform === "win32" ? realRoot.toLowerCase() : realRoot;
    const cmpTarget = process.platform === "win32" ? realTarget.toLowerCase() : realTarget;
    const rel = path.relative(cmpRoot, cmpTarget);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(
        `Invalid ${label} '${rawPath}': path escapes outside colony workspace root '${rootDir}'.`
      );
    }
  }
  return resolved;
}

function resolveOptionalColony(colonyId, conversationId) {
  const cleanColonyId = typeof colonyId === "string" ? colonyId.trim() : "";
  const cleanConvId = normalizeConversationId(conversationId);

  if (cleanColonyId) {
    const col = store.getColony(cleanColonyId);
    if (!col) return null;
    if (cleanConvId && col.conversation_id && col.conversation_id !== cleanConvId) {
      throw new Error(
        `Cross-conversation isolation error: colony '${col.id}' belongs to conversation '${col.conversation_id}', not '${cleanConvId}'.`
      );
    }
    return col;
  }

  if (cleanConvId) {
    return store.getColonyByConversation(cleanConvId);
  }

  return store.getColony(null);
}

function requireColony(colonyId, conversationId) {
  const cleanColonyId = typeof colonyId === "string" ? colonyId.trim() : "";
  const cleanConvId = normalizeConversationId(conversationId);
  const col = resolveOptionalColony(cleanColonyId, cleanConvId);
  if (!col) {
    if (cleanColonyId) {
      throw new Error(`Colony '${cleanColonyId}' not found. Call colony_init first.`);
    }
    if (cleanConvId) {
      throw new Error(
        `No active colony found for conversation '${cleanConvId}'. Call colony_init with conversationId first.`
      );
    }
    throw new Error("No active colony found. Call colony_init first.");
  }
  return col;
}

function ensureColonyActive(col) {
  if (!col) return col;
  if (col.status !== "active") {
    store.updateColonyStatus(col.id, "active");
    return store.getColony(col.id) || { ...col, status: "active" };
  }
  return col;
}

function resolveColonyRoleConfig(col) {
  return store.getColonyRoleConfig(col.id);
}

function mapRoleToStageId(role, engine = "") {
  const r = String(role || "").trim().toLowerCase();
  const e = String(engine || "").trim().toLowerCase();
  switch (r) {
    case "prompt-refiner":
      return "prompt-refiner";
    case "architect":
      return "architect";
    case "coder-neon":
    case "coder-native":
      return "coder-native";
    case "coder-sol":
    case "coder-codex":
      return "coder-codex";
    case "light-task":
      return "light-task";
    case "deep-solver":
      return e === "codex" ? "verifier-codex" : "verifier-native";
    case "verifier":
    case "reviewer":
    case "qa":
      return e === "codex" ? "verifier-codex" : "verifier-native";
    case "verifier-native":
      return "verifier-native";
    case "verifier-codex":
      return "verifier-codex";
    case "vision-ui":
      return "vision-ui";
    case "image-gen":
      return "image-gen";
    default:
      return "";
  }
}

function isCodexAutoArchiveEnabled() {
  try {
    return store.getSetting("codex_auto_archive", "true") !== "false";
  } catch {
    return true;
  }
}

function scheduleCodexArchiveInBackground(colonyId, ants = []) {
  if (!colonyId || !isCodexAutoArchiveEnabled() || !Array.isArray(ants)) return;
  for (const ant of ants) {
    if (!ant || ant.engine !== "codex" || !ant.session_id || Number(ant.codex_archived || 0) === 1) {
      continue;
    }
    const targetName = ant.name;
    const targetSession = String(ant.session_id).trim();
    if (!targetSession) continue;
    void runCodexArchiveCmd(targetSession, "archive", { unref: true })
      .then((res) => {
        if (res?.ok) {
          try {
            store.updateAntState(colonyId, targetName, { codexArchived: 1 });
          } catch {}
        }
      })
      .catch(() => {});
  }
}

function inferDefaultGroupKey(channel = "", role = "") {
  const ch = String(channel || "").trim().toLowerCase();
  if (ch && DEFAULT_TASK_GROUPS[ch]) return ch;
  const r = String(role || "").trim().toLowerCase();
  if (r === "prompt-refiner" || r === "architect") return "plan";
  if (r === "verifier" || r === "reviewer" || r === "qa") return "verify";
  if (r === "coder-sol" || r === "coder-neon" || r === "deep-solver" || r === "vision-ui") return "code";
  return "main";
}

function resolveTaskGroup({ channel = "", role = "", groupId = "", groupTitle = "", groupDesc = "" } = {}) {
  const cleanId = typeof groupId === "string" ? groupId.trim() : "";
  const cleanTitle = typeof groupTitle === "string" ? groupTitle.trim() : "";
  const cleanDesc = typeof groupDesc === "string" ? groupDesc.trim() : "";
  const presetKey =
    (cleanId && DEFAULT_TASK_GROUPS[cleanId.toLowerCase()] ? cleanId.toLowerCase() : "") ||
    inferDefaultGroupKey(channel, role);
  const preset = DEFAULT_TASK_GROUPS[presetKey] || DEFAULT_TASK_GROUPS.main;
  const matchesPreset = !cleanId || cleanId.toLowerCase() === preset.groupId;
  return {
    groupId: cleanId || preset.groupId,
    groupTitle: cleanTitle || (matchesPreset ? preset.groupTitle : cleanId),
    groupDesc: cleanDesc || (matchesPreset ? preset.groupDesc : "")
  };
}

const MCP_WAIT_MSG_MAX_CHARS = 1600;
const MCP_BOARD_FEED_MAX_CHARS = 2400;
const MCP_SYNC_CONTENT_MAX_CHARS = 4000;
const MODEL_CATALOG_TTL_MS = 10_000;

let _cachedCodexCatalog = null;
let _cachedConfigCatalog = null;
let _cachedCatalogKey = "";
let _cachedCatalogAt = 0;

function getCachedCatalogs() {
  const now = Date.now();
  const key = resolveCodexHome();
  if (_cachedCodexCatalog && _cachedConfigCatalog && _cachedCatalogKey === key && now - _cachedCatalogAt < MODEL_CATALOG_TTL_MS) {
    return { codexModels: _cachedCodexCatalog, modelCatalog: _cachedConfigCatalog };
  }
  const codexModels = loadCodexModelCatalog();
  const modelCatalog = getConfigurableModelCatalog(codexModels);
  _cachedCodexCatalog = codexModels;
  _cachedConfigCatalog = modelCatalog;
  _cachedCatalogKey = key;
  _cachedCatalogAt = now;
  return { codexModels, modelCatalog };
}

function formatColonyForMcp(col) {
  if (!col) return null;
  const { role_config_json: _omitRoleJson, ...rest } = col;
  return rest;
}

function formatAntForMcp(ant, live = null) {
  if (!ant || typeof ant !== "object") return ant;
  const resolvedExpert = resolveExpertTitle(ant.role, ant.expert_title || ant.expertTitle || "");
  const liveAt = live?.lastEventAt
    ? Math.max(Number(ant.last_activity_at || 0), Number(live.lastEventAt))
    : Number(ant.last_activity_at || 0);
  const liveSummary = live?.lastActivitySummary || ant.last_activity_summary || "";
  return {
    ...ant,
    last_activity_at: liveAt,
    last_activity_summary: liveSummary,
    ...(liveAt ? { lastActivityAt: liveAt } : {}),
    ...(liveSummary ? { lastActivitySummary: liveSummary } : {}),
    ...(live
      ? {
          elapsedSec: live.elapsedSec,
          idleSec: live.idleSec,
          idleTimeoutSec: live.idleTimeoutSec,
          killRecommendation: live.killRecommendation
        }
      : {}),
    expert_title: resolvedExpert,
    expertTitle: resolvedExpert,
    totalTokens: Number(ant.total_tokens || 0),
    inputTokens: Number(ant.input_tokens || 0),
    cachedInputTokens: Number(ant.cached_input_tokens || 0),
    reasoningTokens: Number(ant.reasoning_tokens || 0)
  };
}

function buildReuseCandidatesList(ants = [], { excludeName = "", filterEngine = "", filterRole = "" } = {}) {
  const dormantStates = new Set(["done", "waiting", "idle"]);
  return ants
    .filter(
      (a) =>
        a &&
        a.name !== "coordinator" &&
        a.name !== excludeName &&
        dormantStates.has(a.state) &&
        (!filterEngine && !filterRole ? true : a.engine === filterEngine || a.role === filterRole)
    )
    .map((a) => {
      const candExpert = resolveExpertTitle(a.role, a.expert_title || "");
      return {
        name: a.name,
        role: a.role,
        expertTitle: candExpert,
        expert_title: candExpert,
        engine: a.engine,
        model: a.model,
        effort: a.effort || "",
        sandbox: a.sandbox || "read-only",
        state: a.state,
        hasSession: Boolean(a.session_id),
        nativeConvId: a.native_conv_id || ""
      };
    });
}

function collectActiveTaskIdsByAssignee(tasks = []) {
  const map = new Map();
  for (let i = tasks.length - 1; i >= 0; i--) {
    const t = tasks[i];
    if (!t || !t.assignee) continue;
    if ((t.status === "working" || t.status === "queued") && !map.has(t.assignee)) {
      map.set(t.assignee, t.task_id);
    }
  }
  return map;
}

function applyExpertHeaderToPrompt(prompt, { role = "", expertTitle = "", name = "", sandbox = "", channel = "", taskTitle = "" } = {}) {
  const text = String(prompt || "");
  if (!text.startsWith("【角色身份契约")) return text;
  const freshContract = buildRoleIdentityConstraint({
    role,
    expertTitle: resolveExpertTitle(role, expertTitle),
    name,
    sandbox,
    channel,
    taskTitle,
    isWarmResume: false
  });
  const endIdx = text.indexOf("\n\n");
  if (endIdx < 0) return freshContract;
  return `${freshContract}${text.slice(endIdx)}`;
}

function compactQuotasForMcp(quotas) {
  if (!quotas || typeof quotas !== "object") return quotas;
  const ag = quotas.antigravity;
  const stripPoolModels = (pool) => {
    if (!pool || typeof pool !== "object") return pool;
    const { models: _omitModels, ...rest } = pool;
    return rest;
  };
  return {
    ...quotas,
    ...(ag
      ? {
          antigravity: {
            ...ag,
            gemini: stripPoolModels(ag.gemini),
            claude: stripPoolModels(ag.claude)
          }
        }
      : {})
  };
}

function compactAdviceForMcp(advice, { includeEffectiveRoles = false } = {}) {
  if (!advice || typeof advice !== "object") return advice;
  return {
    strategy: advice.strategy,
    preferredPool: advice.preferredPool,
    preferredArchitect: advice.preferredArchitect,
    recommendedCodexConcurrency: advice.recommendedCodexConcurrency,
    primarySplitPct: advice.primarySplitPct,
    summary: advice.summary,
    recommendations: advice.recommendations,
    ...(includeEffectiveRoles && advice.effectiveRoles ? { effectiveRoles: advice.effectiveRoles } : {})
  };
}

function boundMcpText(rawText, maxChars, seqHint = 0) {
  const text = String(rawText || "");
  if (text.length <= maxChars) {
    return { text, truncated: false, fullLength: text.length };
  }
  const suffix = seqHint
    ? `\n...[已锚点压缩，全文共 ${text.length} 字符；调用 colony_board(seqs:[${seqHint}]) 读取完整内容]`
    : `\n...[已锚点压缩，全文共 ${text.length} 字符]`;
  return {
    text: compactWithAnchors(text, Math.max(120, maxChars - suffix.length)) + suffix,
    truncated: true,
    fullLength: text.length
  };
}

function buildFailoverFrontierDelta(colonyId, { replacesTaskId = "", replacesAnt = "", recoveredFrom = "", cwd = "" } = {}) {
  const cleanTaskId = String(replacesTaskId || "").trim();
  const cleanAnt = String(replacesAnt || "").trim();
  const cleanFrom = String(recoveredFrom || "").trim();
  if (!cleanTaskId && !cleanAnt && !cleanFrom) return "";

  const oldTask =
    (cleanTaskId ? store.getTask(colonyId, cleanTaskId) : null) ||
    (cleanFrom ? store.getTask(colonyId, cleanFrom) : null);
  const failedName = cleanAnt || oldTask?.assignee || (cleanFrom && !oldTask ? cleanFrom.replace(/^@/, "") : "");
  const failedAntRow = failedName ? store.getAnt(colonyId, failedName) : null;
  const recentIncs = store.listIncidents(colonyId, 10);
  const matchedInc = recentIncs.find(
    (i) => (oldTask && i.task_id === oldTask.task_id) || (failedName && i.failed_ant === failedName)
  );
  const errorAnchor = compactWithAnchors(
    matchedInc?.message || failedAntRow?.last_error || "Previous worker failed or timed out.",
    200
  );
  const gitStatus = readBoundedGitStatus(cwd, { maxLines: 4 });
  const lines = [
    `【Failover Frontier Delta（接替 ${failedName ? `@${failedName}` : cleanTaskId || cleanFrom}）】`,
    `- 前序失败锚点：${errorAnchor.replace(/\s+/g, " ").trim()}`
  ];
  if (oldTask?.title) {
    lines.push(`- 接替任务：${oldTask.task_id}「${oldTask.title}」`);
  }
  if (gitStatus) {
    lines.push(`- 工作区已改文件：${gitStatus.split("\n").slice(0, 4).join(" | ")}`);
  }
  lines.push("- 续做要求：先核对工作区现有改动，从当前断点直接续做，严禁推倒重来。");
  return lines.slice(0, 8).join("\n");
}

function deriveTaskTitle(taskTitle, brief, fallback) {
  const safeFallback = sanitizeTaskTitle(String(fallback || "Subtask"), "Subtask") || "Subtask";
  if (typeof taskTitle === "string" && taskTitle.trim()) {
    const cleaned = sanitizeTaskTitle(taskTitle, "");
    if (cleaned) return cleaned;
  }
  if (typeof brief === "string" && brief.trim()) {
    const cleaned = sanitizeTaskTitle(brief, "");
    if (cleaned) return cleaned;
  }
  return safeFallback;
}

const TOOLS = [
  {
    name: "colony_models",
    description:
      "List available models across Antigravity native roles (default Architect: Gemini 4 Carbon), Codex CLI (gpt-6.2-sol), and DSH (locked to deepseek-flash prompt refiner), plus live 3-engine quotas, quota-aware routing advice, task progress, and Codex concurrency slots.",
    inputSchema: {
      type: "object",
      properties: {
        colonyId: { type: "string", description: "Optional colony ID; defaults to latest active colony." },
        conversationId: {
          type: "string",
          description: "Optional Antigravity Conversation ID for strict per-conversation colony scoping."
        },
        refresh: { type: "boolean", description: "Force refresh live quotas ignoring 5-minute TTL cache." }
      }
    }
  },
  {
    name: "colony_init",
    description:
      "Initialize or update an Ant Colony session with a title, goal, workspace cwd, Conversation ID binding (strict per-conversation isolation), and Codex concurrency cap (1..4, default 3).",
    inputSchema: {
      type: "object",
      properties: {
        colonyId: { type: "string" },
        conversationId: {
          type: "string",
          description: "Current Antigravity Conversation ID to bind this colony strictly to the conversation."
        },
        title: { type: "string", description: "Short colony title for the board UI." },
        goal: { type: "string", description: "High-level project goal." },
        cwd: { type: "string", description: "Workspace root directory path." },
        maxCodexConcurrency: {
          type: "integer",
          minimum: 1,
          maximum: 4,
          description: "Max simultaneous Codex CLI workers (default 3, hard cap 4)."
        }
      },
      required: ["title"]
    }
  },
  {
    name: "colony_configure",
    description:
      "Pre-run role & model configuration gate: select mode ('performance' or 'economy'), optionally one-click apply recommended preset (applyPreset=true) or override individual stage models (roles), persist settings, and confirm the colony so Stage 1-4 tools can run.",
    inputSchema: {
      type: "object",
      properties: {
        colonyId: { type: "string" },
        conversationId: { type: "string", description: "Optional Conversation ID for strict per-conversation scoping." },
        mode: {
          type: "string",
          enum: ["performance", "economy"],
          description: "Colony scheduling mode: 'performance' (性能优先) or 'economy' (节省优先)."
        },
        applyPreset: {
          type: "boolean",
          description: "If true, reset all stage roles to the recommended models for the chosen mode (default false unless mode changes without roles)."
        },
        roles: {
          type: "object",
          description: "Optional per-stage model overrides keyed by stage id ('prompt-refiner', 'architect', 'coder-native', 'coder-codex', 'light-task', 'verifier-native', 'verifier-codex', 'vision-ui', 'image-gen')."
        },
        lowQuotaFallback: {
          type: "boolean",
          description: "Auto-fallback to a healthy pool when the configured model pool drops below 20% (default true)."
        },
        requireConfirmEachNewColony: {
          type: "boolean",
          description: "Require explicit confirmation before starting tasks on each new conversation's colony (default true)."
        },
        confirm: {
          type: "boolean",
          description: "Mark this colony's configuration as confirmed and unlock execution (default true)."
        },
        saveAsDefault: {
          type: "boolean",
          description: "Save this configuration as the global default for future colonies (default true)."
        }
      }
    }
  },
  {
    name: "colony_refine_prompt",
    description:
      "Stage 1 (DeepSeek Flash ONLY): Rewrite raw user prompt into a crisp, agent-ready task specification via official DSH headless CLI (read-only, zero edits, --json token metering), and post to the shared board.",
    inputSchema: {
      type: "object",
      properties: {
        colonyId: { type: "string" },
        conversationId: { type: "string", description: "Optional Conversation ID for strict per-conversation scoping." },
        rawPrompt: { type: "string", description: "Original raw prompt from the user." },
        projectHint: { type: "string", description: "Optional brief workspace/tech stack hint." },
        taskTitle: { type: "string", description: "Optional concise 1-line task title for progress tracking." },
        groupId: { type: "string", description: "Optional workflow task group ID (defaults to 'plan')." },
        groupTitle: { type: "string", description: "Optional workflow task group title." },
        groupDesc: { type: "string", description: "Optional 1-line workflow task group description." },
        timeoutSec: { type: "integer", minimum: 15, maximum: 180 }
      },
      required: ["rawPrompt"]
    }
  },
  {
    name: "colony_plan",
    description:
      "Stage 2 (Architect): Dynamically selects the best architect from live quotas when engine/model are omitted (Gemini 4 Carbon when Gemini is healthy, auto-shifting to Claude Opus 5.5 or Codex gpt-6.2-sol high when Gemini is tight/lower). Always honors explicit engine/model overrides; Codex path defaults to wait=false to prevent 180s MCP timeouts.",
    inputSchema: {
      type: "object",
      properties: {
        colonyId: { type: "string" },
        conversationId: { type: "string", description: "Optional Conversation ID for strict per-conversation scoping." },
        engine: {
          type: "string",
          enum: ["native", "codex"],
          description: "Optional architect engine override ('native' or 'codex'). Omit to auto-select from live quotaRoutingAdvice.preferredArchitect."
        },
        spec: { type: "string", description: "Refined specification text (or leave empty and pass contextRefs)." },
        contextRefs: {
          type: "array",
          items: { type: "string" },
          description: "Board message seq references (e.g. ['#1']) to inject selectively."
        },
        model: {
          type: "string",
          description: "Optional architect model override (e.g. 'gemini-4-carbon-high', 'claude-opus-5.5', 'gpt-6.2-sol'). Omit to auto-select by live quota."
        },
        effort: { type: "string", description: "Reasoning effort (default 'high')." },
        expertTitle: { type: "string", description: "Optional expert identity title (e.g. '架构规划专家'); defaults from role." },
        forceModel: {
          type: "boolean",
          description: "When true, bypass roleConfig.roles.architect and low-quota fallback to force the caller's engine/model."
        },
        taskTitle: { type: "string", description: "Concise 1-line task title for progress tracking (no role prompts)." },
        groupId: { type: "string", description: "Optional workflow task group ID (defaults to 'plan')." },
        groupTitle: { type: "string", description: "Optional workflow task group title." },
        groupDesc: { type: "string", description: "Optional 1-line workflow task group description." },
        replacesTaskId: { type: "string", description: "Optional errored task ID superseded by this plan step." },
        recoveredFrom: { type: "string", description: "Optional errored task ID or ant name superseded by this plan step." },
        tasks: {
          type: "array",
          description: "Optional batch task upsert/reassignment items (supports status 'recovered' and replacesTaskId/recoveredFrom for failover).",
          items: {
            type: "object",
            properties: {
              taskId: { type: "string" },
              title: { type: "string" },
              assignee: { type: "string" },
              status: { type: "string", enum: ["queued", "working", "done", "blocked", "error", "recovered"] },
              resultSeq: { type: "integer", minimum: 0 },
              groupId: { type: "string" },
              groupTitle: { type: "string" },
              groupDesc: { type: "string" },
              replacesTaskId: { type: "string" },
              recoveredFrom: { type: "string" }
            }
          }
        },
        cwd: { type: "string" },
        wait: {
          type: "boolean",
          description: "When engine='codex', wait synchronously for the plan (default false to avoid 180s MCP timeout)."
        },
        timeoutSec: { type: "integer", minimum: 30, maximum: 600 }
      }
    }
  },
  {
    name: "colony_spawn",
    description:
      "Spawn a specialized worker ant with a specific engine/model/sandbox and isolated context. Rejects duplicate spawns while an ant with the same name is working/queued, restricts DSH to role 'prompt-refiner', auto-reactivates dormant colonies, and tracks categorized subtask progress.",
    inputSchema: {
      type: "object",
      properties: {
        colonyId: { type: "string" },
        conversationId: { type: "string", description: "Optional Conversation ID for strict per-conversation scoping." },
        name: { type: "string", description: "Unique short lowercase ant name (e.g. 'backend-sol', 'reviewer-hydrogen')." },
        role: { type: "string", description: "Role title (e.g. 'coder-sol', 'coder-neon', 'deep-solver', 'verifier', 'vision-ui', 'prompt-refiner')." },
        expertTitle: { type: "string", description: "Optional expert identity title (e.g. '核心编码专家', '独立验收专家'); defaults from role." },
        engine: {
          type: "string",
          enum: ["codex", "dsh", "native"],
          description: "'codex' for official Codex CLI, 'dsh' (strictly role='prompt-refiner' + model='deepseek-flash'), 'native' to register a Gemini 4 Neon/Carbon/Hydrogen ant on the shared board."
        },
        model: { type: "string", description: "Model slug/name (e.g. 'gpt-6.2-sol', 'gemini-4-neon-high', 'gemini-4-hydrogen-high', 'gpt-6.1-terra')." },
        effort: { type: "string", description: "Codex reasoning effort: low | medium | high | xhigh | max | ultra." },
        forceModel: {
          type: "boolean",
          description: "When true, bypass roleConfig.roles[stageId] and low-quota fallback to force the caller's engine/model."
        },
        nativeConvId: {
          type: "string",
          description: "Optional native Antigravity subagent conversation ID persisted on the ant for warm reuse."
        },
        ephemeral: {
          type: "boolean",
          description: "When true on Codex cold spawn, pass --ephemeral and skip persisting session_id (default false)."
        },
        sandbox: { type: "string", enum: ["read-only", "workspace-write"], description: "Sandbox mode (default 'read-only')." },
        worktree: { type: "boolean", description: "Use isolated Git worktree for parallel Codex coding." },
        cwd: { type: "string", description: "Working directory for this ant." },
        channel: { type: "string", description: "Board channel (default 'main', e.g. 'plan', 'code', 'verify')." },
        taskId: { type: "string", description: "Optional explicit task ID (defaults to 'task-<name>')." },
        taskTitle: { type: "string", description: "Concise 1-line human-readable subtask summary shown in Overview (no raw role prompts)." },
        groupId: { type: "string", description: "Optional workflow task group ID (defaults by channel/stage: plan | code | verify | main)." },
        groupTitle: { type: "string", description: "Optional workflow task group title." },
        groupDesc: { type: "string", description: "Optional 1-line workflow task group description." },
        replacesAnt: { type: "string", description: "Optional failed/timed-out ant name replaced by this worker (auto-recovers stale errors & logs failover incident)." },
        replacesTaskId: { type: "string", description: "Optional failed/timed-out task ID superseded by this worker (marks old task 'recovered')." },
        recoveredFrom: { type: "string", description: "Optional alias for failed task ID or ant name being replaced." },
        brief: { type: "string", description: "Self-contained assignment for this ant." },
        contextRefs: {
          type: "array",
          items: { type: "string" },
          description: "Explicit board seqs (e.g. ['#1', '#2']) injected into this ant's isolated prompt."
        },
        roleIdentity: {
          type: "boolean",
          description: "Auto-prepend compact Role Identity Contract on initial spawn (default true; set false to send raw brief)."
        },
        wait: { type: "boolean", description: "Wait for completion before returning (default false for parallel launch)." },
        timeoutSec: {
          type: "integer",
          minimum: 15,
          maximum: 3600,
          description: "Idle timeout in seconds (default 300). Once CLI output confirms live connection, active runs auto-renew on every output event up to max(3x, 1800s) and at most 3600s."
        }
      },
      required: ["name", "role", "engine", "model", "brief"]
    }
  },
  {
    name: "colony_send",
    description:
      "Send a follow-up task or message to an existing done/waiting/idle/error ant (auto-resumes Codex session_id for multi-turn memory), auto-reactivates dormant ('done') colonies back to 'active', and transitions the ant back to queued/working.",
    inputSchema: {
      type: "object",
      properties: {
        colonyId: { type: "string" },
        conversationId: { type: "string", description: "Optional Conversation ID for strict per-conversation scoping." },
        to: { type: "string", description: "Target ant name." },
        message: { type: "string", description: "Follow-up instruction or debate prompt." },
        sandbox: {
          type: "string",
          enum: ["read-only", "workspace-write"],
          description: "Optional sandbox update on wakeup (e.g. promote a read-only auditor to 'workspace-write' while keeping its warm session)."
        },
        effort: { type: "string", description: "Optional reasoning effort update on wakeup (actively changing effort clears session_id to protect Prompt Cache semantics)." },
        expertTitle: { type: "string", description: "Optional expert identity title update (e.g. '核心编码专家')." },
        nativeConvId: {
          type: "string",
          description: "Optional native Antigravity subagent conversation ID to persist on this ant."
        },
        taskId: { type: "string", description: "Optional task ID to create/update for this follow-up." },
        taskTitle: { type: "string", description: "Optional concise 1-line subtask title for this follow-up." },
        groupId: { type: "string", description: "Optional workflow task group ID for this follow-up." },
        groupTitle: { type: "string", description: "Optional workflow task group title." },
        groupDesc: { type: "string", description: "Optional 1-line workflow task group description." },
        replacesAnt: { type: "string", description: "Optional failed/timed-out ant name replaced by this reassignment." },
        replacesTaskId: { type: "string", description: "Optional failed/timed-out task ID superseded by this reassignment." },
        recoveredFrom: { type: "string", description: "Optional alias for failed task ID or ant name being replaced." },
        contextRefs: { type: "array", items: { type: "string" } },
        roleIdentity: {
          type: "boolean",
          description: "Override role identity delta behavior on wakeup (default auto: preserves Prompt Cache with 0 boilerplate unless sandbox/role changed)."
        },
        wait: { type: "boolean", description: "Wait for reply (default false)." },
        timeoutSec: {
          type: "integer",
          minimum: 15,
          maximum: 3600,
          description: "Idle timeout in seconds (default 300). Once CLI output confirms live connection, active runs auto-renew on every output event up to max(3x, 1800s) and at most 3600s."
        }
      },
      required: ["to", "message"]
    }
  },
  {
    name: "colony_post",
    description:
      "Post a coordinator decision, [done] summary, or native Gemini 4 Neon/Carbon/Hydrogen worker result onto the shared colony board (automatically syncs linked task status when markAntState is provided).",
    inputSchema: {
      type: "object",
      properties: {
        colonyId: { type: "string" },
        conversationId: { type: "string", description: "Optional Conversation ID for strict per-conversation scoping." },
        sender: { type: "string", description: "Sender name (e.g. 'coordinator' or a registered native ant name)." },
        senderModel: { type: "string", description: "Optional model badge (e.g. 'gemini-4-neon-high')." },
        expertTitle: { type: "string", description: "Optional expert identity title to update on the sender ant." },
        recipient: { type: "string", description: "Target name or 'all'." },
        channel: { type: "string" },
        kind: { type: "string", enum: ["post", "plan", "done", "decision", "review"] },
        content: { type: "string" },
        refs: { type: "array", items: { type: "string" } },
        markAntState: { type: "string", enum: ["working", "waiting", "done", "error"] },
        taskId: { type: "string", description: "Optional explicit task ID to update when markAntState is provided." },
        replacesAnt: { type: "string", description: "Optional failed/timed-out ant name replaced by this completion." },
        replacesTaskId: { type: "string", description: "Optional failed/timed-out task ID superseded by this completion." },
        recoveredFrom: { type: "string", description: "Optional alias for failed task ID or ant name being replaced." },
        durationMs: {
          type: "integer",
          minimum: 0,
          description: "Optional execution latency in ms (auto-computed for native ants transitioning working -> done/error when omitted)."
        },
        totalTokens: {
          type: "integer",
          minimum: 0,
          description: "Optional token consumption for this turn."
        },
        sessionId: {
          type: "string",
          description: "Optional session/conversation ID to persist on the ant."
        },
        nativeConvId: {
          type: "string",
          description: "Optional native Antigravity subagent conversation ID to persist on the ant."
        }
      },
      required: ["sender", "content"]
    }
  },
  {
    name: "colony_board",
    description:
      "Read messages from the shared Ant Colony board. Use compact=true to read concise summaries first and save context tokens, then fetch specific seqs in full.",
    inputSchema: {
      type: "object",
      properties: {
        colonyId: { type: "string" },
        conversationId: { type: "string", description: "Optional Conversation ID for strict per-conversation scoping." },
        since: { type: "integer", minimum: 0 },
        seqs: { type: "array", items: { type: "integer" } },
        query: {
          type: "string",
          description: "Optional FTS5/BM25 progressive-disclosure search query returning ~160-char match snippets with #seq (supports CJK substring fallback)."
        },
        channel: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 100 },
        compact: { type: "boolean", description: "When true, return short summaries instead of full content." }
      }
    }
  },
  {
    name: "colony_status",
    description:
      "Inspect colony metadata, upfront dormant reuseCandidates, every ant's live state/model/turns/tokens/latency (merged with live in-memory heartbeats), subtask progress (N/M), tasks list, live 3-engine quotas, quota-aware routing advice, and Codex concurrency slots. Pass compact=true to trim static fields and save 50%+ tokens.",
    inputSchema: {
      type: "object",
      properties: {
        colonyId: { type: "string" },
        conversationId: { type: "string", description: "Optional Conversation ID for strict per-conversation scoping." },
        refresh: { type: "boolean", description: "Force refresh live quotas synchronously." },
        compact: {
          type: "boolean",
          description: "When true, omit verbose static roleConfig/quotas/duplicate columns to save 50%+ context tokens."
        },
        includeCheckpoint: {
          type: "boolean",
          description: "When true, include a deterministic zero-LLM Markdown checkpoint (<=4.5KB) for lossless recovery after /compact or handoff."
        }
      }
    }
  },
  {
    name: "colony_wait",
    description:
      "Sleep efficiently without polling until any running ant (or a specific targetAnt) finishes, returning updated roster, subtask progress, and new board messages.",
    inputSchema: {
      type: "object",
      properties: {
        colonyId: { type: "string" },
        conversationId: { type: "string", description: "Optional Conversation ID for strict per-conversation scoping." },
        targetAnt: { type: "string", description: "Optional specific ant name to wait for; omit to wake when any running ant finishes." },
        since: { type: "integer", minimum: 0, description: "Last board seq you read." },
        compact: {
          type: "boolean",
          description: "When true, return concise message summaries without content bodies to save coordinator context tokens."
        },
        timeoutSec: {
          type: "integer",
          minimum: 5,
          maximum: 600,
          description: "Wait slice in seconds (default 120, safely under 180s MCP RPC limits). Re-call if timedOut=true while CLI ants are still working."
        }
      }
    }
  },
  {
    name: "colony_switch_model",
    description: "Switch an idle/waiting/done ant's model or reasoning effort mid-colony. Changing model or actively changing effort clears session_id and injected_seqs_json (promptCachePreserved: false, sessionReset: true).",
    inputSchema: {
      type: "object",
      properties: {
        colonyId: { type: "string" },
        conversationId: { type: "string", description: "Optional Conversation ID for strict per-conversation scoping." },
        name: { type: "string" },
        model: { type: "string" },
        effort: { type: "string" },
        reason: { type: "string" }
      },
      required: ["name", "model"]
    }
  },
  {
    name: "colony_kill",
    description: "Permanently stop and mark an ant as killed (terminates its running CLI process or removes it from the Codex queue). Optionally pass replacedBy / resolveErrors=true to recover its error tasks and resolve failover incidents.",
    inputSchema: {
      type: "object",
      properties: {
        colonyId: { type: "string" },
        conversationId: { type: "string", description: "Optional Conversation ID for strict per-conversation scoping." },
        name: { type: "string" },
        replacedBy: { type: "string", description: "Optional replacement ant name that took over this ant's work." },
        resolveErrors: { type: "boolean", description: "If true, mark this ant's error/blocked tasks as 'recovered' and resolve open incidents." }
      },
      required: ["name"]
    }
  }
];

async function handleToolCall(name, args = {}) {
  switch (name) {
    case "colony_models": {
      const col = resolveOptionalColony(args.colonyId, args.conversationId);
      const roleState = col
        ? store.getColonyRoleConfig(col.id)
        : { confirmed: false, config: store.getGlobalRoleConfig() };
      const { quotas, quotaRoutingAdvice } = await getQuotasWithAdvice(store, {
        colonyId: col?.id || null,
        blocking: true,
        force: Boolean(args.refresh),
        timeoutMs: 4000,
        roleConfig: roleState.config
      });
      const cliStatus = detectInstalledCliSummary({
        checkHealth: Boolean(args.refresh),
        force: Boolean(args.refresh)
      });
      const { codexModels, modelCatalog } = getCachedCatalogs();
      return {
        ok: true,
        serverVersion: SERVER_INFO.version,
        colonyId: col?.id || null,
        conversationId: col?.conversation_id || normalizeConversationId(args.conversationId),
        binaries: { codex: resolveCodexBin(), dsh: resolveDshBin() },
        cliStatus,
        codexConcurrency: col
          ? runner.getSlotStats(col.id)
          : { activeCodex: runner.activeCodex, queuedCodex: runner.codexQueue.length, maxCodexConcurrency: DEFAULT_MAX_CODEX_CONCURRENCY },
        hardMaxCodexConcurrency: HARD_MAX_CODEX_CONCURRENCY,
        roleRouting: ROLE_ROUTING_TABLE,
        configStages: CONFIG_STAGES,
        recommendedPresets: RECOMMENDED_PRESETS,
        recommendedChoicesByMode: RECOMMENDED_CHOICES_BY_MODE,
        modelCatalog,
        roleConfig: roleState.config,
        configConfirmed: roleState.confirmed,
        codexModels,
        dshModels: [
          {
            id: "deepseek-flash",
            roleRestriction: "prompt-refiner ONLY (read-only prompt structuring)",
            contextWindow: 1048576
          }
        ],
        nativeAntigravityModels: [
          "gemini-4-carbon-high (Performance Architect)",
          "gemini-4-neon-high (Economy Architect & Primary Executor)",
          "gemini-4-hydrogen-high (High-Value Verifier / Deep Solver)",
          "gemini-4-argon-high / gemini-3.8-flash",
          "claude-opus-5.5 / claude-sonnet-5.5 (Native Claude Pool)",
          "image-generator (Native Image Generation)"
        ],
        quotas: compactQuotasForMcp(quotas),
        quotaRoutingAdvice: compactAdviceForMcp(quotaRoutingAdvice, { includeEffectiveRoles: true }),
        progress: col ? store.getProgress(col.id) : null,
        tasks: col ? store.listTasks(col.id) : []
      };
    }

    case "colony_init": {
      const conversationId =
        normalizeConversationId(args.conversationId) ||
        normalizeConversationId(process.env.ANTIGRAVITY_CONVERSATION_ID);
      const explicitColonyId = typeof args.colonyId === "string" ? args.colonyId.trim() : "";
      const hasExplicitCwd = typeof args.cwd === "string" && args.cwd.trim() !== "";
      const validatedCwd = hasExplicitCwd ? validateDirectoryPath(args.cwd) : "";

      let col = null;
      let reusedColony = false;

      if (explicitColonyId) {
        const existingCol = store.getColony(explicitColonyId);
        if (existingCol && conversationId && existingCol.conversation_id && existingCol.conversation_id !== conversationId) {
          throw new Error(
            `Cross-conversation isolation error: colony '${existingCol.id}' belongs to conversation '${existingCol.conversation_id}', not '${conversationId}'.`
          );
        }
        reusedColony = Boolean(existingCol);
        col = store.createColony({
          id: explicitColonyId,
          title: args.title,
          goal: args.goal || "",
          cwd: validatedCwd || existingCol?.cwd || process.cwd(),
          maxCodexConcurrency: args.maxCodexConcurrency ?? existingCol?.max_codex_concurrency ?? DEFAULT_MAX_CODEX_CONCURRENCY,
          conversationId
        });
      } else if (conversationId) {
        // v1.3: 1-Conversation = 1-Accumulating-Colony
        const existing = store.getColonyByConversation(conversationId);
        if (existing) {
          reusedColony = true;
          col = store.updateColony(existing.id, {
            title: args.title,
            goal: args.goal,
            cwd: validatedCwd || undefined,
            maxCodexConcurrency: args.maxCodexConcurrency,
            status: "active"
          });
        } else {
          reusedColony = false;
          const slug = conversationId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 12);
          let generatedId = "conv-" + (slug || Date.now().toString(36));
          const collision = store.getColony(generatedId);
          if (collision && collision.conversation_id && collision.conversation_id !== conversationId) {
            generatedId = `${generatedId}-${Math.random().toString(36).slice(2, 6)}`;
          }
          col = store.createColony({
            id: generatedId,
            title: args.title,
            goal: args.goal || "",
            cwd: validatedCwd || process.cwd(),
            maxCodexConcurrency: args.maxCodexConcurrency ?? DEFAULT_MAX_CODEX_CONCURRENCY,
            conversationId
          });
        }
      } else {
        col = store.createColony({
          id: "",
          title: args.title,
          goal: args.goal || "",
          cwd: validatedCwd || process.cwd(),
          maxCodexConcurrency: args.maxCodexConcurrency ?? DEFAULT_MAX_CODEX_CONCURRENCY,
          conversationId: ""
        });
      }

      const announcement = reusedColony
        ? `[colony_init] 复用并唤醒同会话蚁群「${col.title}」进入新一轮协作。\n目标：${col.goal || "(延续既有目标)"}\n工作区：${col.cwd}\nCodex 并发上限：${col.max_codex_concurrency}`
        : `[colony_init] 蚁群「${col.title}」已启动。\n目标：${col.goal || "(待润色)"}\n工作区：${col.cwd}\nCodex 并发上限：${col.max_codex_concurrency}`;

      const msg = store.postMessage({
        colonyId: col.id,
        channel: "main",
        sender: "coordinator",
        senderEngine: "native",
        senderModel: "Antigravity Coordinator",
        recipient: "all",
        kind: "decision",
        content: announcement
      });
      const roleState = store.getColonyRoleConfig(col.id);
      const { modelCatalog } = roleState.confirmed ? { modelCatalog: null } : getCachedCatalogs();
      return {
        ok: true,
        serverVersion: SERVER_INFO.version,
        colony: formatColonyForMcp(col),
        reusedColony,
        configConfirmed: roleState.confirmed,
        configUpdatedAt: Number(roleState.config?.updatedAt || 0),
        roleConfig: roleState.config,
        ...(roleState.confirmed
          ? {}
          : {
              configStages: CONFIG_STAGES,
              recommendedPresets: RECOMMENDED_PRESETS,
              recommendedChoicesByMode: RECOMMENDED_CHOICES_BY_MODE,
              modelCatalog,
              nextAction:
                "Role/model configuration is not confirmed yet. Present the role configuration table (性能优先 / 节省优先) or let the user save in Sidecar Board, then call colony_configure before running stages."
            }),
        conversationId: col.conversation_id || conversationId,
        openBoard: OPEN_BOARD_LINK,
        seq: msg.seq,
        dbPath: store.dbPath
      };
    }

    case "colony_configure": {
      const col = resolveOptionalColony(args.colonyId, args.conversationId);
      const baseCfg = col ? store.getColonyRoleConfig(col.id).config : store.getGlobalRoleConfig();
      const targetMode =
        args.mode !== undefined ? (String(args.mode).trim().toLowerCase() === "performance" ? "performance" : "economy") : baseCfg.mode;
      const shouldApplyPreset = Boolean(args.applyPreset);
      const presetBase = shouldApplyPreset ? buildDefaultRoleConfig(targetMode) : baseCfg;
      const mergedRoles = { ...(presetBase.roles || {}) };
      if (args.roles && typeof args.roles === "object" && !Array.isArray(args.roles)) {
        for (const [stageId, val] of Object.entries(args.roles)) {
          if (val && typeof val === "object") {
            mergedRoles[stageId] = val;
          }
        }
      }
      const nextCfg = normalizeRoleConfig({
        mode: targetMode,
        lowQuotaFallback:
          args.lowQuotaFallback !== undefined ? Boolean(args.lowQuotaFallback) : baseCfg.lowQuotaFallback,
        requireConfirmEachNewColony:
          args.requireConfirmEachNewColony !== undefined
            ? Boolean(args.requireConfirmEachNewColony)
            : baseCfg.requireConfirmEachNewColony,
        configuredOnce: true,
        updatedAt: Date.now(),
        roles: mergedRoles
      });

      if (args.saveAsDefault !== false) {
        store.setGlobalRoleConfig(nextCfg);
      }

      let confirmed = false;
      let updatedColony = col;
      let seq = null;
      if (col) {
        const shouldConfirm = args.confirm !== false;
        const res = store.confirmColonyRoleConfig(col.id, nextCfg, { confirmed: shouldConfirm });
        confirmed = Boolean(res?.confirmed);
        updatedColony = res?.colony || col;
        if (confirmed) {
          const r = nextCfg.roles;
          const summaryMsg = [
            `[colony_configure] 已确认工蚁模型配置（模式：${nextCfg.mode === "performance" ? "性能优先" : "节省优先"}${shouldApplyPreset ? " · 一键推荐" : ""}）`,
            `架构: ${r.architect.model} | 主力编码: ${r["coder-native"].model} + ${r["coder-codex"].model} | 轻量: ${r["light-task"].model}`,
            `终审: ${r["verifier-native"].model} + ${r["verifier-codex"].model} | 视觉: ${r["vision-ui"].model} | 生图: ${r["image-gen"].model}`
          ].join("\n");
          const post = store.postMessage({
            colonyId: col.id,
            channel: "main",
            sender: "coordinator",
            senderEngine: "native",
            senderModel: "Antigravity Coordinator",
            recipient: "all",
            kind: "decision",
            content: summaryMsg
          });
          seq = post.seq;
        }
      }

      const { quotas, quotaRoutingAdvice } = await getQuotasWithAdvice(store, {
        colonyId: col?.id || null,
        blocking: false,
        roleConfig: nextCfg
      });

      return {
        ok: true,
        colonyId: updatedColony?.id || null,
        conversationId: updatedColony?.conversation_id || normalizeConversationId(args.conversationId),
        configConfirmed: confirmed,
        configUpdatedAt: Number(nextCfg.updatedAt || 0),
        roleConfig: nextCfg,
        quotas: compactQuotasForMcp(quotas),
        quotaRoutingAdvice: compactAdviceForMcp(quotaRoutingAdvice),
        openBoard: OPEN_BOARD_LINK,
        ...(seq ? { seq } : {})
      };
    }

    case "colony_refine_prompt": {
      let col = requireColony(args.colonyId, args.conversationId);
      resolveColonyRoleConfig(col);
      const antName = "prompt-refiner";
      const existing = store.getAnt(col.id, antName);
      if (existing && (existing.state === "working" || existing.state === "queued")) {
        throw new Error(`Ant '${antName}' is currently ${existing.state}; wait for it to finish before re-running.`);
      }
      const dshStatus = detectCliStatus("dsh");
      if (dshStatus.installed && !dshStatus.usable) {
        throw new Error(dshStatus.error || "检测到已安装 DSH CLI，但当前无法正常运行。");
      }
      const prompt = buildPromptRefinerInstruction(args.rawPrompt, args.projectHint || col.cwd);
      if (!dshStatus.installed) {
        col = ensureColonyActive(col);
        store.upsertAnt({
          colonyId: col.id,
          name: antName,
          role: "prompt-refiner",
          expertTitle: resolveExpertTitle("prompt-refiner"),
          engine: "native",
          model: "gemini-4-hydrogen-high",
          effort: "",
          sandbox: "read-only",
          cwd: col.cwd || process.cwd(),
          channel: "plan",
          state: "working"
        });
        const taskId = "task-prompt-refiner";
        const taskGroup = resolveTaskGroup({
          channel: "plan",
          role: "prompt-refiner",
          groupId: args.groupId,
          groupTitle: args.groupTitle,
          groupDesc: args.groupDesc
        });
        store.upsertTask({
          colonyId: col.id,
          taskId,
          title: deriveTaskTitle(args.taskTitle, "", "润色需求并生成结构化任务书 (原生替代)"),
          assignee: antName,
          status: "working",
          groupId: taskGroup.groupId,
          groupTitle: taskGroup.groupTitle,
          groupDesc: taskGroup.groupDesc
        });
        return {
          ok: true,
          fallback: "native",
          installed: false,
          colonyId: col.id,
          colonyStatus: store.getColony(col.id)?.status || col.status,
          ant: antName,
          engine: "native",
          model: "gemini-4-hydrogen-high",
          refinerPrompt: prompt,
          note: "未检测到 DSH CLI，自动由 Antigravity 原生模型替代润色（不报错）。请原生完成任务书结构化后调用 colony_post(sender='prompt-refiner', channel='plan', kind='plan', markAntState='done') 落盘。"
        };
      }
      col = ensureColonyActive(col);
      store.upsertAnt({
        colonyId: col.id,
        name: antName,
        role: "prompt-refiner",
        expertTitle: resolveExpertTitle("prompt-refiner"),
        engine: "dsh",
        model: "deepseek-flash",
        effort: "",
        sandbox: "read-only",
        cwd: col.cwd || process.cwd(),
        channel: "plan",
        state: "idle"
      });
      const taskId = "task-prompt-refiner";
      const taskGroup = resolveTaskGroup({
        channel: "plan",
        role: "prompt-refiner",
        groupId: args.groupId,
        groupTitle: args.groupTitle,
        groupDesc: args.groupDesc
      });
      store.upsertTask({
        colonyId: col.id,
        taskId,
        title: deriveTaskTitle(args.taskTitle, "", "润色需求并生成结构化任务书"),
        assignee: antName,
        status: "working",
        groupId: taskGroup.groupId,
        groupTitle: taskGroup.groupTitle,
        groupDesc: taskGroup.groupDesc
      });
      const res = await runner.runAntTurn({
        colonyId: col.id,
        name: antName,
        prompt,
        timeoutSec: args.timeoutSec || 90,
        resume: false,
        recipient: "architect",
        kind: "plan",
        taskId
      });
      return {
        ok: res.ok,
        colonyId: col.id,
        colonyStatus: store.getColony(col.id)?.status || col.status,
        ant: antName,
        engine: "dsh",
        model: "deepseek-flash",
        seq: res.seq,
        durationMs: res.durationMs,
        totalTokens: res.totalTokens || 0,
        refinedSpec: res.content || "",
        progress: store.getProgress(col.id),
        error: res.error || undefined
      };
    }

    case "colony_plan": {
      let col = requireColony(args.colonyId, args.conversationId);
      const { confirmed: configConfirmed, config: roleConfig } = resolveColonyRoleConfig(col);

      // Wave 3: Support batch task upsert / reassignment / error recovery via colony_plan({ tasks: [...] })
      const upsertedTasks = [];
      if (Array.isArray(args.tasks) && args.tasks.length > 0) {
        col = ensureColonyActive(col);
        for (const item of args.tasks) {
          if (!item || typeof item !== "object") continue;
          const itemAssignee = String(item.assignee || "").trim();
          const itemGroup = resolveTaskGroup({
            channel: item.channel || "",
            role: "",
            groupId: item.groupId || "",
            groupTitle: item.groupTitle || "",
            groupDesc: item.groupDesc || ""
          });
          const saved = store.upsertTask({
            colonyId: col.id,
            taskId: item.taskId || item.task_id || "",
            title: item.title || "",
            assignee: itemAssignee,
            status: item.status || "queued",
            resultSeq: item.resultSeq || item.result_seq || 0,
            groupId: item.groupId ? itemGroup.groupId : "",
            groupTitle: item.groupTitle ? itemGroup.groupTitle : "",
            groupDesc: item.groupDesc ? itemGroup.groupDesc : "",
            replacesTaskId: item.replacesTaskId || "",
            recoveredFrom: item.recoveredFrom || ""
          });
          if (saved) upsertedTasks.push(saved);
        }
        const hasArchitectSpec =
          Boolean(typeof args.spec === "string" && args.spec.trim()) ||
          (Array.isArray(args.contextRefs) && args.contextRefs.length > 0);
        if (!hasArchitectSpec) {
          return {
            ok: true,
            colonyId: col.id,
            colonyStatus: store.getColony(col.id)?.status || col.status,
            upsertedTasks,
            tasks: store.listTasks(col.id),
            progress: store.getProgress(col.id),
            incidents: store.listIncidents(col.id, 50)
          };
        }
      }

      const antName = "architect";

      const existing = store.getAnt(col.id, antName);
      if (existing && (existing.state === "working" || existing.state === "queued")) {
        throw new Error(`Ant '${antName}' is currently ${existing.state}; wait for it to finish before re-running colony_plan.`);
      }

      const rawCwd = args.cwd || col.cwd || process.cwd();
      const cwd = validateDirectoryPath(rawCwd, { rootDir: col.cwd || "" });
      const refMsgs = store.getMessagesBySeqs(col.id, args.contextRefs || []);
      const specText =
        args.spec ||
        refMsgs.map((m) => m.content).join("\n\n") ||
        col.goal;
      if (!specText) throw new Error("Provide 'spec' or 'contextRefs' pointing to the refined prompt.");

      const isConfigConfirmed = Boolean(configConfirmed || roleConfig?.configuredOnce);
      const { quotas, quotaRoutingAdvice } = await getQuotasWithAdvice(store, {
        colonyId: col.id,
        blocking: false,
        roleConfig: isConfigConfirmed ? roleConfig : null
      });
      const dormantAnts = store
        .listAnts(col.id)
        .filter((a) => a.name !== antName && (a.state === "done" || a.state === "waiting" || a.state === "idle"));

      const autoSelectedArchitect = !args.engine && !args.model;
      const configuredArch = roleConfig?.roles?.architect || null;
      const validConfiguredArch =
        configuredArch &&
        (configuredArch.engine === "native" || configuredArch.engine === "codex") &&
        configuredArch.model
          ? configuredArch
          : null;
      const hasLiveQuotaSignal = Boolean(quotas?.antigravity?.available || quotas?.codex?.available);
      const confirmedFallbackArch =
        isConfigConfirmed && validConfiguredArch
          ? {
              engine: validConfiguredArch.engine,
              model: validConfiguredArch.model,
              effort: validConfiguredArch.effort || "high",
              reason: `按已确认配置选用 ${validConfiguredArch.model}`
            }
          : {
              engine: "native",
              model: "gemini-4-carbon-high",
              effort: "high",
              reason: "无实时额度建议，默认使用 Gemini 4 Carbon 规划"
            };
      const recArch =
        hasLiveQuotaSignal && quotaRoutingAdvice?.preferredArchitect
          ? quotaRoutingAdvice.preferredArchitect
          : confirmedFallbackArch;
      let appliedConfigOverride = null;
      let engine;
      let model;
      let effort;

      if (args.forceModel === true) {
        engine = args.engine || "native";
        model = args.model || (engine === "codex" ? "gpt-6.2-sol" : "gemini-4-carbon-high");
        effort = args.effort || "high";
      } else if (autoSelectedArchitect) {
        engine = recArch.engine || confirmedFallbackArch.engine;
        model = recArch.model || confirmedFallbackArch.model;
        effort = args.effort || recArch.effort || confirmedFallbackArch.effort || "high";
      } else if (validConfiguredArch) {
        engine = validConfiguredArch.engine;
        model = validConfiguredArch.model;
        effort = args.effort || validConfiguredArch.effort || "high";
        const reqEng = args.engine || engine;
        const reqMod = args.model || model;
        if (reqEng !== engine || reqMod !== model) {
          appliedConfigOverride = {
            from: `${reqEng}:${reqMod}`,
            to: `${engine}:${model}`,
            stageId: "architect"
          };
        }
      } else {
        engine = args.engine || "native";
        model = args.model || (engine === "codex" ? "gpt-6.2-sol" : "gemini-4-carbon-high");
        effort = args.effort || "high";
      }

      if (engine !== "native" && engine !== "codex") {
        throw new Error(`Unsupported architect engine '${engine}'. Use 'native' or 'codex'.`);
      }

      effort = engine === "codex" ? assertValidEffort(effort || "high") : String(effort || "high");
      let substitutedArchitectFrom = autoSelectedArchitect && recArch?.replaced ? recArch.replacedFrom : "";
      let quotaReplaceReason = autoSelectedArchitect && recArch?.replaced ? recArch.reason : "";

      if (!autoSelectedArchitect && args.forceModel !== true) {
        const fb = resolveModelWithQuotaFallback({
          stageId: "architect",
          engine,
          model,
          effort,
          mode: roleConfig.mode,
          quotas,
          lowQuotaFallback: roleConfig.lowQuotaFallback
        });
        if (fb.replaced) {
          engine = fb.engine;
          model = fb.model;
          effort = fb.effort || "high";
          substitutedArchitectFrom = fb.replacedFrom;
          quotaReplaceReason = fb.replaceReason;
        }
      }

      if (engine === "codex") {
        const codexStatus = detectCliStatus("codex");
        if (codexStatus.installed && !codexStatus.usable) {
          throw new Error(codexStatus.error || "检测到已安装 Codex CLI，但当前无法正常运行。");
        }
        if (!codexStatus.installed) {
          substitutedArchitectFrom = "codex";
          engine = "native";
          model =
            quotaRoutingAdvice?.pools?.claude?.tier === "abundant" &&
            quotaRoutingAdvice?.pools?.gemini?.tier !== "abundant"
              ? "claude-opus-5.5"
              : "gemini-4-carbon-high";
          effort = "high";
        }
      }

      col = ensureColonyActive(col);

      const taskId = "task-architect";
      const architectExpertTitle = resolveExpertTitle("architect", args.expertTitle || existing?.expert_title || "");
      const taskTitle = deriveTaskTitle(args.taskTitle, "", `阶段 2：架构方案规划 (${model})`);
      const taskGroup = resolveTaskGroup({
        channel: "plan",
        role: "architect",
        groupId: args.groupId,
        groupTitle: args.groupTitle,
        groupDesc: args.groupDesc
      });

      if (engine === "native") {
        store.upsertAnt({
          colonyId: col.id,
          name: antName,
          role: "architect",
          expertTitle: architectExpertTitle,
          engine: "native",
          model,
          effort,
          sandbox: "read-only",
          cwd,
          channel: "plan",
          state: "working"
        });
        const task = store.upsertTask({
          colonyId: col.id,
          taskId,
          title: taskTitle,
          assignee: antName,
          status: "working",
          groupId: taskGroup.groupId,
          groupTitle: taskGroup.groupTitle,
          groupDesc: taskGroup.groupDesc,
          replacesTaskId: args.replacesTaskId || "",
          recoveredFrom: args.recoveredFrom || ""
        });
        const prompt = applyExpertHeaderToPrompt(
          buildArchitectInstruction(specText, quotaRoutingAdvice?.summary || "", roleConfig, { dormantAnts }),
          { role: "architect", expertTitle: architectExpertTitle, name: antName, sandbox: "read-only", channel: "plan", taskTitle }
        );
        const briefPost = store.postMessage({
          colonyId: col.id,
          channel: "plan",
          sender: "coordinator",
          senderEngine: "native",
          senderModel: "Coordinator",
          recipient: antName,
          kind: "brief",
          content: `@${antName} [native:${model}] ${taskTitle}`,
          refs: args.contextRefs || []
        });
        return {
          ok: true,
          colonyId: col.id,
          colonyStatus: store.getColony(col.id)?.status || col.status,
          ant: antName,
          expertTitle: architectExpertTitle,
          engine: "native",
          model,
          effort,
          autoSelectedArchitect,
          configUpdatedAt: Number(roleConfig.updatedAt || 0),
          ...(appliedConfigOverride ? { appliedConfigOverride } : {}),
          architectReason: quotaReplaceReason || (autoSelectedArchitect ? recArch.reason || "" : appliedConfigOverride ? "applied colony roleConfig" : "explicitly specified by caller"),
          ...(substitutedArchitectFrom ? { substitutedFrom: substitutedArchitectFrom, replaceReason: quotaReplaceReason } : {}),
          briefSeq: briefPost.seq,
          task,
          progress: store.getProgress(col.id),
          quotas: compactQuotasForMcp(quotas),
          quotaRoutingAdvice: compactAdviceForMcp(quotaRoutingAdvice),
          architectPrompt: prompt,
          status: "registered_native",
          note: `Architect registered on native Antigravity (${model}). Execute planning natively or via subagent and post the plan via colony_post with markAntState='done'.`
        };
      }

      // Codex architect path: default model gpt-6.2-sol, default wait=false to prevent 180s MCP timeout
      store.upsertAnt({
        colonyId: col.id,
        name: antName,
        role: "architect",
        expertTitle: architectExpertTitle,
        engine: "codex",
        model,
        effort,
        sandbox: "read-only",
        cwd,
        channel: "plan",
        state: "idle"
      });
      const task = store.upsertTask({
        colonyId: col.id,
        taskId,
        title: taskTitle,
        assignee: antName,
        status: "queued",
        groupId: taskGroup.groupId,
        groupTitle: taskGroup.groupTitle,
        groupDesc: taskGroup.groupDesc,
        replacesTaskId: args.replacesTaskId || "",
        recoveredFrom: args.recoveredFrom || ""
      });

      const prompt = applyExpertHeaderToPrompt(
        buildArchitectInstruction(specText, quotaRoutingAdvice?.summary || "", roleConfig, { dormantAnts }),
        { role: "architect", expertTitle: architectExpertTitle, name: antName, sandbox: "read-only", channel: "plan", taskTitle }
      );
      const briefPost = store.postMessage({
        colonyId: col.id,
        channel: "plan",
        sender: "coordinator",
        senderEngine: "native",
        senderModel: "Coordinator",
        recipient: antName,
        kind: "brief",
        content: `@${antName} [codex:${model}${effort ? `/${effort}` : ""}] ${taskTitle}`,
        refs: args.contextRefs || []
      });
      const waitSync = args.wait === true;
      const runPromise = runner.runAntTurn({
        colonyId: col.id,
        name: antName,
        prompt,
        timeoutSec: args.timeoutSec || 300,
        explicitTimeout: args.timeoutSec !== undefined && args.timeoutSec !== null,
        resume: false,
        recipient: "coordinator",
        kind: "plan",
        refs: args.contextRefs || [],
        taskId
      });

      if (waitSync) {
        const res = await runPromise;
        return {
          ok: res.ok,
          colonyId: col.id,
          colonyStatus: store.getColony(col.id)?.status || col.status,
          ant: antName,
          expertTitle: architectExpertTitle,
          engine: "codex",
          model,
          effort,
          autoSelectedArchitect,
          configUpdatedAt: Number(roleConfig.updatedAt || 0),
          ...(appliedConfigOverride ? { appliedConfigOverride } : {}),
          ...(substitutedArchitectFrom ? { substitutedFrom: substitutedArchitectFrom, replaceReason: quotaReplaceReason } : {}),
          briefSeq: briefPost.seq,
          seq: res.seq,
          sessionId: res.sessionId,
          durationMs: res.durationMs,
          totalTokens: res.totalTokens || 0,
          inputTokens: res.inputTokens || 0,
          cachedInputTokens: res.cachedInputTokens || 0,
          reasoningTokens: res.reasoningTokens || 0,
          plan: res.content || "",
          progress: store.getProgress(col.id),
          error: res.error || undefined
        };
      }
      runPromise.catch(() => {});
      return {
        ok: true,
        colonyId: col.id,
        colonyStatus: store.getColony(col.id)?.status || col.status,
        ant: antName,
        expertTitle: architectExpertTitle,
        engine: "codex",
        model,
        effort,
        autoSelectedArchitect,
        configUpdatedAt: Number(roleConfig.updatedAt || 0),
        ...(appliedConfigOverride ? { appliedConfigOverride } : {}),
        ...(substitutedArchitectFrom ? { substitutedFrom: substitutedArchitectFrom, replaceReason: quotaReplaceReason } : {}),
        briefSeq: briefPost.seq,
        task,
        progress: store.getProgress(col.id),
        status: "dispatched",
        slots: runner.getSlotStats(col.id)
      };
    }

    case "colony_spawn": {
      let col = requireColony(args.colonyId, args.conversationId);
      const { config: roleConfig } = resolveColonyRoleConfig(col);
      const antName = String(args.name || "").trim().toLowerCase();
      if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(antName)) {
        throw new Error("Ant name must be lowercase alphanumeric/hyphen/underscore (1-32 chars).");
      }

      // v1.1 + v1.5 stability guard: reject duplicate spawn while same-name ant is starting, working, or queued
      const startKey = `${col.id}:${antName}`;
      const existing = store.getAnt(col.id, antName);
      if (
        _startingAnts.has(startKey) ||
        (existing && (existing.state === "working" || existing.state === "queued"))
      ) {
        throw new Error(
          `Ant '${antName}' is already ${existing && (existing.state === "working" || existing.state === "queued") ? existing.state : "starting"}; cannot spawn duplicate while busy (use colony_wait or colony_kill first).`
        );
      }

      _startingAnts.add(startKey);
      let runPromise = null;
      let briefPost = null;
      let task = null;
      let effectiveEngine;
      let model;
      let expertTitle;
      let appliedConfigOverride = null;
      let substitutedFrom = "";
      let quotaReplaceReason = "";
      let compactSpawnAdvice = null;
      let reuseMeta = {};
      try {
        // v1.1 guardrail: DSH is strictly restricted to role 'prompt-refiner' + model 'deepseek-flash'
        if (args.engine === "dsh") {
          if (args.model && args.model !== "deepseek-flash") {
            throw new Error(
              "DSH engine in Ant Colony is strictly limited to 'deepseek-flash' and role 'prompt-refiner'."
            );
          }
          if (args.role !== "prompt-refiner") {
            throw new Error(
              "DSH engine in Ant Colony is strictly restricted to role 'prompt-refiner' (deepseek-flash read-only)."
            );
          }
        }

        const rawCwd = args.cwd || col.cwd || process.cwd();
        const cwd = validateDirectoryPath(rawCwd, { rootDir: col.cwd || "" });
        const channel = args.channel || "main";
        const validatedSandbox = assertValidSandbox(args.sandbox, "read-only");
        if (args.engine === "dsh" && args.sandbox !== undefined && validatedSandbox !== "read-only") {
          throw new Error("DSH engine in Ant Colony is strictly restricted to 'read-only' sandbox.");
        }

        effectiveEngine = args.engine;
        let effectiveModel = args.engine === "dsh" ? "deepseek-flash" : args.model;
        const stageId = mapRoleToStageId(args.role, args.engine);
        const configuredSlot = stageId ? roleConfig?.roles?.[stageId] : null;
        if (
          args.forceModel !== true &&
          args.engine !== "dsh" &&
          configuredSlot &&
          configuredSlot.model &&
          configuredSlot.engine &&
          configuredSlot.engine !== "dsh"
        ) {
          if (configuredSlot.engine !== effectiveEngine || configuredSlot.model !== effectiveModel) {
            appliedConfigOverride = {
              from: `${effectiveEngine}:${effectiveModel}`,
              to: `${configuredSlot.engine}:${configuredSlot.model}`,
              stageId
            };
          }
          effectiveEngine = configuredSlot.engine;
          effectiveModel = configuredSlot.model;
        }

        if (effectiveEngine === "codex" || effectiveEngine === "dsh") {
          const cliStatus = detectCliStatus(effectiveEngine);
          if (cliStatus.installed && !cliStatus.usable) {
            throw new Error(cliStatus.error || `检测到已安装 ${effectiveEngine.toUpperCase()} CLI，但当前无法正常运行。`);
          }
          if (!cliStatus.installed) {
            substitutedFrom = effectiveEngine;
            effectiveEngine = "native";
            effectiveModel = composeNativeModelId("gemini-4-hydrogen", "high");
          }
        }

        const sandbox = effectiveEngine === "dsh" && !substitutedFrom ? "read-only" : validatedSandbox;
        const { quotas: spawnQuotas, quotaRoutingAdvice: spawnAdvice } = await getQuotasWithAdvice(store, {
          colonyId: col.id,
          blocking: false,
          roleConfig
        });
        if (effectiveEngine !== "dsh" && roleConfig.lowQuotaFallback !== false && args.forceModel !== true) {
          const fb = resolveModelWithQuotaFallback({
            stageId,
            role: args.role,
            engine: effectiveEngine,
            model: effectiveModel,
            effort: args.effort || configuredSlot?.effort || "high",
            mode: roleConfig.mode,
            quotas: spawnQuotas,
            lowQuotaFallback: roleConfig.lowQuotaFallback
          });
          if (fb.replaced) {
            effectiveEngine = fb.engine;
            effectiveModel = fb.model;
            substitutedFrom = substitutedFrom || fb.replacedFrom;
            quotaReplaceReason = fb.replaceReason;
          }
        }
        if (isCodexImageGenModel(effectiveEngine, effectiveModel) && sandbox !== "workspace-write") {
          throw new Error(
            "codex:image_gen requires sandbox: 'workspace-write' so generated images can be saved with unique timestamped filenames."
          );
        }
        model = effectiveModel;
        const baseEffort = args.effort || (args.forceModel !== true && configuredSlot?.effort ? configuredSlot.effort : "") || "high";
        const effort = effectiveEngine === "codex" ? assertValidEffort(baseEffort) : String(baseEffort);
        expertTitle = resolveExpertTitle(args.role, args.expertTitle || "");
        const cleanNativeConvId = typeof args.nativeConvId === "string" ? args.nativeConvId.trim() : "";
        const taskId = String(args.taskId || `task-${antName}`).trim();
        const taskTitle = deriveTaskTitle(args.taskTitle, args.brief, antName);
        const taskGroup = resolveTaskGroup({
          channel: args.channel || "",
          role: args.role,
          groupId: args.groupId,
          groupTitle: args.groupTitle,
          groupDesc: args.groupDesc
        });

        const reuseCandidates = buildReuseCandidatesList(store.listAnts(col.id), {
          excludeName: antName,
          filterEngine: args.engine,
          filterRole: args.role
        });
        reuseMeta =
          reuseCandidates.length > 0
            ? {
                reuseCandidates,
                reuseHint: `可复用休眠工蚁: ${reuseCandidates
                  .map((c) => `${c.name}[${c.role}/${c.engine}${c.hasSession ? "/warm" : ""}]`)
                  .join(", ")}。返工/同类任务优先 colony_send 保留热缓存（可传 sandbox='workspace-write' 原地升权）。`
              }
            : {};

        col = ensureColonyActive(col);

        store.upsertAnt({
          colonyId: col.id,
          name: antName,
          role: args.role,
          expertTitle,
          engine: effectiveEngine,
          model,
          effort,
          sandbox,
          cwd,
          worktree: Boolean(args.worktree),
          channel,
          state: effectiveEngine === "native" ? "working" : "idle",
          nativeConvId: cleanNativeConvId
        });

        // Capture Failover Frontier Delta before recoverTaskError clears stale ant last_error
        const failoverDelta =
          args.replacesTaskId || args.replacesAnt || args.recoveredFrom
            ? buildFailoverFrontierDelta(col.id, {
                replacesTaskId: args.replacesTaskId || "",
                replacesAnt: args.replacesAnt || "",
                recoveredFrom: args.recoveredFrom || "",
                cwd
              })
            : "";

        task = store.upsertTask({
          colonyId: col.id,
          taskId,
          title: taskTitle,
          assignee: antName,
          status: effectiveEngine === "native" ? "working" : "queued",
          groupId: taskGroup.groupId,
          groupTitle: taskGroup.groupTitle,
          groupDesc: taskGroup.groupDesc,
          replacesTaskId: args.replacesTaskId || "",
          recoveredFrom: args.recoveredFrom || ""
        });
        if (args.replacesAnt && !args.replacesTaskId && !args.recoveredFrom) {
          store.recoverTaskError(col.id, {
            failedAnt: String(args.replacesAnt).trim(),
            replacementAnt: antName,
            newTaskId: taskId,
            newTaskTitle: taskTitle,
            completed: false
          });
        }

        briefPost = store.postMessage({
          colonyId: col.id,
          channel,
          sender: "coordinator",
          senderEngine: "native",
          senderModel: "Coordinator",
          recipient: antName,
          kind: "brief",
          content: `@${antName} [${effectiveEngine}:${model}${effort ? `/${effort}` : ""}] ${args.brief}`,
          refs: args.contextRefs || []
        });

        compactSpawnAdvice = compactAdviceForMcp(spawnAdvice);
        if (effectiveEngine === "native") {
          const roleConstraint =
            args.roleIdentity === false
              ? ""
              : buildRoleIdentityConstraint({
                  role: args.role,
                  expertTitle,
                  name: antName,
                  sandbox,
                  channel,
                  taskTitle,
                  isWarmResume: false
                });
          return {
            ok: true,
            colonyId: col.id,
            colonyStatus: store.getColony(col.id)?.status || col.status,
            ant: formatAntForMcp(store.getAnt(col.id, antName)),
            expertTitle,
            task,
            progress: store.getProgress(col.id),
            briefSeq: briefPost.seq,
            configUpdatedAt: Number(roleConfig.updatedAt || 0),
            ...(appliedConfigOverride ? { appliedConfigOverride } : {}),
            ...(roleConstraint ? { roleConstraint } : {}),
            ...(failoverDelta ? { failoverDelta } : {}),
            ...(substitutedFrom ? { substitutedFrom } : {}),
            ...(quotaReplaceReason ? { quotaReplaceReason } : {}),
            ...(compactSpawnAdvice ? { quotaRoutingAdvice: compactSpawnAdvice } : {}),
            ...reuseMeta,
            note: substitutedFrom
              ? `未检测到 ${substitutedFrom.toUpperCase()} CLI，已切原生 (${model}) 替代执行；派发原生子代理时请将 roleConstraint 置于提示词开头，完成后调用 colony_post(markAntState='done')。`
              : "Native ant registered. Prepend roleConstraint to your native subagent brief, then log result via colony_post(markAntState='done')."
          };
        }

        const refMsgs = store.getMessagesBySeqs(col.id, args.contextRefs || []);
        const isolatedPrompt = composeIsolatedPrompt(args.brief, refMsgs, {
          role: args.role,
          expertTitle,
          name: antName,
          sandbox,
          channel,
          taskTitle,
          isWarmResume: false,
          roleIdentity: args.roleIdentity,
          failoverDelta
        });
        if (refMsgs.length > 0) {
          store.recordAntInjectedSeqs(col.id, antName, refMsgs.map((m) => m.seq));
        }
        runPromise = runner.runAntTurn({
          colonyId: col.id,
          name: antName,
          prompt: isolatedPrompt,
          timeoutSec: args.timeoutSec || 300,
          explicitTimeout: args.timeoutSec !== undefined && args.timeoutSec !== null,
          resume: false,
          ephemeral: Boolean(args.ephemeral),
          recipient: "coordinator",
          kind: "reply",
          refs: args.contextRefs || [],
          taskId
        });
      } finally {
        _startingAnts.delete(startKey);
      }

      const spawnedTaskId = task.task_id;
      if (args.wait === true) {
        const res = await runPromise;
        const bounded = boundMcpText(res.content || "", MCP_SYNC_CONTENT_MAX_CHARS, res.seq || 0);
        return {
          ok: res.ok,
          colonyId: col.id,
          colonyStatus: store.getColony(col.id)?.status || col.status,
          ant: formatAntForMcp(store.getAnt(col.id, antName)),
          expertTitle,
          task: store.getTask(col.id, spawnedTaskId),
          progress: store.getProgress(col.id),
          briefSeq: briefPost.seq,
          replySeq: res.seq,
          configUpdatedAt: Number(roleConfig.updatedAt || 0),
          ...(appliedConfigOverride ? { appliedConfigOverride } : {}),
          ...(quotaReplaceReason ? { quotaReplaceReason } : {}),
          ...(compactSpawnAdvice ? { quotaRoutingAdvice: compactSpawnAdvice } : {}),
          durationMs: res.durationMs,
          totalTokens: res.totalTokens || 0,
          inputTokens: res.inputTokens || 0,
          cachedInputTokens: res.cachedInputTokens || 0,
          reasoningTokens: res.reasoningTokens || 0,
          content: bounded.text,
          ...(bounded.truncated ? { truncated: true, fullLength: bounded.fullLength } : {}),
          ...reuseMeta,
          error: res.error || undefined
        };
      }

      runPromise.catch(() => {});
      return {
        ok: true,
        colonyId: col.id,
        colonyStatus: store.getColony(col.id)?.status || col.status,
        ant: formatAntForMcp(store.getAnt(col.id, antName)),
        expertTitle,
        task: store.getTask(col.id, spawnedTaskId),
        progress: store.getProgress(col.id),
        briefSeq: briefPost.seq,
        configUpdatedAt: Number(roleConfig.updatedAt || 0),
        ...(appliedConfigOverride ? { appliedConfigOverride } : {}),
        ...(quotaReplaceReason ? { quotaReplaceReason } : {}),
        ...(compactSpawnAdvice ? { quotaRoutingAdvice: compactSpawnAdvice } : {}),
        status: "dispatched",
        ...reuseMeta,
        slots: runner.getSlotStats(col.id)
      };
    }

    case "colony_send": {
      let col = requireColony(args.colonyId, args.conversationId);
      const { config: roleConfig } = resolveColonyRoleConfig(col);
      const configUpdatedAt = Number(roleConfig?.updatedAt || 0);
      const ant = store.getAnt(col.id, args.to);
      if (!ant) throw new Error(`Ant '${args.to}' not found.`);
      if (ant.state === "killed") {
        throw new Error(`Ant '${ant.name}' has been killed and cannot receive messages.`);
      }
      const sendStartKey = `${col.id}:${ant.name}`;
      if (_startingAnts.has(sendStartKey) || ant.state === "working" || ant.state === "queued") {
        throw new Error(
          `Ant '${ant.name}' is currently ${ant.state === "working" || ant.state === "queued" ? ant.state : "starting"}; wait for it to finish before sending a follow-up.`
        );
      }

      _startingAnts.add(sendStartKey);
      let runPromise = null;
      let post = null;
      let configDriftHint = "";
      let hasActiveSession = false;
      let promptCachePreserved = false;
      let sessionReset = false;
      let effectiveExpertTitle = "";
      try {
        if (ant.engine !== "dsh") {
          const driftStageId = mapRoleToStageId(ant.role, ant.engine);
          const cfgRole = driftStageId ? roleConfig?.roles?.[driftStageId] : null;
          const modelDrift = Boolean(cfgRole?.model && cfgRole.model !== ant.model);
          const effortDrift = Boolean(
            cfgRole &&
              cfgRole.effort !== undefined &&
              String(cfgRole.effort || "") !== "" &&
              String(cfgRole.effort || "") !== String(ant.effort || "")
          );
          if (modelDrift || effortDrift) {
            const curDesc = `${ant.engine}:${ant.model}${ant.effort ? `(${ant.effort})` : ""}`;
            const nextDesc = `${cfgRole.engine}:${cfgRole.model}${cfgRole.effort ? `(${cfgRole.effort})` : ""}`;
            configDriftHint = `配置表 [${driftStageId}] 已更新为 ${nextDesc}，当前休眠工蚁 @${ant.name} 仍使用 ${curDesc}；本次${ant.session_id ? "保持热缓存续跑" : "将按当前配置执行"}，如需对齐新配置请调 colony_switch_model(name="${ant.name}", model="${cfgRole.model}"${cfgRole.effort ? `, effort="${cfgRole.effort}"` : ""})（会重置 session_id）。`;
          }
        }

        // v1.4: Optional sandbox, effort, expertTitle & nativeConvId update on wakeup
        // Active effort change clears session_id + injected_seqs_json to protect Prompt Cache semantics (#117 option A)
        const antPatch = {};
        let effortChanged = false;
        if (args.sandbox !== undefined) {
          const validatedSandbox = assertValidSandbox(args.sandbox);
          if (ant.engine === "dsh" && validatedSandbox !== "read-only") {
            throw new Error("DSH engine in Ant Colony is strictly restricted to 'read-only' sandbox.");
          }
          antPatch.sandbox = validatedSandbox;
        }
        if (args.effort !== undefined) {
          const nextEffort = ant.engine === "codex" ? assertValidEffort(args.effort) : String(args.effort || "");
          antPatch.effort = nextEffort;
          effortChanged = String(nextEffort || "") !== String(ant.effort || "");
        }
        if (args.expertTitle !== undefined && String(args.expertTitle || "").trim()) {
          antPatch.expertTitle = sanitizeExpertTitle(args.expertTitle);
        }
        if (typeof args.nativeConvId === "string" && args.nativeConvId.trim()) {
          antPatch.nativeConvId = args.nativeConvId.trim();
        }
        sessionReset = Boolean(effortChanged && (ant.session_id || ant.native_conv_id));
        if (effortChanged) {
          antPatch.sessionId = "";
          antPatch.injectedSeqs = [];
          if (ant.engine === "codex") antPatch.codexArchived = 0;
        }
        hasActiveSession = Boolean(ant.session_id && !sessionReset && !effortChanged);
        effectiveExpertTitle = resolveExpertTitle(ant.role, antPatch.expertTitle || ant.expert_title || "");

        col = ensureColonyActive(col);

        let taskId = "";
        const hasGroupOverride = Boolean(args.groupId || args.groupTitle || args.groupDesc);
        if (args.taskId || args.taskTitle || hasGroupOverride) {
          taskId = String(args.taskId || `task-${ant.name}`).trim();
          const existingTask = store.getTask(col.id, taskId);
          const taskGroup = resolveTaskGroup({
            channel: ant.channel,
            role: ant.role,
            groupId: args.groupId || existingTask?.group_id || "",
            groupTitle: args.groupTitle || existingTask?.group_title || "",
            groupDesc: args.groupDesc || existingTask?.group_desc || ""
          });
          const nextTitle = args.taskTitle
            ? deriveTaskTitle(args.taskTitle, args.message, ant.name)
            : existingTask?.title || deriveTaskTitle("", args.message, ant.name);
          store.upsertTask({
            colonyId: col.id,
            taskId,
            title: nextTitle,
            assignee: ant.name,
            status: ant.engine === "native" ? "working" : "queued",
            groupId: taskGroup.groupId,
            groupTitle: taskGroup.groupTitle,
            groupDesc: taskGroup.groupDesc,
            replacesTaskId: args.replacesTaskId || "",
            recoveredFrom: args.recoveredFrom || ""
          });
          if (args.replacesAnt && !args.replacesTaskId && !args.recoveredFrom) {
            store.recoverTaskError(col.id, {
              failedAnt: String(args.replacesAnt).trim(),
              replacementAnt: ant.name,
              newTaskId: taskId,
              newTaskTitle: nextTitle,
              completed: false
            });
          }
        } else {
          const updatedTask = store.updateTaskForAssignee(col.id, ant.name, {
            status: ant.engine === "native" ? "working" : "queued"
          });
          taskId = updatedTask?.task_id || "";
          if (args.replacesTaskId || args.replacesAnt || args.recoveredFrom) {
            store.recoverTaskError(col.id, {
              oldTaskId: args.replacesTaskId || "",
              failedAnt: args.replacesAnt || "",
              recoveredFrom: args.recoveredFrom || "",
              replacementAnt: ant.name,
              newTaskId: taskId,
              newTaskTitle: updatedTask?.title || "",
              completed: false
            });
          }
        }

        post = store.postMessage({
          colonyId: col.id,
          channel: ant.channel || "main",
          sender: "coordinator",
          senderEngine: "native",
          senderModel: "Coordinator",
          recipient: ant.name,
          kind: "handoff",
          content: `@${ant.name} ${args.message}`,
          refs: args.contextRefs || []
        });

        const previousSandbox = ant.sandbox || "read-only";
        const previousRole = ant.role || "";
        const nextSandbox = antPatch.sandbox ?? previousSandbox;
        const isWarmResume = Boolean(!effortChanged && (ant.session_id || Number(ant.turns || 0) > 0));
        promptCachePreserved = hasActiveSession;
        const effectiveTaskTitle = args.taskTitle
          ? deriveTaskTitle(args.taskTitle, args.message, ant.name)
          : (taskId ? store.getTask(col.id, taskId)?.title : "") || "";

        if (ant.engine === "native") {
          store.updateAntState(col.id, ant.name, { ...antPatch, state: "working", lastError: "" });
          const roleUpdate =
            args.roleIdentity === false
              ? ""
              : buildRoleIdentityConstraint({
                  role: ant.role,
                  expertTitle: effectiveExpertTitle,
                  name: ant.name,
                  sandbox: nextSandbox,
                  channel: ant.channel,
                  taskTitle: effectiveTaskTitle,
                  isWarmResume,
                  previousSandbox,
                  previousRole
                });
          return {
            ok: true,
            colonyId: col.id,
            colonyStatus: store.getColony(col.id)?.status || col.status,
            ant: formatAntForMcp(store.getAnt(col.id, ant.name)),
            expertTitle: effectiveExpertTitle,
            seq: post.seq,
            configUpdatedAt,
            ...(configDriftHint ? { configDriftHint } : {}),
            promptCachePreserved,
            sessionReset,
            ...(roleUpdate ? (isWarmResume ? { roleDelta: roleUpdate } : { roleConstraint: roleUpdate }) : {}),
            progress: store.getProgress(col.id),
            note: sessionReset
              ? "Logged handoff for native ant; effort changed so session was reset (cold start)."
              : "Logged handoff for native ant and switched state back to working."
          };
        }

        if (ant.engine === "codex" && hasActiveSession && Number(ant.codex_archived || 0) === 1) {
          await runCodexArchiveCmd(ant.session_id, "unarchive");
          antPatch.codexArchived = 0;
        }

        const curAntAfterUnarchive = store.getAnt(col.id, ant.name);
        if (!curAntAfterUnarchive || curAntAfterUnarchive.state === "killed") {
          throw new Error(`Ant '${ant.name}' was killed while preparing follow-up.`);
        }

        if (Object.keys(antPatch).length > 0) {
          store.updateAntState(col.id, ant.name, antPatch);
        }

        const refMsgs = store.getMessagesBySeqs(col.id, args.contextRefs || []);
        const alreadyInjectedSeqs = isWarmResume ? store.getAntInjectedSeqs(col.id, ant.name) : [];
        const isolatedPrompt = composeIsolatedPrompt(args.message, refMsgs, {
          role: ant.role,
          expertTitle: effectiveExpertTitle,
          name: ant.name,
          sandbox: nextSandbox,
          channel: ant.channel,
          taskTitle: effectiveTaskTitle,
          isWarmResume,
          previousSandbox,
          previousRole,
          roleIdentity: args.roleIdentity,
          alreadyInjectedSeqs
        });
        if (refMsgs.length > 0) {
          store.recordAntInjectedSeqs(col.id, ant.name, refMsgs.map((m) => m.seq));
        }
        runPromise = runner.runAntTurn({
          colonyId: col.id,
          name: ant.name,
          prompt: isolatedPrompt,
          timeoutSec: args.timeoutSec || 300,
          explicitTimeout: args.timeoutSec !== undefined && args.timeoutSec !== null,
          resume: hasActiveSession,
          recipient: "coordinator",
          kind: "reply",
          refs: args.contextRefs || [],
          taskId
        });
      } finally {
        _startingAnts.delete(sendStartKey);
      }

      if (args.wait === true) {
        const res = await runPromise;
        const bounded = boundMcpText(res.content || "", MCP_SYNC_CONTENT_MAX_CHARS, res.seq || 0);
        return {
          ok: res.ok,
          colonyId: col.id,
          colonyStatus: store.getColony(col.id)?.status || col.status,
          ant: formatAntForMcp(store.getAnt(col.id, ant.name)),
          expertTitle: effectiveExpertTitle,
          handoffSeq: post.seq,
          replySeq: res.seq,
          configUpdatedAt,
          ...(configDriftHint ? { configDriftHint } : {}),
          resumedSession: hasActiveSession,
          promptCachePreserved,
          sessionReset,
          durationMs: res.durationMs,
          totalTokens: res.totalTokens || 0,
          inputTokens: res.inputTokens || 0,
          cachedInputTokens: res.cachedInputTokens || 0,
          reasoningTokens: res.reasoningTokens || 0,
          progress: store.getProgress(col.id),
          content: bounded.text,
          ...(bounded.truncated ? { truncated: true, fullLength: bounded.fullLength } : {}),
          error: res.error || undefined
        };
      }

      runPromise.catch(() => {});
      return {
        ok: true,
        colonyId: col.id,
        colonyStatus: store.getColony(col.id)?.status || col.status,
        ant: formatAntForMcp(store.getAnt(col.id, ant.name)),
        expertTitle: effectiveExpertTitle,
        handoffSeq: post.seq,
        configUpdatedAt,
        ...(configDriftHint ? { configDriftHint } : {}),
        resumedSession: hasActiveSession,
        promptCachePreserved,
        sessionReset,
        progress: store.getProgress(col.id),
        status: "dispatched",
        slots: runner.getSlotStats(col.id)
      };
    }

    case "colony_post": {
      const col = requireColony(args.colonyId, args.conversationId);
      const existingAnt = store.getAnt(col.id, args.sender);
      const hasExplicitDuration =
        args.durationMs !== undefined && args.durationMs !== null && Number.isFinite(Number(args.durationMs));
      let effectiveDurationMs = hasExplicitDuration ? Math.max(0, Math.round(Number(args.durationMs))) : 0;
      if (
        !hasExplicitDuration &&
        existingAnt &&
        existingAnt.engine === "native" &&
        existingAnt.state === "working" &&
        (args.markAntState === "done" || args.markAntState === "error") &&
        Number(existingAnt.updated_at) > 0
      ) {
        effectiveDurationMs = Math.max(0, Date.now() - Number(existingAnt.updated_at));
      }
      const effectiveTotalTokens =
        args.totalTokens !== undefined && args.totalTokens !== null && Number.isFinite(Number(args.totalTokens))
          ? Math.max(0, Math.round(Number(args.totalTokens)))
          : 0;
      const cleanSessionId = typeof args.sessionId === "string" ? args.sessionId.trim() : "";
      const cleanNativeConvId = typeof args.nativeConvId === "string" ? args.nativeConvId.trim() : "";

      const msg = store.postMessage({
        colonyId: col.id,
        channel: args.channel || existingAnt?.channel || "main",
        sender: args.sender,
        senderEngine: existingAnt?.engine || "native",
        senderModel: args.senderModel || existingAnt?.model || "",
        recipient: args.recipient || "all",
        kind: args.kind || "post",
        content: args.content,
        refs: args.refs || [],
        durationMs: effectiveDurationMs,
        totalTokens: effectiveTotalTokens
      });
      const cleanExpertTitleArg =
        args.expertTitle !== undefined && String(args.expertTitle || "").trim()
          ? sanitizeExpertTitle(args.expertTitle)
          : "";
      if (
        existingAnt &&
        (args.markAntState || hasExplicitDuration || effectiveDurationMs > 0 || effectiveTotalTokens > 0 || cleanSessionId || cleanNativeConvId || cleanExpertTitleArg)
      ) {
        const antPatch = {};
        if (args.markAntState) {
          antPatch.state = args.markAntState;
          antPatch.incrementTurn = args.markAntState === "waiting" || args.markAntState === "done";
        }
        if (cleanExpertTitleArg) {
          antPatch.expertTitle = cleanExpertTitleArg;
        }
        if (hasExplicitDuration || effectiveDurationMs > 0) {
          antPatch.lastDurationMs = effectiveDurationMs;
        }
        if (effectiveTotalTokens > 0) {
          antPatch.addTokens = effectiveTotalTokens;
        }
        if (cleanSessionId) {
          antPatch.sessionId = cleanSessionId;
        }
        if (cleanNativeConvId) {
          antPatch.nativeConvId = cleanNativeConvId;
        }
        store.updateAntState(col.id, args.sender, antPatch);
        const explicitTaskId = typeof args.taskId === "string" ? args.taskId.trim() : "";
        if (args.markAntState === "done") {
          const doneTask = store.updateTaskForAssignee(col.id, args.sender, {
            status: "done",
            resultSeq: msg.seq,
            taskId: explicitTaskId
          });
          if (args.replacesTaskId || args.replacesAnt || args.recoveredFrom) {
            store.recoverTaskError(col.id, {
              oldTaskId: args.replacesTaskId || "",
              failedAnt: args.replacesAnt || "",
              recoveredFrom: args.recoveredFrom || "",
              replacementAnt: args.sender,
              newTaskId: doneTask?.task_id || explicitTaskId,
              newTaskTitle: doneTask?.title || "",
              completed: true
            });
          }
          runner.notifyAntFinished(col.id, args.sender, true, { seq: msg.seq, fromColonyPost: true });
        } else if (args.markAntState === "working") {
          store.updateTaskForAssignee(col.id, args.sender, { status: "working", taskId: explicitTaskId });
        } else if (args.markAntState === "error") {
          const errTask = store.updateTaskForAssignee(col.id, args.sender, { status: "error", taskId: explicitTaskId });
          const rawErr = String(args.content || "").replace(/\s+/g, " ").trim();
          const isTimeout = /timed?\s*out|timeout|超时/i.test(rawErr);
          const secMatch = rawErr.match(/after\s+(\d+)\s*s\b/i) || rawErr.match(/(\d+)\s*s\b/i) || rawErr.match(/(\d+)\s*秒/);
          const taskLabel = errTask?.title ? ` on "${errTask.title}"` : "";
          const shortErr = rawErr.slice(0, 140);
          store.recordIncident({
            colonyId: col.id,
            severity: "error",
            kind: isTimeout ? "timeout" : "worker_error",
            failedAnt: args.sender,
            taskId: errTask?.task_id || explicitTaskId,
            message: isTimeout
              ? `[timeout] @${args.sender} timed out${secMatch ? ` after ${secMatch[1]}s` : ""}${taskLabel}; awaiting replacement.`
              : `[worker_error] @${args.sender} failed${taskLabel}${shortErr ? ` (${shortErr})` : ""}; awaiting replacement.`,
            resolved: false
          });
          runner.notifyAntFinished(col.id, args.sender, false, { seq: msg.seq, error: rawErr, fromColonyPost: true });
        }
      } else if (args.replacesTaskId || args.replacesAnt || args.recoveredFrom) {
        store.recoverTaskError(col.id, {
          oldTaskId: args.replacesTaskId || "",
          failedAnt: args.replacesAnt || "",
          recoveredFrom: args.recoveredFrom || "",
          replacementAnt: args.sender !== "coordinator" ? args.sender : "",
          completed: args.kind === "done" || args.markAntState === "done"
        });
      }
      if (args.kind === "done" && args.sender === "coordinator") {
        store.updateColonyStatus(col.id, "done");
        scheduleCodexArchiveInBackground(col.id, store.listAnts(col.id));
      }
      return {
        ok: true,
        colonyId: col.id,
        seq: msg.seq,
        durationMs: effectiveDurationMs,
        totalTokens: effectiveTotalTokens,
        progress: store.getProgress(col.id)
      };
    }

    case "colony_board": {
      const col = requireColony(args.colonyId, args.conversationId);
      const searchQuery = typeof args.query === "string" ? args.query.trim() : "";
      if (searchQuery) {
        const matches = store.searchMessages(col.id, searchQuery, {
          channel: args.channel || "",
          limit: args.limit || 10
        });
        return {
          ok: true,
          colonyId: col.id,
          head: store.getLatestSeq(col.id),
          query: searchQuery,
          mode: "search",
          messages: matches.map((r) => ({
            seq: r.seq,
            channel: r.channel,
            sender: r.sender,
            engine: r.sender_engine,
            model: r.sender_model,
            recipient: r.recipient,
            kind: r.kind,
            snippet: r.snippet,
            summary: r.summary,
            durationMs: r.duration_ms,
            totalTokens: Number(r.total_tokens || 0)
          }))
        };
      }
      const explicitSeqs = Array.isArray(args.seqs) && args.seqs.length > 0;
      const compact = Boolean(args.compact);
      const rows = explicitSeqs
        ? store.getMessagesBySeqs(col.id, args.seqs)
        : store.readBoard(col.id, {
            since: args.since || 0,
            channel: args.channel || "",
            limit: args.limit || 30,
            includeContent: !compact
          });
      return {
        ok: true,
        colonyId: col.id,
        head: store.getLatestSeq(col.id),
        messages: rows.map((r) => {
          const base = {
            seq: r.seq,
            channel: r.channel,
            sender: r.sender,
            engine: r.sender_engine,
            model: r.sender_model,
            recipient: r.recipient,
            kind: r.kind,
            refs: JSON.parse(r.refs_json || "[]"),
            durationMs: r.duration_ms,
            totalTokens: Number(r.total_tokens || 0),
            summary: r.summary
          };
          if (compact) return base;
          if (explicitSeqs) {
            return { ...base, content: r.content };
          }
          const bounded = boundMcpText(r.content, MCP_BOARD_FEED_MAX_CHARS, r.seq);
          return {
            ...base,
            content: bounded.text,
            ...(bounded.truncated ? { truncated: true, fullLength: bounded.fullLength } : {})
          };
        })
      };
    }

    case "colony_status": {
      const col = requireColony(args.colonyId, args.conversationId);
      const roleState = store.getColonyRoleConfig(col.id);
      const { quotas, quotaRoutingAdvice } = await getQuotasWithAdvice(store, {
        colonyId: col.id,
        blocking: Boolean(args.refresh),
        force: Boolean(args.refresh),
        timeoutMs: 4000,
        roleConfig: roleState.config
      });
      const liveActivity = runner.getLiveActivities(col.id);
      const liveByAnt = new Map(liveActivity.map((item) => [item.name, item]));
      const rawAnts = store.listAnts(col.id);
      const rawTasks = store.listTasks(col.id);
      const reuseCandidates = buildReuseCandidatesList(rawAnts);
      const compact = Boolean(args.compact);

      if (compact) {
        const activeTaskByAssignee = collectActiveTaskIdsByAssignee(rawTasks);
        const openIncidents =
          typeof store.listOpenIncidents === "function"
            ? store.listOpenIncidents(col.id, 15)
            : store.listIncidents(col.id, 50).filter((inc) => !Number(inc.resolved || 0));
        return {
          ok: true,
          compact: true,
          serverVersion: SERVER_INFO.version,
          colony: {
            id: col.id,
            title: col.title,
            status: col.status,
            conversation_id: col.conversation_id,
            max_codex_concurrency: col.max_codex_concurrency,
            cwd: col.cwd
          },
          configConfirmed: roleState.confirmed,
          configUpdatedAt: Number(roleState.config?.updatedAt || 0),
          mode: roleState.config?.mode || "economy",
          head: store.getLatestSeq(col.id),
          slots: runner.getSlotStats(col.id),
          codexBackpressure: runner.isCodexBackpressureActive(),
          liveActivity,
          progress: store.getProgress(col.id),
          reuseCandidates: reuseCandidates.map((c) => ({
            name: c.name,
            role: c.role,
            expertTitle: c.expertTitle,
            engine: c.engine,
            model: c.model,
            state: c.state,
            hasSession: c.hasSession,
            ...(c.nativeConvId ? { nativeConvId: c.nativeConvId } : {})
          })),
          tasks: rawTasks.map((t) => ({
            task_id: t.task_id,
            title: t.title,
            assignee: t.assignee,
            status: t.status,
            ...(t.result_seq ? { result_seq: t.result_seq } : {}),
            ...(t.group_id ? { group_id: t.group_id } : {})
          })),
          ants: rawAnts.map((a) => {
            const live = liveByAnt.get(a.name) || null;
            const resolvedExpert = resolveExpertTitle(a.role, a.expert_title || "");
            const liveAt = live?.lastEventAt
              ? Math.max(Number(a.last_activity_at || 0), Number(live.lastEventAt))
              : Number(a.last_activity_at || 0);
            const liveSummary = live?.lastActivitySummary || a.last_activity_summary || "";
            return {
              name: a.name,
              role: a.role,
              expertTitle: resolvedExpert,
              engine: a.engine,
              model: a.model,
              ...(a.effort ? { effort: a.effort } : {}),
              sandbox: a.sandbox || "read-only",
              state: a.state,
              turns: a.turns,
              hasSession: Boolean(a.session_id),
              activeTaskId: activeTaskByAssignee.get(a.name) || null,
              ...(a.native_conv_id ? { nativeConvId: a.native_conv_id } : {}),
              totalTokens: Number(a.total_tokens || 0),
              cachedInputTokens: Number(a.cached_input_tokens || 0),
              ...(liveAt ? { lastActivityAt: liveAt } : {}),
              ...(liveSummary ? { lastActivitySummary: liveSummary } : {}),
              ...(live
                ? {
                    elapsedSec: live.elapsedSec,
                    idleSec: live.idleSec,
                    idleTimeoutSec: live.idleTimeoutSec,
                    killRecommendation: live.killRecommendation
                  }
                : {}),
              ...(a.last_error ? { lastError: String(a.last_error).slice(0, 160) } : {})
            };
          }),
          incidents: openIncidents.map((inc) => ({
            id: inc.id,
            severity: inc.severity,
            kind: inc.kind,
            failed_ant: inc.failed_ant,
            task_id: inc.task_id,
            message: inc.message
          })),
          ...(args.includeCheckpoint ? { checkpoint: store.buildColonyCheckpoint(col.id, { cwd: col.cwd }) } : {}),
          quotas: {
            geminiPct: quotas?.antigravity?.gemini?.effectiveRemainingPct ?? null,
            claudePct: quotas?.antigravity?.claude?.effectiveRemainingPct ?? null,
            codexPct: quotas?.codex?.effectiveRemainingPct ?? null,
            dshStatus: quotas?.dsh?.status || "unknown"
          },
          quotaRoutingAdvice: {
            preferredPool: quotaRoutingAdvice?.preferredPool || "gemini",
            preferredArchitect: quotaRoutingAdvice?.preferredArchitect?.model || "gemini-4-carbon-high",
            recommendedCodexConcurrency: quotaRoutingAdvice?.recommendedCodexConcurrency ?? DEFAULT_MAX_CODEX_CONCURRENCY,
            primarySplitPct: quotaRoutingAdvice?.primarySplitPct || null,
            summary: quotaRoutingAdvice?.summary || ""
          }
        };
      }

      return {
        ok: true,
        serverVersion: SERVER_INFO.version,
        colony: formatColonyForMcp(col),
        configConfirmed: roleState.confirmed,
        configUpdatedAt: Number(roleState.config?.updatedAt || 0),
        roleConfig: roleState.config,
        head: store.getLatestSeq(col.id),
        slots: runner.getSlotStats(col.id),
        codexBackpressure: runner.isCodexBackpressureActive(),
        liveActivity,
        progress: store.getProgress(col.id),
        reuseCandidates,
        tasks: rawTasks,
        ants: rawAnts.map((a) => formatAntForMcp(a, liveByAnt.get(a.name) || null)),
        incidents: store.listIncidents(col.id, 50),
        ...(args.includeCheckpoint ? { checkpoint: store.buildColonyCheckpoint(col.id, { cwd: col.cwd }) } : {}),
        quotas: compactQuotasForMcp(quotas),
        quotaRoutingAdvice: compactAdviceForMcp(quotaRoutingAdvice)
      };
    }

    case "colony_wait": {
      const col = requireColony(args.colonyId, args.conversationId);
      const waitRes = await runner.waitForCompletion(col.id, {
        targetAnt: args.targetAnt || "",
        timeoutSec: args.timeoutSec || 120
      });
      const compact = Boolean(args.compact);
      const pageLimit = 20;
      const sinceSeq = Math.max(0, Math.trunc(Number(args.since) || 0));
      const rawMessages = store.readBoard(col.id, {
        since: sinceSeq,
        limit: pageLimit + 1,
        includeContent: !compact
      });
      const hasMoreMessages = rawMessages.length > pageLimit;
      const newMessages = hasMoreMessages ? rawMessages.slice(0, pageLimit) : rawMessages;
      const nextSince = newMessages.length > 0 ? newMessages[newMessages.length - 1].seq : sinceSeq;
      const head = store.getLatestSeq(col.id);
      const slots = runner.getSlotStats(col.id);
      const liveActivity = runner.getLiveActivities(col.id);
      const liveByAnt = new Map(liveActivity.map((item) => [item.name, item]));
      const rawTasks = store.listTasks(col.id);
      const activeTaskByAssignee = collectActiveTaskIdsByAssignee(rawTasks);
      const rawAnts = store.listAnts(col.id);
      const openIncidents =
        typeof store.listOpenIncidents === "function"
          ? store.listOpenIncidents(col.id, 20)
          : store.listIncidents(col.id, 50).filter((inc) => !Number(inc.resolved || 0));
      const pendingNativeAnts = rawAnts
        .filter((a) => a.engine === "native" && (a.state === "working" || a.state === "queued"))
        .map((a) => ({
          name: a.name,
          role: a.role,
          model: a.model,
          state: a.state,
          activeTaskId: activeTaskByAssignee.get(a.name) || null,
          ...(a.native_conv_id ? { nativeConvId: a.native_conv_id } : {})
        }));

      let waitAdvice = "";
      if (waitRes.timedOut) {
        const staleList = liveActivity.filter((x) => x.killRecommendation === "STALE");
        const slowList = liveActivity.filter((x) => x.killRecommendation === "WARN_SLOW");
        if (staleList.length > 0) {
          waitAdvice = `检测到超时静默工蚁 ${staleList.map((x) => `@${x.name}(idle ${x.idleSec}s/${x.idleTimeoutSec}s)`).join(", ")} [STALE]，可调用 colony_kill(replacedBy/resolveErrors:true) 终止并安排替补工蚁接管。`;
        } else if (slowList.length > 0) {
          waitAdvice = `工蚁 ${slowList.map((x) => `@${x.name}(idle ${x.idleSec}s/${x.idleTimeoutSec}s)`).join(", ")} 正在深度长考 [WARN_SLOW，未达空闲超时阈值]，切勿盲杀，请继续调用 colony_wait(since:${nextSince}) 等待。`;
        } else if (liveActivity.length > 0) {
          waitAdvice = `工蚁 ${liveActivity.map((x) => `@${x.name}`).join(", ")} 仍在活跃输出 [DO_NOT_KILL]，请继续调用 colony_wait(since:${nextSince}) 等待下一时间片。`;
        } else {
          waitAdvice = `后台 CLI 队列仍有任务运行或排队 (active=${slots.activeCodex}, queued=${slots.queuedCodex})，请继续调用 colony_wait(since:${nextSince}) 等待。`;
        }
      } else if (waitRes.alreadyIdle && pendingNativeAnts.length > 0) {
        waitAdvice = `后台 CLI 工蚁已全部空闲；仍有原生工蚁 ${pendingNativeAnts.map((a) => `@${a.name}`).join(", ")} 处于运行态，请回收原生子代理结果后调用 colony_post(markAntState:"done")。`;
      }

      return {
        ok: true,
        colonyId: col.id,
        wait: waitRes,
        ...(waitAdvice ? { waitAdvice } : {}),
        head,
        hasMoreMessages,
        nextSince,
        slots,
        codexBackpressure: runner.isCodexBackpressureActive(),
        liveActivity,
        progress: store.getProgress(col.id),
        openIncidents,
        ...(waitRes.alreadyIdle || pendingNativeAnts.length > 0 ? { pendingNativeAnts } : {}),
        ants: rawAnts.map((a) => {
          const resolvedExpert = resolveExpertTitle(a.role, a.expert_title || "");
          const live = liveByAnt.get(a.name) || null;
          const liveAt = live?.lastEventAt
            ? Math.max(Number(a.last_activity_at || 0), Number(live.lastEventAt))
            : Number(a.last_activity_at || 0);
          const liveSummary = live?.lastActivitySummary || a.last_activity_summary || "";
          return {
            name: a.name,
            role: a.role,
            expertTitle: resolvedExpert,
            expert_title: resolvedExpert,
            engine: a.engine,
            model: a.model,
            effort: a.effort,
            sandbox: a.sandbox || "read-only",
            state: a.state,
            hasSession: Boolean(a.session_id),
            activeTaskId: activeTaskByAssignee.get(a.name) || null,
            turns: a.turns,
            totalTokens: Number(a.total_tokens || 0),
            inputTokens: Number(a.input_tokens || 0),
            cachedInputTokens: Number(a.cached_input_tokens || 0),
            reasoningTokens: Number(a.reasoning_tokens || 0),
            lastDurationMs: a.last_duration_ms,
            ...(liveAt ? { lastActivityAt: liveAt } : {}),
            ...(liveSummary ? { lastActivitySummary: liveSummary } : {}),
            ...(live
              ? {
                  elapsedSec: live.elapsedSec,
                  idleSec: live.idleSec,
                  idleTimeoutSec: live.idleTimeoutSec,
                  killRecommendation: live.killRecommendation
                }
              : {}),
            ...(a.last_error ? { lastError: a.last_error } : {})
          };
        }),
        newMessages: newMessages.map((r) => {
          const base = {
            seq: r.seq,
            channel: r.channel,
            sender: r.sender,
            recipient: r.recipient,
            model: r.sender_model,
            kind: r.kind,
            durationMs: r.duration_ms,
            totalTokens: Number(r.total_tokens || 0),
            inputTokens: Number(r.input_tokens || 0),
            cachedInputTokens: Number(r.cached_input_tokens || 0),
            reasoningTokens: Number(r.reasoning_tokens || 0),
            summary: r.summary
          };
          if (compact) return base;
          const bounded = boundMcpText(r.content, MCP_WAIT_MSG_MAX_CHARS, r.seq);
          return {
            ...base,
            content: bounded.text,
            ...(bounded.truncated ? { truncated: true, fullLength: bounded.fullLength } : {})
          };
        })
      };
    }

    case "colony_switch_model": {
      const col = requireColony(args.colonyId, args.conversationId);
      const ant = store.getAnt(col.id, args.name);
      if (!ant) throw new Error(`Ant '${args.name}' not found.`);
      if (ant.state === "killed") {
        throw new Error(`Ant '${args.name}' has been killed.`);
      }
      if (ant.state === "working" || ant.state === "queued") {
        throw new Error(`Ant '${args.name}' is currently ${ant.state}; wait for it to finish before switching model.`);
      }
      if (ant.engine === "dsh" && args.model !== "deepseek-flash") {
        throw new Error("DSH ant is strictly locked to 'deepseek-flash'.");
      }
      const nextEffort =
        args.effort !== undefined
          ? ant.engine === "codex"
            ? assertValidEffort(args.effort)
            : String(args.effort || "")
          : ant.effort;
      const modelChanged = String(args.model || "") !== String(ant.model || "");
      const effortChanged = args.effort !== undefined && String(nextEffort || "") !== String(ant.effort || "");
      const sessionReset = Boolean(modelChanged || effortChanged);
      const promptCachePreserved = Boolean(ant.session_id && !sessionReset);
      const updated = store.updateAntState(col.id, args.name, {
        model: args.model,
        effort: nextEffort,
        ...(sessionReset
          ? {
              sessionId: "",
              injectedSeqs: [],
              ...(ant.engine === "codex" ? { codexArchived: 0 } : {})
            }
          : {})
      });
      const msg = store.postMessage({
        colonyId: col.id,
        channel: ant.channel || "main",
        sender: "coordinator",
        senderEngine: "native",
        senderModel: "Coordinator",
        recipient: ant.name,
        kind: "decision",
        content: `[model_switch] @${ant.name}: ${ant.model}${ant.effort ? `(${ant.effort})` : ""} → ${updated.model}${updated.effort ? `(${updated.effort})` : ""}${sessionReset ? " | sessionReset=true (cold restart)" : ""}${args.reason ? ` | 原因：${args.reason}` : ""}`
      });
      return {
        ok: true,
        ant: formatAntForMcp(updated),
        seq: msg.seq,
        sessionReset,
        promptCachePreserved
      };
    }

    case "colony_kill": {
      const col = requireColony(args.colonyId, args.conversationId);
      const ant = store.getAnt(col.id, args.name);
      if (!ant) throw new Error(`Ant '${args.name}' not found.`);
      const replacedBy = typeof args.replacedBy === "string" ? args.replacedBy.trim() : "";
      const shouldResolve = args.resolveErrors === true || Boolean(replacedBy);
      const updated = store.updateAntState(col.id, args.name, {
        state: "killed",
        ownerPid: 0,
        workerPid: 0,
        ...(shouldResolve ? { lastError: "" } : {})
      });
      _startingAnts.delete(`${col.id}:${ant.name}`);
      const terminated = runner.cancelAnt(col.id, args.name);
      scheduleCodexArchiveInBackground(col.id, [ant]);
      if (shouldResolve) {
        store.recoverTaskError(col.id, {
          failedAnt: ant.name,
          replacementAnt: replacedBy,
          completed: false,
          includeBlocked: true
        });
      } else {
        store.updateTaskForAssignee(col.id, args.name, { status: "blocked", onlyActive: true });
      }
      const msg = store.postMessage({
        colonyId: col.id,
        channel: ant.channel || "main",
        sender: "coordinator",
        senderEngine: "native",
        senderModel: "Coordinator",
        recipient: "all",
        kind: "decision",
        content: `[killed] 已终止工蚁 @${ant.name}${terminated ? "（已中止运行中进程或摘除排队）" : ""}${replacedBy ? `（由 @${replacedBy} 接替）` : ""}`
      });
      return {
        ok: true,
        ant: store.getAnt(col.id, args.name) || updated,
        terminatedProcess: terminated,
        progress: store.getProgress(col.id),
        ...(shouldResolve ? { incidents: store.listIncidents(col.id, 20) } : {}),
        seq: msg.seq
      };
    }

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

// --- Zero-stderr JSON-RPC 2.0 stdio transport ---
function sendJson(obj) {
  try {
    process.stdout.write(JSON.stringify(obj) + "\n");
  } catch {}
}

async function handleRequest(req) {
  const { id, method, params } = req || {};
  if (!method) return;
  try {
    if (method === "initialize") {
      sendJson({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: params?.protocolVersion || "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO
        }
      });
      return;
    }
    if (method === "notifications/initialized" || method === "notifications/cancelled") {
      return;
    }
    if (method === "ping") {
      sendJson({ jsonrpc: "2.0", id, result: {} });
      return;
    }
    if (method === "tools/list") {
      sendJson({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
      return;
    }
    if (method === "tools/call") {
      const toolName = params?.name;
      const toolArgs = params?.arguments || {};
      const data = await handleToolCall(toolName, toolArgs);
      sendJson({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(data) }],
          isError: data?.ok === false
        }
      });
      return;
    }
    if (id !== undefined) {
      sendJson({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${method}` }
      });
    }
  } catch (err) {
    if (id !== undefined) {
      sendJson({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify({ ok: false, error: err?.message || String(err) }) }],
          isError: true
        }
      });
    }
  }
}

let _shuttingDown = false;
function shutdownCleanly(exitCode = 0) {
  if (_shuttingDown) return;
  _shuttingDown = true;
  try {
    runner.shutdownAll();
  } catch {}
  try {
    store.close();
  } catch {}
  process.exit(exitCode);
}

function main() {
  process.stdout.on("error", (err) => {
    if (err && (err.code === "EPIPE" || err.code === "ERR_STREAM_DESTROYED")) return;
  });
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const msg = JSON.parse(trimmed);
      void handleRequest(msg);
    } catch {
      // ignore malformed input lines
    }
  });
  rl.on("close", () => shutdownCleanly(0));
  for (const sig of ["SIGINT", "SIGTERM"]) {
    process.on(sig, () => shutdownCleanly(0));
  }
  process.on("exit", () => {
    if (!_shuttingDown) {
      try {
        runner.shutdownAll();
      } catch {}
      try {
        store.close();
      } catch {}
    }
  });
}

main();
