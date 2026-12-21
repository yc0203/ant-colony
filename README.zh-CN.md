<div align="center">

**简体中文** · [English](README.md)

<img src="assets/logo.svg" alt="Ant Colony logo" width="84" />

# Ant Colony

**Google Antigravity 插件 — 三引擎协同编排 · 休眠复工吃满缓存 · 实时额度加权 · 零依赖零反代**

零第三方依赖 · 仅走官方 CLI 与原生 RPC · 内置实时 Sidecar 看板

[![License: MIT](https://img.shields.io/badge/License-MIT-10b981.svg)](LICENSE)
[![Version v1.5.1](https://img.shields.io/badge/Version-v1.5.1-f59e0b.svg)](plugin.json)
[![Node.js 22.16+ or 24+](https://img.shields.io/badge/Node.js-22.16%2B_(22.x)_or_24%2B-38bdf8.svg)](plugin.json)
[![Zero Dependencies](https://img.shields.io/badge/Dependencies-Zero-3b82f6.svg)](server/mcp-server.mjs)
[![Official CLIs Only](https://img.shields.io/badge/Channel-Official%20CLI%20Only-22c55e.svg)](SECURITY.md)
[![Security Policy](https://img.shields.io/badge/Security-Policy-818cf8.svg)](SECURITY.md)

[为什么叫 Ant Colony](#为什么叫-ant-colony) · [界面预览](#界面预览) · [安装与配置](#安装与配置) · [使用示例](#使用示例) · [更新日志](#更新日志) · [友情链接](#友情链接) · [安全说明](SECURITY.md)

</div>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/architecture-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/architecture-light.svg" />
    <img alt="Ant Colony architecture" src="assets/architecture-dark.svg" width="860" />
  </picture>
</p>

<p align="center">
  <img alt="Ant Colony 四阶段仿生协作流水线与休眠唤醒循环" src="assets/colony-pipeline.svg" width="860" />
</p>

---

## 为什么叫 Ant Colony？

自然界中，单只蚂蚁力量有限，但蚁群却能凭借 **精准工种分工、极简信息素传递、休眠节能与动态觅食** 完成复杂协作工程。**Ant Colony** 把这套仿生机制引入 **Google Antigravity**，在同一座按对话隔离的工作区中协调 **DeepSeek Flash**、**Antigravity 原生 Gemini 4（Carbon / Neon / Hydrogen）** 与 **OpenAI Codex CLI（`gpt-6.2-sol` / `gpt-6.1-terra`）** 高效作战。

在普通对话中它 **绝不自动启动**——只有当你明确输入 `/ant-colony` 时才会激活整座蚁群：

### 1. 精细工种分工，告别杀鸡用牛刀
阶段 1 由 **DeepSeek Flash**（只读 `--json` 计量）专职将模糊需求润色成结构化工程任务书；阶段 2 默认交给高性价比强规划的 **Gemini 4 Carbon** 拆分互斥文件边界，**默认告别昂贵的 `gpt-6.2-astra`**。

### 2. 三家实时额度感知 + 双引擎无阻塞真并行
`server/quota.mjs` 静默采集 **Antigravity**（Gemini / Claude 双池）、**Codex CLI**（5h / 7d 双窗口）与 **DSH** 按量状态（300s 缓存，零黑框弹窗）。哪家剩余额度高就自动多分担并行切片——Codex 最高 3–4 路并发（支持 `--worktree` 物理隔离）与 Antigravity 原生子代理双轨推进。

### 3. 休眠工蚁原地唤醒，吃满 Prompt Cache
工蚁完工后进入 **0 Token 消耗**的 `done` 休眠态（界面自动置灰），但完整留存私有上下文（Codex `session_id` / 原生子代理会话）。遇到相近需求、补测或返修时，通过 `colony_send` 原地唤醒同一只工蚁并恢复全彩高亮，**吃满 Prompt Cache 前缀缓存**——甚至支持将只读审计工蚁原地升权为 `workspace-write` 直接修代码。

### 4. 单对话持续叠加，跨对话 100% 物理隔离
每个对话拥有唯一且严格绑定 `window.sidecar.conversationId` 的累积蚁群。新开对话框永远是干净空态，绝不串台；同一对话内多轮输入 `/ant-colony` 会自动将原有蚁群从 `done` 复亮回 `active`，并在同一块看板上继续叠加可收起的工作流任务组。

> [!NOTE]
> **零前置 CLI 也能跑 · 内置一键更新**：即使本机尚未安装 `codex` 或 `dsh` CLI，Ant Colony 也会自动切换为 Antigravity 原生模型（Gemini / Claude）无报错运行；看板顶部同时内置 GitHub 版本检查与一键更新开关。

---

## 界面预览

<p align="center">
  <a href="assets/demo.mp4" title="点击查看/下载 42 秒完整有声高清 MP4 视频">
    <img src="assets/demo-preview.webp" alt="Ant Colony v1.3 宣传演示 — 三引擎协同、实时看板、蜂巢拓扑与休眠唤醒" width="840" />
  </a>
</p>
<p align="center"><sub><b>42 秒动态宣传演示</b> — 页面内自动循环播放全彩动态预览，点击画面即可打开或下载完整有声 H.264 高清视频（<a href="assets/demo.mp4"><code>assets/demo.mp4</code></a>，3.8 MB）。</sub></p>

---

## 安装与配置

**使用前提**：
- **Google Antigravity**（App / IDE 或 `agy` CLI）
- **Node.js 22.16+（22.x）或 24+**（依赖内置 `node:sqlite`，免 `npm install`）
- **可选官方 CLI**：`@openai/codex` CLI 与 `@deepseek-ai/dsh` CLI（`headless` 模式）。未安装其中之一时自动优雅降级至 Antigravity 原生池运行，不会报错阻塞。

### 方式一：发给 Antigravity Agent 自动安装并配置（推荐）

直接复制下面这段指令发给 **Antigravity 对话框**：

```text
请帮我从 https://github.com/yc0203/ant-colony 安装并配置 Ant Colony 插件到全局插件目录（~/.gemini/config/plugins/ant-colony）：
1. 检查本机 Node.js 版本是否 >= 22.16（需要内置 node:sqlite）。
2. 通过 `agy plugin install https://github.com/yc0203/ant-colony` 安装（若未安装 agy CLI，则直接 `git clone https://github.com/yc0203/ant-colony ~/.gemini/config/plugins/ant-colony`）。
3. 先主动询问我是否已安装或需要配置 `codex` CLI、`dsh` CLI（DeepSeek Flash）或其他 Agent CLI（以及是否需要指定 `CODEX_INSTALL_DIR` / `CODEX_HOME` / `DSH_INSTALL_DIR` 等路径；严禁读取任何 auth/凭据文件），并检测对应 CLI 状态：
   - 把自定义路径以 JSON 字符串写入 `~/.gemini/antigravity/plugin_data/ant-colony/local-config.json`。切勿为本机路径直接修改仓库里的 `mcp_config.json` 或 `sidecars/colony-board/sidecar.json`，以免一键更新或热加载时发生冲突。
   - 如果本机未安装其中某项 CLI：**切勿报错**，直接告知会自动使用 Antigravity 原生模型（Gemini / Claude）替代运行；
   - 仅当检测到本机**存在**该 CLI 可执行文件、但实测**无法正常使用**时，才报错并给出排查建议。
4. 运行 `node --test ~/.gemini/config/plugins/ant-colony/tests/smoke.test.mjs`，确认全部 16 项测试通过且 stderr 为 0 字节。
5. 完成后提醒我重启/重载 Antigravity 窗口，以激活 `ant_colony` MCP 服务和右侧「Ant Colony」面板。
```

### 方式二：终端一行命令安装

```bash
# 通过 Antigravity CLI 一键安装
agy plugin install https://github.com/yc0203/ant-colony

# 或直接克隆到全局插件目录
git clone https://github.com/yc0203/ant-colony ~/.gemini/config/plugins/ant-colony
```

### 方式三：本地回归自检

```bash
node --test ~/.gemini/config/plugins/ant-colony/tests/smoke.test.mjs
```

预期输出：**16/16 全部通过、退出码 0、0-byte stderr**。安装或更新后请重启或重载 Antigravity 窗口以激活最新 MCP 服务。

---

## 使用示例

在任意对话中通过 `/ant-colony` 显式调用：

- **完整四阶段多模型并行开发**：
  > `/ant-colony` 为当前项目新增 JWT 刷新令牌与前端 401 自动无感续期。先用 DeepSeek Flash 润色需求，再用 Gemini 4 Carbon 规划方案并按实时额度并行分工实现，最后独立审查。

- **同对话休眠工蚁复用 + 原地升权修复（吃满 Prompt Cache）**：
  > `/ant-colony` 唤醒刚才做后端只读审计的那只 Codex 工蚁，直接把查出的并发竞态修掉，再让接口工蚁补一个防重放单测。

- **跨模型并行只读 Code Review**：
  > `/ant-colony` 对当前仓库未提交改动执行并行交叉审查（`Gemini 4 Hydrogen` 审架构与边界，`Codex gpt-6.2-sol high` 审并发与安全）。

---

## 参考与配置

<details>
<summary><b>模型角色路由矩阵 & 13 个 MCP 工具（点击展开）</b></summary>

| 角色 | 节省模式默认（`high`） | 性能模式默认 | 默认沙盒 | 核心职责 |
| :--- | :--- | :--- | :---: | :--- |
| `prompt-refiner` | DSH · `deepseek-flash` | DSH · `deepseek-flash` | `read-only` | 阶段 1 专职提示词结构化润色（严禁编码） |
| `architect` | Native · `gemini-4-neon-high` (`high`) | Native · `gemini-4-carbon-high` (`high`) | `read-only` | 架构规划与互斥分工（节省模式绝不默认选 Astra） |
| `coder-native` | Native · `gemini-4-neon-high` (`high`) | Native · `gemini-4-neon-xhigh` (`xhigh`) | `workspace-write`* | Antigravity 原生主力并发实现 |
| `coder-codex` | Codex · `gpt-6.2-sol` (`high`) | Codex · `gpt-6.3-astra` (`xhigh`) | `workspace-write`* | Codex 主力编码（同仓并发加 `--worktree`） |
| `light-task` | Codex · `gpt-6.2-sol` (`high`) | Native · `gemini-4-neon-high` (`high`) | `workspace-write`* | 轻量小改与辅助任务 |
| `verifier-native` | Native · `gemini-4-hydrogen-high` (`high`) | Native · `claude-opus-5-5` (`high`) | `read-only` | 原生独立只读 Code Review |
| `verifier-codex` | Codex · `gpt-6.1-sol` (`high`) | Codex · `gpt-6.3-astra` (`high`) | `read-only` | Codex 跨引擎独立只读审查 |
| `vision-ui` | Codex · `gpt-6.1-terra` (`high`) | Codex · `gpt-6.1-terra` (`xhigh`) | `read-only` | 截图核对与 UI 布局视觉排查 |
| `image-gen` | Native · `image-generator` / Codex · `image_gen` | Native · `image-generator` / Codex · `image_gen` | `workspace-write`* | 双通道免 Key 宿主托管生图（豁免低额度文本替补） |

*\*`colony_spawn` 服务端默认强制 `sandbox: "read-only"`，仅对授权改文件的工蚁与 `codex:image_gen` 显式传入 `sandbox: "workspace-write"`。*

**内置 13 个 MCP 工具（`ant-colony_ant_colony`）**：`colony_models` · `colony_init` · `colony_configure` · `colony_refine_prompt` · `colony_plan` · `colony_spawn` · `colony_send` · `colony_post` · `colony_board` · `colony_status` · `colony_wait` · `colony_switch_model` · `colony_kill`

</details>

<details>
<summary><b>可选环境变量、目录结构与运维说明（点击展开）</b></summary>

需要自定义路径时，将下表的三个路径键按需写入 `~/.gemini/antigravity/plugin_data/ant-colony/local-config.json`，使用非空 JSON 字符串。同名环境变量优先。切勿为本机路径直接修改仓库里的 `mcp_config.json` 或 `sidecars/colony-board/sidecar.json`，以免一键更新或热加载时发生冲突。

| 环境变量 | 说明 | 默认解析顺序 |
| :--- | :--- | :--- |
| `ANT_COLONY_DB_PATH` | 自定义 SQLite 看板数据库路径 | `~/.gemini/antigravity/plugin_data/ant-colony/colony.db` |
| `CODEX_INSTALL_DIR` | 自定义 `@openai/codex` 安装目录 | 环境变量 → `local-config.json` → 系统 `PATH` / 默认路径 |
| `CODEX_HOME` | Codex CLI 运行时的数据目录 | 环境变量 → `local-config.json` → Codex 默认目录（`~/.codex`） |
| `DSH_INSTALL_DIR` | 自定义 `@deepseek-ai/dsh` 安装目录 | 环境变量 → `local-config.json` → 系统 `PATH` / 默认路径 |

```text
ant-colony/
├── plugin.json                  # 插件清单（v1.5.1）与推荐提示词
├── mcp_config.json              # 零依赖 stdio MCP 服务配置
├── SECURITY.md                  # 安全境界与零凭据红线说明
├── assets/                      # Logo、深浅色自适应架构 SVG 与演示视频资源
├── server/                      # mcp-server.mjs, store.mjs, runners.mjs, app-server-client.mjs, quota.mjs, routing.mjs, updater.mjs
├── sidecars/colony-board/       # Sidecar HTTP/SDK 服务、单页看板与桌面悬浮窗（Web/WPF/macOS）
├── skills/ant-colony/SKILL.md   # 协调者编排技能与核心铁律
└── tests/smoke.test.mjs         # 16 项端到端、Mock CLI、UI 契约与安全回归测试套件
```

</details>

---

## 更新日志

<details>
<summary><b>查看完整版本更新记录（当前最新 v1.5.1，点击展开）</b></summary>

### v1.5.1
- **精选四大主题画廊收口（经典 `frosted` / 唯美 `lumina` / 科技 `aegis` / 可爱 `mochi`，4 套风格 × 明暗 = 8 套跨端主题）**：移除早期过渡皮肤（`tactile` / `cyber` / `tokusatsu` / `meadow` / `avengers`）及对应旧版 2.5D WebP 贴图，主看板 HTML 精简约 **60 KB**，升级为对称清爽的 `2 × 2` 风格画廊，并同步打通主看板、Web `/hud` 与 Windows 原生 WPF 悬浮窗（`palettes=8`，历史旧皮肤缓存自动无感回退至 `frosted`）。

### v1.5.0
- **三款重构级多模态旗舰架构 UI（`lumina` 唯美 / `aegis` 科技 / `mochi` 可爱）**：引入 `data-ui-arch` 空间形态架构引擎，同步打通主看板、Web `/hud` 与 Windows 原生 WPF 悬浮窗：
  - **流光艺境 (`lumina`，唯美画廊 UI)**：悬浮水晶岛顶栏、`1.24fr : 0.88fr` 黄金比例画廊舞台、罗马数字展签、高定衬线数字与标题栈、2.5D 丝绸贝塞尔极光视差、制表刻度星环仪（随进度公转四芒星珠）、切面水晶香水瓶额度仪与折纸金丝宝石工蚁。
  - **星舰战术舱 (`aegis`，硬核科技 UI)**：新增 `#tacticalTelemetryBar` 实时战术遥测副顶栏（真实 `SYS.UTC` 时钟、SSE/POLL 链路态、消息游标、缓存率与 10 格动态 `ENG.LOAD` 波形柱）、四角光学锁定准星 `┌┐└┘` 与 `SECTOR` 舱区铭牌、八角切角 `clip-path` 舰桥底控台、方位角雷达扫描进度环、10 格离散等离子反应堆燃料匣与发光目镜机甲侦察工蚁。
  - **蜜糖蚁国 (`mochi`，治愈可爱 UI)**：原生内联 SVG **Q 版麻薯蚂蚁吉祥物引擎**（随角色与实时状态切换 6 套表情道具：蚁后爱心金冠+星星眼+魔杖、执行工蚁黄安全帽+火花、审查侦探圆眼镜+放大镜、排队蜂蜜滴、完工月牙笑眼+四叶草嫩芽、休眠鼻涕泡+`Zzz` vs 异常蚊香眼+创可贴）、`32px` 手工缝纫虚线奶油胖卡片、果冻弹簧物理与**波霸奶茶额度杯**（斜插吸管+芝士奶盖+浮动黑糖珍珠）。
- **全栈性能跃升（SQLite 修订号门禁 + 原子事务 + Sidecar Gzip/ETag + `<50ms` WAL 实时 SSE）**：
  - `ColonyStore` 新增 `PRAGMA data_version` + `_localWriteRev` 跨进程修订号 `getStoreRevision()`、可重入 `withTransaction()`（工蚁收尾落盘合并为单次 WAL 提交，消除 `finally` 冗余写库）、4 条高频复合索引与 `includeContent: false` 轻量列投影。
  - Sidecar `/api/state` 支持 `clientStateRev` O(1) 零表扫描短路（无变化响应从 `~35 KB` 降至 `~140 B`）与 `clientStaticRev` 静态目录去重；内置 `zlib` 内存预压缩 Gzip（`index.html` 体积缩减 **79.6%**）与 `ETag/304`；通过 `fs.watch` WAL 监听新增 `GET /api/state/stream` 实时 SSE 推送（`<50ms` 感知延迟）。
  - 修复 `_releaseCodexSlot()` 429 背压上限绕过 Bug、异步化 `git diff --stat` 与运行期 `taskkill`、增加尾沿心跳合并刷盘、过期低额度重置点（`resetAt <= now`）自愈，以及隐藏/折叠侧栏 `:root[data-paused="1"]` 全量动画零 GPU 休眠、列表 `content-visibility: auto` 与惰性富文本渲染。
- **高频交互与编排可观测性升级**：新增活跃工蚁实时读秒计时器（修复热复用第 2 轮误显旧耗时）、直觉化缓存省 Token 徽标（`⚡ 省 XXk · 缓存 XX%`）、`🔥 热会话待命 / 📦 已归档` 标识、子任务 `#seq` 结果直达、Board 一键复制全文 / 代码块复制与超长折叠 / `★ 仅看交付` 筛选、一键复制本次蚁群复盘摘要 Markdown、`Incident Log` `@ant` 联动定位、380px 窄栏精修，以及 `colony_status(compact: true)` 前置 `reuseCandidates` 与 `colony_wait` 增强。

### v1.4.0
- **两步式「基础模型 → 思考强度」选型器、6 核心卡与折叠高级区**：`#cfgDropdownPortal` 重构为去重基础模型下拉（`splitNativeModelId` / `composeNativeModelId`，归一化 `5.5 → 5-5` 并动态读取 Codex `models_cache.json`），点选后在行内显示 `role="radiogroup"` 独立思考强度胶囊（完整键盘导航、高耗模型/档位 `--ac-warn` `⚠ 高耗` 角标、托管生图模型只读 `宿主自动选版（免 Key）`）。主网格精简为 **6 组核心卡（2×3）**，其余高级槽位折入默认收起的 `<details class="cfg-advanced">` 并纳入 `lastConfigSig` 防 2.5s 轮询重置；同步补漏 `tactile` 去模糊及 `tokusatsu`/`meadow`/`avengers` 卡片形态覆盖。
- **节省 `high` 与性能顶配双预设**：`economy` 模式全员默认推荐 `high` 档位（`architect`/`coder-native` → `gemini-4-neon-high`、`coder-codex`/`light-task` → `gpt-6.2-sol`、`verifier-native` → `gemini-4-hydrogen-high`、`verifier-codex` → `gpt-6.1-sol`、`vision-ui` → `gpt-6.1-terra`，**绝不默认选 Astra**）；`performance` 模式切换为顶配旗舰（`gemini-4-carbon-high`、`gemini-4-neon-xhigh`、`gpt-6.3-astra`、`claude-opus-5-5`、`gpt-6.1-terra` `xhigh`），旧 `role_config_json` / `colony_role_config` 读时零破坏迁移。
- **全站 `expertTitle` 专家身份徽章**：新增 `ROLE_EXPERT_TITLES`、`sanitizeExpertTitle`、`resolveExpertTitle` 及幂等迁移列 `ants.expert_title`，贯通首派身份契约头、`colony_status` / `reuseCandidates`、首页 Active Worker 卡片、Members 成员页、Board 消息头、Web `/hud` 与 Windows WPF `hud-host.ps1`。
- **双通道免 Key `image-gen` 与 Prompt Cache 护栏**：放开 `native:image-generator` 与 `codex:image_gen`（豁免低额度文本替补；`codex:image_gen` 省略 `-m image_gen`、强制 `workspace-write` 并要求唯一时间戳文件名）。新增 `input_tokens` / `cached_input_tokens` / `reasoning_tokens` 解析累加与 `cacheStats.hitRatePct` 展示；改 `model` 或主动改 `effort` 清 `session_id` 并返回真实 `promptCachePreserved`；`configDriftHint` 涵盖 `effort`；`colony_spawn` 附 `quotaRoutingAdvice`；全 `null` 额度抓取与旧库中毒全 `null` 行不再覆写有效缓存或锁死 5m（`15s` 短冷却）。
- **阶梯超时（`persistent` 禁自动重试）与可选 `codex app-server`**：空闲超时按思考深度阶梯配置（`low:180..persistent:900`）并与 `STALE` 建议联动，`stepDownEffortOnTimeout` 含 `persistent → ultra`，`persistent` 禁用自动重试；新增可选 `CODEX_TRANSPORT=app-server` 持久 JSON-RPC 2.0 客户端（[app-server-client.mjs](server/app-server-client.mjs)），异常自动无损回退 `codex exec`。

### v1.3.8
- **2.5D 多层视差引擎、3 套大跨度跨界皮肤与风格画廊**：将皮肤扩展至 **6 套 × 明暗双色 = 12 套主题**（主看板、Web 悬浮窗与 Windows WPF 悬浮窗 `palettes=12` 三端联动），新增 **光之巨人 (`tokusatsu`)**、**青青草原 (`meadow`)** 与 **复仇者战术 (`avengers`)** 三套深度重塑形态的主题；内置 6 张本地 `1920×1080` WebP 视差层（总计 468 KB，经 `server.mjs` 双模式安全 `/assets/` 路由下发），单 rAF 指针/滚动视差支持减弱动效降级；顶部换肤升级为 2×3 **风格画廊弹窗**（经典皮肤零 WebP 请求）。
- **彻底修复跨实例误杀 Bug 与 `colony_wait` 误判**：`ants` 表幂等迁移新增 `owner_pid` / `worker_pid`，`recoverOrphanedCliAnts()` 启动回收前校验双 PID 存活与 90s 心跳宽限，杜绝多对话窗口互相标红活工蚁；`colony_wait` 合并内存活跃句柄防止误返回 `alreadyIdle: true`；`store.close()` 安全执行 `PRAGMA wal_checkpoint(TRUNCATE)`。
- **配置热生效、原生子代理复用与 Codex 0 Token 自动归档**：`colony_spawn` / `colony_plan` 默认按最新 `roleConfig.roles[stageId]` 路由（保留 `verifier-codex` / `verifier-native` 跨引擎槽位隔离，仅 `forceModel: true` 覆盖），透传 `configUpdatedAt` 与 `configDriftHint`；看板配置页新增 **「同时设为全局默认」** 与 **「结群自动归档 Codex」** 开关；持久化 `native_conv_id` 促进原生子代理复用；结群/销毁后台异步执行官方 `codex archive`（唤醒按需 `unarchive`，0 Token 损耗）并支持可选 `--ephemeral`。

### v1.3.7
- **零依赖桌面悬浮小窗（Floating HUD）**：新增 Windows 原生透明置顶悬浮窗（[hud-host.ps1](sidecars/colony-board/hud-host.ps1)，支持 `WS_EX_NOACTIVATE` 不抢焦点、原生 `DragMove()` 拖拽吸边、默认顶部居中 `262×36px` 精简进度胶囊、鼠标悬停丝滑展开工蚁卡、实时派单/完工/可点报错弹幕、父进程退出自动回收）及 macOS JXA 原生浮窗与跨平台 Web `/hud` + `<50ms` SSE 实时推送，主看板顶栏一键唤起。
- **新增两套深浅双模 UI 皮肤（共 3 套 × 6 种视觉）**：在默认 **毛玻璃（`frosted`）** 基础上，新增 **手账硬边（`tactile`）** 与 **生物荧光（`cyber`）** 两套风格鲜明的完整皮肤，支持主看板、网页浮窗与 Windows 桌面浮窗三端联动切换与持久化。
- **防超时实时心跳、保缓存上下文工程与英文 `Incident Log`**：
  - 彻底修复超时/替补后进度卡死问题：引入 `recovered`（已替补）任务状态，替补完成后进度干净达成 **100%**，并在总览底部按需展示英文 **`Incident Log`**（无异常时完全隐藏不占位）。
  - 移除 Codex JSONL 解析早退，透出实时工蚁动作心跳与 `killRecommendation` 防蚁后盲杀；新增 `effort` 自适应看门狗（`high=480s` / `xhigh=600s`）+ **1 次热会话自动续跑（Warm Auto-Resume）**保住 Prompt Cache；新增热会话 `#seq` 自动去重、锚点保留式智能截断（`compactWithAnchors`）、零依赖 SQLite **FTS5 渐进式检索**（`colony_board(query)`）、零 LLM 确定性检查点（`colony_status(includeCheckpoint: true)`）、替补前沿增量与 Codex 自适应背压保护。

### v1.3.6
- **工蚁/引擎全链路 Token 统计与蚁后风渐变毛玻璃卡片**：在 `Members` 成员页为每只工蚁展示当前任务与本群累计 Token 花费（`.m-tok-kpi`），并将 `Members` 与 `Board` 卡片全面升级为蚁后同款 `135deg` 引擎主题渐变毛玻璃质感；首页三大引擎额度卡片统一新增放大清晰的「本群用量」Token 统计胶囊，并清理了进度圆环内冗余数字与 Antigravity 下方冗长模型列表。
- **免冲突一键更新与分级热加载（`hot_ui` / `hot_sidecar` / `reload_window`）**：彻底解决本地路径改动、未追踪文件或 CRLF 换行导致的更新中断，支持自动 `git stash → pull --ff-only → pop` 保留本机配置（`mcp_config.json` / `sidecar.json`）、本地失效代理自动直连回退、压缩包校验与失败回滚，并新增仓外路径配置 `~/.gemini/antigravity/plugin_data/ant-colony/local-config.json`；纯 UI 变更自动热刷新页面、Sidecar 变更自动平滑重启热加载，仅在 MCP 内核变动时提示重载窗口。
- **全端中英文字体统一优化**：为标题、正文、界面控件与等宽数字配置零外链的本地跨平台中英文协调字体栈（Windows / macOS / Linux），兼顾审美与 CSP 零外部资源安全规范。

### v1.3.5
- **全站 Frosted Tactile 毛玻璃视觉革新（浅色 Pearl + 深色 Obsidian）**：在 `@309z` 贡献的 Frosted Tactile Dock（PR #3）基础上，将全屏大毛玻璃底层、视口固定底部悬浮胶囊导航、加深高对比浅色青柠绿（`#4d8f00`）与深色电光青柠（`#d4ff33`）、右上角常显 `v1.3.5` 版本胶囊以及放大 `40px` 更新菜单按钮统一应用至全部 5 个标签页与待机页。
- **「上二窄 + 下一宽」三卡无冲突互换与竖向玻璃试管额度**：重构总览为三卡互换舞台（展开 `Colony Goal`、`模型额度` 或 `Hive Workspace` 任意一项即切至底部通栏宽位，其余两项自动等高并排顶栏窄位）；额度卡改用员工蚁风毛玻璃叠放卡 + 引擎色竖向试管溶液（紫/绿/蓝）、滚轮循环置顶与悬停微展并发槽位；Goal 内嵌 Workflow 展开态改为全宽宽卡片完整显示任务标题。
- **后四页全面美化与多项细节 Bug 修复**：全面革新 `Nest`（毛玻璃分段顶栏、纤细回放条与悬浮图例）、`Board`（单行筛选搜索条、左时间线节点与卡片内 3px 色条）、`Members`（暖金蚁后 KPI 横幅 + 双列引擎光晕工蚁卡）与 `Config`（双列毛玻璃环节配置卡）；彻底修复 100% 进度圆环 35° 缺口（`non-scaling-stroke`）、`#nestDetail` 抽屉标签拉满全宽、宽展初始配置提醒，并同步上线 GitHub Actions CI 与 Issue/PR 表单模板。

### v1.3.4
- **Swarm 风格待机引导页（`is-standby`）**：当前对话尚未开启蚁群时默认进入简洁待机态（`#standbyScreen`、`syncStandbyMode`），自动隐藏主标签栏、工作区与页脚；在对话框输入 `/ant-colony` 激活蚁群后自动解锁并切换至总览、蚁巢与公告板主视图。
- **一键复制 `/ant-colony` 启动指令与使用指引**：待机页新增一键复制 `/ant-colony` 按钮（支持 Clipboard API 与降级回退）、三栏快捷指南（使用方法 / 配置提醒 / 协作效果）与实时对话隔离状态胶囊，并拦截未关联对话时的误保存模型配置操作。

### v1.3.3
- **深色主题模型配置 Portal 下拉修复与明暗主题切换器**：以自适应主题、支持键盘无障碍导航的 Portal 下拉菜单（`#cfgDropdownPortal`）替代原生 `<select>`，彻底根治黑色主题仅显示一行与轮询重绘收起问题；顶部新增持久化的 **自动 / 白天 / 黑夜** 切换器（`#themeSwitcher`）与宿主画布背景强覆盖，反色切换无残留伪影。
- **1200px 零像素偏差响应式对齐**：放宽主容器至 `--col: 1200px`，确保顶栏、标签栏、空态卡片、额度区与页脚在 360px 窄侧边栏至 1280px+ 宽屏全尺寸 0px 精准对齐、零横向溢出。
- **角色身份契约与 Prompt Cache 保鲜机制**：在 `server/routing.mjs` 新增 `ROLE_IDENTITY_PROFILES` 与 `buildRoleIdentityConstraint` 并接入 `composeIsolatedPrompt` / `colony_spawn` / `colony_send`——首派自动注入精炼 5 行角色契约，热唤醒（`colony_send`）零重复注入（仅在沙盒或角色变更时附带 1 行增量提示），最大化 Prompt Cache 命中率；同步精简 `SKILL.md` 约 42% 体积。
- **上下文卫生与核心运行时性能提速**：MCP 响应切换紧凑 JSON（全工具直省 25–35% Token）、剔除冗余配置/模型列表并对长消息做安全截断与 `#seq` 按需拉取；SQLite 开启高性能 `PRAGMA`、新增 5 条热路径索引与预处理语句缓存；Runner 新增短 TTL CLI 状态缓存与保头留尾有界流缓冲，Sidecar 轮询热路径全面单遍化与缓存化。

### v1.3.2
- **双模式工蚁模型配置表（性能优先 / 节省优先）与一键推荐**：新增看板 `模型配置 Config` 标签页（`/api/role-config`）与 MCP `colony_configure` 工具（共 13 个工具），全员推理模型默认 `high` 档位，下拉开放全量模型并为推荐项标注 `[推荐]`，支持一键按模式填入推荐配置。
- **低额度自动替换红线（周 `<5%` 或 5h `<15%`）**：在 `colony_plan`、`colony_spawn` 与 `effectiveRoles` 中实时检测三家额度，任意池触及周额度 `<5%` 或 5h 额度 `<15%` 时自动切换至健康备选池（保持 `high` 档位），不写死卡死。
- **每轮新任务 DeepSeek 润色与接力流转**：同对话每次输入新任务均先经过 `DeepSeek Flash` 润色分析，产出 `#seq_spec` 后经协调器快速把关再直接交由方案制订者（`colony_plan`）拆解执行。

### v1.3.1
- **双端额度合并采集与看板显示修复**：并发查询并去重合并 Antigravity LS `GetUserStatus` 与 `GetCascadeModelConfigData` 接口，防止周额度或子模型漏采；精简 Antigravity 卡片标题并完善换行/防碰撞布局，彻底修复标题与 `Gem XX% · Cla YY%` 重叠截断问题，并将 Gemini 与 Claude 模型明细分行完整展示、不再被省略号截断。
- **顶部版本徽标、检查更新与自动更新开关**：在看板左上角新增 `[v1.3.1] [检查更新] [自动更新: 关/开]` 紧凑控件与零依赖安全更新器 `server/updater.mjs`（支持 GitHub Releases / `main/plugin.json` 检测、SQLite 开关持久化、脏工作区保护与 HTTPS 白名单校验）。
- **交互式 CLI 询问与无损原生替代**：安装指引第 3 步先询问用户 CLI 配置，未安装 `codex`/`dsh` 时静默回落至 Antigravity 原生模型零报错运行；若已安装但异常损坏则显式报错提示排查。

### v1.3.0
- **1 对话 = 1 持续累积蚁群**：同对话再次触发自动复用并激活原有蚁群（`done` → `active`），配合可一键收起/展开的自由主题工作流分组卡片与绿色组进度条。
- **休眠工蚁复用与原地升权**：`colony_spawn` 主动提示热缓存复用候选；`colony_send` 支持传入 `sandbox` / `effort`（在 `codex exec resume` 时通过 `-c sandbox_mode=...` 无损保留 `session_id`）。
- **视觉与交互全面打磨**：Hive 蚂蚁点对点 `@` 定向曲线箭头（原生支持同巢室交接）、常亮金色蚁后、三引擎统一并发槽位条（`N/3`、`N/∞`）与无残影飞行光点。
- **5 项 P0 缺陷清零与 Mock CLI 测试**：启动自动回收僵尸 CLI 工蚁、防原生挂起 `colony_wait`、严格 `sandbox`/`cwd` 边界校验、`nextCursor`/`hasMore` 安全游标分页、`uiMtime` 前端自动刷新、DSH JS 直调与 `SECURITY.md`。
- **活跃心跳看门狗防超时**：`timeoutSec`（`15..3600s`，默认 `300s` 空闲看门狗）在 CLI 连上并持续流式输出时每次事件自动续期最高至 30–60 分钟；流式首见 `session_id` 即刻持久化以支持断点恢复；`colony_wait` 默认 `120s` 避开 MCP RPC 超时。
- **新对话 `#1` 独立计数与额度/看板精修**：`messages` 升级为 `(colony_id, seq)` 复合主键并自动迁移旧库，每个新对话严格从 `#1` 开始计数；`colony_plan` 按实时额度动态选模（Carbon / Claude Opus 5.5 / Codex `gpt-6.2-sol`）；Gemini 拆分展示 5h 与周额度两行、Claude 池精准剔除 `gpt-oss`、刷新按钮迁入额度分区，并统一三引擎 Codex 同款高亮并发槽位灯条。

### v1.2.0
- 接入 `window.sidecar.conversationId` 实现严格按对话隔离，升级 Swarm 风格总览分组、`taskTitle` 净化器、完工置灰/唤醒复彩语义与按需 `#main` 巢室。

### v1.1.x
- 实现零黑框 5 分钟静默额度采集、默认切换高性价比 `Gemini 4 Carbon` 规划、动态六边形蚁巢与时间轴回放，并修复 NTFS Junction 路径启动循环问题。

</details>

---

## 安全与开源协议

- **纯官方通道 · 零凭据接触**：完整安全边界、沙盒检验与 Sidecar 防护细则请见 [SECURITY.md](SECURITY.md)。
- 基于 [MIT License](LICENSE) 开源发布。

---

## 友情链接

| 名称 | 简介 | 链接 |
| :--- | :--- | :--- |
| &nbsp; | 等你来访 | &nbsp; |

---

## Star History

<a href="https://www.star-history.com/?repos=yc0203%2Fant-colony&type=date&legend=top-left">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/image?repos=yc0203/ant-colony&type=date&theme=dark&legend=top-left" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/image?repos=yc0203/ant-colony&type=date&legend=top-left" />
    <img alt="Star History Chart" src="https://api.star-history.com/image?repos=yc0203/ant-colony&type=date&legend=top-left" />
  </picture>
</a>
