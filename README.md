<div align="center">

<img src="assets/logo.svg" alt="Ant Colony Logo" width="96" height="96" />

# Ant Colony

**A Biomimetic, Multi-Model Agent Orchestrator Plugin for Google Antigravity**

[English](README.md) · [简体中文](README.zh-CN.md)

[![Version](https://img.shields.io/badge/version-v1.3.0-f59e0b?style=for-the-badge)](plugin.json)
[![Antigravity](https://img.shields.io/badge/Antigravity-Plugin-8b5cf6?style=for-the-badge)](https://antigravity.google/docs/plugins)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.16-10b981?style=for-the-badge&logo=node.js&logoColor=white)](https://nodejs.org)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-zero-3b82f6?style=for-the-badge)](server/mcp-server.mjs)
[![Official CLI Only](https://img.shields.io/badge/official%20CLI-zero%20proxy-22c55e?style=for-the-badge)](#security--privacy-redlines)
[![License: MIT](https://img.shields.io/badge/License-MIT-ef4444?style=for-the-badge)](LICENSE)

*Coordinate **DeepSeek Flash**, **Antigravity Native Gemini 4 (Carbon / Neon / Hydrogen)**, and **OpenAI Codex CLI (`gpt-6.2-sol` / `gpt-6.1-terra`)** in one quota-aware, cache-preserving, real-time visual colony.*

</div>

---

## Why "Ant Colony"? (Biomimetic Design & Core Advantages)

In nature, a single ant has limited capacity, yet a colony accomplishes massive engineering feats through **clear caste specialization**, **lightweight pheromone trails**, **dormant resting & reactivation**, and **dynamic foraging**. **Ant Colony** maps this exact biological intelligence onto multi-model AI software engineering:

| Biological Mechanism | Ant Colony Architecture | Practical Engineering Benefit |
| :--- | :--- | :--- |
| **Always-On Queen** | **Antigravity Coordinator** (always-lit gold node in your main chat) | Focuses strictly on goal decomposition, quota-aware scheduling, and integration — never drowns in noisy sub-task execution logs. |
| **Specialized Castes** | **DeepSeek Flash** (Prompt Refiner) · **Gemini 4 Carbon** (Architect) · **Gemini 4 Neon + Codex `gpt-6.2-sol`** (Parallel Builders) · **Gemini 4 Hydrogen** (Verifier) | Uses the right model for the right job — no burning expensive reasoning quotas on simple prompt rewriting or boilerplate edits (costly `gpt-6.2-astra` is never used by default). |
| **Pheromone Board** | **Isolated SQLite Shared Board** (`#seq` + `contextRefs`) | Worker ants never inherit bloated chat history; they only receive crisp numbered references (`#2`, `#3`), cutting hallucination and token waste. |
| **Dormant Workers & Warm Memory** | **Zero-Cost Dormant Reuse** (`done` → `colony_send` wakeup) | Completed ants go dormant (0 idle tokens, grayed out) while keeping their warm context (`codex exec resume` / native session). Similar or follow-up tasks wake the same ant in full color to **maximize Prompt Cache hits** — even promoting a `read-only` auditor to `workspace-write` in place. |
| **Dynamic Foraging** | **Live 3-Engine Quota Routing** | Monitors Antigravity (Gemini/Claude pools), Codex (5h/7d windows), and DSH metered status in real time (300s silent cache) so whichever pool has higher remaining quota automatically carries more parallel slices. |

### Key Highlights (v1.3)

- **1 Conversation = 1 Accumulating Colony**: Triggered **only** when you explicitly invoke `/ant-colony` (never auto-starts in regular chats). Every conversation is strictly isolated; subsequent `/ant-colony` rounds in the same chat automatically reactivate (`done` → `active`) and append collapsible workflow groups onto the same board.
- **True Dual-Engine Parallelism**: Runs up to 3–4 concurrent Codex CLI workers (with `--worktree` Git isolation for parallel edits) alongside Antigravity native subagents simultaneously without blocking native callbacks.
- **Swarm-Grade Visual Sidecar UI (`Ant Colony`)**:
  - **Overview**: Top goal & progress card, collapsible free-theme workflow task groups (concise 1-line tasks + worker pills), active/dormant member strip, and unified 3-engine quota & concurrency slot strips (Codex `N/3`, Antigravity `N / ∞`, DSH `N / ∞`).
  - **Ant Nest (Hive + Mentions Graph)**: On-demand hex chambers (no empty `#main` chamber unless workers are assigned to `main`), **point-to-point ant-to-ant `@` curved handoff arrows** (including same-chamber handoffs), always-lit gold Queen, gray-when-done / bright-when-active workers, and timeline playback.
  - **Bulletin Board & Members**: Channel-colored messages (`#main` red, `#plan` orange, `#code` blue, `#verify` green), safe incremental paging (`nextCursor`/`hasMore`), and full token/duration telemetry.
- **Zero External Dependencies & Official CLI Only**: Built strictly on Node.js built-ins (`node:sqlite`, `node:http`, `node:child_process`). Zero reverse proxies, zero credential file reads.

---

## Live Preview

<table>
  <tr>
    <td width="50%" valign="top">
      <p align="center"><b>Overview — Goal, Workflow Groups, Members & 3-Engine Quotas</b></p>
      <img src="assets/preview-overview.png" alt="Ant Colony Overview — Goal, Collapsible Workflow Groups, Active/Dormant Members & 3-Engine Quota Slots" />
    </td>
    <td width="50%" valign="top">
      <p align="center"><b>Ant Nest — Always-Lit Gold Queen & Point-to-Point Handoff Arrows</b></p>
      <img src="assets/preview-nest.png" alt="Ant Colony Nest — Always-Lit Gold Queen, Dynamic Hex Chambers & Point-to-Point Handoff Arrows" />
    </td>
  </tr>
</table>

---

## Architecture Overview

```mermaid
flowchart TD
    User["User invokes /ant-colony"] --> Queen["Always-Lit Gold Queen (Antigravity Coordinator)"]
    Queen -->|"Stage 0: colony_models (300s cache) + colony_init(conversationId)"| Quota["server/quota.mjs (LS RPC / codex app-server / DSH --json)"]
    Queen -->|"Fast Reuse Path: colony_send wakes dormant ant (warm Prompt Cache)"| Hub["Quota-Aware & Cache-First Scheduler"]
    Queen -->|"Stage 1: colony_refine_prompt (read-only)"| DSH["DSH CLI · deepseek-flash (Prompt Refiner)"]
    DSH -->|"Post #seq_spec + real tokens"| DB[("Isolated SQLite Board · 1 Chat = 1 Colony")]
    DB -->|"Selective contextRefs"| Arch["Stage 2: Architect · Native Gemini 4 Carbon"]
    Arch -->|"Post #seq_plan (non-overlapping split)"| DB
    DB --> Hub

    subgraph Parallel["Stage 3: True Dual-Engine Parallel Execution (Codex N/3 · Native/DSH ∞)"]
        Neon["Antigravity Native · Gemini 4 Neon"]
        Hydro["Antigravity Native · Gemini 4 Hydrogen"]
        Sol["Codex CLI · gpt-6.2-sol (resume / --worktree)"]
        Terra["Codex CLI · gpt-6.1-terra (Vision / UI)"]
    end

    Hub -->|"colony_send (can promote sandbox/effort) / colony_spawn"| Sol & Terra
    Hub -->|"Native parallel subagents"| Neon & Hydro
    Neon & Hydro & Sol & Terra -->|"done (dormant, warm memory)"| DB
    DB --> Verify["Stage 4: Independent Read-Only Verifier (Gemini 4 Hydrogen / Codex Sol High)"]
    Verify -->|"Pass → deliver | Issues → colony_send back to author"| Deliver["Final Delivery (Queen stays lit for next round)"]
    DB -.->|"Per-conversation window.sidecar.conversationId"| UI["Sidecar Auxiliary Pane: Ant Colony"]
```

---

## Prerequisites

| Requirement | Details | Required? |
| :--- | :--- | :---: |
| **Google Antigravity** | Antigravity App, IDE, or `agy` CLI | **Required** |
| **Node.js** | **v22.16+ / v24+** (uses built-in `node:sqlite`; zero `npm install` needed) | **Required** |
| **OpenAI Codex CLI** | Official `@openai/codex` CLI signed into your OpenAI account | Optional *(gracefully degrades to Antigravity native pools if absent)* |
| **DeepSeek Harness CLI** | Official `@deepseek-ai/dsh` CLI (`headless` profile) signed into your DeepSeek account | Optional *(falls back to Coordinator structuring if absent)* |

---

## Installation & Configuration

### Option 1: Let Your Antigravity Agent Install & Configure Everything (Recommended)

Copy and paste the prompt below directly into **Antigravity**:

```text
Please install and configure the Ant Colony plugin from https://github.com/yc0203/ant-colony into my global Antigravity plugins directory (~/.gemini/config/plugins/ant-colony):
1. Verify my Node.js version is >= 22.16 (needed for built-in node:sqlite).
2. Install the plugin via `agy plugin install https://github.com/yc0203/ant-colony` (or `git clone https://github.com/yc0203/ant-colony ~/.gemini/config/plugins/ant-colony`).
3. Detect whether official `codex` CLI and `dsh` CLI are available on my PATH (do NOT read any auth/credential files; if either is missing, tell me how it will gracefully degrade or how to set CODEX_INSTALL_DIR / CODEX_HOME / DSH_INSTALL_DIR).
4. Run `node --test ~/.gemini/config/plugins/ant-colony/tests/smoke.test.mjs` and confirm all 5 tests pass with 0-byte stderr.
5. Remind me to reload Antigravity so the `ant_colony` MCP server and `Ant Colony` sidecar activate.
```

### Option 2: One-Line CLI Install

```bash
# Install directly via Antigravity CLI
agy plugin install https://github.com/yc0203/ant-colony

# Or clone directly into the global plugins folder
git clone https://github.com/yc0203/ant-colony ~/.gemini/config/plugins/ant-colony
```

### Option 3: Verify Installation Locally

```bash
node --test ~/.gemini/config/plugins/ant-colony/tests/smoke.test.mjs
```

Expected output: **5/5 tests pass, exit code 0, 0-byte stderr**. Then **reload / restart Antigravity** so the `ant_colony` MCP server and **Ant Colony Board** sidecar start automatically.

### Optional Environment Variables

Ant Colony automatically resolves standard `PATH` and `~/.codex`. Override only if your CLIs live in custom folders:

| Variable | Purpose | Default Resolution |
| :--- | :--- | :--- |
| `ANT_COLONY_DB_PATH` | Custom SQLite board database path | `~/.gemini/antigravity/plugin_data/ant-colony/colony.db` |
| `CODEX_INSTALL_DIR` | Custom `@openai/codex` installation folder | `CODEX_INSTALL_DIR` → system `PATH` |
| `CODEX_HOME` | Custom Codex home directory (read-only cache lookup) | `CODEX_HOME` → `~/.codex` |
| `DSH_INSTALL_DIR` | Custom `@deepseek-ai/dsh` installation folder | `DSH_INSTALL_DIR` → system `PATH` |

---

## How to Use

Ant Colony **never auto-starts** in regular chats. Invoke it explicitly with `/ant-colony`:

### Example 1: Full Multi-Model Parallel Development
> `/ant-colony` Add JWT refresh token rotation and automatic frontend session renewal. Refine the prompt with DeepSeek Flash, plan with Gemini 4 Carbon, implement in parallel based on live quotas, and cross-review before finishing.

### Example 2: Same-Chat Follow-Up with Warm Cache Ant Reuse (Read-Only → Write Promotion)
> `/ant-colony` Wake up the backend auditor ant to directly fix the race condition it found, and have the API worker add unit tests for token replay protection.

*(Ant Colony automatically reactivates the same conversation's colony `done` → `active`, appends a new collapsible workflow group, and wakes dormant ants via `colony_send` with preserved `session_id` + in-place `sandbox: "workspace-write"` promotion.)*

### Example 3: Cross-Model Read-Only Code Review
> `/ant-colony` Run a read-only cross-model review on uncommitted changes (Gemini 4 Hydrogen for architecture/edge cases, Codex `gpt-6.2-sol high` for concurrency/security).

---

## Model Routing & 12 MCP Tools

| Role | Default Engine & Model | Effort | Default Sandbox | Responsibility |
| :--- | :--- | :---: | :---: | :--- |
| `prompt-refiner` | DSH · `deepseek-flash` | — | `read-only` | Stage 1 prompt structuring only (strictly blocked from coding) |
| `architect` | Native · `gemini-4-carbon-high` | `high` | `read-only` | Architecture planning & quota-aware splitting (never defaults to costly `gpt-6.2-astra`) |
| `coder-neon` | Native · `gemini-4-neon-high` | `high` | `workspace-write`* | Primary Antigravity parallel implementation |
| `coder-sol` | Codex · `gpt-6.2-sol` | `medium` | `workspace-write`* | Primary Codex implementation (500k context, `--worktree` for parallel edits) |
| `deep-solver` | Native · `gemini-4-hydrogen-high` | `high` | `workspace-write`* | Complex algorithms, concurrency bugs, deep refactors |
| `vision-ui` | Codex · `gpt-6.1-terra` | `medium` | `read-only` | Screenshot inspection & UI layout diagnostics |
| `verifier` | Native · `gemini-4-hydrogen-high` | `high` | `read-only` | Independent read-only code review & regression verification |

*\*MCP `colony_spawn` enforces `sandbox: "read-only"` by default; pass `sandbox: "workspace-write"` explicitly for authorized code authors.*

**Bundled 12 MCP Tools (`ant-colony_ant_colony`)**: `colony_models` · `colony_init` · `colony_refine_prompt` · `colony_plan` · `colony_spawn` · `colony_send` · `colony_post` · `colony_board` · `colony_status` · `colony_wait` · `colony_switch_model` · `colony_kill`

---

## Security & Privacy Redlines

- **100% Official Interfaces Only**: Talks solely to local Antigravity Language Server RPC, official `codex` CLI, and official `dsh` CLI. Zero third-party reverse proxies.
- **Zero Credential Reading**: Strictly never reads, parses, or prints `auth.json`, `.credentials.yaml`, or API keys.
- **Strict Sandboxing & Boundary Checks**: Validates `sandbox` enum (`read-only | workspace-write`), verifies `cwd` stays inside the workspace root via `fs.realpathSync`, and whitelists all UI state/channel/engine classes.
- **Startup Zombie Recovery**: Automatically cleans up orphaned `working`/`queued` CLI ants left by unexpected restarts.

---

## License

Released under the [MIT License](LICENSE).
