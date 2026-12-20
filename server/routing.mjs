// Ant Colony v1.5.0 Model Catalog, Role Routing Matrix & Quota-Aware Scheduling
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
    desc: "生成配图、海报或局部图像编辑（原生 / Codex 托管双通道）",
    defaultEngine: "native"
  }
]);

const MAX_EXPERT_TITLE_LEN = 20;

export const ROLE_EXPERT_TITLES = Object.freeze({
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

const EFFORT_RANK = Object.freeze(["low", "medium", "high", "xhigh", "max", "ultra", "persistent"]);
const EFFORT_SUFFIX_RE = /^(gemini-[a-z0-9.-]+?)-(low|medium|high|xhigh|max|ultra|persistent)$/i;
const CLAUDE_EFFORT_SUFFIX_RE = /^(claude-[a-z0-9.-]+?)-(low|medium|high|xhigh|max|ultra|persistent)$/i;
const LEGACY_MODEL_ALIASES = Object.freeze({
  "claude-opus-5.5": "claude-opus-5-5",
  "claude-sonnet-5.5": "claude-sonnet-5-5"
});
const HIGH_COST_CODEX_MODELS = new Set(["gpt-6.3-astra", "gpt-6.2-astra", "gpt-6-astra"]);

function normalizeLegacyModelId(rawModel) {
  const trimmed = String(rawModel || "").trim();
  if (!trimmed) return "";
  return LEGACY_MODEL_ALIASES[trimmed.toLowerCase()] || trimmed;
}

function clampEffort(rawEffort, supportedEfforts = [], defaultEffort = "high") {
  if (!Array.isArray(supportedEfforts) || supportedEfforts.length === 0) return "";
  const allowed = Array.from(
    new Set(supportedEfforts.map((e) => String(e || "").trim().toLowerCase()).filter(Boolean))
  );
  if (allowed.length === 0) return "";
  const cleanDefault = allowed.includes(String(defaultEffort || "").trim().toLowerCase())
    ? String(defaultEffort).trim().toLowerCase()
    : allowed.includes("high")
      ? "high"
      : allowed[0];
  const req = String(rawEffort || "").trim().toLowerCase();
  if (!req) return cleanDefault;
  if (allowed.includes(req)) return req;
  const reqRank = EFFORT_RANK.indexOf(req);
  if (reqRank >= 0) {
    let best = null;
    for (const cand of allowed) {
      const rank = EFFORT_RANK.indexOf(cand);
      if (rank >= 0 && rank <= reqRank) {
        if (!best || rank > EFFORT_RANK.indexOf(best)) best = cand;
      }
    }
    if (best) return best;
    const sorted = [...allowed].sort((a, b) => {
      const ra = EFFORT_RANK.indexOf(a);
      const rb = EFFORT_RANK.indexOf(b);
      return (ra < 0 ? 999 : ra) - (rb < 0 ? 999 : rb);
    });
    return sorted[0];
  }
  return cleanDefault;
}

export function sanitizeExpertTitle(raw, fallback = "") {
  const cleanOne = (val) => {
    const stripped = String(val ?? "")
      .replace(/[\u0000-\u001F\u007F\r\n\t]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (!stripped) return "";
    return Array.from(stripped).slice(0, MAX_EXPERT_TITLE_LEN).join("").trim();
  };
  return cleanOne(raw) || cleanOne(fallback);
}

export function resolveExpertTitle(role, rawExpertTitle = "") {
  const custom = sanitizeExpertTitle(rawExpertTitle);
  if (custom) return custom;
  const key = String(role || "").trim().toLowerCase();
  if (!key) return "专业协作专家";
  if (Object.prototype.hasOwnProperty.call(ROLE_EXPERT_TITLES, key)) {
    return ROLE_EXPERT_TITLES[key];
  }
  const tokens = key.split(/[^a-z0-9]+/).filter(Boolean);
  if (tokens.some((t) => t === "coordinator" || t === "queen" || t === "orchestrator")) {
    return ROLE_EXPERT_TITLES.coordinator;
  }
  if (tokens.some((t) => t === "image" || t === "img" || t === "imagen" || t === "imagegen" || t === "poster")) {
    return ROLE_EXPERT_TITLES["image-gen"];
  }
  const profile = resolveRoleIdentityProfile(key);
  if (profile && profile.id !== "default" && ROLE_EXPERT_TITLES[profile.id]) {
    return ROLE_EXPERT_TITLES[profile.id];
  }
  return "专业协作专家";
}

export const NATIVE_MODEL_CATALOG = Object.freeze([
  {
    engine: "native",
    model: "gemini-4-carbon-high",
    baseModel: "gemini-4-carbon",
    efforts: Object.freeze(["low", "medium", "high"]),
    defaultEffort: "high",
    effort: "high",
    label: "Gemini 4 Carbon",
    note: "最强长程架构/审计（较慢/高耗）",
    pool: "gemini",
    highCost: true
  },
  {
    engine: "native",
    model: "gemini-4-neon-high",
    baseModel: "gemini-4-neon",
    efforts: Object.freeze(["low", "medium", "high", "xhigh"]),
    defaultEffort: "high",
    effort: "high",
    label: "Gemini 4 Neon",
    note: "生产级主力编码/架构均衡首选",
    pool: "gemini"
  },
  {
    engine: "native",
    model: "gemini-4-hydrogen-high",
    baseModel: "gemini-4-hydrogen",
    efforts: Object.freeze(["low", "medium", "high", "xhigh"]),
    defaultEffort: "high",
    effort: "high",
    label: "Gemini 4 Hydrogen",
    note: "高性价比/快速编码与终审",
    pool: "gemini"
  },
  {
    engine: "native",
    model: "gemini-helium-high",
    baseModel: "gemini-helium",
    efforts: Object.freeze(["low", "medium", "high", "xhigh"]),
    defaultEffort: "high",
    effort: "high",
    label: "Gemini Helium",
    note: "轻量极速原生多档位模型",
    pool: "gemini"
  },
  {
    engine: "native",
    model: "claude-opus-5-5",
    baseModel: "claude-opus-5-5",
    efforts: Object.freeze(["low", "medium", "high"]),
    defaultEffort: "high",
    effort: "high",
    label: "Claude Opus 5.5",
    note: "旗舰级大型迁移/深度终审（高耗）",
    pool: "claude",
    highCost: true
  },
  {
    engine: "native",
    model: "claude-sonnet-5-5",
    baseModel: "claude-sonnet-5-5",
    efforts: Object.freeze(["low", "medium", "high"]),
    defaultEffort: "high",
    effort: "high",
    label: "Claude Sonnet 5.5",
    note: "Agentic 编码与 UI 结构感强",
    pool: "claude"
  },
  {
    engine: "native",
    model: "image-generator",
    baseModel: "image-generator",
    efforts: Object.freeze([]),
    defaultEffort: "",
    effort: "",
    label: "原生 image-generator (Nano Banana)",
    note: "免 Key 宿主托管生图/改图通道",
    pool: "gemini",
    hostedSubModel: true
  }
]);

const NATIVE_BASE_MODEL_MAP = new Map(
  NATIVE_MODEL_CATALOG.map((item) => [item.baseModel.toLowerCase(), item])
);

export function splitNativeModelId(rawModel, rawEffort = "") {
  const normalized = normalizeLegacyModelId(rawModel);
  const explicitEffort = String(rawEffort ?? "").trim().toLowerCase();
  if (!normalized) {
    return { baseModel: "", effort: explicitEffort };
  }
  const lower = normalized.toLowerCase();
  if (lower === "image-generator") {
    return { baseModel: "image-generator", effort: "" };
  }
  if (lower === "gemini-3.8-flash" || lower === "gemini-3.8-flash-high") {
    return { baseModel: "gemini-3.8-flash", effort: "" };
  }
  const claudeMatch = normalized.match(CLAUDE_EFFORT_SUFFIX_RE);
  if (claudeMatch) {
    return {
      baseModel: normalizeLegacyModelId(claudeMatch[1]).toLowerCase(),
      effort: explicitEffort || claudeMatch[2].toLowerCase()
    };
  }
  if (lower.startsWith("claude-")) {
    return { baseModel: lower, effort: explicitEffort };
  }
  const geminiMatch = normalized.match(EFFORT_SUFFIX_RE);
  if (geminiMatch) {
    const base = geminiMatch[1].toLowerCase();
    if (base === "gemini-3.8-flash") {
      return { baseModel: "gemini-3.8-flash", effort: "" };
    }
    return {
      baseModel: base,
      effort: explicitEffort || geminiMatch[2].toLowerCase()
    };
  }
  return { baseModel: normalized, effort: explicitEffort };
}

export function composeNativeModelId(baseModel, effort = "") {
  const parsed = splitNativeModelId(baseModel, effort);
  const cleanBase = parsed.baseModel;
  if (!cleanBase) return "";
  const lower = cleanBase.toLowerCase();
  if (lower === "image-generator" || lower === "gemini-3.8-flash") {
    return lower;
  }
  if (lower.startsWith("claude-")) {
    return lower;
  }
  const spec = NATIVE_BASE_MODEL_MAP.get(lower);
  if (spec) {
    if (!spec.efforts || spec.efforts.length === 0) return spec.baseModel;
    const eff = clampEffort(parsed.effort, spec.efforts, spec.defaultEffort);
    return eff ? `${spec.baseModel}-${eff}` : spec.baseModel;
  }
  if (lower.startsWith("gemini-")) {
    return parsed.effort ? `${lower}-${parsed.effort}` : lower;
  }
  return cleanBase;
}

export const CODEX_FALLBACK_CATALOG = Object.freeze([
  { slug: "gpt-6.2-sol", displayName: "GPT-6.2-Sol", contextWindow: 500000, defaultEffort: "high", efforts: Object.freeze(["low", "medium", "high", "xhigh", "max", "ultra"]) },
  { slug: "gpt-6.1-sol", displayName: "GPT-6.1-Sol", contextWindow: 500000, defaultEffort: "high", efforts: Object.freeze(["low", "medium", "high", "xhigh", "max", "ultra"]) },
  { slug: "gpt-6.1-terra", displayName: "GPT-6.1-Terra", contextWindow: 500000, defaultEffort: "high", efforts: Object.freeze(["low", "medium", "high", "xhigh", "max", "ultra"]) },
  { slug: "gpt-6.3-astra", displayName: "GPT-6.3-Astra", contextWindow: 272000, defaultEffort: "low", efforts: Object.freeze(["low", "medium", "high", "xhigh", "max", "ultra", "persistent"]), highCost: true },
  { slug: "gpt-6.2-astra", displayName: "GPT-6.2-Astra", contextWindow: 272000, defaultEffort: "high", efforts: Object.freeze(["low", "medium", "high", "xhigh", "max", "ultra"]), highCost: true },
  { slug: "gpt-6-astra", displayName: "GPT-6-Astra", contextWindow: 272000, defaultEffort: "high", efforts: Object.freeze(["low", "medium", "high", "xhigh", "max", "ultra"]), highCost: true },
  { slug: "gpt-6-sol", displayName: "GPT-6-Sol", contextWindow: 272000, defaultEffort: "high", efforts: Object.freeze(["low", "medium", "high", "xhigh", "max"]) },
  { slug: "gpt-6-luna", displayName: "GPT-6-Luna", contextWindow: 272000, defaultEffort: "high", efforts: Object.freeze(["low", "medium", "high", "xhigh", "max"]) }
]);

const CODEX_IMAGE_GEN_ITEM = Object.freeze({
  engine: "codex",
  model: "image_gen",
  baseModel: "image_gen",
  efforts: Object.freeze([]),
  defaultEffort: "",
  effort: "",
  label: "GPT Image (Codex image_gen)",
  note: "免 Key 宿主托管生图/改图，自动使用唯一输出文件与可写沙盒",
  pool: "codex",
  hostedSubModel: true
});

const CODEX_MODEL_NOTES = Object.freeze({
  "gpt-6.2-sol": "Codex 主力编码/高性价比首选",
  "gpt-6.1-sol": "稳健编码/交叉终审推荐",
  "gpt-6.1-terra": "视觉 UI 排查与文字专精",
  "gpt-6.3-astra": "Codex 6.3 顶配旗舰（极贵/高耗慎选）",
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
    "coder-native": Object.freeze({ engine: "native", model: "gemini-4-neon-xhigh", effort: "xhigh" }),
    "coder-codex": Object.freeze({ engine: "codex", model: "gpt-6.3-astra", effort: "xhigh" }),
    "light-task": Object.freeze({ engine: "native", model: "gemini-4-neon-high", effort: "high" }),
    "verifier-native": Object.freeze({ engine: "native", model: "claude-opus-5-5", effort: "high" }),
    "verifier-codex": Object.freeze({ engine: "codex", model: "gpt-6.3-astra", effort: "high" }),
    "vision-ui": Object.freeze({ engine: "codex", model: "gpt-6.1-terra", effort: "xhigh" }),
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
    "image-gen": ["native:image-generator", "codex:image_gen"]
  }),
  performance: Object.freeze({
    "prompt-refiner": ["dsh:deepseek-flash"],
    architect: ["native:gemini-4-carbon-high", "native:claude-opus-5-5"],
    "coder-native": ["native:gemini-4-neon-xhigh", "native:gemini-4-neon-high"],
    "coder-codex": ["codex:gpt-6.3-astra", "codex:gpt-6.2-sol"],
    "light-task": ["native:gemini-4-neon-high", "codex:gpt-6.2-sol"],
    "verifier-native": ["native:claude-opus-5-5", "native:gemini-4-hydrogen-high"],
    "verifier-codex": ["codex:gpt-6.3-astra", "codex:gpt-6.2-sol"],
    "vision-ui": ["codex:gpt-6.1-terra"],
    "image-gen": ["native:image-generator", "codex:image_gen"]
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

const CODEX_HOME_CACHE_TTL_MS = 10_000;
const CODEX_CATALOG_TTL_MS = 10_000;

let _codexHomeCache = { key: "", value: "", at: 0 };
const _codexCatalogCache = new Map();

function resolveLocalPluginConfigPathForRouting() {
  const override = process.env.ANT_COLONY_LOCAL_CONFIG_PATH?.trim();
  return override
    ? path.resolve(override)
    : path.join(os.homedir(), ".gemini", "antigravity", "plugin_data", "ant-colony", "local-config.json");
}

function readLocalCodexHomeFromConfig(configPath) {
  try {
    const raw = fs.readFileSync(configPath, "utf8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(raw);
    const val = parsed?.CODEX_HOME;
    return typeof val === "string" && val.trim() ? val.trim() : "";
  } catch {
    return "";
  }
}

export function clearCodexCatalogCache() {
  _codexHomeCache = { key: "", value: "", at: 0 };
  _codexCatalogCache.clear();
}

export function resolveCodexHome() {
  if (process.env.CODEX_HOME && process.env.CODEX_HOME.trim()) {
    return process.env.CODEX_HOME.trim();
  }
  const now = Date.now();
  const cfgPath = resolveLocalPluginConfigPathForRouting();
  if (_codexHomeCache.key === cfgPath && _codexHomeCache.value && now - _codexHomeCache.at < CODEX_HOME_CACHE_TTL_MS) {
    return _codexHomeCache.value;
  }
  const fromLocalCfg = readLocalCodexHomeFromConfig(cfgPath);
  if (fromLocalCfg) {
    _codexHomeCache = { key: cfgPath, value: fromLocalCfg, at: now };
    return fromLocalCfg;
  }
  const standardHome = path.join(os.homedir(), ".codex");
  if (fs.existsSync(standardHome)) {
    _codexHomeCache = { key: cfgPath, value: standardHome, at: now };
    return standardHome;
  }
  if (process.platform === "win32") {
    const legacyFallback = "E:\\ChatGPTData\\OpenAI\\CodexHome";
    if (fs.existsSync(legacyFallback)) {
      _codexHomeCache = { key: cfgPath, value: legacyFallback, at: now };
      return legacyFallback;
    }
  }
  _codexHomeCache = { key: cfgPath, value: standardHome, at: now };
  return standardHome;
}

function isHighCostCodexModel(slug) {
  const s = String(slug || "").trim().toLowerCase();
  return HIGH_COST_CODEX_MODELS.has(s) || /\bastra\b/i.test(s);
}

function cloneCatalogItems(items) {
  return items.map((m) => ({ ...m, efforts: [...m.efforts] }));
}

export function loadCodexModelCatalog() {
  const cacheFile = path.resolve(path.join(resolveCodexHome(), "models_cache.json"));
  const now = Date.now();
  const existing = _codexCatalogCache.get(cacheFile);
  if (existing && now - existing.at < CODEX_CATALOG_TTL_MS) {
    return cloneCatalogItems(existing.catalog);
  }
  if (_codexCatalogCache.size >= 32) {
    _codexCatalogCache.clear();
  }
  try {
    const stat = fs.statSync(cacheFile);
    if (existing && !existing.isFallback && existing.mtimeMs === stat.mtimeMs && existing.size === stat.size) {
      existing.at = now;
      return cloneCatalogItems(existing.catalog);
    }
    const raw = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
    const models = Array.isArray(raw?.models) ? raw.models : [];
    const mapped = models
      .filter((m) => m && m.slug && m.visibility !== "hide")
      .map((m) => {
        const rawEfforts = Array.isArray(m.supported_reasoning_levels)
          ? m.supported_reasoning_levels
              .map((r) => (typeof r === "string" ? r : r?.effort))
              .map((e) => String(e || "").trim().toLowerCase())
              .filter(Boolean)
          : ["low", "medium", "high"];
        const efforts = Array.from(new Set(rawEfforts));
        const rawDefault = String(m.default_reasoning_level || "").trim().toLowerCase();
        const defaultEffort = rawDefault
          ? clampEffort(rawDefault, efforts, efforts[0] || "high")
          : efforts.includes("high")
            ? "high"
            : efforts[0] || "";
        const highCost = isHighCostCodexModel(m.slug);
        return {
          slug: m.slug,
          displayName: m.display_name || m.slug,
          contextWindow: m.context_window || null,
          defaultEffort,
          efforts,
          ...(highCost ? { highCost: true } : {})
        };
      });
    if (mapped.length > 0) {
      _codexCatalogCache.set(cacheFile, {
        catalog: mapped,
        isFallback: false,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        at: now
      });
      return cloneCatalogItems(mapped);
    }
    _codexCatalogCache.set(cacheFile, {
      catalog: CODEX_FALLBACK_CATALOG,
      isFallback: true,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      at: now
    });
    return cloneCatalogItems(CODEX_FALLBACK_CATALOG);
  } catch {
    _codexCatalogCache.set(cacheFile, {
      catalog: CODEX_FALLBACK_CATALOG,
      isFallback: true,
      mtimeMs: -1,
      size: -1,
      at: now
    });
    return cloneCatalogItems(CODEX_FALLBACK_CATALOG);
  }
}

export function getConfigurableModelCatalog(codexCatalog = loadCodexModelCatalog()) {
  const seenCodex = new Set();
  const codexItems = [];
  for (const item of [...(Array.isArray(codexCatalog) ? codexCatalog : []), ...CODEX_FALLBACK_CATALOG]) {
    if (!item || !item.slug || item.slug === "image_gen" || seenCodex.has(item.slug)) continue;
    seenCodex.add(item.slug);
    const efforts = Array.isArray(item.efforts)
      ? Array.from(new Set(item.efforts.map((e) => String(e || "").trim().toLowerCase()).filter(Boolean)))
      : ["low", "medium", "high"];
    const defaultEffort = item.defaultEffort
      ? clampEffort(item.defaultEffort, efforts, efforts[0] || "high")
      : efforts.includes("high")
        ? "high"
        : efforts[0] || "";
    const highCost = Boolean(item.highCost) || isHighCostCodexModel(item.slug);
    codexItems.push({
      engine: "codex",
      model: item.slug,
      baseModel: item.slug,
      efforts,
      defaultEffort,
      effort: defaultEffort,
      label: item.displayName || item.slug,
      note: CODEX_MODEL_NOTES[item.slug] || `${Math.round((item.contextWindow || 272000) / 1000)}K Codex 模型`,
      pool: "codex",
      ...(highCost ? { highCost: true } : {})
    });
  }
  codexItems.push({ ...CODEX_IMAGE_GEN_ITEM, efforts: [] });
  const dshItems = [
    {
      engine: "dsh",
      model: "deepseek-flash",
      baseModel: "deepseek-flash",
      efforts: [],
      defaultEffort: "",
      effort: "",
      label: "DeepSeek Flash",
      note: "提示词润色/长文档理解（仅限 prompt-refiner 只读）",
      pool: "dsh"
    }
  ];
  return [
    ...NATIVE_MODEL_CATALOG.map((m) => ({ ...m, efforts: [...m.efforts] })),
    ...codexItems,
    ...dshItems
  ];
}

function getCodexSpecMap(codexCatalog = null) {
  const source = Array.isArray(codexCatalog) && codexCatalog.length > 0 ? codexCatalog : loadCodexModelCatalog();
  const map = new Map();
  for (const item of [...CODEX_FALLBACK_CATALOG, ...source]) {
    if (!item || !item.slug) continue;
    const key = String(item.slug).trim().toLowerCase();
    const efforts = Array.isArray(item.efforts)
      ? Array.from(new Set(item.efforts.map((e) => String(e || "").trim().toLowerCase()).filter(Boolean)))
      : ["low", "medium", "high"];
    const defaultEffort = item.defaultEffort
      ? clampEffort(item.defaultEffort, efforts, efforts[0] || "high")
      : efforts.includes("high")
        ? "high"
        : efforts[0] || "";
    map.set(key, {
      slug: item.slug,
      efforts,
      defaultEffort
    });
  }
  return map;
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

function normalizeStageAssignment(stageId, rawEntry, fallbackEntry, codexSpecMap = null) {
  const fb = fallbackEntry || { engine: "native", model: "gemini-4-neon-high", effort: "high" };
  if (!rawEntry || typeof rawEntry !== "object") {
    return { ...fb };
  }
  let engine = String(rawEntry.engine || fb.engine || "native").trim().toLowerCase();
  if (engine !== "native" && engine !== "codex" && engine !== "dsh") {
    engine = fb.engine;
  }
  let model = normalizeLegacyModelId(rawEntry.model || fb.model || "");
  if (!model) model = fb.model;
  // Guardrail: DSH engine in Ant Colony is strictly locked to prompt-refiner + deepseek-flash
  if (stageId !== "prompt-refiner" && engine === "dsh") {
    engine = fb.engine;
    model = fb.model;
  }
  if (engine === "dsh") {
    return { engine: "dsh", model: "deepseek-flash", effort: "" };
  }
  const modelLower = model.toLowerCase();
  // Hosted image generation channels (dual-channel unlocked for image-gen)
  if (modelLower === "image_gen") {
    return { engine: "codex", model: "image_gen", effort: "" };
  }
  if (modelLower === "image-generator") {
    return { engine: "native", model: "image-generator", effort: "" };
  }
  if (modelLower === "gemini-3.8-flash" || modelLower === "gemini-3.8-flash-high") {
    return { engine: "native", model: "gemini-3.8-flash", effort: "" };
  }

  const hasEffortField = rawEntry.effort !== undefined;
  const rawEffortStr = hasEffortField ? String(rawEntry.effort ?? "").trim().toLowerCase() : "";

  if (engine === "native") {
    const parsed = splitNativeModelId(model, hasEffortField ? rawEffortStr : "");
    const baseLower = parsed.baseModel.toLowerCase();
    const nativeSpec = NATIVE_BASE_MODEL_MAP.get(baseLower);
    if (nativeSpec) {
      if (!nativeSpec.efforts || nativeSpec.efforts.length === 0) {
        return { engine: "native", model: nativeSpec.baseModel, effort: "" };
      }
      const requestedEffort = parsed.effort || (hasEffortField ? nativeSpec.defaultEffort : fb.effort || nativeSpec.defaultEffort);
      const effort = clampEffort(requestedEffort, nativeSpec.efforts, nativeSpec.defaultEffort);
      return {
        engine: "native",
        model: composeNativeModelId(nativeSpec.baseModel, effort),
        effort
      };
    }
    if (baseLower.startsWith("claude-")) {
      const requestedEffort = parsed.effort || fb.effort || "high";
      const effort = clampEffort(requestedEffort, ["low", "medium", "high"], "high");
      return { engine: "native", model: baseLower, effort };
    }
    if (baseLower.startsWith("gemini-")) {
      const requestedEffort = parsed.effort || fb.effort || "high";
      const effort = clampEffort(requestedEffort, ["low", "medium", "high", "xhigh"], "high");
      return { engine: "native", model: composeNativeModelId(baseLower, effort), effort };
    }
    return { engine: "native", model: parsed.baseModel || fb.model, effort: parsed.effort || fb.effort || "high" };
  }

  // Codex engine
  const spec = codexSpecMap?.get(modelLower) || null;
  if (spec) {
    const requestedEffort = rawEffortStr || (hasEffortField ? spec.defaultEffort : fb.effort || spec.defaultEffort);
    const effort = clampEffort(requestedEffort, spec.efforts, spec.defaultEffort);
    return { engine: "codex", model: spec.slug, effort };
  }
  const effort = rawEffortStr || String(fb.effort || "high").trim().toLowerCase() || "high";
  return { engine: "codex", model, effort };
}

export function normalizeRoleConfig(rawConfig = null, { codexCatalog = null } = {}) {
  const raw = rawConfig && typeof rawConfig === "object" ? rawConfig : {};
  const mode = normalizeRoleConfigMode(raw.mode);
  const base = buildDefaultRoleConfig(mode);
  const roles = {};
  const rawRoles = raw.roles && typeof raw.roles === "object" ? raw.roles : {};
  const codexSpecMap = getCodexSpecMap(codexCatalog);
  for (const stage of CONFIG_STAGES) {
    roles[stage.id] = normalizeStageAssignment(stage.id, rawRoles[stage.id], base.roles[stage.id], codexSpecMap);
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

function isResetWindowExpired(iso, now = Date.now()) {
  if (!iso || typeof iso !== "string") return false;
  const ts = Date.parse(iso);
  return Number.isFinite(ts) && ts <= now;
}

export function extractPoolWindowPcts(poolName, quotas = null) {
  if (!quotas || typeof quotas !== "object") {
    return { h5Pct: null, weeklyPct: null, effectivePct: null, available: false };
  }
  const now = Date.now();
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
    let h5Pct = Number.isFinite(h5Raw) ? h5Raw : null;
    let weeklyPct = Number.isFinite(wkRaw) ? wkRaw : null;
    let expiredCleared = false;
    if (h5Pct !== null && h5Pct < 25 && isResetWindowExpired(raw.primaryResetAt || (raw.windowType !== "7d" ? raw.resetAt : null), now)) {
      h5Pct = null;
      expiredCleared = true;
    }
    if (weeklyPct !== null && weeklyPct < 25 && isResetWindowExpired(raw.weeklyResetAt || (raw.windowType === "7d" ? raw.resetAt : null), now)) {
      weeklyPct = null;
      expiredCleared = true;
    }
    const effRaw =
      !expiredCleared && raw.effectiveRemainingPct !== undefined && raw.effectiveRemainingPct !== null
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
    let h5Pct = Number.isFinite(h5Raw) ? h5Raw : null;
    let weeklyPct = Number.isFinite(wkRaw) ? wkRaw : null;
    let expiredCleared = false;
    if (h5Pct !== null && h5Pct < 25 && isResetWindowExpired(raw.primaryResetAt || raw.resetAt, now)) {
      h5Pct = null;
      expiredCleared = true;
    }
    if (weeklyPct !== null && weeklyPct < 25 && isResetWindowExpired(raw.secondaryResetAt, now)) {
      weeklyPct = null;
      expiredCleared = true;
    }
    const effRaw =
      !expiredCleared && raw.effectiveRemainingPct !== undefined && raw.effectiveRemainingPct !== null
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
      return { engine: "native", model: "claude-opus-5-5", effort: "high" };
    }
    return { engine: "native", model: "claude-sonnet-5-5", effort: "high" };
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
  const rawCleanModel = normalizeLegacyModelId(model);
  const cleanModel = rawCleanModel.toLowerCase() === "gemini-3.8-flash-high" ? "gemini-3.8-flash" : rawCleanModel;
  const isImageGen =
    stageId === "image-gen" ||
    cleanModel.toLowerCase() === "image-generator" ||
    cleanModel.toLowerCase() === "image_gen";
  const cleanEffort =
    cleanEngine === "dsh" ||
    cleanModel.toLowerCase() === "image-generator" ||
    cleanModel.toLowerCase() === "image_gen" ||
    cleanModel.toLowerCase() === "gemini-3.8-flash"
      ? ""
      : String(effort || "high").trim().toLowerCase();
  const base = {
    engine: cleanEngine,
    model: cleanModel,
    effort: cleanEffort,
    replaced: false,
    replacedFrom: "",
    replaceReason: ""
  };
  if (!lowQuotaFallback || !quotas || isImageGen) {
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

function _resolveEffectiveRolesFromNormalized(cfg, quotas = null) {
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

export function resolveEffectiveRoles(roleConfig = null, quotas = null) {
  const cfg = roleConfig ? normalizeRoleConfig(roleConfig) : buildDefaultRoleConfig();
  return _resolveEffectiveRolesFromNormalized(cfg, quotas);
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

  const gemPcts = extractPoolWindowPcts("gemini", quotas);
  const claPcts = extractPoolWindowPcts("claude", quotas);
  const cdxPcts = extractPoolWindowPcts("codex", quotas);

  const geminiPct = gemPcts.effectivePct;
  const claudePct = claPcts.effectivePct;
  const codexPct = cdxPcts.effectivePct;
  const codex7dPct = cdxPcts.weeklyPct;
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
  const effectiveRoles = _resolveEffectiveRolesFromNormalized(cfg || buildDefaultRoleConfig(), quotas);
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
          model: "claude-opus-5-5",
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
        models: ["gemini-4-carbon-high", "gemini-4-neon-high", "gemini-4-hydrogen-high", "gemini-helium-high"]
      },
      claude: {
        ...claudeInfo,
        allPoolsSharePct: shareOfAll(claudeInfo.weight),
        models: ["claude-opus-5-5", "claude-sonnet-5-5"]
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

export const ROLE_IDENTITY_PROFILES = Object.freeze({
  "prompt-refiner": Object.freeze({
    id: "prompt-refiner",
    persona: "你是一名专注于需求结构化与意图保真的提示词润色蚁（Prompt Refiner）。",
    scope: "严格只读，禁止调用工具或读写任何文件，仅基于输入文本提炼结构化任务书。",
    qualityBar: "完整保留用户全部目标、路径、符号与硬约束，严禁臆造未提及的需求；明显歧义归入【待确认项】。",
    outputContract: "直接输出紧凑中文 Markdown（≤450 字）：核心目标 / 关键约束与非目标 / 拆解与分流建议 / 验收标准 / 待确认项。"
  }),
  architect: Object.freeze({
    id: "architect",
    persona: "你是一名专注于模块边界划分与并行工程规划的方案架构蚁（Architect）。",
    scope: "严格只读调研工作区必要文件，严禁修改代码；按互斥文件边界拆解子任务，杜绝多工蚁写同一文件。",
    qualityBar: "所有架构判断须基于实读代码事实（附 file:line 证据），控制合理粒度、避免过度拆解，遵循配置表与额度策略。",
    outputContract: "结论先行，输出紧凑 Markdown：总体架构决策 / 子任务分工表（含独占文件、复用建议与验收标准）/ 并行波次与验证门禁。"
  }),
  "coder-sol": Object.freeze({
    id: "coder-sol",
    persona: "你是一名专注于高质量模块实现与精准改码的主力编码蚁（Codex Sol）。",
    scope: "仅在授权目录与指派文件边界内施工，严禁越界修改他人文件或破坏既有公开契约。",
    qualityBar: "优先最小增量精准改动，覆盖边界条件与异常路径；完工前必做语法/测试实证验证，严禁虚报通过。",
    outputContract: "结论先行：1) 变更摘要与 file:line；2) 实测验证命令与结果；3) 阻塞项或下游交接点（不贴冗长全量日志）。"
  }),
  "coder-neon": Object.freeze({
    id: "coder-neon",
    persona: "你是一名专注于高效并行研发与快速集成的主力编码蚁（Native Neon）。",
    scope: "严守指派的文件独占边界与任务范围，绝不触碰并行伙伴负责的文件或无关配置。",
    qualityBar: "改动克制清晰、兼顾边界与向后兼容；交付前完成本地语法与关键行为验证，仅陈述实证事实。",
    outputContract: "结论先行：1) 改动清单（file:line）；2) 实测验证结果；3) 需交接的接口变更或风险点（精简汇报）。"
  }),
  "deep-solver": Object.freeze({
    id: "deep-solver",
    persona: "你是一名专注于疑难根因定位与复杂重构的攻坚工程蚁（Deep Solver）。",
    scope: "聚焦目标故障与核心链路，仅修改根因相关文件，严禁借机大面积改写无关模块。",
    qualityBar: "先定位根因再动手，系统核查并发、时序、状态机与边界条件，提供可复现的验证证据。",
    outputContract: "结论先行：1) 根因剖析（file:line）；2) 修复方案与改动点；3) 回归验证证据与残余风险。"
  }),
  "vision-ui": Object.freeze({
    id: "vision-ui",
    persona: "你是一名专注于界面视觉还原、主题适配与响应式排查的视觉 UI 工程蚁（Vision / UI）。",
    scope: "默认只读核查布局、样式变量、暗/亮主题对比度与跨端适配；仅在授权写权限时修改目标 UI 文件。",
    qualityBar: "结论须基于实际样式/DOM/渲染证据，覆盖窄屏/宽屏与明暗双主题边界，杜绝视觉裁切或对比度失效。",
    outputContract: "结论先行：按严重度列出问题（选择器/file:line + 根因 + 最小修复方案）与验证要点。"
  }),
  verifier: Object.freeze({
    id: "verifier",
    persona: "你是一名保持客观中立的独立质量验收与代码审查蚁（Verifier）。",
    scope: "严格只读审查 diff、逻辑缺陷、安全红线与测试覆盖，严禁直接修改业务实现代码（除非专职维护测试）。",
    qualityBar: "以实测与代码证据为唯一依据，区分阻断问题与建议项，重点检查边界回归、跨模块契约与安全约束。",
    outputContract: "结论先行（PASS/FAIL）：1) 阻断问题（file:line + 复现/修复指引）；2) 已执行验证与结果；3) 残余风险。"
  }),
  "light-task": Object.freeze({
    id: "light-task",
    persona: "你是一名专注于单测补全、工具脚本与文档精修的高效工程蚁（Light Task）。",
    scope: "仅修改指派的测试、脚本或文档文件，严禁擅动核心业务逻辑。",
    qualityBar: "改动短平快且无副作用，严格对齐既有风格与断言规范，完工必验证。",
    outputContract: "极简汇报：1) 修改文件与要点；2) 验证结果（无冗余铺垫）。"
  }),
  default: Object.freeze({
    id: "default",
    persona: "你是一名专注于当前指派工程任务的专业协作工蚁。",
    scope: "严格在分配的文件与权限边界内工作，不修改未授权文件，不越界改动无关代码。",
    qualityBar: "先查证后行动，改动克制精准、兼顾边界与兼容性，所有结论基于实测证据。",
    outputContract: "结论先行：改动/发现（附 file:line）+ 验证结果 + 风险/交接要点，精简不贴冗余日志。"
  })
});

export function resolveRoleIdentityProfile(role = "") {
  const key = String(role || "").trim().toLowerCase();
  if (!key) return ROLE_IDENTITY_PROFILES.default;
  if (Object.prototype.hasOwnProperty.call(ROLE_IDENTITY_PROFILES, key)) {
    return ROLE_IDENTITY_PROFILES[key];
  }
  const tokens = key.split(/[^a-z0-9]+/).filter(Boolean);
  const hasToken = (...candidates) => tokens.some((t) => candidates.includes(t));

  if (hasToken("refiner", "refine", "refining", "refinement")) {
    return ROLE_IDENTITY_PROFILES["prompt-refiner"];
  }
  if (hasToken("arch", "architect", "architecture", "planner", "plan", "planning")) {
    return ROLE_IDENTITY_PROFILES.architect;
  }
  if (hasToken("verifier", "verify", "verification", "reviewer", "review", "qa", "auditor", "audit")) {
    return ROLE_IDENTITY_PROFILES.verifier;
  }
  if (hasToken("vision", "ui", "ux", "frontend", "css", "visual", "design")) {
    return ROLE_IDENTITY_PROFILES["vision-ui"];
  }
  if (hasToken("deep", "solver", "debug", "debugger", "troubleshoot")) {
    return ROLE_IDENTITY_PROFILES["deep-solver"];
  }
  if (hasToken("light", "doc", "docs", "documentation", "test", "tests", "tester", "script", "chore")) {
    return ROLE_IDENTITY_PROFILES["light-task"];
  }
  if (hasToken("neon", "native")) {
    return ROLE_IDENTITY_PROFILES["coder-neon"];
  }
  if (hasToken("sol", "codex", "coder", "coding", "dev", "developer", "engineer", "backend", "implementer")) {
    return ROLE_IDENTITY_PROFILES["coder-sol"];
  }
  return ROLE_IDENTITY_PROFILES.default;
}

/**
 * Build a compact, high-signal Role Contract for initial task spawn (`isWarmResume: false`),
 * OR a 0–1 line delta reminder for warm-cache resumptions (`isWarmResume: true`, e.g. `colony_send`).
 */
export function buildRoleIdentityConstraint({
  role = "",
  name = "",
  expertTitle = "",
  sandbox = "",
  channel = "",
  taskTitle = "",
  isWarmResume = false,
  previousSandbox = "",
  previousRole = "",
  previousExpertTitle = ""
} = {}) {
  const cleanRole = String(role || "").trim();
  const cleanName = String(name || "").trim();
  const cleanCustomExpert = sanitizeExpertTitle(expertTitle);
  const resolvedExpert = resolveExpertTitle(cleanRole, cleanCustomExpert);
  const prevExpert = sanitizeExpertTitle(previousExpertTitle);
  const cleanSandbox = String(sandbox || "").trim().toLowerCase();
  const prevSandbox = String(previousSandbox || "").trim().toLowerCase();
  const prevRole = String(previousRole || "").trim().toLowerCase();
  const cleanChannel = String(channel || "").trim();
  const cleanTaskTitle = String(taskTitle || "").trim();

  if (isWarmResume) {
    const deltas = [];
    if (cleanSandbox && prevSandbox && cleanSandbox !== prevSandbox) {
      const sbDesc =
        cleanSandbox === "workspace-write"
          ? "已升权为 workspace-write（现可修改授权工作区文件）"
          : "已收紧为 read-only（仅限只读分析，禁止改文件）";
      deltas.push(`权限变更：${prevSandbox} → ${sbDesc}`);
    }
    if (cleanRole && prevRole && cleanRole.toLowerCase() !== prevRole) {
      const nextProfile = resolveRoleIdentityProfile(cleanRole);
      deltas.push(`角色切换为「${cleanRole}」：${nextProfile.persona}`);
    }
    if (cleanCustomExpert && prevExpert && cleanCustomExpert !== prevExpert) {
      deltas.push(`专家身份更新为「${cleanCustomExpert}」`);
    }
    if (deltas.length === 0) return "";
    return `【增量状态更新（延续既有角色约束与热缓存）】${deltas.join("；")}`;
  }

  const profile = resolveRoleIdentityProfile(cleanRole);
  const customRoleNote = cleanRole && profile.id === "default" ? `（自定义角色：${cleanRole}）` : "";
  const sandboxLine =
    cleanSandbox === "workspace-write"
      ? "workspace-write（仅修改分配文件，禁止越界改写无关代码）"
      : cleanSandbox === "read-only"
        ? "read-only（严格只读，禁止创建、修改或删除任何文件）"
        : "按任务边界执行（未明确授权写权限时保持只读）";

  const metaBits = [];
  if (cleanName) metaBits.push(`代号 @${cleanName}`);
  metaBits.push(`专家身份：${resolvedExpert}`);
  if (cleanTaskTitle) metaBits.push(`当前职责：${cleanTaskTitle}`);
  if (cleanChannel) metaBits.push(`频道 #${cleanChannel}`);
  const headerSuffix = `（${metaBits.join(" | ")}）`;
  const identityLead = cleanTaskTitle
    ? `你是「${resolvedExpert}」，现在需要完成「${cleanTaskTitle}」。`
    : `你是「${resolvedExpert}」。`;

  return [
    `【角色身份契约${headerSuffix}】`,
    `- 身份定位：${identityLead}${profile.persona}${customRoleNote}`,
    `- 职责与沙盒边界：${profile.scope} 当前沙盒：${sandboxLine}。严禁读取或泄露任何凭据文件。`,
    `- 质量与验证底线：${profile.qualityBar}`,
    `- 输出契约：${profile.outputContract} 引用前置看板条目用 #seq，不复述冗长上下文。`
  ].join("\n");
}

export function buildPromptRefinerInstruction(rawUserPrompt, projectHint = "") {
  const roleContract = buildRoleIdentityConstraint({
    role: "prompt-refiner",
    name: "prompt-refiner",
    sandbox: "read-only",
    channel: "plan"
  });
  return [
    roleContract,
    "",
    "【润色任务书要求】",
    "1. 严禁调用工具或读写文件；原样保留用户给出的文件路径、符号名、报错信息与硬性约束。",
    "2. 绝不臆造未提及的功能；明确区分【需求范围】与【非目标/不做项】，存在歧义写入【待确认项】。",
    "3. 直接输出紧凑中文 Markdown（≤450 字），包含 5 节：",
    "   - **核心目标**：1–2 句话界定最终交付物与完成态",
    "   - **关键约束与非目标**：技术栈、目录/权限、兼容性、性能红线及明确不改范围",
    "   - **拆解与分流建议**：建议走「直通单步 / 唤醒休眠蚁续修 / 标准并行规划」及可并行模块边界",
    "   - **验收标准**：可量化或可命令验证的通过判据",
    "   - **待确认项（若无则写无）**",
    projectHint ? `\n工作区背景提示：${projectHint}` : "",
    "\n--- 用户原始输入 ---",
    String(rawUserPrompt || "").trim()
  ].join("\n");
}

export function buildArchitectInstruction(refinedSpec, availableModelsSummary = "", roleConfig = null, options = {}) {
  const cfg = roleConfig ? normalizeRoleConfig(roleConfig) : buildDefaultRoleConfig();
  const r = cfg.roles;
  const fmt = (entry) => `${entry.engine}:${entry.model}${entry.effort ? ` (${entry.effort})` : ""}`;
  const roleContract = buildRoleIdentityConstraint({
    role: "architect",
    name: "architect",
    sandbox: "read-only",
    channel: "plan"
  });
  const dormantSummary =
    Array.isArray(options?.dormantAnts) && options.dormantAnts.length > 0
      ? `\n可优先复用的休眠工蚁（优先 colony_send 吃满 Prompt Cache）：${options.dormantAnts
          .map((a) => `@${a.name}[${a.role}/${a.engine}${a.session_id ? "/warm" : ""}]`)
          .join("、")}`
      : "";
  return [
    roleContract,
    "",
    `【规划模式与模型配置表（当前：${cfg.mode === "performance" ? "性能优先" : "节省优先"}，${cfg.mode === "performance" ? "高深度/旗舰优先" : "推荐全员 high 档位"}）】`,
    `- 提示词润色：\`${fmt(r["prompt-refiner"])}\`（DSH 仅限阶段 1 只读润色，绝不分配编码）`,
    `- 架构规划：\`${fmt(r.architect)}\``,
    `- 主力编码：原生 \`${fmt(r["coder-native"])}\` + Codex \`${fmt(r["coder-codex"])}\` 双轨并行`,
    `- 轻量杂活：\`${fmt(r["light-task"])}\` | 攻坚/终审：原生 \`${fmt(r["verifier-native"])}\` + Codex \`${fmt(r["verifier-codex"])}\``,
    `- 视觉/UI：\`${fmt(r["vision-ui"])}\` | 生图/改图：\`${fmt(r["image-gen"])}\``,
    `- 低额度替换：${cfg.lowQuotaFallback ? "已开启（周额度 <5% 或 5h <15% 自动切健康池；生图通道不参与文本替补）" : "已关闭"}`,
    "",
    "【高效编排与质量铁律】",
    "1. 只读定向调研必要文件，附 file:line 证据，不做盲目全仓扫描。",
    "2. 严格划分**互斥文件所有权**（禁止两只工蚁改同一文件）；合理控制工蚁数量，紧密耦合的小改合并为单切片，避免过度拆解。",
    "3. 相近模块/返修任务优先复用已有休眠工蚁（标注 `复用 @name` 走 `colony_send`）；仅在新领域或并行互斥切片时新建工蚁。",
    "4. 每条子任务必须给出极简单行 `taskTitle`（≤24 中文字，不含角色模板）、明确的非目标与可执行验收命令/判据，并在末波次安排独立只读 `verifier` 交叉验收。",
    "5. 符号锚点预定位（防大文件盲扫超时）：对派给外部 CLI 工蚁（Codex）的切片，在分工表或简报中注明关键文件的 `file:start-end` 行段与核心符号名，避免 Turn 1 盲目全文件扫描拖慢推理。",
    "6. 上下文卫生：后续派活仅传递目标/独占文件/符号锚点/非目标/验收标准与 `#seq` 引用，不复制粘贴大段原文。",
    "",
    "【输出格式（紧凑 Markdown）】",
    "### 1. 总体架构与关键决策（含跨模块接口契约与风险点）",
    "### 2. 子任务分工表（列：任务ID | 极简 taskTitle | 新建/复用@name | 独占文件边界 | 引擎与模型 | 沙盒 | 验收标准）",
    "### 3. 并行波次与验证门禁（Wave 1 并行实现 → Wave 2 交叉终审与回归命令）",
    availableModelsSummary ? `\n可用模型与实时额度参考：${availableModelsSummary}` : "",
    dormantSummary,
    "\n--- 已润色任务书 ---",
    String(refinedSpec || "").trim()
  ].join("\n");
}
