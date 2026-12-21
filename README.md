<div align="center">

[简体中文](README.zh-CN.md) · **English**

<img src="assets/logo.svg" alt="Ant Colony logo" width="84" />

# Ant Colony

**Google Antigravity plugin — Orchestrate 3 AI engines · Reuse dormant ants · Maximize Prompt Cache · Balance live quotas**

Zero third-party dependencies · Official CLIs & RPC only · Built-in Sidecar dashboard

[![License: MIT](https://img.shields.io/badge/License-MIT-10b981.svg)](LICENSE)
[![Version v1.5.1](https://img.shields.io/badge/Version-v1.5.1-f59e0b.svg)](plugin.json)
[![Node.js 22.16+ or 24+](https://img.shields.io/badge/Node.js-22.16%2B_(22.x)_or_24%2B-38bdf8.svg)](plugin.json)
[![Zero Dependencies](https://img.shields.io/badge/Dependencies-Zero-3b82f6.svg)](server/mcp-server.mjs)
[![Official CLIs Only](https://img.shields.io/badge/Channel-Official%20CLI%20Only-22c55e.svg)](SECURITY.md)
[![Security Policy](https://img.shields.io/badge/Security-Policy-818cf8.svg)](SECURITY.md)

[Why Ant Colony](#why-ant-colony) · [Live Preview](#live-preview) · [How to Install](#how-to-install) · [How to Use](#how-to-use) · [Changelog](#changelog) · [Friendly Links](#friendly-links) · [Security](SECURITY.md)

</div>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/architecture-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/architecture-light.svg" />
    <img alt="Ant Colony architecture" src="assets/architecture-dark.svg" width="860" />
  </picture>
</p>

<p align="center">
  <img alt="Ant Colony 4-stage lifecycle and dormant wakeup loop" src="assets/colony-pipeline.svg" width="860" />
</p>

---

## Why Ant Colony?

In nature, an ant colony solves engineering problems far beyond any single ant through **strict caste division**, **lightweight pheromone trails**, **dormant resting & reactivation**, and **dynamic quota-aware foraging**. **Ant Colony** brings this exact biomimetic architecture to **Google Antigravity**, coordinating **DeepSeek Flash**, **Antigravity Native Gemini 4 (Carbon / Neon / Hydrogen)**, and **OpenAI Codex CLI (`gpt-6.2-sol` / `gpt-6.1-terra`)** in one isolated, non-blocking workspace.

It **never auto-starts** in normal conversations — simply type `/ant-colony` when you want multi-model horsepower:

### 1. Specialize every model & cut wasted quota
Stage 1 runs **DeepSeek Flash** (read-only `--json` metered) solely to sharpen messy user prompts into crisp engineering specs. Stage 2 defaults to **Gemini 4 Carbon** for architecture planning and conflict-free file splitting — never defaulting to expensive `gpt-6.2-astra`.

### 2. Run dual engines in true parallel & weight by live quotas
`server/quota.mjs` monitors **Antigravity** (Gemini / Claude pools), **Codex CLI** (5h / 7d windows), and **DSH** metered status in real time (300s singleflight cache, zero console popups). Whichever pool has more remaining quota automatically takes more parallel slices — scaling up to 3–4 concurrent Codex CLI workers (with `--worktree` Git isolation) alongside Antigravity native subagents.

### 3. Wake dormant ants for warm Prompt Cache hits
Completed ants enter a zero-token `done` dormant state (grayed out in the UI) while retaining their private memory (`codex exec resume` `session_id` / native subagent conversation). For follow-up fixes or repeated tasks, the coordinator wakes the same dormant ant via `colony_send` — preserving warm Prompt Cache prefixes and even promoting a `read-only` auditor to `workspace-write` in place.

### 4. Accumulate cleanly per chat, isolated across chats
Every Antigravity conversation owns **one accumulating colony** strictly bound to `window.sidecar.conversationId`. Switching chats gives a 100% clean slate; invoking `/ant-colony` again in the same chat reactivates the colony (`done` → `active`) and appends collapsible workflow groups on the same board.

> [!NOTE]
> **Zero-Config Native Fallback & Built-In Updates**: Even without `codex` or `dsh` installed locally, Ant Colony runs smoothly on Antigravity's native Gemini / Claude pools with zero errors. The Sidecar header also includes one-click GitHub version checks and optional auto-updates.

---

## Live Preview

<p align="center">
  <a href="assets/demo.mp4" title="Watch full 42s HD video with audio (MP4)">
    <img src="assets/demo-preview.webp" alt="Ant Colony v1.3 Demo — 3-Engine Collaboration, Vector Overview, Hex Nest & Dormant Wakeup" width="840" />
  </a>
</p>
<p align="center"><sub><b>42s Live Demo Preview</b> — Auto-playing animated WebP preview; click to open or download the full H.264 HD video with audio (<a href="assets/demo.mp4"><code>assets/demo.mp4</code></a>, 3.8 MB).</sub></p>

---

## How to Install

**Prerequisites**:
- **Google Antigravity** (App, IDE, or `agy` CLI)
- **Node.js 22.16+ (22.x) or 24+** (uses built-in `node:sqlite`; zero `npm install` needed)
- **Optional CLIs**: Official `@openai/codex` CLI and/or `@deepseek-ai/dsh` CLI (`headless` profile). Missing either gracefully degrades to Antigravity's native pools without errors.

### Option 1: Let Antigravity install & configure it (Recommended)

Send this prompt directly to **Antigravity**:

```text
Please install and configure the Ant Colony plugin from https://github.com/yc0203/ant-colony into my global Antigravity plugins directory (~/.gemini/config/plugins/ant-colony):
1. Verify my Node.js version is >= 22.16 (needed for built-in node:sqlite).
2. Install the plugin via `agy plugin install https://github.com/yc0203/ant-colony` (or `git clone https://github.com/yc0203/ant-colony ~/.gemini/config/plugins/ant-colony`).
3. Ask me whether I have (or want to configure custom paths for) `codex` CLI, `dsh` CLI (DeepSeek Flash), or other Agent CLIs (e.g. `CODEX_INSTALL_DIR` / `CODEX_HOME` / `DSH_INSTALL_DIR`; NEVER read any auth/credential files):
   - Save custom paths as JSON string values in `~/.gemini/antigravity/plugin_data/ant-colony/local-config.json`. Never edit the repository's `mcp_config.json` or `sidecars/colony-board/sidecar.json` for local paths. Keeping them outside the checkout prevents conflicts during one-click updates and hot reloads.
   - If a CLI is NOT installed on my machine, do NOT throw errors — simply inform me that Ant Colony automatically substitutes Antigravity native models (Gemini / Claude) seamlessly.
   - ONLY report an error and troubleshooting steps if a CLI binary IS detected on my machine yet fails to run or respond.
4. Run `node --test ~/.gemini/config/plugins/ant-colony/tests/smoke.test.mjs` and confirm all 16 tests pass with 0-byte stderr.
5. Remind me to reload Antigravity so the `ant_colony` MCP server and `Ant Colony` sidecar activate.
```

### Option 2: One-line terminal install

```bash
# Install directly via Antigravity CLI
agy plugin install https://github.com/yc0203/ant-colony

# Or clone directly into the global plugins folder
git clone https://github.com/yc0203/ant-colony ~/.gemini/config/plugins/ant-colony
```

### Option 3: Verify locally

```bash
node --test ~/.gemini/config/plugins/ant-colony/tests/smoke.test.mjs
```

Expected output: **16/16 tests pass, exit code 0, 0-byte stderr**. Restart or reload Antigravity after installing.

---

## How to Use

Invoke `/ant-colony` in any Antigravity conversation whenever you want multi-model orchestration:

- **Full 4-stage parallel feature build**:
  > `/ant-colony` Add JWT refresh token rotation and automatic frontend 401 session renewal. Refine with DeepSeek Flash, plan with Gemini 4 Carbon, implement in parallel by live quotas, and cross-review before finishing.

- **Same-chat follow-up with warm cache reuse (`read-only` → `workspace-write`)**:
  > `/ant-colony` Wake up the backend auditor ant to directly fix the race condition it reported, and have the API worker add replay-protection unit tests.

- **Fast cross-model Code Review**:
  > `/ant-colony` Run a read-only cross-model review on uncommitted changes (`Gemini 4 Hydrogen` for architecture/edge cases, `Codex gpt-6.2-sol high` for concurrency/security).

---

## Reference & Configuration

<details>
<summary><b>Model Routing Matrix & 13 MCP Tools (click to expand)</b></summary>

| Role | Economy Default (`high`) | Performance Default | Default Sandbox | Responsibility |
| :--- | :--- | :--- | :---: | :--- |
| `prompt-refiner` | DSH · `deepseek-flash` | DSH · `deepseek-flash` | `read-only` | Stage 1 prompt structuring only (strictly blocked from coding) |
| `architect` | Native · `gemini-4-neon-high` (`high`) | Native · `gemini-4-carbon-high` (`high`) | `read-only` | Architecture planning & quota-aware splitting (`economy` never defaults to Astra) |
| `coder-native` | Native · `gemini-4-neon-high` (`high`) | Native · `gemini-4-neon-xhigh` (`xhigh`) | `workspace-write`* | Primary Antigravity parallel implementation |
| `coder-codex` | Codex · `gpt-6.2-sol` (`high`) | Codex · `gpt-6.3-astra` (`xhigh`) | `workspace-write`* | Primary Codex implementation (`--worktree` for parallel edits) |
| `light-task` | Codex · `gpt-6.2-sol` (`high`) | Native · `gemini-4-neon-high` (`high`) | `workspace-write`* | Focused small edits & utility tasks |
| `verifier-native` | Native · `gemini-4-hydrogen-high` (`high`) | Native · `claude-opus-5-5` (`high`) | `read-only` | Independent native read-only code review |
| `verifier-codex` | Codex · `gpt-6.1-sol` (`high`) | Codex · `gpt-6.3-astra` (`high`) | `read-only` | Independent cross-engine Codex code review |
| `vision-ui` | Codex · `gpt-6.1-terra` (`high`) | Codex · `gpt-6.1-terra` (`xhigh`) | `read-only` | Screenshot inspection & UI layout diagnostics |
| `image-gen` | Native · `image-generator` / Codex · `image_gen` | Native · `image-generator` / Codex · `image_gen` | `workspace-write`* | Dual key-free host-managed image generation (exempt from low-quota text fallback) |

*\*`colony_spawn` enforces `sandbox: "read-only"` by default; pass `sandbox: "workspace-write"` explicitly for authorized code authors and `codex:image_gen`.*

**13 MCP Tools (`ant-colony_ant_colony`)**: `colony_models` · `colony_init` · `colony_configure` · `colony_refine_prompt` · `colony_plan` · `colony_spawn` · `colony_send` · `colony_post` · `colony_board` · `colony_status` · `colony_wait` · `colony_switch_model` · `colony_kill`

</details>

<details>
<summary><b>Optional Environment Variables, Directory Layout & Notes (click to expand)</b></summary>

For custom paths, put the three supported keys below in `~/.gemini/antigravity/plugin_data/ant-colony/local-config.json` as non-empty JSON strings. Environment variables take precedence when set. Keep the repository's `mcp_config.json` and `sidecars/colony-board/sidecar.json` free of local path edits so one-click updates and hot reloads can run without conflicts.

| Variable | Purpose | Default Resolution |
| :--- | :--- | :--- |
| `ANT_COLONY_DB_PATH` | Custom SQLite board database path | `~/.gemini/antigravity/plugin_data/ant-colony/colony.db` |
| `CODEX_INSTALL_DIR` | Custom `@openai/codex` installation folder | Environment → `local-config.json` → system `PATH` / defaults |
| `CODEX_HOME` | Custom home directory for Codex CLI runs | Environment → `local-config.json` → Codex default (`~/.codex`) |
| `DSH_INSTALL_DIR` | Custom `@deepseek-ai/dsh` installation folder | Environment → `local-config.json` → system `PATH` / defaults |

```text
ant-colony/
├── plugin.json                  # Plugin manifest (v1.5.1) & starter prompts
├── mcp_config.json              # Zero-dependency stdio MCP config
├── SECURITY.md                  # Security & zero-credential policy
├── assets/                      # Logo, adaptive dark/light SVGs & demo video assets
├── server/                      # mcp-server.mjs, store.mjs, runners.mjs, app-server-client.mjs, quota.mjs, routing.mjs, updater.mjs
├── sidecars/colony-board/       # Sidecar HTTP/SDK server, main board & Floating HUD (Web/WPF/macOS)
├── skills/ant-colony/SKILL.md   # Orchestration skill & golden rules
└── tests/smoke.test.mjs         # 16-test E2E, mock CLI, UI contract & security suite
```

</details>

---

## Changelog

<details>
<summary><b>Release History — Latest v1.5.1 (click to expand)</b></summary>

### v1.5.1
- **Curated 4-Theme Gallery (`frosted` Classic / `lumina` Aesthetic / `aegis` Sci-Fi / `mochi` Cute — 4 Styles × Light/Dark = 8 Themes Across Board, Web HUD & WPF HUD)**: Retires legacy skins (`tactile` / `cyber` / `tokusatsu` / `meadow` / `avengers`) and legacy WebP backdrops (`-60 KB` HTML footprint), upgrades `#skinGalleryPopover` to a balanced `2 × 2` grid, and syncs all 4 themes across `index.html`, `hud.html`, and `hud-host.ps1` (`palettes=8`, with graceful fallback to `frosted` for legacy saved preferences).

### v1.5.0
- **3 Architectural Flagship UIs (`lumina` Aesthetic / `aegis` Sci-Fi / `mochi` Cute)**: Introduces the `data-ui-arch` layout/instrument polymorphism engine synced across Board, Web `/hud`, and Windows WPF HUD:
  - **Lumina Atelier (`lumina` — Editorial Spatial Glass)**: Detached floating island header, asymmetric `1.24fr : 0.88fr` gallery stage, Roman numeral salon placards, Didone/Songti serif display typography, 2.5D silk-aurora vector parallax, astrolabe star-ring progress dial with orbiting star satellite, faceted crystal perfume-flacon quota vials, and gold-filigree gem ants.
  - **Aegis Tactical Deck (`aegis` — Orbital Sci-Fi Command Deck)**: Live `#tacticalTelemetryBar` sub-header (`SYS.UTC` clock, SSE/POLL link status, `#seq` head, cache hit rate & 10-segment live `ENG.LOAD` waveform), optical reticle corner brackets `┌┐└┘` + `SECTOR` callsign plates, chamfered octagonal `clip-path` bridge console dock, azimuth radar-sweep progress ring, 10-segment discrete plasma reactor cells, and visor-lit recon mecha drones.
  - **Mochi Ant Kingdom (`mochi` — Cozy Kawaii Diorama)**: Expressive inline SVG **Chibi Mochi Ant Mascot Engine** with 6 live role/state expressions & props (Queen heart-ruby crown + starry eyes + wand, working yellow hardhat + sparkles, detective round glasses + magnifier, queued honey droplet, completed smile + 4-leaf clover sprout, sleeping snot-bubble `Zzz` vs dizzy band-aid), `32px` stitched marshmallow cloud cards, bouncy spring physics, and **Boba Milk-Tea Quota Cups** (domed lid + striped straw + cheese foam + floating brown-sugar boba pearls).
- **Full-Stack Performance Engine (`PRAGMA data_version`, Re-entrant Transactions, Pre-Cached Gzip/ETag & `<50ms` WAL SSE)**:
  - Adds cross-process `getStoreRevision()`, nested-safe `withTransaction()` atomic worker completion writes, 4 composite SQLite indexes, and `includeContent: false` column projection in `ColonyStore`.
  - Adds `POST /api/state` `clientStateRev` O(1) zero-SQL short-circuit (`~35 KB -> ~140 B` when idle) + `clientStaticRev` catalog dedup, pre-cached `node:zlib` Gzip (`-79.6%` HTML transfer size) + `ETag/304`, and WAL `fs.watch`-driven `GET /api/state/stream` live SSE push (`<50ms` latency).
  - Fixes `_releaseCodexSlot()` 429 backpressure enforcement, converts post-turn `git diff --stat` & runtime `taskkill` to non-blocking async calls, adds trailing-edge live activity flush, self-heals expired low-quota windows (`resetAt <= now`), pauses all CSS `@keyframes` when hidden (`data-paused="1"`), and enables `content-visibility: auto` + lazy Board rich-text hydration.
- **UX Power Tools & Coordinator Ergonomics**: Adds live worker running stopwatches, intuitive cache token-savings pills, warm-session / archived badges, task `#seq` jump chips, Board 1-click copy / code header & >26-line collapse / `★ Deliverables` filter, 1-click Colony Retro Markdown export, clickable `@ant` chips in `Incident Log`, 380px narrow Aux Pane polish, upfront `reuseCandidates` + `compact: true` in `colony_status`, and enriched `colony_wait`.

### v1.4.0
- **Two-Step Base Model → Reasoning Effort Selector, 6 Core Cards & Collapsible Advanced Slots**: Refactors `#cfgDropdownPortal` into a deduplicated base-model dropdown (`splitNativeModelId` / `composeNativeModelId` with `5.5 → 5-5` normalization and dynamic Codex `models_cache.json` discovery) paired with inline `role="radiogroup"` reasoning-effort pills (`low..persistent`, full keyboard navigation, `⚠ 高耗` badges, and `宿主自动选版（免 Key）` read-only labels for hosted image models). Organizes `Config` into a symmetric **6-card (2×3) core grid** plus a default-collapsed `<details class="cfg-advanced">` section tracked in `lastConfigSig` to prevent 2.5s polling resets, and aligns `tactile` blur-removal plus `tokusatsu`/`meadow`/`avengers` card styling.
- **Economy `high` & Performance Flagship Presets**: Updates `economy` defaults to `high` effort across reasoning roles (`architect`/`coder-native` → `gemini-4-neon-high`, `coder-codex`/`light-task` → `gpt-6.2-sol`, `verifier-native` → `gemini-4-hydrogen-high`, `verifier-codex` → `gpt-6.1-sol`, `vision-ui` → `gpt-6.1-terra` — **never defaulting to Astra**), and upgrades `performance` defaults to flagship tiers (`gemini-4-carbon-high`, `gemini-4-neon-xhigh`, `gpt-6.3-astra`, `claude-opus-5-5`, `gpt-6.1-terra` `xhigh`) with zero-loss read-time migration for legacy `role_config_json` / `colony_role_config`.
- **End-to-End `expertTitle` Identity Badges**: Introduces `ROLE_EXPERT_TITLES`, `sanitizeExpertTitle`, and `resolveExpertTitle` persisted via idempotent `ants.expert_title` migration and surfaced in first-dispatch role contract headers, `colony_status` / `reuseCandidates`, Overview Active Worker cards, Members, Board message headers, Web `/hud`, and Windows WPF `hud-host.ps1`.
- **Dual Key-Free `image-gen` Channels & Prompt Cache Guardrails**: Opens both `native:image-generator` and `codex:image_gen` (exempt from low-quota text fallback; `codex:image_gen` omits `-m image_gen`, enforces `workspace-write`, and writes unique timestamped filenames). Adds `input_tokens` / `cached_input_tokens` / `reasoning_tokens` parsing & persistence with `cacheStats.hitRatePct` badges, resets `session_id` with honest `promptCachePreserved` on `model` or active `effort` changes, extends `configDriftHint` to `effort`, attaches `quotaRoutingAdvice` to `colony_spawn`, and prevents all-`null` quota fetches or poisoned cache rows from overwriting valid snapshots or locking a 5-minute cooldown (`15s` failure TTL).
- **Tiered Effort Watchdogs (`persistent` No-Retry) & Opt-In `codex app-server`**: Scales idle watchdogs by effort (`low:180..persistent:900`) coupled with `STALE` kill recommendations, adds `persistent → ultra` to `stepDownEffortOnTimeout`, disables automatic timeout retry on `persistent`, and ships opt-in `CODEX_TRANSPORT=app-server` (`server/app-server-client.mjs`) with automatic fallback to `codex exec`.

### v1.3.8
- **2.5D Multi-Plane Parallax Engine, 3 New Crossover Skins & Theme Gallery**: Expands Ant Colony from 3 to **6 complete skins × Light/Dark (12 themes)** across the Main Board, Web HUD (`/hud`), and Windows native WPF HUD (`hud-host.ps1` with `palettes=12`). Adds **Tokusatsu (`光之巨人`)**, **Meadow (`青青草原`)**, and **Avengers Tactical (`复仇者战术`)** with distinct card silhouettes, animated Color Timer / cartoon bubble / tactical reticle styling, 6 local `1920×1080` WebP parallax layers (`468 KB` total, dual-mode safe `/assets/` routing with `realpathSync` traversal guard), single-rAF mouse/scroll parallax (`prefers-reduced-motion` aware), and a compact 2×3 **Theme Gallery** popover (`0` WebP fetches on classic skins).
- **Cross-Instance Zombie Recovery Fix & Live-Handle `colony_wait`**: Persists `owner_pid` and `worker_pid` on `ants` (idempotent SQLite migration) so starting a second MCP instance never kills live workers owned by another window; skips recovery when either PID is alive or `last_activity_at < 90s`, merges in-memory `runningProcs`/`liveActivities` into `waitForCompletion()` to stop false `alreadyIdle: true`, and safely runs `PRAGMA wal_checkpoint(TRUNCATE)` on `store.close()`.
- **Authoritative Hot `roleConfig` Routing & Session Lifecycle Hygiene**: Enforces latest `roleConfig.roles[stageId]` in `colony_spawn` and `colony_plan` unless `forceModel: true` (preserving `verifier-codex` vs `verifier-native` cross-engine slot isolation), surfaces `configUpdatedAt` + `configDriftHint` on dormant wakeups, separates **Save as Global Default** (`saveAsDefault`) in Config UI, persists `native_conv_id` for native subagent reuse, and adds zero-token official **`codex archive` / `unarchive`** lifecycle automation (`codexAutoArchive`, default on) plus optional `--ephemeral` single-shot Codex runs.

### v1.3.7
- **Floating Desktop HUD (`hud-host.ps1` / `hud-host-mac.js` / `hud.html`)**: Adds a zero-dependency transparent always-on-top desktop Floating HUD (`WS_EX_NOACTIVATE` zero focus stealing, native `DragMove()` + edge snap, top-center `262×36px` progress pill smoothly morphing into a working-ants command card on hover, `<50ms` SSE `/api/hud/stream`, 3-tier `hostFocusEvent` auto-follow, and live floating danmaku ribbons for dispatch/done/clickable error/milestones), launched in 1 click from the board header.
- **Two Brand-New Light+Dark UI Skins (`tactile` & `cyber`)**: Expands Ant Colony from 1 to **3 complete skins × Light/Dark (6 themes)** — adding **Tactile Ink (`手账硬边`)** and **Cyber Amber (`生物荧光`)** alongside the default **Frosted Tactile (`毛玻璃`)**, synced across the Main Board (`#skinSwitcher`), Web HUD (`#skinBtn`), and Windows WPF HUD (`BtnSkin`).
- **Anti-Timeout Engine, Cache-Safe Context Upgrades & English Incident Log**: Fixes timeout/failover progress so replaced errors (`recovered` status) cleanly reach **100%** and log in a conditional bottom English **`Incident Log`** (hidden when zero issues occur); adds continuous JSONL live worker heartbeat & `killRecommendation` (ending blind `colony_kill` cascades), effort-aware watchdogs (`high=480s`/`xhigh=600s`) + 1-shot **Warm Auto-Resume** preserving Prompt Cache, per-session `#seq` deduplication (`injected_seqs_json`), anchor-preserving `compactWithAnchors`, zero-dep SQLite **FTS5 `colony_board(query)`**, deterministic `colony_status(includeCheckpoint: true)` & Failover Frontier Delta, plus adaptive Codex `429`/timeout backpressure.

### v1.3.6
- **Per-Worker & Per-Engine Token Analytics + Frosted Gradient Cards**: Adds per-worker current-task & colony Token badges (`.m-tok-kpi`) on `Members`, upgrades `Members` and `Board` cards to Queen-style `135deg` directional frosted glass gradients, adds an enlarged unified Token usage pill across all 3 Overview quota cards (`Antigravity` / `Codex CLI` / `DSH`), and declutters the Goal progress ring center and Antigravity model breakdown rows.
- **Zero-Conflict Self-Updating & Tiered Hot Reload (`hot_ui` / `hot_sidecar` / `reload_window`)**: Fixes false dirty-tree update failures by ignoring untracked files & CRLF drift (`.gitattributes`), auto-preserving local `mcp_config.json` & `sidecars/colony-board/sidecar.json` across `git stash → pull --ff-only → pop` and archive rollbacks, retrying direct connections when dead local proxies fail, adding external local CLI path overrides (`~/.gemini/antigravity/plugin_data/ant-colony/local-config.json`), and hot-reloading UI/Sidecar updates automatically when MCP core files are unchanged.
- **Cross-Platform Local CJK & Latin Typography**: Applies coordinated zero-external-CDN display, editorial body, UI control, and monospace font stacks tailored for Chinese and English readability across Windows, macOS, and Linux.

### v1.3.5
- **Full-Site Frosted Tactile Glass Overhaul (Light Pearl + Dark Obsidian)**: Unifies all 5 tabs (`Overview`, `Nest`, `Board`, `Members`, `Config`) and `Standby` under a full-canvas frosted glass aesthetic (building on `@309z`'s Frosted Tactile Dock PR #3) with deepened high-contrast light-mode lime (`#4d8f00`), electric dark-mode acid-lime (`#d4ff33`), viewport-fixed floating capsule dock, top-right persistent `v1.3.5` pill, and enlarged `40px` update controls in the `⋯` menu.
- **Conflict-Free "Top 2 Narrow + Bottom 1 Wide" Overview & Vertical Test-Tube Quota Deck**: Replaces redundant quota bar charts with sleek Z-stacked frosted cards featuring engine-colored vertical glass test-tubes (Antigravity purple / Codex green / DSH blue), mouse-wheel card cycling, hover-reveal concurrency slot strips, and a unified 3-panel swap (`Goal`, `Quota`, `Hive Workspace`) where any expanded panel smoothly takes the full-width bottom stage while the other two align equal-height on top; embedded Goal workflow groups expand as full-width cards without truncating task titles.
- **Redesigned Nest / Board / Members / Config & Key Bug Fixes**: Upgrades `Nest` (frosted segmented controls, slim scrubber, floating legend), `Board` (single-row toolbar, vertical timeline dots, 3px left accent rail), `Members` (warm amber-gold Queen KPI banner + 2-column engine-glow worker grid), and `Config` (2-column frosted stage cards); fixes the 100% Goal ring 35° gap (`non-scaling-stroke`), fixes full-width stretched badges in `#nestDetail`, widens initial config reminders, and ships automated GitHub Actions CI + Issue/PR templates.

### v1.3.4
- **Swarm-Style Standby Landing Screen (`is-standby`)**: Boots the Sidecar board in a clean standby view (`#standbyScreen`, `syncStandbyMode`) whenever no colony is active in the current conversation — hiding main tabs, workspace panels, and footer until `/ant-colony` activates a colony, then seamlessly unlocking and rendering the live workspace.
- **One-Click `/ant-colony` Copy & Quick Onboarding Guide**: Displays a welcoming standby hero with a one-click copy `/ant-colony` command button (Clipboard API + fallback), concise 3-part quick guide (Usage, Role Configuration tips, Multi-Engine Benefits), live per-conversation isolation status pill, and a guard preventing premature config saves while unattached.

### v1.3.3
- **Dark-Theme Model Config Portal Dropdown & Theme Switcher**: Replaces the fragile native `<select>` with a theme-adaptive, ARIA/keyboard-accessible portaled dropdown (`#cfgDropdownPortal`) immune to dark-theme 1-row clipping and polling DOM resets; adds a persistent **Auto / Light / Dark** switcher (`#themeSwitcher`) with `!important` host canvas overrides so forced Light/Dark themes cleanly override aggressive host preload backgrounds.
- **0px-Aligned 1200px Responsive Layout**: Widens the board container (`--col: 1200px`) with pixel-exact alignment across header, tabs, hero, quota, and footer from narrow 360px sidebars to 1280px+ desktops with zero horizontal overflow.
- **Role Identity Contracts with Prompt Cache Preservation**: Exports `ROLE_IDENTITY_PROFILES` and `buildRoleIdentityConstraint` from `server/routing.mjs` and wires them into `composeIsolatedPrompt` / `colony_spawn` / `colony_send` — prepending a compact 5-line Role Contract on cold Turn 1 spawns while injecting 0 boilerplate (or a 1-line sandbox/role delta) on warm resumptions to maximize Prompt Cache prefix hits; trims `skills/ant-colony/SKILL.md` by ~42%.
- **Context Hygiene & Core Runtime Performance**: Switches MCP responses to compact JSON (~25–35% token savings), trims redundant config/quota blobs, and bounds unbounded message outputs (`colony_wait`, `colony_board` feed, sync `colony_spawn`/`colony_send`); adds SQLite performance `PRAGMA`s, 5 hot-path indexes, and prepared statement caching; introduces short-TTL env/mtime-validated CLI status caching, bounded head+tail stream buffers, and single-pass Sidecar polling.

### v1.3.2
- **Dual-Mode Role Configuration Table (`Performance` / `Economy`) & One-Click Presets**: Adds the `模型配置 Config` tab (`/api/role-config`) and MCP `colony_configure` tool (13 tools total) with full model dropdowns across all 3 engines, `[推荐]` badges per mode, `high` reasoning effort defaults, and non-blocking pre-run visibility.
- **Strict Quota Fallback Guard (`Weekly < 5%` or `5h < 15%`)**: Automatically substitutes models to the healthiest backup pool (`high` effort) in `colony_plan` / `colony_spawn` / `effectiveRoles` whenever any pool hits `weekly < 5%` or `5h < 15%`.
- **Per-Turn DeepSeek Prompt Refinement Flow**: Runs `colony_refine_prompt` on every new user task/request in the conversation (not just the first turn), routing refined specs through quick Coordinator triage directly to the Architect (`colony_plan`).

### v1.3.1
- **Merged Dual-LS Antigravity Quota & Clean Card Layout**: Concurrently queries and deduplicates both `GetUserStatus` and `GetCascadeModelConfigData` so per-model quotas and weekly windows are never missed; displays `Gem XX% · Cla YY%` cleanly without header overlap, and renders multi-row model breakdowns so both Gemini and Claude model readouts stay visible without truncation.
- **Header Version, Update Checker & Auto-Update Toggle**: Adds compact `[v1.3.1] [检查更新] [自动更新: 关/开]` header chips backed by zero-dependency `server/updater.mjs` (`/api/version`, `/api/auto-update`, `/api/update`) with SemVer comparison, SQLite persistence, dirty-worktree protection, and HTTPS host allowlist enforcement.
- **Interactive CLI Setup & Graceful Native Fallback**: Asks users about `codex` / `dsh` CLI paths during setup; silently substitutes Antigravity native Gemini/Claude models when CLIs are absent, while surfacing clear diagnostics if an installed CLI binary fails health checks.

### v1.3.0
- **1 Conversation = 1 Accumulating Colony**: Reuses and reactivates the active conversation's single colony (`done` → `active`) with collapsible workflow task groups instead of fragmenting panels.
- **Dormant Ant Reuse & In-Place Promotion**: `colony_spawn` detects warm-cache `reuseCandidates`; `colony_send` adds optional `sandbox` and `effort` upgrades (via `-c sandbox_mode=...` on `codex exec resume`).
- **Hive & Quota UI Overhaul**: Point-to-point ant-to-ant `@` directed curved arrows (including same-chamber handoffs), always-lit gold Queen, unified 3-engine concurrency slot strips (`N/3`, `N/∞`), and self-fading beam dots.
- **5 P0 Fixes & Mock-CLI Suite**: Startup orphaned CLI recovery, hang-proof `colony_wait`, strict `sandbox`/`cwd` boundary validation, `nextCursor`/`hasMore` incremental paging, `uiMtime` auto-reload, DSH JS direct launch (>6000-char guard), portable env resolution, and `SECURITY.md`.
- **Activity-Aware CLI Heartbeat Watchdog**: `timeoutSec` (15..3600s, default 300s idle) automatically renews on every live CLI output event up to 30–60 min while streaming, persists Codex `session_id` immediately on `thread.started` for safe resume, and defaults `colony_wait` to 120s.
- **Per-Colony `#1` Message Numbering & Quota/UI Refinements**: Migrates `messages` to composite `PRIMARY KEY (colony_id, seq)` so every new conversation starts cleanly at `#1`; switches `colony_plan` to dynamic quota-aware Architect selection (Carbon / Claude Opus 5.5 / Codex `gpt-6.2-sol`); splits Gemini into 5h + Weekly rows, excludes `gpt-oss` from the Claude pool, moves the quota refresh button into the quota panel, and unifies all 3 engines on Codex-style highlight slot lamps.

### v1.2.0
- Strict per-conversation Sidecar isolation via `window.sidecar.conversationId`, Swarm-style grouped Overview, clean one-line sanitized `taskTitle`, gray-when-done / vivid-when-active worker states, and on-demand `#main` hex chamber rules.

### v1.1.x
- Zero-popup 5-minute 3-engine quota monitoring (`rollout_cache` + Language Server RPC + DSH `--json` token metering), `Gemini 4 Carbon` default planner replacing costly `gpt-6.2-astra`, dynamic hex nest with timeline playback, and NTFS Junction `fs.realpathSync` fix.

</details>

---

## Security & License

- **Official channels only & zero credential access**: See [SECURITY.md](SECURITY.md) for sandbox enforcement, workspace boundary checks, and Sidecar CSRF protection.
- Released under the [MIT License](LICENSE).

---

## Friendly Links

| Name | Description | Link |
| :--- | :--- | :--- |
| &nbsp; | Waiting for your visit | &nbsp; |

---

## Star History

<a href="https://www.star-history.com/?repos=yc0203%2Fant-colony&type=date&legend=top-left">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/image?repos=yc0203/ant-colony&type=date&theme=dark&legend=top-left" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/image?repos=yc0203/ant-colony&type=date&legend=top-left" />
    <img alt="Star History Chart" src="https://api.star-history.com/image?repos=yc0203/ant-colony&type=date&legend=top-left" />
  </picture>
</a>
