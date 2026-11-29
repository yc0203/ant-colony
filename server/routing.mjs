// Ant Colony v1.3 Model Catalog, Role Routing Matrix & Quota-Aware Scheduling
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_MAX_CODEX_CONCURRENCY = 3;
export const HARD_MAX_CODEX_CONCURRENCY = 4;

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
    note: "默认使用 Antigravity 原生 Gemini 4 Carbon 制定架构方案并按余量分工（不再默认使用昂贵的 gpt-6.2-astra，仅显式指定时启用）。"
  },
  "coder-sol": {
    label: "主力执行蚁 (Codex Sol Coder)",
    shortTag: "核心编码",
    engine: "codex",
    model: "gpt-6.2-sol",
    effort: "medium",
    sandbox: "workspace-write",
    note: "高频主力编码与模块实现，500k 上下文、速度快且质量稳；并发写代码时建议启用 worktree 隔离。"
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
    codexAlternative: "gpt-6.2-sol",
    codexAlternativeEffort: "high",
    optionalEscalation: "gpt-6.2-astra",
    note: "疑难算法、并发缺陷、复杂重构攻坚，默认使用 Antigravity Gemini 4 Hydrogen（Codex 备选 gpt-6.2-sol high；gpt-6.2-astra 仅显式点名使用）。"
  },
  "vision-ui": {
    label: "视觉排查蚁 (Vision / UI)",
    shortTag: "视觉排查",
    engine: "codex",
    model: "gpt-6.1-terra",
    effort: "medium",
    sandbox: "read-only",
    note: "截图核对、UI 布局与多模态排查。"
  },
  verifier: {
    label: "验收审查蚁 (Verifier / Reviewer)",
    shortTag: "代码审查",
    engine: "native",
    model: "gemini-4-hydrogen-high",
    effort: "high",
    sandbox: "read-only",
    codexAlternative: "gpt-6.2-sol",
    codexAlternativeEffort: "high",
    optionalEscalation: "gpt-6.2-astra",
    note: "只读交叉审查 diff、边界条件、安全隐患与测试结果，默认 Gemini 4 Hydrogen（Codex 备选 gpt-6.2-sol high），绝不与作者同改一个文件。"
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
    return models
      .filter((m) => m && m.slug && m.visibility !== "hide")
      .map((m) => ({
        slug: m.slug,
        displayName: m.display_name || m.slug,
        contextWindow: m.context_window || null,
        defaultEffort: m.default_reasoning_level || "medium",
        efforts: Array.isArray(m.supported_reasoning_levels)
          ? m.supported_reasoning_levels.map((r) => (typeof r === "string" ? r : r.effort)).filter(Boolean)
          : ["low", "medium", "high"]
      }));
  } catch {
    return [
      { slug: "gpt-6.2-sol", displayName: "GPT-6.2-Sol", contextWindow: 500000, defaultEffort: "low", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"] },
      { slug: "gpt-6.2-astra", displayName: "GPT-6.2-Astra", contextWindow: 272000, defaultEffort: "low", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"] },
      { slug: "gpt-6.1-terra", displayName: "GPT-6.1 Terra", contextWindow: 500000, defaultEffort: "low", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"] },
      { slug: "gpt-6-luna", displayName: "GPT-6-Luna", contextWindow: 272000, defaultEffort: "medium", efforts: ["low", "medium", "high", "xhigh", "max"] }
    ];
  }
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
export function computeQuotaAwareRouting(quotas = null) {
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

  // Dynamic quota-aware Architect selection (never hardcoded to Carbon when another pool is clearly healthier;
  // never defaults to expensive gpt-6.2-astra)
  let preferredArchitect = {
    engine: "native",
    model: "gemini-4-carbon-high",
    effort: "high",
    reason: "Gemini 池充裕或额度未同步，优先使用 Gemini 4 Carbon 规划"
  };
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
  const shouldShiftArchitect =
    geminiInfo.tier === "tight" ||
    (geminiWindow === "7d" && geminiInfo.tier !== "abundant") ||
    (geminiInfo.tier === "moderate" && (claudeLeadsGemini || codexLeadsGemini));

  if (shouldShiftArchitect) {
    const claudeUsable = claudeInfo.remainingPct !== null && claudeInfo.tier !== "tight";
    const codexUsable = codexInstalled && !codexBroken && codexInfo.remainingPct !== null && codexInfo.tier !== "tight";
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
    thresholds: { abundantMinPct: 60, moderateMinPct: 25 },
    preferredPool,
    preferredArchitect,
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

export function buildArchitectInstruction(refinedSpec, availableModelsSummary = "") {
  return [
    "你是蚁群（Ant Colony）的【方案规划蚁（Architect）】，默认运行在 Gemini 4 Carbon，负责基于已润色的需求任务书制定清晰、可并行执行的工程方案并按三家实时额度分配工蚁模型。",
    "规则：",
    "1. 只读分析当前工作区必要文件（严禁修改文件）。",
    "2. 拆分互不重叠的子任务（禁止两只工蚁修改同一个文件）；简单任务无需过度拆解，保证整体效率。",
    "3. 遵循“额度多的多承担”原则，为每个子任务指派最合适的执行模型：",
    "   - 常规主力编码/模块实现 → 优先 `native:gemini-4-neon-high` 与 `codex:gpt-6.2-sol (medium)`",
    "   - 高难算法/深度排错/复杂重构 → 默认 `native:gemini-4-hydrogen-high`（Codex 备选 `codex:gpt-6.2-sol (high)`；除非用户明确点名，不要默认选昂贵的 `gpt-6.2-astra`）",
    "   - 视觉/UI 排查 → `codex:gpt-6.1-terra (medium)`",
    "   - 独立只读 Code Review / 验收 → 默认 `native:gemini-4-hydrogen-high`（Codex 备选 `codex:gpt-6.2-sol (high, read-only)`）",
    "   - 注意：DSH DeepSeek Flash 严格仅用于阶段 1 提示词改写，绝不分配编码任务。",
    "4. 输出紧凑结构化 Markdown：包含【总体架构与关键决策】、【子任务分工表（任务ID / 任务标题 / 负责文件 / 推荐引擎与模型 / 权限 / 验收标准）】、【执行顺序与并行批次】。",
    availableModelsSummary ? `\n可用模型与实时额度参考：${availableModelsSummary}` : "",
    "\n--- 已润色任务书 ---",
    String(refinedSpec || "").trim()
  ].join("\n");
}
