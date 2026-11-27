<div align="center">

<img src="assets/logo.svg" alt="Ant Colony Logo" width="96" height="96" />

# Ant Colony

**面向 Google Antigravity 的仿生多模型协同编排插件**

[English](README.md) · [简体中文](README.zh-CN.md)

[![Version](https://img.shields.io/badge/version-v1.3.0-f59e0b?style=for-the-badge)](plugin.json)
[![Antigravity](https://img.shields.io/badge/Antigravity-Plugin-8b5cf6?style=for-the-badge)](https://antigravity.google/docs/plugins)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.16-10b981?style=for-the-badge&logo=node.js&logoColor=white)](https://nodejs.org)
[![Zero Dependencies](https://img.shields.io/badge/零第三方依赖-zero%20deps-3b82f6?style=for-the-badge)](server/mcp-server.mjs)
[![Official CLI Only](https://img.shields.io/badge/纯官方CLI-零反代-22c55e?style=for-the-badge)](#安全与隐私红线)
[![License: MIT](https://img.shields.io/badge/License-MIT-ef4444?style=for-the-badge)](LICENSE)

*在同一块实时看板下协同调度 **DeepSeek Flash**、**Antigravity 原生 Gemini 4（Carbon / Neon / Hydrogen）** 与 **OpenAI Codex CLI（`gpt-6.2-sol` / `gpt-6.1-terra`）** —— 额度感知、休眠复工吃满缓存、零反代、零依赖。*

</div>

---

## 为什么叫「Ant Colony」？—— 仿生设计与核心优势

自然界中，单只蚂蚁的能力非常有限，但整个蚁群却能靠 **精准工种分工、极简信息素通信、休眠节能待命与动态觅食分流** 完成极其复杂的工程协作。**Ant Colony** 正是将这套仿生机制映射到多模型 AI 软件工程中：

| 生物仿生机制 | 蚁群插件架构映射 | 带来的实际工程优势 |
| :--- | :--- | :--- |
| **常驻中枢蚁后** | **Antigravity 总控协调者**（看板中永不熄灭的金色蚁后） | 专注拆解目标、额度调度与最终把关，不再被大量底层读写细节淹没主对话窗口。 |
| **精细工种分工** | **DeepSeek Flash**（提示词润色蚁）· **Gemini 4 Carbon**（方案规划蚁）· **Gemini 4 Neon + Codex `gpt-6.2-sol`**（双主力并行执行蚁）· **Gemini 4 Hydrogen**（独立验收蚁） | 强模型用在刀刃上，廉价快模型干润色，彻底告别“杀鸡用牛刀”烧爆高价额度（默认不启用昂贵的 `gpt-6.2-astra`）。 |
| **信息素精准传递** | **SQLite 隔离共享看板**（`#seq` + `contextRefs`） | 工蚁之间不互相倾倒整坨聊天记录，只通过编号精准注入关键任务书与前置结论，防止上下文膨胀与幻觉。 |
| **休眠复工（热记忆）** | **休眠零成本唤醒复用**（`done` → `colony_send`） | 完工工蚁变灰休眠（**静止 0 Token 消耗**）但完整保留私有会话（Codex `session_id` / 原生子代理会话）；遇到相近或返修任务直接唤醒同一只工蚁复彩干活，**吃满 Prompt Cache 缓存命中**，甚至支持将只读审计蚁原地升权为 `workspace-write` 直接改码！ |
| **动态觅食分流** | **三家实时额度感知调度** | 实时采集 Antigravity（Gemini / Claude 池）、Codex（5h/7d 双窗口）与 DSH 按量状态（300s 静默缓存），**哪家余量充裕就自动多分担并行切片**，紧张时自动降载分流。 |

### 核心特性一览（v1.3）

- **1 对话 = 1 座持续叠加蚁群（严格按对话隔离）**：**绝不自动启动**，仅在你显式输入 `/ant-colony` 时激活；新对话 100% 物理隔离为空态；同一对话内多轮追加 `/ant-colony` 自动唤醒同一座蚁群（`done` → `active`）并持续叠加可收起工作流任务组。
- **双引擎无阻塞真并行**：Codex CLI 支持最多 3–4 路并发（同仓并行改码自动映射 `--worktree` 物理隔离）与 Antigravity 原生子代理同时推进，汇合时先收原生回调再事件驱动等待 CLI，绝不空转轮询。
- **蜂群级实时侧边栏看板（Ant Colony）**：
  - **总览 Overview**：顶部项目目标卡与总进度条 → **可一键收起/展开的自由主题工作流分组卡片**（极简单行任务摘要 + 成员小蚂蚁徽标 + 绿色组进度条）→ **活跃/休眠成员状态栏** → **三家引擎统一额度与并发槽位栏**（Codex `N/3` 槽灯、Antigravity `N / ∞ 无上限`、DSH `N / ∞ 无上限 · 润色专属`）。
  - **蚁巢 Nest（蜂巢图 + 关系图）**：按需动态筑巢（`#main` 仅在真有工蚁归属时才建红巢）、**蚂蚁点对点 `@` 弯曲定向箭头**（原生支持同巢室内交接如 `prompt-refiner → architect`）、金色常亮蚁后、完工变灰/唤醒复彩工蚁、无残影飞行光点与时间轴回放。
  - **公告板 Board & 工蚁 Members**：四色频道边框（`#main` 红 / `#plan` 橙 / `#code` 蓝 / `#verify` 浅绿）、安全游标增量刷新（`nextCursor`/`hasMore`）与完整耗时/Token 统计。
- **零第三方依赖 · 纯官方渠道**：100% 基于 Node.js 原生内置模块（`node:sqlite` / `node:http`），无需 `npm install`，零反代、零触碰凭据文件。

---

## 界面预览

<table>
  <tr>
    <td width="50%" valign="top">
      <p align="center"><b>总览 Overview — 项目目标、可收起工作流组、活跃/休眠成员与三家实时额度</b></p>
      <img src="assets/preview-overview.png" alt="Ant Colony 总览 — 目标卡、可收起工作流、成员状态与三引擎并发槽位" />
    </td>
    <td width="50%" valign="top">
      <p align="center"><b>蚁巢 Nest — 常亮金色蚁后、动态六边形巢室与点对点工蚁交接箭头</b></p>
      <img src="assets/preview-nest.png" alt="Ant Colony 蚁巢 — 常亮金色蚁后、按需巢室与点对点定向箭头" />
    </td>
  </tr>
</table>

---

## 整体架构与协同流程

```mermaid
flowchart TD
    User["用户显式触发 /ant-colony"] --> Queen["金色常亮蚁后 (Antigravity Coordinator)"]
    Queen -->|"阶段 0: colony_models (300s 缓存) + colony_init(conversationId)"| Quota["server/quota.mjs (LS RPC / codex app-server / DSH --json)"]
    Queen -->|"复用快路径: colony_send 唤醒休眠工蚁吃满 Prompt Cache"| Hub["休眠复用优先 · 额度感知调度中心"]
    Queen -->|"阶段 1: colony_refine_prompt (只读)"| DSH["DSH CLI · deepseek-flash (提示词润色蚁)"]
    DSH -->|"写入 #seq_spec + 真实 Token"| DB[("SQLite 隔离看板 · 1 对话 = 1 累积蚁群")]
    DB -->|"contextRefs 精准引用"| Arch["阶段 2: 方案规划蚁 · 原生 Gemini 4 Carbon"]
    Arch -->|"写入 #seq_plan (互斥分工 + 额度配模)"| DB
    DB --> Hub

    subgraph Parallel["阶段 3: 双引擎无阻塞真并行 (Codex N/3 · 原生/DSH ∞)"]
        Neon["Antigravity 原生 · Gemini 4 Neon"]
        Hydro["Antigravity 原生 · Gemini 4 Hydrogen"]
        Sol["Codex CLI · gpt-6.2-sol (resume / --worktree)"]
        Terra["Codex CLI · gpt-6.1-terra (视觉/UI)"]
    end

    Hub -->|"colony_send (支持原地升 sandbox/effort) / colony_spawn"| Sol & Terra
    Hub -->|"原生子代理真并行"| Neon & Hydro
    Neon & Hydro & Sol & Terra -->|"done (变灰休眠，保留记忆)"| DB
    DB --> Verify["阶段 4: 独立只读验收蚁 (Gemini 4 Hydrogen / Codex Sol High)"]
    Verify -->|"通过交付 / 有问题 colony_send 退回原工蚁修复"| Deliver["最终交付 (蚁后金色常亮，随时续跑)"]
    DB -.->|"按 window.sidecar.conversationId 隔离拉取"| UI["Sidecar 实时看板: Ant Colony"]
```

---

## 使用前提

| 环境项 | 版本 / 要求 | 是否必需 |
| :--- | :--- | :---: |
| **Google Antigravity** | Antigravity App / IDE 或 `agy` CLI | **必需** |
| **Node.js** | **22.16+ / 24+**（使用内置 `node:sqlite`，免 `npm install`） | **必需** |
| **OpenAI Codex CLI** | 官方 `@openai/codex` CLI 并已登录你自己的账号 | 可选 *（未安装时自动优雅降级为纯 Antigravity 原生池运行）* |
| **DeepSeek Harness CLI** | 官方 `@deepseek-ai/dsh` CLI（`headless` 配置）并已登录你自己的账号 | 可选 *（未安装或受限时阶段 1 自动由协调者直接结构化替代）* |

---

## 安装与配置

### 方式一：直接把安装指令发给你的 Antigravity Agent（最省事，推荐）

直接复制下面这段话发给 **Antigravity 对话框里的 Agent**，它会自动帮你下载、配置、检测环境并跑通测试：

```text
请帮我从 https://github.com/yc0203/ant-colony 安装并配置 Ant Colony 插件到全局插件目录（~/.gemini/config/plugins/ant-colony）：
1. 检查本机 Node.js 版本是否 >= 22.16（需要内置 node:sqlite）。
2. 通过 `agy plugin install https://github.com/yc0203/ant-colony` 安装（若未安装 agy CLI，则直接 `git clone https://github.com/yc0203/ant-colony ~/.gemini/config/plugins/ant-colony`）。
3. 检查本机 PATH 中是否已安装官方 `codex` CLI 和 `dsh` CLI（严禁读取任何 auth/凭据文件；若缺失，请告诉我降级运行效果，或指导我如何配置 CODEX_INSTALL_DIR / CODEX_HOME / DSH_INSTALL_DIR）。
4. 运行 `node --test ~/.gemini/config/plugins/ant-colony/tests/smoke.test.mjs`，确认全部 5 项测试通过且 stderr 为 0 字节。
5. 完成后提醒我重启/重载 Antigravity 窗口，以激活 `ant_colony` MCP 服务和右侧「Ant Colony」面板。
```

### 方式二：终端一行命令安装

```bash
# 通过 Antigravity CLI 一键安装
agy plugin install https://github.com/yc0203/ant-colony

# 或直接克隆到全局插件目录（Antigravity 自动发现加载）
git clone https://github.com/yc0203/ant-colony ~/.gemini/config/plugins/ant-colony
```

### 方式三：本地回归自检

```bash
node --test ~/.gemini/config/plugins/ant-colony/tests/smoke.test.mjs
```

看到 **5/5 通过、退出码 0、0-byte stderr** 即说明环境完全就绪。随后**重启或重载 Antigravity 窗口**，插件的 MCP 服务与侧边栏看板就会自动激活。

### 可选环境变量（跨平台自定义路径）

插件默认优先从系统 `PATH` 与 `~/.codex` 自动发现官方 CLI；仅当你的 CLI 安装在非标准目录（例如 Windows 的 D:/E: 盘独立目录）时按需设置：

| 环境变量 | 说明 | 默认解析顺序 |
| :--- | :--- | :--- |
| `ANT_COLONY_DB_PATH` | 自定义 SQLite 看板数据库路径 | `~/.gemini/antigravity/plugin_data/ant-colony/colony.db` |
| `CODEX_INSTALL_DIR` | 自定义 `@openai/codex` 安装目录 | `CODEX_INSTALL_DIR` → 系统 `PATH` |
| `CODEX_HOME` | 自定义 Codex 数据目录（只读本地缓存快照） | `CODEX_HOME` → `~/.codex` |
| `DSH_INSTALL_DIR` | 自定义 `@deepseek-ai/dsh` 安装目录 | `DSH_INSTALL_DIR` → 系统 `PATH` |

---

## 快速上手（使用示例）

插件在普通对话中**绝不自动启动**，需要多模型协作时直接输入 `/ant-colony` 触发：

### 示例 1：完整四阶段多模型额度感知并行开发
> `/ant-colony` 为当前项目新增 JWT 刷新令牌与前端登录态自动续期功能。先用 DeepSeek Flash 润色需求，再用 Gemini 4 Carbon 规划方案并按三家实时额度并行分工实现，最后独立审查。

### 示例 2：同对话持续叠加 + 唤醒休眠工蚁吃满缓存（含只读原地升权改码）
> `/ant-colony` 唤醒刚才做后端只读审计的那只 Codex 工蚁，直接把查出来的并发竞态修掉，再让接口工蚁补一个防重放单测。

*（同一对话自动复用并重新激活 `done → active`，总览向下叠加新的可收起工作流分组，被唤醒工蚁自动保留 `session_id` 吃满前缀缓存并从灰色复亮为全彩。）*

### 示例 3：跨模型并行只读 Code Review
> `/ant-colony` 对当前仓库未提交改动做一次并行交叉审查（Gemini 4 Hydrogen 审架构与边界，Codex `gpt-6.2-sol high` 审并发与安全）。

---

## 模型角色分工与 12 个 MCP 工具

| 角色 (`role`) | 默认引擎与模型 | 推理档位 | 推荐沙盒 *(MCP 默认只读)* | 核心职责 |
| :--- | :--- | :---: | :---: | :--- |
| `prompt-refiner` | DSH · `deepseek-flash` | — | `read-only` | 阶段 1 专职需求结构化润色（严禁派发编码） |
| `architect` | Native · `gemini-4-carbon-high` | `high` | `read-only` | 默认方案规划与互斥拆解（默认不用昂贵的 `gpt-6.2-astra`） |
| `coder-neon` | Native · `gemini-4-neon-high` | `high` | `workspace-write`* | Antigravity 原生主力并发实现 |
| `coder-sol` | Codex · `gpt-6.2-sol` | `medium` | `workspace-write`* | Codex 主力编码（500k 上下文，同仓并发加 `--worktree`） |
| `deep-solver` | Native · `gemini-4-hydrogen-high` | `high` | `workspace-write`* | 复杂算法、并发缺陷与深度重构攻坚 |
| `vision-ui` | Codex · `gpt-6.1-terra` | `medium` | `read-only` | 截图核对与 UI 布局视觉排查 |
| `verifier` | Native · `gemini-4-hydrogen-high` | `high` | `read-only` | 独立只读 Code Review 与回归测试验收 |

*\*MCP 服务端 `colony_spawn` 默认强制 `sandbox: "read-only"`，仅对明确授权改文件的工蚁显式传入 `sandbox: "workspace-write"`。*

**内置 12 个类蜂群 MCP 工具（`ant-colony_ant_colony`）**：`colony_models` · `colony_init` · `colony_refine_prompt` · `colony_plan` · `colony_spawn` · `colony_send` · `colony_post` · `colony_board` · `colony_status` · `colony_wait` · `colony_switch_model` · `colony_kill`

---

## 安全与隐私红线

- **100% 纯官方通道**：仅调用本机 Antigravity Language Server RPC、官方 `codex` CLI 与官方 `dsh` CLI，严禁接入第三方反代。
- **零凭据接触**：绝不读取、解析或输出 `auth.json`、`.credentials.yaml` 等任何敏感凭据或 Token。
- **严格沙盒与路径边界**：强制白名单校验 `sandbox` 与 `cwd` 工作区根目录（`fs.realpathSync` 防路径逃逸），前端对所有状态/频道/引擎类名做严格白名单防注入。
- **重启自愈**：MCP 启动自动回收异常重启遗留的僵尸 CLI 工蚁，避免任务锁死。

---

## 开源协议

基于 [MIT License](LICENSE) 开源发布。
