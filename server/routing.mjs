// Ant Colony v1.3 Model Catalog, Role Routing Matrix & Quota-Aware Scheduling
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_MAX_CODEX_CONCURRENCY = 3;
export const HARD_MAX_CODEX_CONCURRENCY = 4;

export const ROLE_CONFIG_MODES = Object.freeze(["performance", "economy"]);
export const DEFAULT_ROLE_CONFIG_MODE = "economy";

export const CONFIG_STAGES = Object.freeze([
  {
    id: "prompt-refiner",
    label: "提示词润色",
    desc: "改写原始需求、提炼文档结构（只读）",
    defaultEngine: "dsh"
  },
  {
    id: "architect",
    label: "架构与方案规划",
    desc: "拆解模块边界、制定并行执行方案（只读）",
    defaultEngine: "native"
  },
  {
    id: "coder-native",
    label: "主力编码 (原生)",
    desc: "Antigravity 原生子代理 / 蜂群主力开发",
    defaultEngine: "native"
  },
  {
    id: "coder-codex",
    label: "主力编码 (Codex)",
    desc: "Codex CLI 高并发主力开发与实现",
    defaultEngine: "codex"
  },
  {
    id: "light-task",
    label: "轻量杂活",
    desc: "单测补全、工具脚本、文档与简单清理",
    defaultEngine: "codex"
  },
  {
    id: "verifier-native",
    label: "攻坚 / 终审 (原生)",
    desc: "疑难排查、复杂重构与独立只读代码终审",
    defaultEngine: "native"
  },
  {
    id: "verifier-codex",
    label: "交叉终审 (Codex)",
    desc: "跨引擎独立交叉审查 diff 与测试验收",
    defaultEngine: "codex"
  },
  {
    id: "vision-ui",
    label: "视觉 UI 排查",
    desc: "截图核对、页面布局与视觉样式排错",
    defaultEngine: "codex"
  },
  {
    id: "image-gen",
    label: "生图 / 改图需求",
    desc: "生成配图、海报或局部图像编辑（原生专属）",
    defaultEngine: "native"
  }
]);

export const NATIVE_MODEL_CATALOG = Object.freeze([
  {
    engine: "native",
    model: "gemini-4-carbon-high",
    effort: "high",
    label: "Gemini 4 Carbon (high)",
    note: "最强长程架构/审计（较慢/高耗）",
    pool: "gemini"
  },
  {
    engine: "native",
    model: "gemini-4-neon-high",
    effort: "high",
    label: "Gemini 4 Neon (high)",
    note: "生产级主力编码/架构均衡首选",
    pool: "gemini"
  },
  {
    engine: "native",
    model: "gemini-4-hydrogen-high",
    effort: "high",
    label: "Gemini 4 Hydrogen (high)",
    note: "高性价比/快速编码与终审",
    pool: "gemini"
  },
  {
    engine: "native",
    model: "gemini-4-argon-high",
    effort: "high",
    label: "Gemini 4 Argon (high)",
    note: "快速事实检索与精准短推理",
    pool: "gemini"
  },
  {
    engine: "native",
    model: "gemini-3.8-flash",
    effort: "",
    label: "Gemini 3.8 Flash",
    note: "极速轻量文本与格式整理",
    pool: "gemini"
  },
  {
    engine: "native",
    model: "claude-opus-5.5",
    effort: "high",
    label: "Claude Opus 5.5 (high)",
    note: "旗舰级大型迁移/深度终审（高耗）",
    pool: "claude"
  },
  {
    engine: "native",
    model: "claude-sonnet-5.5",
    effort: "high",
    label: "Claude Sonnet 5.5 (high)",
    note: "Agentic 编码与 UI 结构感强",
    pool: "claude"
  },
  {
    engine: "native",
    model: "image-generator",
    effort: "",
    label: "原生 image-generator",
    note: "唯一原生生图/改图通道",
    pool: "gemini"
  }
]);

export const CODEX_FALLBACK_CATALOG = Object.freeze([
  { slug: "gpt-6.2-sol", displayName: "GPT-6.2-Sol", contextWindow: 500000, defaultEffort: "high", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"] },
  { slug: "gpt-6.1-sol", displayName: "GPT-6.1-Sol", contextWindow: 500000, defaultEffort: "high", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"] },
  { slug: "gpt-6.1-terra", displayName: "GPT-6.1-Terra", contextWindow: 500000, defaultEffort: "high", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"] },
  { slug: "gpt-6.2-astra", displayName: "GPT-6.2-Astra", contextWindow: 272000, defaultEffort: "high", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"] },
  { slug: "gpt-6-astra", displayName: "GPT-6-Astra", contextWindow: 272000, defaultEffort: "high", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"] },
  { slug: "gpt-6-sol", displayName: "GPT-6-Sol", contextWindow: 272000, defaultEffort: "high", efforts: ["low", "medium", "high", "xhigh", "max"] },
  { slug: "gpt-6-luna", displayName: "GPT-6-Luna", contextWindow: 272000, defaultEffort: "high", efforts: ["low", "medium", "high", "xhigh", "max"] }
]);

const CODEX_MODEL_NOTES = Object.freeze({
  "gpt-6.2-sol": "Codex 主力编码/高性价比首选",
  "gpt-6.1-sol": "稳健编码/交叉终审推荐",
  "gpt-6.1-terra": "视觉 UI 排查与文字专精",
  "gpt-6.2-astra": "Codex 顶配旗舰（极贵慎选）",
  "gpt-6-astra": "6 代旗舰（高耗）",
  "gpt-6-sol": "272K 标准编码",
  "gpt-6-luna": "Codex 轻量档位"
});

export const RECOMMENDED_PRESETS = Object.freeze({
  economy: Object.freeze({
    "prompt-refiner": Object.freeze({ engine: "dsh", model: "deepseek-flash", effort: "" }),
    architect: Object.freeze({ engine: "native", model: "gemini-4-neon-high", effort: "high" }),
    "coder-native": Object.freeze({ engine: "native", model: "gemini-4-neon-high", effort: "high" }),
    "coder-codex": Object.freeze({ engine: "codex", model: "gpt-6.2-sol", effort: "high" }),
    "light-task": Object.freeze({ engine: "codex", model: "gpt-6.2-sol", effort: "high" }),
    "verifier-native": Object.freeze({ engine: "native", model: "gemini-4-hydrogen-high", effort: "high" }),
    "verifier-codex": Object.freeze({ engine: "codex", model: "gpt-6.1-sol", effort: "high" }),
    "vision-ui": Object.freeze({ engine: "codex", model: "gpt-6.1-terra", effort: "high" }),
    "image-gen": Object.freeze({ engine: "native", model: "image-generator", effort: "" })
  }),
  performance: Object.freeze({
    "prompt-refiner": Object.freeze({ engine: "dsh", model: "deepseek-flash", effort: "" }),
    architect: Object.freeze({ engine: "native", model: "gemini-4-carbon-high", effort: "high" }),
    "coder-native": Object.freeze({ engine: "native", model: "gemini-4-neon-high", effort: "high" }),
    "coder-codex": Object.freeze({ engine: "codex", model: "gpt-6.2-sol", effort: "high" }),
    "light-task": Object.freeze({ engine: "native", model: "gemini-4-neon-high", effort: "high" }),
    "verifier-native": Object.freeze({ engine: "native", model: "gemini-4-hydrogen-high", effort: "high" }),
    "verifier-codex": Object.freeze({ engine: "codex", model: "gpt-6.2-sol", effort: "high" }),
    "vision-ui": Object.freeze({ engine: "codex", model: "gpt-6.1-terra", effort: "high" }),
    "image-gen": Object.freeze({ engine: "native", model: "image-generator", effort: "" })
  })
});

export const RECOMMENDED_CHOICES_BY_MODE = Object.freeze({
  economy: Object.freeze({
    "prompt-refiner": ["dsh:deepseek-flash"],
    architect: ["native:gemini-4-neon-high"],
    "coder-native": ["native:gemini-4-neon-high"],
    "coder-codex": ["codex:gpt-6.2-sol"],
    "light-task": ["codex:gpt-6.2-sol"],
    "verifier-native": ["native:gemini-4-hydrogen-high"],
    "verifier-codex": ["codex:gpt-6.1-sol"],
    "vision-ui": ["codex:gpt-6.1-terra"],
    "image-gen": ["native:image-generator"]
  }),
  performance: Object.freeze({
    "prompt-refiner": ["dsh:deepseek-flash"],
    architect: ["native:gemini-4-carbon-high", "native:claude-opus-5.5"],
    "coder-native": ["native:gemini-4-neon-high"],
    "coder-codex": ["codex:gpt-6.2-sol"],
    "light-task": ["native:gemini-4-neon-high", "codex:gpt-6.2-sol"],
    "verifier-native": ["native:gemini-4-hydrogen-high", "native:claude-opus-5.5"],
    "verifier-codex": ["codex:gpt-6.2-sol", "codex:gpt-6.1-sol"],
    "vision-ui": ["codex:gpt-6.1-terra"],
    "image-gen": ["native:image-generator"]
  })
});

export const ROLE_ROUTING_TABLE = Object.freeze({
  "prompt-refiner": {
    label: "提示词润色蚁 (Prompt Refiner)",
    shortTag: "提示词润色",
    engine: "dsh",
    model: "deepseek-flash",
    effort: "",
    sandbox: "read-only",
    note: "严格仅使用 DeepSeek Flash，将用户自然语言改写为结构化 Agent 任务书，不做任何代码修改。"
  },
  architect: {
    label: "方案规划蚁 (Architect / Planner)",
    shortTag: "架构规划",
    engine: "native",
    model: "gemini-4-carbon-high",
    effort: "high",
    sandbox: "read-only",
    codexAlternative: "gpt-6.2-sol",
    codexAlternativeEffort: "high",
    optionalEscalation: "gpt-6.2-astra",
    note: "按当前模式与配置表选择规划模型（性能推荐 Carbon，节省推荐 Neon；全员默认 high）。"
  },
  "coder-sol": {
    label: "主力执行蚁 (Codex Sol Coder)",
    shortTag: "核心编码",
    engine: "codex",
    model: "gpt-6.2-sol",
    effort: "high",
    sandbox: "workspace-write",
    note: "高频主力编码与模块实现（默认 high 档位），500k 上下文；并发写代码时建议启用 worktree 隔离。"
  },
  "coder-neon": {
    label: "主力执行蚁 (Gemini 4 Neon Native)",
    shortTag: "并行开发",
    engine: "native",
    model: "gemini-4-neon-high",
    effort: "high",
    sandbox: "workspace-write",
    note: "由 Antigravity 原生子代理或 /swarm 派生的 Gemini 4 Neon 执行蚁，与 Codex Sol 并行提效。"
  },
  "deep-solver": {
    label: "攻坚执行蚁 (Deep Solver)",
    shortTag: "难题攻坚",
    engine: "native",
    model: "gemini-4-hydrogen-high",
    effort: "high",
    sandbox: "workspace-write",
    codexAlternative: "gpt-6.1-sol",
    codexAlternativeEffort: "high",
    optionalEscalation: "gpt-6.2-astra",
    note: "疑难算法、并发缺陷、复杂重构攻坚，默认使用 Antigravity Gemini 4 Hydrogen (high) 或 Codex high。"
  },
  "vision-ui": {
    label: "视觉排查蚁 (Vision / UI)",
    shortTag: "视觉排查",
    engine: "codex",
    model: "gpt-6.1-terra",
    effort: "high",
    sandbox: "read-only",
    note: "截图核对、UI 布局与多模态排查（统一使用 high 档位）。"
  },
  verifier: {
    label: "验收审查蚁 (Verifier / Reviewer)",
    shortTag: "代码审查",
    engine: "native",
    model: "gemini-4-hydrogen-high",
    effort: "high",
    sandbox: "read-only",
    codexAlternative: "gpt-6.1-sol",
    codexAlternativeEffort: "high",
    optionalEscalation: "gpt-6.2-astra",
    note: "只读交叉审查 diff、边界条件、安全隐患与测试结果，默认 Gemini 4 Hydrogen (high) + Codex 6.1-Sol / 6.2-Sol (high)。"
  }
});

export const ROLE_SHORT_TAGS = Object.freeze({
  coordinator: "总控协调",
  "prompt-refiner": ROLE_ROUTING_TABLE["prompt-refiner"].shortTag,
  architect: ROLE_ROUTING_TABLE.architect.shortTag,
  "coder-sol": ROLE_ROUTING_TABLE["coder-sol"].shortTag,
  "coder-neon": ROLE_ROUTING_TABLE["coder-neon"].shortTag,
  "deep-solver": ROLE_ROUTING_TABLE["deep-solver"].shortTag,
  "vision-ui": ROLE_ROUTING_TABLE["vision-ui"].shortTag,
  verifier: ROLE_ROUTING_TABLE.verifier.shortTag
});

export function resolveCodexHome() {
  if (process.env.CODEX_HOME && process.env.CODEX_HOME.trim()) {
    return process.env.CODEX_HOME.trim();
  }
  const standardHome = path.join(os.homedir(), ".codex");
  if (fs.existsSync(standardHome)) {
    return standardHome;
  }
  if (process.platform === "win32") {
    const legacyFallback = "E:\\ChatGPTData\\OpenAI\\CodexHome";
    if (fs.existsSync(legacyFallback)) {
      return legacyFallback;
    }
  }
  return standardHome;
}

export function loadCodexModelCatalog() {
  const cacheFile = path.join(resolveCodexHome(), "models_cache.json");
  try {
    const raw = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
    const models = Array.isArray(raw?.models) ? raw.models : [];
    const mapped = models
      .filter((m) => m && m.slug && m.visibility !== "hide")
      .map((m) => ({
        slug: m.slug,
        displayName: m.display_name || m.slug,
        contextWindow: m.context_window || null,
        defaultEffort: "high",
        efforts: Array.isArray(m.supported_reasoning_levels)
          ? m.supported_reasoning_levels.map((r) => (typeof r === "string" ? r : r.effort)).filter(Boolean)
          : ["low", "medium", "high"]
      }));
    if (mapped.length > 0) return mapped;
  } catch {}
  return CODEX_FALLBACK_CATALOG.map((m) => ({ ...m }));
}

export function getConfigurableModelCatalog(codexCatalog = loadCodexModelCatalog()) {
  const seenCodex = new Set();
  const codexItems = [];
  for (const item of [...(Array.isArray(codexCatalog) ? codexCatalog : []), ...CODEX_FALLBACK_CATALOG]) {
    if (!item || !item.slug || seenCodex.has(item.slug)) continue;
    seenCodex.add(item.slug);
    codexItems.push({
      engine: "codex",
      model: item.slug,
      effort: "high",
      label: `${item.displayName || item.slug} (high)`,
      note: CODEX_MODEL_NOTES[item.slug] || `${Math.round((item.contextWindow || 272000) / 1000)}K Codex 模型`,
      pool: "codex",
      efforts: Array.isArray(item.efforts) ? item.efforts : ["low", "medium", "high"]
    });
  }
  const dshItems = [
    {
      engine: "dsh",
      model: "deepseek-flash",
      effort: "",
      label: "DeepSeek Flash",
      note: "提示词润色/长文档理解（仅限 prompt-refiner 只读）",
      pool: "dsh"
    }
  ];
  return [
    ...NATIVE_MODEL_CATALOG.map((m) => ({ ...m })),
    ...codexItems,
    ...dshItems
  ];
}

export function normalizeRoleConfigMode(mode) {
  return String(mode || "").trim().toLowerCase() === "performance" ? "performance" : "economy";
}

export function buildDefaultRoleConfig(mode = DEFAULT_ROLE_CONFIG_MODE) {
  const cleanMode = normalizeRoleConfigMode(mode);
  const preset = RECOMMENDED_PRESETS[cleanMode] || RECOMMENDED_PRESETS.economy;
  const roles = {};
  for (const stage of CONFIG_STAGES) {
    const p = preset[stage.id];
    roles[stage.id] = {
      engine: p.engine,
      model: p.model,
      effort: p.effort || ""
    };
  }
  return {
    mode: cleanMode,
    lowQuotaFallback: true,
    requireConfirmEachNewColony: true,
    configuredOnce: false,
    updatedAt: 0,
    roles
  };
}

function normalizeStageAssignment(stageId, rawEntry, fallbackEntry) {
  const fb = fallbackEntry || { engine: "native", model: "gemini-4-neon-high", effort: "high" };
  if (!rawEntry || typeof rawEntry !== "object") {
    return { ...fb };
  }
  let engine = String(rawEntry.engine || fb.engine || "native").trim().toLowerCase();
  if (engine !== "native" && engine !== "codex" && engine !== "dsh") {
    engine = fb.engine;
  }
  let model = String(rawEntry.model || fb.model || "").trim();
  if (!model) model = fb.model;
  // Guardrail: DSH engine in Ant Colony is strictly locked to prompt-refiner + deepseek-flash
  if (stageId !== "prompt-refiner" && engine === "dsh") {
    engine = fb.engine;
    model = fb.model;
  }
  if (engine === "dsh") {
    model = "deepseek-flash";
    return { engine: "dsh", model, effort: "" };
  }
  if (model === "image-generator" || model === "gemini-3.8-flash") {
    return { engine: "native", model, effort: "" };
  }
  let effort = String(rawEntry.effort !== undefined ? rawEntry.effort : fb.effort || "high").trim().toLowerCase();
  if (!effort) effort = "high";
  return { engine, model, effort };
}

export function normalizeRoleConfig(rawConfig = null) {
  const raw = rawConfig && typeof rawConfig === "object" ? rawConfig : {};
  const mode = normalizeRoleConfigMode(raw.mode);
  const base = buildDefaultRoleConfig(mode);
  const roles = {};
  const rawRoles = raw.roles && typeof raw.roles === "object" ? raw.roles : {};
  for (const stage of CONFIG_STAGES) {
    roles[stage.id] = normalizeStageAssignment(stage.id, rawRoles[stage.id], base.roles[stage.id]);
  }
  return {
    mode,
    lowQuotaFallback: raw.lowQuotaFallback !== false,
    requireConfirmEachNewColony: raw.requireConfirmEachNewColony !== false,
    configuredOnce: Boolean(raw.configuredOnce),
    updatedAt: Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : 0,
    roles
  };
}

export function inferModelPool(engine, model) {
  const e = String(engine || "").trim().toLowerCase();
  const m = String(model || "").trim().toLowerCase();
  if (e === "codex" || m.startsWith("gpt-")) return "codex";
  if (e === "dsh" || m.includes("deepseek")) return "dsh";
  if (m.includes("claude")) return "claude";
  return "gemini";
}

export const QUOTA_REPLACE_THRESHOLDS = Object.freeze({
  h5MinPct: 15,
  weeklyMinPct: 5
});

export function extractPoolWindowPcts(poolName, quotas = null) {
  if (!quotas || typeof quotas !== "object") {
    return { h5Pct: null, weeklyPct: null, effectivePct: null, available: false };
  }
  if (poolName === "gemini" || poolName === "claude") {
    const raw = quotas?.antigravity?.[poolName] || {};
    const h5Raw =
      raw.primaryRemainingPct !== undefined && raw.primaryRemainingPct !== null
        ? Number(raw.primaryRemainingPct)
        : raw.windowType !== "7d" && raw.remainingPct !== undefined && raw.remainingPct !== null
          ? Number(raw.remainingPct)
          : null;
    const wkRaw =
      raw.weeklyRemainingPct !== undefined && raw.weeklyRemainingPct !== null
        ? Number(raw.weeklyRemainingPct)
        : raw.windowType === "7d" && raw.remainingPct !== undefined && raw.remainingPct !== null
          ? Number(raw.remainingPct)
          : null;
    const h5Pct = Number.isFinite(h5Raw) ? h5Raw : null;
    const weeklyPct = Number.isFinite(wkRaw) ? wkRaw : null;
    const effRaw =
      raw.effectiveRemainingPct !== undefined && raw.effectiveRemainingPct !== null
        ? Number(raw.effectiveRemainingPct)
        : h5Pct !== null && weeklyPct !== null
          ? Math.min(h5Pct, weeklyPct)
          : h5Pct ?? weeklyPct;
    const effectivePct = Number.isFinite(effRaw) ? effRaw : null;
    return { h5Pct, weeklyPct, effectivePct, available: effectivePct !== null };
  }
  if (poolName === "codex") {
    const raw = quotas?.codex || {};
    const h5Raw = raw.primaryRemainingPct !== undefined && raw.primaryRemainingPct !== null ? Number(raw.primaryRemainingPct) : null;
    const wkRaw = raw.secondaryRemainingPct !== undefined && raw.secondaryRemainingPct !== null ? Number(raw.secondaryRemainingPct) : null;
    const h5Pct = Number.isFinite(h5Raw) ? h5Raw : null;
    const weeklyPct = Number.isFinite(wkRaw) ? wkRaw : null;
    const effRaw =
      raw.effectiveRemainingPct !== undefined && raw.effectiveRemainingPct !== null
        ? Number(raw.effectiveRemainingPct)
        : h5Pct !== null && weeklyPct !== null
          ? Math.min(h5Pct, weeklyPct)
          : h5Pct ?? weeklyPct;
    const effectivePct = Number.isFinite(effRaw) ? effRaw : null;
    const installed = raw.installed !== false && raw.status !== "not_installed";
    const broken = Boolean(raw.installed && raw.usable === false);
    return {
      h5Pct,
      weeklyPct,
      effectivePct,
      available: installed && !broken && effectivePct !== null,
      installed,
      broken
    };
  }
  return { h5Pct: null, weeklyPct: null, effectivePct: null, available: false };
}

export function evaluatePoolHealth(poolName, quotas = null) {
  const pcts = extractPoolWindowPcts(poolName, quotas);
  const reasons = [];
  if (pcts.weeklyPct !== null && pcts.weeklyPct < QUOTA_REPLACE_THRESHOLDS.weeklyMinPct) {
    reasons.push(`周额度 ${pcts.weeklyPct}% (<${QUOTA_REPLACE_THRESHOLDS.weeklyMinPct}%)`);
  }
  if (pcts.h5Pct !== null && pcts.h5Pct < QUOTA_REPLACE_THRESHOLDS.h5MinPct) {
    reasons.push(`5h额度 ${pcts.h5Pct}% (<${QUOTA_REPLACE_THRESHOLDS.h5MinPct}%)`);
  }
  return {
    pool: poolName,
    ...pcts,
    needsReplacement: reasons.length > 0,
    reason: reasons.join(" 且 ")
  };
}

function mapRoleToPoolFallback(stageOrRole = "", targetPool = "gemini", mode = "economy") {
  const key = String(stageOrRole || "").trim().toLowerCase();
  if (targetPool === "claude") {
    if (key === "architect" || key === "verifier-native" || key === "verifier" || key === "deep-solver") {
      return { engine: "native", model: "claude-opus-5.5", effort: "high" };
    }
    return { engine: "native", model: "claude-sonnet-5.5", effort: "high" };
  }
  if (targetPool === "codex") {
    if (key === "vision-ui") return { engine: "codex", model: "gpt-6.1-terra", effort: "high" };
    if (key === "verifier-codex" || key === "verifier") {
      return { engine: "codex", model: mode === "performance" ? "gpt-6.2-sol" : "gpt-6.1-sol", effort: "high" };
    }
    return { engine: "codex", model: "gpt-6.2-sol", effort: "high" };
  }
  // Gemini fallback
  if (key === "architect") {
    return { engine: "native", model: mode === "performance" ? "gemini-4-carbon-high" : "gemini-4-neon-high", effort: "high" };
  }
  if (key === "verifier-native" || key === "verifier" || key === "deep-solver") {
    return { engine: "native", model: "gemini-4-hydrogen-high", effort: "high" };
  }
  return { engine: "native", model: "gemini-4-neon-high", effort: "high" };
}

export function resolveModelWithQuotaFallback({
  stageId = "",
  role = "",
  engine = "native",
  model = "",
  effort = "high",
  mode = "economy",
  quotas = null,
  lowQuotaFallback = true
} = {}) {
  const cleanEngine = String(engine || "native").trim().toLowerCase();
  const cleanModel = String(model || "").trim();
  const cleanEffort = cleanEngine === "dsh" || cleanModel === "image-generator" || cleanModel === "gemini-3.8-flash" ? "" : String(effort || "high");
  const base = {
    engine: cleanEngine,
    model: cleanModel,
    effort: cleanEffort,
    replaced: false,
    replacedFrom: "",
    replaceReason: ""
  };
  if (!lowQuotaFallback || !quotas || stageId === "image-gen" || cleanModel === "image-generator") {
    return base;
  }
  if (cleanEngine === "dsh") {
    const dshStatus = quotas?.dsh?.status || "ok";
    const dshInstalled = quotas?.dsh?.installed !== false && dshStatus !== "not_installed";
    if (dshStatus === "quota_exceeded" || !dshInstalled) {
      return {
        engine: "native",
        model: "gemini-4-hydrogen-high",
        effort: "high",
        replaced: true,
        replacedFrom: `${cleanEngine}:${cleanModel}`,
        replaceReason: dshStatus === "quota_exceeded" ? "DSH 额度受限，自动切原生替代" : "未检测到 DSH CLI"
      };
    }
    return base;
  }

  const currentPool = inferModelPool(cleanEngine, cleanModel);
  const currentHealth = evaluatePoolHealth(currentPool, quotas);
  if (!currentHealth.needsReplacement) {
    return base;
  }

  const cdxRaw = quotas?.codex || {};
  const codexUsable = cdxRaw.installed !== false && cdxRaw.status !== "not_installed" && !(cdxRaw.installed && cdxRaw.usable === false);
  const candidatePools = ["gemini", "claude", ...(codexUsable ? ["codex"] : [])]
    .filter((p) => p !== currentPool)
    .map((p) => evaluatePoolHealth(p, quotas))
    .filter((h) => h.available && !h.needsReplacement)
    .sort((a, b) => (b.effectivePct ?? -1) - (a.effectivePct ?? -1));

  if (!candidatePools.length) {
    return base;
  }

  const target = candidatePools[0];
  const mapped = mapRoleToPoolFallback(stageId || role, target.pool, mode);
  return {
    engine: mapped.engine,
    model: mapped.model,
    effort: mapped.effort,
    replaced: true,
    replacedFrom: `${cleanEngine}:${cleanModel}`,
    replaceReason: `${currentPool.toUpperCase()} 池 ${currentHealth.reason}，已自动替换为 ${target.pool.toUpperCase()} (${target.effectivePct}%) 的 ${mapped.model}`
  };
}

export function resolveEffectiveRoles(roleConfig = null, quotas = null) {
  const cfg = normalizeRoleConfig(roleConfig);
  const out = {};
  for (const stage of CONFIG_STAGES) {
    const entry = cfg.roles[stage.id];
    const resolved = resolveModelWithQuotaFallback({
      stageId: stage.id,
      engine: entry.engine,
      model: entry.model,
      effort: entry.effort,
      mode: cfg.mode,
      quotas,
      lowQuotaFallback: cfg.lowQuotaFallback
    });
    out[stage.id] = {
      configuredEngine: entry.engine,
      configuredModel: entry.model,
      configuredEffort: entry.effort,
      ...resolved
    };
  }
  return out;
}

function classifyPoolQuota(remainingPct) {
  if (remainingPct === null || remainingPct === undefined || !Number.isFinite(Number(remainingPct))) {
    return {
      remainingPct: null,
      tier: "unknown",
      label: "未知",
      weight: 40
    };
  }
  const pct = Math.max(0, Math.min(100, Math.round(Number(remainingPct))));
  if (pct >= 60) {
    return {
      remainingPct: pct,
      tier: "abundant",
      label: "充裕",
      weight: Math.max(60, pct)
    };
  }
  if (pct >= 25) {
    return {
      remainingPct: pct,
      tier: "moderate",
      label: "适中",
      weight: Math.max(18, Math.round(pct * 0.65))
    };
  }
  return {
    remainingPct: pct,
    tier: "tight",
    label: "紧张",
    weight: pct === 0 ? 0 : Math.max(4, Math.round(pct * 0.25))
  };
}

/**
 * Compute quota-aware task allocation weights ("额度多的多承担").
 * Tiers: >=60% abundant (充裕), 25-59% moderate (适中), <25% tight (紧张).
 * Accounts for weekly windows when known and applies conservative buffering when
 * Antigravity LS RPC only exposes a single 5h window without independent weekly quota.
 */
export function computeQuotaAwareRouting(quotas = null, roleConfig = null) {
  const gemRaw = quotas?.antigravity?.gemini || {};
  const claRaw = quotas?.antigravity?.claude || {};
  const cdxRaw = quotas?.codex || {};

  const resolveAgEffective = (pool) => {
    const primary = pool?.remainingPct;
    const weekly = pool?.weeklyRemainingPct;
    if (pool?.effectiveRemainingPct !== undefined && pool?.effectiveRemainingPct !== null) {
      return pool.effectiveRemainingPct;
    }
    if (Number.isFinite(Number(primary)) && Number.isFinite(Number(weekly))) {
      return Math.min(Number(primary), Number(weekly));
    }
    return primary ?? weekly ?? null;
  };

  const geminiPct = resolveAgEffective(gemRaw);
  const claudePct = resolveAgEffective(claRaw);
  const codexPct = cdxRaw?.effectiveRemainingPct ?? null;
  const codex7dPct = cdxRaw?.secondaryRemainingPct ?? null;
  const dshStatus = quotas?.dsh?.status || "unknown";

  const geminiWindow = gemRaw?.windowType || "unknown";
  const geminiWeeklyKnown = Boolean(gemRaw?.weeklyKnown || (gemRaw?.weeklyRemainingPct !== null && gemRaw?.weeklyRemainingPct !== undefined));
  const claudeWindow = claRaw?.windowType || "unknown";
  const claudeWeeklyKnown = Boolean(claRaw?.weeklyKnown || (claRaw?.weeklyRemainingPct !== null && claRaw?.weeklyRemainingPct !== undefined));

  const geminiBase = classifyPoolQuota(geminiPct);
  const claudeBase = classifyPoolQuota(claudePct);
  const codexInfo = classifyPoolQuota(codexPct);

  const applyHorizonBuffer = (info, windowType, weeklyKnown) => {
    let weight = info.weight;
    if (info.remainingPct !== null && weight > 0) {
      if (windowType === "7d") {
        // Multi-day / weekly recovery window: throttle consumption conservatively
        weight = Math.max(4, Math.round(weight * 0.8));
      } else if (!weeklyKnown && Number.isFinite(Number(codex7dPct)) && Number(codex7dPct) >= 60) {
        // Only 5h window visible on Antigravity while Codex 7d weekly quota is verified healthy:
        // apply slight conservative factor to avoid burning unseen weekly quota
        weight = Math.max(4, Math.round(weight * 0.88));
      }
    }
    return {
      ...info,
      weight,
      windowType,
      weeklyKnown,
      weeklyRemainingPct: null
    };
  };

  const codexInstalled = cdxRaw?.installed !== false && cdxRaw?.status !== "not_installed";
  const codexBroken = Boolean(cdxRaw?.installed && cdxRaw?.usable === false);
  const dshInstalled = quotas?.dsh?.installed !== false && quotas?.dsh?.status !== "not_installed";
  const dshBroken = Boolean(quotas?.dsh?.installed && quotas?.dsh?.usable === false);

  const geminiInfo = {
    ...applyHorizonBuffer(geminiBase, geminiWindow, geminiWeeklyKnown),
    weeklyRemainingPct: gemRaw?.weeklyRemainingPct ?? null
  };
  const claudeInfo = {
    ...applyHorizonBuffer(claudeBase, claudeWindow, claudeWeeklyKnown),
    weeklyRemainingPct: claRaw?.weeklyRemainingPct ?? null
  };

  // When Codex CLI is absent or broken, route 100% cleanly to Antigravity native pools without error
  const codexSchedulingWeight = !codexInstalled || codexBroken ? 0 : codexInfo.weight;
  const primaryTotalWeight = geminiInfo.weight + codexSchedulingWeight;
  const geminiSharePct = !codexInstalled || codexBroken
    ? 100
    : primaryTotalWeight > 0 ? Math.round((geminiInfo.weight / primaryTotalWeight) * 100) : 50;
  const codexSharePct = !codexInstalled || codexBroken ? 0 : primaryTotalWeight > 0 ? 100 - geminiSharePct : 50;

  // Share across all three percentage pools (Gemini, Claude, Codex)
  const allTotalWeight = geminiInfo.weight + claudeInfo.weight + codexSchedulingWeight;
  const shareOfAll = (w) => (allTotalWeight > 0 ? Math.round((w / allTotalWeight) * 100) : 33);

  let recommendedCodexConcurrency = !codexInstalled || codexBroken ? 0 : DEFAULT_MAX_CODEX_CONCURRENCY;
  if (codexInstalled && !codexBroken && codexInfo.remainingPct !== null) {
    if (codexInfo.remainingPct === 0) {
      recommendedCodexConcurrency = 0;
    } else if (codexInfo.tier === "tight") {
      recommendedCodexConcurrency = 1;
    } else if (codexInfo.tier === "moderate") {
      recommendedCodexConcurrency = 2;
    } else {
      recommendedCodexConcurrency = DEFAULT_MAX_CODEX_CONCURRENCY;
    }
  }

  // Pick preferred primary pool (highest known remainingPct, defaulting to gemini)
  const candidates = [
    { pool: "gemini", pct: geminiInfo.remainingPct, weight: geminiInfo.weight },
    ...(codexInstalled && !codexBroken ? [{ pool: "codex", pct: codexInfo.remainingPct, weight: codexInfo.weight }] : []),
    { pool: "claude", pct: claudeInfo.remainingPct, weight: claudeInfo.weight }
  ].sort((a, b) => {
    const aKnown = a.pct !== null ? 1 : 0;
    const bKnown = b.pct !== null ? 1 : 0;
    if (aKnown !== bKnown) return bKnown - aKnown;
    return (b.pct ?? -1) - (a.pct ?? -1);
  });

  const preferredPool = candidates[0]?.pct !== null ? candidates[0].pool : "gemini";

  const cfg = roleConfig ? normalizeRoleConfig(roleConfig) : null;
  const effectiveRoles = resolveEffectiveRoles(cfg || buildDefaultRoleConfig(), quotas);
  const cfgArch = cfg?.roles?.architect || null;
  let preferredArchitect = cfgArch
    ? {
        engine: cfgArch.engine,
        model: cfgArch.model,
        effort: cfgArch.effort || "high",
        reason: `按当前模式 (${cfg.mode === "performance" ? "性能优先" : "节省优先"}) 推荐/配置模型 ${cfgArch.model}`
      }
    : {
        engine: "native",
        model: "gemini-4-carbon-high",
        effort: "high",
        reason: "Gemini 池充裕或额度未同步，优先使用 Gemini 4 Carbon 规划"
      };
  const archPool = inferModelPool(preferredArchitect.engine, preferredArchitect.model);
  const archHealth = evaluatePoolHealth(archPool, quotas);
  const claudeLeadsGemini =
    claudeInfo.tier === "abundant" &&
    geminiInfo.remainingPct !== null &&
    claudeInfo.remainingPct - geminiInfo.remainingPct >= 20;
  const codexLeadsGemini =
    codexInstalled &&
    !codexBroken &&
    codexInfo.tier === "abundant" &&
    geminiInfo.remainingPct !== null &&
    codexInfo.remainingPct - geminiInfo.remainingPct >= 20;

  const shouldShiftArchitect = cfg
    ? Boolean(cfg.lowQuotaFallback !== false && archHealth.needsReplacement)
    : archHealth.needsReplacement ||
      geminiInfo.tier === "tight" ||
      (geminiWindow === "7d" && geminiInfo.tier !== "abundant") ||
      (geminiInfo.tier === "moderate" && (claudeLeadsGemini || codexLeadsGemini));

  if (shouldShiftArchitect) {
    if (cfg) {
      const archEff = effectiveRoles.architect;
      if (archEff?.replaced) {
        preferredArchitect = {
          engine: archEff.engine,
          model: archEff.model,
          effort: archEff.effort || "high",
          replaced: true,
          replacedFrom: archEff.replacedFrom,
          reason: archEff.replaceReason
        };
      }
    } else {
      const claudeHealth = evaluatePoolHealth("claude", quotas);
      const codexHealth = evaluatePoolHealth("codex", quotas);
      const claudeUsable = claudeInfo.remainingPct !== null && !claudeHealth.needsReplacement && claudeInfo.tier !== "tight";
      const codexUsable = codexInstalled && !codexBroken && codexInfo.remainingPct !== null && !codexHealth.needsReplacement && codexInfo.tier !== "tight";
      if (claudeUsable && (!codexUsable || claudeInfo.remainingPct >= codexInfo.remainingPct)) {
        preferredArchitect = {
          engine: "native",
          model: "claude-opus-5.5",
          effort: "high",
          reason: `Gemini 池余量偏低 (${geminiInfo.remainingPct}%)，动态切换至高余量 Claude 池 (${claudeInfo.remainingPct}%) 做方案规划`
        };
      } else if (codexUsable) {
        preferredArchitect = {
          engine: "codex",
          model: "gpt-6.2-sol",
          effort: "high",
          reason: `Gemini 池余量偏低 (${geminiInfo.remainingPct}%)，动态切换至 Codex gpt-6.2-sol (${codexInfo.remainingPct}%) 做方案规划`
        };
      }
    }
  }

  const recommendations = [];
  if (geminiInfo.tier === "abundant" && codexInfo.tier === "abundant") {
    recommendations.push(
      `Gemini (${geminiInfo.remainingPct}%) 与 Codex (${codexInfo.remainingPct}%) 均充裕，按约 ${geminiSharePct}% / ${codexSharePct}% 并行分担主力任务（当前推荐规划模型：${preferredArchitect.model}）。`
    );
  } else {
    if (geminiInfo.tier === "abundant") {
      recommendations.push(`Antigravity Gemini 池充裕 (${geminiInfo.remainingPct}%)，优先承接架构规划 (${preferredArchitect.model}) 与主力原生并行任务 (Neon/Hydrogen)。`);
    } else if (geminiInfo.tier === "tight") {
      recommendations.push(
        `Antigravity Gemini 池紧张 (${geminiInfo.remainingPct}%)，方案规划与并发优先分流至 ${
          claudeInfo.tier === "abundant"
            ? `Claude 池 (${claudeInfo.remainingPct}%)`
            : codexInfo.tier !== "tight"
              ? `Codex gpt-6.2-sol (${codexInfo.remainingPct ?? "?"}%)`
              : "高余量池"
        }。`
      );
    }
    if (codexInfo.tier === "abundant") {
      recommendations.push(`Codex 池充裕 (${codexInfo.remainingPct}%)，可开启 ${recommendedCodexConcurrency} 路 gpt-6.2-sol 并行加速。`);
    } else if (codexInfo.tier === "moderate") {
      recommendations.push(`Codex 池适中 (${codexInfo.remainingPct}%)，建议并发控制在 ${recommendedCodexConcurrency} 路，其余子任务交由 Antigravity 原生池。`);
    } else if (codexInfo.tier === "tight") {
      recommendations.push(
        `Codex 池紧张 (${codexInfo.remainingPct}%)，建议并发降至 ${recommendedCodexConcurrency} 路并把独立子任务分流给 Antigravity 高余量池。`
      );
    }
  }

  if (quotas?.antigravity?.available && !geminiWeeklyKnown && !claudeWeeklyKnown) {
    recommendations.push(
      "注：Antigravity LS 接口当前仅返回单周期窗口（通常为 5h），未公开独立 7d 周额度；调度权重已自动适度保守并兼顾 Codex 实测 5h/7d 双窗口。"
    );
  }

  if (claudeInfo.tier === "abundant" && (geminiInfo.tier !== "abundant" || codexInfo.tier !== "abundant")) {
    recommendations.push(`Antigravity Claude 池余量充裕 (${claudeInfo.remainingPct}%)，可作为原生高余量承接池分担方案规划、复杂推理或编码。`);
  }

  if (!codexInstalled) {
    recommendations.push("未检测到 Codex CLI，并行开发全部由 Antigravity 原生模型（Gemini / Claude）承接，无需报错。");
  } else if (codexBroken) {
    recommendations.push("⚠️ 检测到本机已安装 Codex CLI 但当前无法正常运行，建议排查 Codex 环境或暂时改用原生模型。");
  }

  if (!dshInstalled) {
    recommendations.push("未检测到 DSH CLI，阶段 1 提示词润色由 Antigravity 原生协调者/模型直接结构化替代，无需报错。");
  } else if (dshBroken) {
    recommendations.push("⚠️ 检测到本机已安装 DSH CLI 但当前无法正常运行，请检查 DSH 环境或由原生协调者替代。");
  } else if (dshStatus === "quota_exceeded") {
    recommendations.push("DSH (DeepSeek Flash) 当前受限 (quota_exceeded)，阶段 1 提示词润色可由主控直接结构化替代。");
  } else {
    recommendations.push("DSH (DeepSeek Flash) 按量计量，保持专职阶段 1 提示词润色（只读）。");
  }

  const summary =
    preferredPool === "gemini"
      ? `优先 Antigravity Gemini 池 (${geminiInfo.remainingPct ?? "--"}%)，规划推荐 ${preferredArchitect.model}，主力配比 Gemini ${geminiSharePct}% / Codex ${codexSharePct}%`
      : preferredPool === "codex"
        ? `优先 Codex 池 (${codexInfo.remainingPct ?? "--"}%)，规划推荐 ${preferredArchitect.model}，主力配比 Codex ${codexSharePct}% / Gemini ${geminiSharePct}%`
        : `优先 Antigravity Claude 池 (${claudeInfo.remainingPct ?? "--"}%)，规划推荐 ${preferredArchitect.model}，分流低余量池压力`;

  return {
    strategy: "quota_weighted",
    thresholds: { abundantMinPct: 60, moderateMinPct: 25, ...QUOTA_REPLACE_THRESHOLDS },
    preferredPool,
    preferredArchitect,
    effectiveRoles,
    recommendedCodexConcurrency,
    primarySplitPct: {
      gemini: geminiSharePct,
      codex: codexSharePct
    },
    pools: {
      gemini: {
        ...geminiInfo,
        primarySharePct: geminiSharePct,
        allPoolsSharePct: shareOfAll(geminiInfo.weight),
        models: ["gemini-4-carbon-high", "gemini-4-neon-high", "gemini-4-hydrogen-high"]
      },
      claude: {
        ...claudeInfo,
        allPoolsSharePct: shareOfAll(claudeInfo.weight),
        models: ["claude-opus-5.5", "claude-sonnet-5.5"]
      },
      codex: {
        ...codexInfo,
        primarySharePct: codexSharePct,
        allPoolsSharePct: shareOfAll(codexInfo.weight),
        recommendedConcurrency: recommendedCodexConcurrency,
        models: ["gpt-6.2-sol", "gpt-6.1-terra"]
      },
      dsh: {
        mode: "metered",
        status: dshStatus,
        roleRestriction: "prompt-refiner ONLY",
        models: ["deepseek-flash"]
      }
    },
    summary,
    recommendations
  };
}

export function buildPromptRefinerInstruction(rawUserPrompt, projectHint = "") {
  return [
    "你是蚁群（Ant Colony）的【提示词润色蚁】，只负责把用户输入的原始需求改写为后续方案规划蚁（Gemini 4 Carbon）最容易精准理解的规范任务书。",
    "严格要求：",
    "1. 不要调用任何工具，不要修改或读取任何文件，仅基于输入文本进行结构化改写。",
    "2. 保留用户全部真实意图和细节，不要凭空编造未提及的外部需求；如有明显歧义，放在【待确认项】里。",
    "3. 直接输出精炼中文 Markdown，严格控制在 450 字以内，包含以下 5 节：",
    "   - **核心目标**：1–2 句话定义最终交付物",
    "   - **关键约束**：技术栈、路径、权限、性能或兼容性硬约束",
    "   - **建议拆解维度**：可并行推进的模块边界",
    "   - **验收标准**：可验证的完成判据",
    "   - **待确认项（若无则写无）**",
    projectHint ? `\n工作区背景提示：${projectHint}` : "",
    "\n--- 用户原始输入 ---",
    String(rawUserPrompt || "").trim()
  ].join("\n");
}

export function buildArchitectInstruction(refinedSpec, availableModelsSummary = "", roleConfig = null) {
  const cfg = roleConfig ? normalizeRoleConfig(roleConfig) : buildDefaultRoleConfig();
  const r = cfg.roles;
  const fmt = (entry) => `${entry.engine}:${entry.model}${entry.effort ? ` (${entry.effort})` : ""}`;
  return [
    `你是蚁群（Ant Colony）的【方案规划蚁（Architect）】，当前运行模式为「${cfg.mode === "performance" ? "性能优先" : "节省优先"}」，负责基于已润色的需求任务书制定清晰、可并行执行的工程方案并严格按用户已确认的工蚁配置表指派模型。`,
    "规则：",
    "1. 只读分析当前工作区必要文件（严禁修改文件）。",
    "2. 拆分互不重叠的子任务（禁止两只工蚁修改同一个文件）；简单任务无需过度拆解，保证整体效率。",
    "3. 遵循用户已确认的模型配置表（全员推理模型默认 high 档位）：",
    `   - 提示词润色 → \`${fmt(r["prompt-refiner"])}\``,
    `   - 架构规划 → \`${fmt(r.architect)}\``,
    `   - 主力核心编码 → 原生 \`${fmt(r["coder-native"])}\` 与 Codex \`${fmt(r["coder-codex"])}\` 并行`,
    `   - 轻量杂活（单测/脚本/文档）→ \`${fmt(r["light-task"])}\``,
    `   - 疑难攻坚 / 交叉终审 → 原生 \`${fmt(r["verifier-native"])}\` 与 Codex \`${fmt(r["verifier-codex"])}\``,
    `   - 视觉/UI 排查 → \`${fmt(r["vision-ui"])}\``,
    `   - 生图/改图需求 → \`${fmt(r["image-gen"])}\`（唯一原生生图通道）`,
    `   - 低额度自动替换红线：${cfg.lowQuotaFallback ? "已开启（周额度 <5% 或 5h额度 <15% 时自动替换为健康池模型）" : "已关闭"}`,
    "   - 注意：DSH DeepSeek Flash 严格仅用于阶段 1 提示词改写，绝不分配编码任务。",
    "4. 输出紧凑结构化 Markdown：包含【总体架构与关键决策】、【子任务分工表（任务ID / 任务标题 / 负责文件 / 推荐引擎与模型 / 权限 / 验收标准）】、【执行顺序与并行批次】。",
    availableModelsSummary ? `\n可用模型与实时额度参考：${availableModelsSummary}` : "",
    "\n--- 已润色任务书 ---",
    String(refinedSpec || "").trim()
  ].join("\n");
}
