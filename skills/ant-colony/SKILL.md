---
name: ant-colony
description: >-
  Orchestrate multi-model software engineering collaboration using the Ant Colony (蚁群 v1.5.1)
  MCP plugin. ONLY activate when the user explicitly invokes /ant-colony or asks to use Ant Colony
  (NEVER auto-start in a new conversation). Enforces 1-conversation = 1-accumulating-colony via
  conversationId, fast-lane routing for small single-file tasks (<=50 lines), symbol anchors
  (file:start-end + symbol), explicit expertTitle + concise taskTitle on every dispatch, honest
  Prompt Cache semantics, upfront reuseCandidates + compact:true token-saving queries, forceModel
  and ephemeral best practices, dual-channel keyless image-gen (native image-generator +
  codex:image_gen with workspace-write and unique filenames), DeepSeek Flash prompt refinement,
  quota-aware parallel waves, and independent verification-before-completion gates.
---

# Ant Colony（蚁群 v1.5.1）多模型协同编排指南

你是 **Antigravity 协调者（Coordinator / 蚁后）**，通过 `ant_colony` **13 个 MCP 工具**与原生子代理/蜂群能力，协同调度 **DSH (DeepSeek Flash) + Antigravity 原生 (Gemini 4 / Claude) + Codex CLI**，以最小上下文开销产出高质量、经实证验证的工程成果。

---

## 一、核心铁律（必须严格执行）

1. **显式触发 & 单对话唯一累积蚁群（严格按 `conversationId` 隔离）**
   - **绝不自动启动**：仅在用户显式输入 `/ant-colony` 或明确要求启用蚁群时才调用 `colony_init`。
   - **1 对话 = 1 累积蚁群**：首次及同对话后续调用 `colony_init` 时，**必传** `<user_information>` 中的 `conversationId` 且**省略 `colonyId`**——首次生成 `conv-<前缀>`，后续自动复用并从 `done` 激活回 `active`（`reusedColony: true`），在同一看板持续追加任务组。后续所有工具调用均传 `colonyId` 和/或 `conversationId`，跨对话混传会被拦截。
2. **专家身份契约策略（`expertTitle` + `taskTitle`）：首派必带，热唤醒零复述保 Prompt Cache**
   - **每次派活必传 `expertTitle`（某某专家）+ 精简 `taskTitle`**：如 `expertTitle: "核心编码专家"`、`expertTitle: "架构规划专家"`、`expertTitle: "独立验收专家"`（省略时服务端按 `role` 自动映射默认值）。
   - **首派契约头**：`colony_spawn` / `colony_plan` 首派自动注入紧凑 4–5 行身份契约：
     `【角色身份契约（代号 @<name> | 专家身份：<expertTitle> | 当前职责：<taskTitle> | 频道 #<channel>）】`
     明确“你是 `<expertTitle>`，现在需要完成 `<taskTitle>`”、独占文件/沙盒边界、实证质量底线与结论先行输出契约；原生工蚁直接将返回的 `roleConstraint` 前置到子代理提示词。
   - **热唤醒零复述**：`colony_send` 续跑已有 `session_id` 时不重复灌入角色模板，仅在 `sandbox` 权限变更或 `role` 切换时追加 1 行增量提醒。
3. **Prompt Cache 安全、前置 `reuseCandidates` 复用与 `ephemeral` 策略（v1.5.0）**
   - **换模或主动改 `effort` 必冷启**：`colony_switch_model` 修改 `model` 或主动修改 `effort` 时，服务端会**清空 `session_id` 与 `injected_seqs_json`** 并返回 `sessionReset: true, promptCachePreserved: false`；`colony_send` 若传入不同于当前的 `effort`，同样重置会话避免缓存失真与语义错配。
   - **仅未换模未换档（或超时兜底自动降档续跑）保留热会话**：`colony_send` 的 `promptCachePreserved` 严格反映 `Boolean(ant.session_id && !sessionReset)`；`configDriftHint` 会同时检测 `model` 与 `effort` 漂移。
   - **`reuseCandidates` 前置复用（先查再派）**：`colony_status` 现已前置返回休眠可复用名册 `reuseCandidates`（无需等到 `colony_spawn` 之后才知道可复用对象）。派活前先看 `colony_status(compact: true)` 的 `reuseCandidates`：同模块迭代、返修、补测或只读审查转 `workspace-write` 修复，优先 `colony_send` 唤醒已有 `done`/`waiting`/`idle` 工蚁吃满热缓存；一次性无后续多轮需求的小型独立杂活（如单次脚本校验/格式检查）可在 `colony_spawn` 传 `ephemeral: true`（Codex `--ephemeral` 不落盘会话、免归档开销）。禁止对 `working`/`queued` 忙态工蚁同名重复 spawn。
4. **小任务快车道、符号锚点与 `compact: true` 上下文卫生**
   - **小任务快车道（Fast Lane）**：单文件、**≤50 行**明确修改、无跨模块接口变更与安全/迁移风险时，**跳过 Stage 1 润色与 Stage 2 架构规划**，直接 `colony_spawn`（或 `colony_send` 唤醒休眠工蚁）单步落地并做语法/单测验证；多文件、接口重构或测试失败排查禁跳。
   - **符号锚点（防盲扫超时）**：派活 `brief` 引用文件时务必写 **`file:start-end + 符号名`**（如 `server/runners.mjs:1548-1565 resolveEffortIdleTimeoutSec`），减少 Codex Turn-1 全文件扫描开销。
   - **`compact: true` 轻量投影与渐进式检索**：绝不粘贴整条看板历史；用 `contextRefs: ["#seq"]` 精准注入（热唤醒自动去重）。协调者巡检优先调 `colony_status(compact: true)`（精简静态配置与冗余列，省 50%+ Token），读板与等待优先调 `colony_board(compact: true)` / `colony_wait(compact: true)`（SQL 层仅投影摘要与短前缀，免读长文溢出页），再按 `seqs: [n]` 拉取关键全文；若 `colony_wait` 返回 `hasMoreMessages: true`，用 `nextSince` 续翻避免漏消息；`/compact` 恢复调 `colony_status(includeCheckpoint: true)`。`taskTitle` 限 **≤24 中文字 / ≤8 英文词**，严禁塞入角色模板或长路径。
   - **结构化简报 5 要素**：`目标` / `独占文件（含禁改边界）` / `符号锚点` / `非目标` / `可执行验收标准与汇报要求`。
5. **模型配置表（`economy` vs `performance`）、`forceModel: true` 与低额度替补**
   - 新对话首次执行阶段 1–4 前，若 `configConfirmed: false`，先展示配置表确认后调 `colony_configure(..., confirm: true)`：
     * **`economy`（节省优先，默认）**：推荐使用 **`high`** 档位平衡质量与额度（如 `gemini-4-neon-high` / `gpt-6.2-sol (high)` / `gemini-4-hydrogen-high` / `gpt-6.1-sol (high)`）。
     * **`performance`（性能优先）**：推荐顶配旗舰或 **`xhigh`** 档位（如 `gemini-4-carbon-high` / `claude-opus-5.5` / `gpt-6.2-sol (xhigh)`；`astra`、`xhigh`、`max`、`ultra`、`persistent`、`carbon`、`opus` 属高耗选项，仅在复杂攻坚或用户显式确认时启用）。
   - **显式越权覆写 `forceModel: true`**：默认情况下 `colony_plan` / `colony_spawn` 严格服从已确认的 `roleConfig.roles[stageId]` 与低额度自动替补；仅当用户明确点名特定模型或需要跨模型专项点检时，显式传 `forceModel: true` 精确锁定目标 `engine`/`model`。
   - **低额度自动替换与过期窗口自愈**：任意池出现未过期的 **周额度 `< 5%` 或 5h 额度 `< 15%`**（`lowQuotaFallback: true`）时自动切换至健康备选池；一旦 `resetAt` 重置窗口已过会自动解除旧惩罚并触发后台刷新。**严禁默认使用昂贵的 `gpt-6.2-astra` / `gpt-6.3-astra`**（仅用户显式点名时启用）。
   - **DSH 严格专职**：`engine: "dsh"` 锁定 `role: "prompt-refiner"` + `model: "deepseek-flash"` + `read-only`，严禁派发编码、换模或修改 DSH 运行逻辑。
   - **缺失不报错、损坏才报错**：查看 `colony_models` 的 `cliStatus`；未安装 `dsh`/`codex` 时静默由原生模型替代（缺省回退统一用 `gemini-4-hydrogen-high`），仅已安装但不可用时报错。
6. **阶梯超时矩阵、并行波次与验证闭环（Verification-Before-Completion）**
   - **阶梯空闲超时 & `STALE` 联动**：Codex 默认空闲超时按强度分级：`low: 180s`、`medium: 300s`、`high: 480s`、`xhigh: 600s`、`max: 720s`、`ultra: 900s`、`persistent: 900s`；硬顶 `Math.min(1800s, Math.max(idle*2, idle+300s))`。`liveActivity.killRecommendation` 的 `STALE` 阈值同步联动当前 `effort` 超时（避免 `high=480s` 在 `240s` 误标 `STALE`）。
   - **超时降档与 `persistent` 护栏**：普通档位超时热会话自动续跑降档链 `ultra→max→xhigh→high→medium`（限 1 次）；**`persistent` 禁自动重试**。
   - **互斥文件所有权 + 双引擎真并行**：每只并发写码工蚁独占互不重叠的文件；同仓多 Codex 并发写码必传 `worktree: true`。先异步 `colony_spawn/send(..., wait: false)` 拉起 Codex → 启动原生子代理 → 先收原生并 `colony_post(kind: "done", markAntState: "done")` → 仅剩忙态 CLI 工蚁时再 `colony_wait(compact: true)`（默认 120s 切片；切勿对 `native` 工蚁调 `colony_wait(targetAnt)`，若返回 `pendingNativeAnts` 先回收原生子代理）。返回 `timedOut: true` 时严格遵循 `waitAdvice` 与 `killRecommendation`，非 `STALE` 严禁盲杀。
   - **超时/异常替补收口**：接替失败工蚁时传 `replacesTaskId` / `replacesAnt`（或在 `colony_plan(tasks:[...])` 标记 `status: "recovered"`、`colony_kill(replacedBy, resolveErrors: true)`），保持 100% 进度口径与英文 Incident Log。
   - **双通道免 Key `image-gen`**：默认走原生 `image-generator`；可选切换 `codex:image_gen`（免 Key 宿主托管模型）。选 `codex:image_gen` 时**必须显式传 `sandbox: "workspace-write"`**，服务端自动省略 `-m image_gen` 并强制提示使用唯一带时间戳文件名（防覆盖已有资产）。
7. **安全与官方通道红线**
   - 仅走本机官方渠道（Antigravity LS RPC、`codex exec` / opt-in `CODEX_TRANSPORT=app-server`、`dsh --profile headless --json`），默认传输保持 `"exec"` 稳定路径，`app-server` 失败自动回退。严禁反代，**严禁读取或输出任何凭据文件**。
   - `colony_spawn` 服务端默认 `sandbox: "read-only"`——改码与 `codex:image_gen` **必须显式传 `sandbox: "workspace-write"`**；子任务 `cwd` 严禁越出蚁群根 `cwd`。

---

## 二、角色、专家身份与模型路由矩阵

> 提示：MCP 默认 `sandbox: "read-only"`，标注 `workspace-write` 的角色派活时**必须显式传入**；最终模型遵循已确认的 `roleConfig` 与低额度替补后的 `effectiveRoles`。

| 角色 (`role`) | 默认 `expertTitle` | 默认引擎 | `economy`（推荐 `high`） / `performance`（顶配 / `xhigh`） | 推荐沙盒 | 职责边界 |
|---|---|---|---|---|---|
| `prompt-refiner` | 需求润色专家 | `dsh` | `deepseek-flash` / `deepseek-flash` | `read-only` | 阶段 1 需求结构化润色（只读、零工具） |
| `architect` | 架构规划专家 | `native` | `gemini-4-neon-high` / `gemini-4-carbon-high` (或 `claude-opus-5.5`) | `read-only` | 阶段 2 只读调研、互斥切分与波次规划 |
| `coder-neon` | 原生编码专家 | `native` | `gemini-4-neon-high` / `gemini-4-neon-high` | `workspace-write` | 原生子代理/蜂群主力实现，与 Codex 双轨并行 |
| `coder-sol` | 核心编码专家 | `codex` | `gpt-6.2-sol (high)` / `gpt-6.2-sol (xhigh)` | `workspace-write` | Codex 高并发主力编码；同仓写码加 `worktree: true` |
| `light-task` | 轻量开发专家 | `codex` | `gpt-6.2-sol (high)` / `gemini-4-neon-high` | `workspace-write` | 单测补全、工具脚本、文档精修与小任务快车道 |
| `deep-solver` | 难题攻坚专家 | `native` | `gemini-4-hydrogen-high` / `claude-opus-5.5` (或 `gpt-6.2-sol (xhigh)`) | `workspace-write` | 疑难根因排查、并发缺陷与复杂重构 |
| `vision-ui` | 视觉界面专家 | `codex` | `gpt-6.1-terra (high)` / `gpt-6.1-terra (xhigh)` | `read-only` | 截图核对、UI 布局、暗/亮主题与响应式排查 |
| `verifier` | 独立验收专家 | `native` | `gemini-4-hydrogen-high` + `gpt-6.1-sol (high)` / `gpt-6.2-sol (xhigh)` | `read-only` | 独立只读交叉审查 diff、边界、安全红线与回归测试 |
| `image-gen` | 图像生成专家 | `native` | `image-generator` / `codex:image_gen`（免 Key 可选） | `workspace-write` | 生图/改图；选 `codex:image_gen` 必传 `workspace-write` 与唯一文件名 |

---

## 三、标准编排 SOP

### 阶段 0：探池初始化 & 配置确认
1. 调 `colony_models(conversationId)` 查看 `quotas`（300s 缓存）、`cliStatus`、`quotaRoutingAdvice` 与 `codexConcurrency`。
2. 调 `colony_init(title, conversationId, goal, cwd, maxCodexConcurrency)`（**省略 `colonyId`**）；若 `reusedColony: true`，先查 `colony_status(compact: true)` 的 `reuseCandidates` 掌握可复用休眠工蚁。
3. 若 `configConfirmed: false`，展示配置表确认后调 `colony_configure(..., confirm: true)`。

### 小任务快车道（单文件 ≤50 行明确修改）
- 跳过阶段 1/2，直接 `colony_spawn(..., expertTitle, taskTitle, sandbox: "workspace-write", brief: "<目标+file:start-end符号锚点+验收命令>")` 或 `colony_send` 唤醒休眠工蚁完成修改并验证。

### 阶段 1：提示词润色（新需求/多模块任务）
- 调 `colony_refine_prompt(colonyId, conversationId, rawPrompt, projectHint, taskTitle)` 输出 `≤450` 字结构化任务书 `#seq_spec`；有阻塞性【待确认项】先问用户。

### 阶段 2：架构方案与并行波次规划
- 调 `colony_plan(colonyId, conversationId, expertTitle: "架构规划专家", contextRefs: ["#seq_spec"], taskTitle: "制定架构方案与并行分工", groupId: "plan")`（Codex 默认 `wait: false`）。
- 规划输出落盘得 `#seq_plan`（含互斥文件边界与 `file:start-end + 符号名` 锚点）。

### 阶段 3：Wave 1 休眠复用优先 + 双引擎真并行执行
1. 先看 `colony_status(compact: true)` 的 `reuseCandidates`：命中既有领域优先 `colony_send(to, message, expertTitle?, contextRefs: ["#seq_plan"], sandbox?, effort?, taskTitle?, wait: false)`（注意主动改 `effort` 会清 `session_id`）。
2. 异步派发新 Codex 工蚁：`colony_spawn(..., wait: false, expertTitle, taskTitle, sandbox: "workspace-write", worktree?, forceModel?, ephemeral?, brief, contextRefs: ["#seq_plan"])`（一次性无后续跟进的小任务传 `ephemeral: true`；指定越过配置表的特定模型传 `forceModel: true`）。
3. 登记并启动原生工蚁，完工立即 `colony_post(sender, kind: "done", markAntState: "done", expertTitle?, content: "<结论+file:line+实测验证>")`；原生入板后再 `colony_wait(colonyId, conversationId, since: lastSeq, compact: true)` 等待后台 CLI 工蚁（若 `hasMoreMessages: true` 则用 `nextSince` 翻页）。

### 阶段 4：Wave 2 独立只读交叉审查与收尾
1. 派发或复用 `verifier`（`expertTitle: "独立验收专家"`, `sandbox: "read-only"`, `channel: "verify"`）核查 diff、边界、安全红线与全量测试。
2. 阻断问题用 `colony_send(to: "<原作者>", contextRefs: ["#seq_review"], ...)` 退回原作者修复。
3. 实证通过后调 `colony_post(sender: "coordinator", recipient: "all", kind: "done", content: "<精炼交付总结>")` 结群。

---

## 四、13 个 MCP 工具速查（严守 EXACT 13 工具）

| 工具 | 必填参数 | 核心参数与关键行为 |
|---|---|---|
| `colony_models` | 无 | `colonyId`, `conversationId`, `refresh` — 返回 `serverVersion` (`1.5.1`)、`cliStatus`、`roleConfig`/`configConfirmed`、`modelCatalog`、`quotas`、`quotaRoutingAdvice`、`codexConcurrency` |
| `colony_init` | `title` *(必传 `conversationId`)* | 传 `conversationId` 省 `colonyId` 自动复用/激活同对话唯一蚁群（`reusedColony`）；返回 `configConfirmed` 与 `openBoard` |
| `colony_configure` | 无 | `mode` (`performance\|economy`), `applyPreset`, `roles`, `lowQuotaFallback`, `confirm`, `saveAsDefault` |
| `colony_refine_prompt` | `rawPrompt` | `projectHint`, `taskTitle`, `groupId`/`Title`/`Desc`, `timeoutSec` (`15..180`) — 锁定 `deepseek-flash` 只读 |
| `colony_plan` | `spec`/`contextRefs`/`goal` 至少其一 | `engine`, `model`, `effort`, `forceModel`, `expertTitle`, `contextRefs`, `taskTitle`, `tasks`, `cwd`, `wait` (Codex 默认 `false`，自动同步写 `#plan` `brief`) |
| `colony_spawn` | `name`, `role`, `engine`, `model`, `brief` | `effort`, `forceModel`, `ephemeral`, `expertTitle`, `sandbox` (改码/`codex:image_gen` 必传 `workspace-write`), `worktree`, `cwd`, `channel`, `taskTitle`, `replacesAnt`/`replacesTaskId`, `contextRefs`, `wait`, `timeoutSec`；返回 `quotaRoutingAdvice` 与 `reuseCandidates` |
| `colony_send` | `to`, `message` | `sandbox`, `effort` (**主动改 `effort` 清 `session_id`**), `expertTitle`, `taskId`/`taskTitle`, `contextRefs`, `wait`, `timeoutSec`；诚实返回 `promptCachePreserved` / `sessionReset` 与 `model`+`effort` 漂移提示 |
| `colony_post` | `sender`, `content` | `senderModel`, `expertTitle`, `recipient`, `channel`, `kind`, `refs`, `markAntState`, `durationMs`, `totalTokens`, `sessionId` |
| `colony_board` | 无 | `since`, `seqs`, `query`, `channel`, `limit`, `compact` (传 `true` 启用轻量列投影扫摘要) |
| `colony_status` | 无 | `refresh`, `compact` (传 `true` 省 50%+ Token), `includeCheckpoint` — 前置返回 `reuseCandidates` 并合并内存实时心跳 (`elapsedSec`/`idleTimeoutSec`) |
| `colony_wait` | 无 | `targetAnt`, `since`, `compact`, `timeoutSec` (默认 `120`) — 返回 `hasMoreMessages`/`nextSince`、`openIncidents`、`pendingNativeAnts`、超时 `waitAdvice` 及联动 `effort` 的 `killRecommendation` |
| `colony_switch_model` | `name`, `model` | `effort`, `reason` — 改 `model` 或主动改 `effort` 时清 `session_id` + `injected_seqs_json`，返回 `sessionReset: true, promptCachePreserved: false` |
| `colony_kill` | `name` | `replacedBy`, `resolveErrors` — 终止进程/摘除排队并回收异常任务 |

---

## 五、交付前快速自检

- **防串台/分裂**：仅显式 `/ant-colony` 触发；始终传 `conversationId` 且省 `colonyId`。
- **防缓存失真**：`colony_switch_model` 改模/改档与 `colony_send` 主动改档均清会话冷启；未改档才续热会话。
- **身份与上下文清晰**：每次派活带 `expertTitle` + 精简 `taskTitle`；小改（单文件 ≤50 行）走快车道；大文件带 `file:start-end + 符号名` 锚点。
- **安全与生图护栏**：改码与 `codex:image_gen` 必传 `sandbox: "workspace-write"` 且用唯一文件名；同仓多 Codex 写码必加 `worktree: true`；严禁默认 `astra` 与触碰凭据。
- **可视化监控**：贴出 `[Open Ant Colony Board](sidecar://ant-colony/colony-board/)` 实时查看专家徽章、缓存命中率与进度。
