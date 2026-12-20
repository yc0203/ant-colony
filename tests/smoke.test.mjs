#!/usr/bin/env node
// Ant Colony v1.3 Plugin Automated QA & E2E Smoke Test Suite (Zero external dependencies, 100% portable)
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import vm from "node:vm";
import { fileURLToPath, pathToFileURL } from "node:url";

// Suppress ExperimentalWarning on Node 22 before importing node:sqlite in unit tests
const origEmitWarning = process.emitWarning.bind(process);
process.emitWarning = (warning, ...args) => {
  const msg = typeof warning === "string" ? warning : warning?.message || "";
  if (/SQLite is an experimental feature/i.test(msg)) return;
  return origEmitWarning(warning, ...args);
};

const { DatabaseSync } = await import("node:sqlite");

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, "..");

const MCP_SERVER_PATH = path.join(PLUGIN_ROOT, "server", "mcp-server.mjs");
const SIDECAR_SERVER_PATH = path.join(PLUGIN_ROOT, "sidecars", "colony-board", "server.mjs");
const SIDECAR_HTML_PATH = path.join(PLUGIN_ROOT, "sidecars", "colony-board", "index.html");
const HUD_HTML_PATH = path.join(PLUGIN_ROOT, "sidecars", "colony-board", "hud.html");
const HUD_LAUNCHER_PATH = path.join(PLUGIN_ROOT, "sidecars", "colony-board", "hud-launcher.mjs");
const HUD_HOST_PS1_PATH = path.join(PLUGIN_ROOT, "sidecars", "colony-board", "hud-host.ps1");
const HUD_MAC_HOST_PATH = path.join(PLUGIN_ROOT, "sidecars", "colony-board", "hud-host-mac.js");
const HUD_WORKER_PATH = path.join(PLUGIN_ROOT, "sidecars", "colony-board", "hud-worker.js");

const { ColonyStore, compactWithAnchors, isPidAlive, sanitizeTaskTitle } = await import(
  pathToFileURL(path.join(PLUGIN_ROOT, "server", "store.mjs")).href
);
const {
  RECOMMENDED_CHOICES_BY_MODE,
  RECOMMENDED_PRESETS,
  ROLE_EXPERT_TITLES,
  ROLE_IDENTITY_PROFILES,
  ROLE_ROUTING_TABLE,
  ROLE_SHORT_TAGS,
  buildRoleIdentityConstraint,
  composeNativeModelId,
  computeQuotaAwareRouting,
  getConfigurableModelCatalog,
  loadCodexModelCatalog,
  normalizeRoleConfig,
  resolveExpertTitle,
  resolveModelWithQuotaFallback,
  resolveRoleIdentityProfile,
  sanitizeExpertTitle,
  splitNativeModelId
} = await import(
  pathToFileURL(path.join(PLUGIN_ROOT, "server", "routing.mjs")).href
);
const {
  QUOTA_FAILURE_TTL_MS,
  QUOTA_TTL_MS,
  buildDshQuotaSnapshot,
  fetchAntigravityQuota,
  fetchCodexQuota,
  getCachedQuotas,
  recordDshQuotaStatus,
  refreshQuotas,
  resetQuotaMemoryCache,
  triggerQuotaRefresh
} = await import(pathToFileURL(path.join(PLUGIN_ROOT, "server", "quota.mjs")).href);
const {
  CLI_STATUS_CACHE_TTL_MS,
  ColonyRunner,
  VALID_SANDBOXES,
  assertValidSandbox,
  buildCodexArchiveArgs,
  buildCodexImageGenPromptPrefix,
  clearCliStatusCache,
  composeIsolatedPrompt,
  computeKillRecommendation,
  detectCliStatus,
  extractActivitySummaryFromJsonlEvent,
  isCodexImageGenModel,
  parseCodexJsonlOutput,
  parseDshJsonlOutput,
  readLocalPluginConfig,
  resolveCodexBin,
  resolveDshBin,
  resolveEffortIdleTimeoutSec,
  resolveLocalConfigPath,
  resolveNativeCodexExe,
  runCodexArchiveCmd,
  spawnCliWithStdin,
  stepDownEffortOnTimeout
} = await import(pathToFileURL(path.join(PLUGIN_ROOT, "server", "runners.mjs")).href);
const { AppServerPool, isAppServerEnabled } = await import(
  pathToFileURL(path.join(PLUGIN_ROOT, "server", "app-server-client.mjs")).href
);
const {
  applyPluginUpdate,
  classifyReloadMode,
  compareVersions,
  createVersionChecker,
  parseVersion,
  readLocalVersion
} = await import(pathToFileURL(path.join(PLUGIN_ROOT, "server", "updater.mjs")).href);
const {
  closeAllHudStreamClients,
  createStandaloneServer,
  getHudPingPayload,
  getHudStatePayload,
  getLastSidecarHostFocus,
  getStatePayload,
  handleHudLaunch,
  handleSelectColony,
  handleRefreshQuotas,
  handleRoleConfigUpdate,
  recordSidecarHostFocus,
  resetSidecarHostFocus,
  closeRuntimeStore
} = await import(pathToFileURL(SIDECAR_SERVER_PATH).href);
const {
  buildHudUrl,
  buildWindowsHudSpawnArgs,
  closeActiveHudProcess,
  closeHudHttpBridge,
  ensureHudHttpBridge,
  getActiveHudHttpBridge,
  getActiveHudProcess,
  isHudSpawnSuppressedInTests,
  launchFloatingHud,
  normalizeHudSkin,
  normalizeHudTheme,
  normalizeLoopbackApiBase,
  resolveWindowsPowerShellExecutable,
  sanitizeHudColonyId
} = await import(pathToFileURL(HUD_LAUNCHER_PATH).href);

const EXPECTED_TOOLS = [
  "colony_models",
  "colony_init",
  "colony_configure",
  "colony_refine_prompt",
  "colony_plan",
  "colony_spawn",
  "colony_send",
  "colony_post",
  "colony_board",
  "colony_status",
  "colony_wait",
  "colony_switch_model",
  "colony_kill"
];

class McpTestClient {
  constructor(dbPath, extraEnv = {}) {
    this.dbPath = dbPath;
    this.stderrChunks = [];
    this.pending = new Map();
    this.nextId = 1;
    this.child = spawn(process.execPath, [MCP_SERVER_PATH], {
      cwd: PLUGIN_ROOT,
      env: {
        ...process.env,
        ANT_COLONY_DB_PATH: dbPath,
        ANT_COLONY_SKIP_LIVE_QUOTA: "1",
        ...extraEnv
      },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true
    });

    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk) => {
      this.stderrChunks.push(chunk);
    });

    this.rl = readline.createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    this.rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      const msg = JSON.parse(trimmed);
      if (msg.id !== undefined && this.pending.has(msg.id)) {
        const { resolve, timer } = this.pending.get(msg.id);
        clearTimeout(timer);
        this.pending.delete(msg.id);
        resolve(msg);
      }
    });

    this.child.on("exit", (code, signal) => {
      for (const [, { reject, timer }] of this.pending) {
        clearTimeout(timer);
        reject(new Error(`MCP server exited unexpectedly (code=${code}, signal=${signal})`));
      }
      this.pending.clear();
    });
  }

  get stderrText() {
    return this.stderrChunks.join("");
  }

  request(method, params = undefined, timeoutMs = 10000) {
    const id = this.nextId++;
    const payload = params === undefined ? { jsonrpc: "2.0", id, method } : { jsonrpc: "2.0", id, method, params };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timed out waiting for JSON-RPC response to ${method} (id=${id})`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(JSON.stringify(payload) + "\n", "utf8");
    });
  }

  notify(method, params = undefined) {
    const payload = params === undefined ? { jsonrpc: "2.0", method } : { jsonrpc: "2.0", method, params };
    this.child.stdin.write(JSON.stringify(payload) + "\n", "utf8");
  }

  async callTool(name, args = {}, timeoutMs = 10000) {
    const resp = await this.request("tools/call", { name, arguments: args }, timeoutMs);
    assert.equal(resp.jsonrpc, "2.0");
    assert.ok(resp.result, `Expected result object for tool ${name}`);
    assert.ok(Array.isArray(resp.result.content) && resp.result.content.length > 0);
    const parsed = JSON.parse(resp.result.content[0].text);
    return { isError: Boolean(resp.result.isError), data: parsed, raw: resp };
  }

  async close() {
    this.rl.close();
    this.child.stdin.end();
    await new Promise((resolve) => {
      if (this.child.exitCode !== null) return resolve();
      const t = setTimeout(() => {
        try {
          this.child.kill("SIGTERM");
        } catch {}
        resolve();
      }, 3000);
      this.child.once("exit", () => {
        clearTimeout(t);
        resolve();
      });
    });
  }
}

function cleanupTempDir(dirPath) {
  try {
    fs.rmSync(dirPath, { recursive: true, force: true });
  } catch {}
}

function createMockCliInstallDirs(baseDir) {
  const codexDir = path.join(baseDir, "mock-codex-install");
  const dshDir = path.join(baseDir, "mock-dsh-install");
  const codexJsPath = path.join(codexDir, "bin", "codex.js");
  const dshJsPath = path.join(dshDir, "lib", "bin.js");
  fs.mkdirSync(path.dirname(codexJsPath), { recursive: true });
  fs.mkdirSync(path.dirname(dshJsPath), { recursive: true });

  const mockCodexScript = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
let stdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => { stdin += c; });
process.stdin.on("end", () => {
  const prompt = stdin.trim();
  const sleepMatch = prompt.match(/MOCK_SLEEP_MS=(\\d+)/);
  const delayMs = sleepMatch ? Number(sleepMatch[1]) : 25;
  const finish = () => {
    const isResume = args.includes("resume");
    const sessMatch = prompt.match(/MOCK_SESSION=([a-zA-Z0-9_-]+)/);
    const sessionId = sessMatch ? sessMatch[1] : (isResume ? "thr-mock-resumed" : "thr-mock-1001");
    if (!isResume) {
      process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: sessionId }) + "\\n");
    }
    const payload = {
      mock: "codex",
      argv: args,
      promptLen: prompt.length,
      promptPreview: prompt.slice(0, 120)
    };
    process.stdout.write(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify(payload) } }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 320, output_tokens: 180 } }) + "\\n");
    process.exit(0);
  };
  if (delayMs > 0) {
    setTimeout(finish, delayMs);
  } else {
    finish();
  }
});
`;
  fs.writeFileSync(codexJsPath, mockCodexScript, "utf8");

  const mockDshScript = `#!/usr/bin/env node
const args = process.argv.slice(2);
const prompt = args[args.length - 1] || "";
process.stdout.write(JSON.stringify({ type: "status", sessionId: "dsh-mock-sess-1", usage: { inputTokens: 100, outputTokens: 50 } }) + "\\n");
process.stdout.write(JSON.stringify({
  type: "final",
  text: "Refined spec (" + prompt.length + " chars): " + prompt.slice(0, 60),
  usage: { totalTokens: 150 }
}) + "\\n");
process.exit(0);
`;
  fs.writeFileSync(dshJsPath, mockDshScript, "utf8");

  return { codexDir, dshDir, codexJsPath, dshJsPath };
}

test("1. Static v1.3 manifest, portable binary resolution, routing defaults, security redlines, NTFS junction fix & v1.3 UI checks", () => {
  const pluginJson = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, "plugin.json"), "utf8"));
  assert.equal(pluginJson.name, "ant-colony");
  assert.equal(pluginJson.version, "1.5.0");
  assert.equal(pluginJson.logo, "assets/logo.svg");
  assert.ok(Array.isArray(pluginJson.suggestedPrompts) && pluginJson.suggestedPrompts.length >= 1);

  const mcpJson = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, "mcp_config.json"), "utf8"));
  assert.equal(mcpJson.mcpServers?.ant_colony?.command, "node");
  assert.deepEqual(mcpJson.mcpServers?.ant_colony?.args, ["${PLUGIN_ROOT}/server/mcp-server.mjs"]);

  const sidecarJson = JSON.parse(
    fs.readFileSync(path.join(PLUGIN_ROOT, "sidecars", "colony-board", "sidecar.json"), "utf8")
  );
  assert.equal(sidecarJson.display_name, "Ant Colony");
  assert.equal(sidecarJson.restart_policy, "always");
  assert.equal(sidecarJson.has_web_ui, true);
  assert.equal(sidecarJson.ui_config?.views?.[0]?.entrypoint, "SIDECAR_UI_ENTRYPOINT_AUX_PANE");

  const svg = fs.readFileSync(path.join(PLUGIN_ROOT, "assets", "logo.svg"), "utf8");
  assert.match(svg, /<svg\b/i);

  const skillMd = fs.readFileSync(path.join(PLUGIN_ROOT, "skills", "ant-colony", "SKILL.md"), "utf8");
  assert.match(skillMd, /^---\r?\nname:\s*ant-colony\r?\n/);
  assert.match(skillMd, /gemini-4-carbon-high/);
  assert.match(skillMd, /\/ant-colony/);
  assert.match(skillMd, /conversationId/);
  assert.ok(fs.existsSync(path.join(PLUGIN_ROOT, "README.md")));

  // Routing defaults: NO role defaults to gpt-6.2-astra; architect uses Gemini 4 Carbon
  for (const [roleName, cfg] of Object.entries(ROLE_ROUTING_TABLE)) {
    assert.notEqual(
      cfg.model,
      "gpt-6.2-astra",
      `Role '${roleName}' must NOT default to expensive gpt-6.2-astra`
    );
  }
  assert.equal(ROLE_ROUTING_TABLE.architect.engine, "native");
  assert.equal(ROLE_ROUTING_TABLE.architect.model, "gemini-4-carbon-high");
  assert.equal(ROLE_ROUTING_TABLE["prompt-refiner"].engine, "dsh");
  assert.equal(ROLE_ROUTING_TABLE["prompt-refiner"].model, "deepseek-flash");
  assert.equal(ROLE_ROUTING_TABLE["deep-solver"].model, "gemini-4-hydrogen-high");
  assert.equal(ROLE_ROUTING_TABLE.verifier.model, "gemini-4-hydrogen-high");

  const mjsFiles = [
    path.join(PLUGIN_ROOT, "server", "store.mjs"),
    path.join(PLUGIN_ROOT, "server", "routing.mjs"),
    path.join(PLUGIN_ROOT, "server", "quota.mjs"),
    path.join(PLUGIN_ROOT, "server", "runners.mjs"),
    path.join(PLUGIN_ROOT, "server", "app-server-client.mjs"),
    path.join(PLUGIN_ROOT, "server", "updater.mjs"),
    path.join(PLUGIN_ROOT, "server", "mcp-server.mjs"),
    SIDECAR_SERVER_PATH
  ];

  for (const file of mjsFiles) {
    // Syntax check with 0-byte stderr
    const res = spawnSync(process.execPath, ["--check", file], { encoding: "utf8", windowsHide: true });
    assert.equal(res.status, 0, `node --check failed for ${file}: ${res.stderr}`);
    assert.equal(res.stderr, "", `Unexpected stderr during syntax check of ${file}`);

    // Security redline: strip single-line comments and verify no executable code references auth.json / .credentials.yaml
    const src = fs.readFileSync(file, "utf8");
    const codeOnly = src.replace(/^\s*\/\/.*$/gm, "");
    assert.doesNotMatch(
      codeOnly,
      /auth\.json|\.credentials\.yaml/i,
      `Security violation: ${path.basename(file)} must NEVER reference auth.json or .credentials.yaml`
    );
  }

  // Quota TTL & portable mock binary resolution via CODEX_INSTALL_DIR / DSH_INSTALL_DIR
  assert.equal(QUOTA_TTL_MS, 300_000, "QUOTA_TTL_MS must be 300000ms (5 minutes)");
  const quotaSrc = fs.readFileSync(path.join(PLUGIN_ROOT, "server", "quota.mjs"), "utf8");
  const runnersSrc = fs.readFileSync(path.join(PLUGIN_ROOT, "server", "runners.mjs"), "utf8");
  assert.match(quotaSrc, /version:\s*"1\.5\.0"/, "quota.mjs clientInfo.version must be 1.5.0");
  const uiHtml = fs.readFileSync(path.join(PLUGIN_ROOT, "sidecars", "colony-board", "index.html"), "utf8");
  assert.match(uiHtml, /<span class="q-name-text">Antigravity<\/span>/, "Antigravity quota card title must be concise");
  assert.doesNotMatch(uiHtml, /class="q-models-row"/, "Antigravity quota card omits redundant model breakdown rows");
  assert.doesNotMatch(uiHtml, /<span class="goal-ring-center"/, "Colony Goal progress ring omits redundant center text");
  assert.match(uiHtml, /--ac-line-strong:/, "--ac-line-strong CSS token must be defined");
  assert.match(runnersSrc, /windowsHide:\s*true/, "runners.mjs must spawn with windowsHide: true");
  assert.match(quotaSrc, /windowsHide:\s*true/, "quota.mjs must spawn with windowsHide: true");

  const tmpBinDir = fs.mkdtempSync(path.join(os.tmpdir(), "ant-colony-bin-resolve-"));
  const prevCodexInstall = process.env.CODEX_INSTALL_DIR;
  const prevDshInstall = process.env.DSH_INSTALL_DIR;
  try {
    const mockCodexRoot = path.join(tmpBinDir, "codex-root");
    const mockDshRoot = path.join(tmpBinDir, "dsh-root");
    const exeName = process.platform === "win32" ? "codex.exe" : "codex";
    const mockNativeExe = path.join(mockCodexRoot, exeName);
    const mockCodexJs = path.join(mockCodexRoot, "bin", "codex.js");
    const mockDshJs = path.join(mockDshRoot, "lib", "bin.js");
    fs.mkdirSync(path.dirname(mockCodexJs), { recursive: true });
    fs.mkdirSync(path.dirname(mockDshJs), { recursive: true });
    fs.writeFileSync(mockNativeExe, "", "utf8");
    fs.writeFileSync(mockCodexJs, "// mock codex\n", "utf8");
    fs.writeFileSync(mockDshJs, "// mock dsh\n", "utf8");

    process.env.CODEX_INSTALL_DIR = mockCodexRoot;
    process.env.DSH_INSTALL_DIR = mockDshRoot;

    assert.equal(path.resolve(resolveNativeCodexExe()), path.resolve(mockNativeExe));
    assert.equal(path.resolve(resolveCodexBin()), path.resolve(mockCodexJs));
    assert.equal(path.resolve(resolveDshBin()), path.resolve(mockDshJs));
  } finally {
    if (prevCodexInstall === undefined) delete process.env.CODEX_INSTALL_DIR;
    else process.env.CODEX_INSTALL_DIR = prevCodexInstall;
    if (prevDshInstall === undefined) delete process.env.DSH_INSTALL_DIR;
    else process.env.DSH_INSTALL_DIR = prevDshInstall;
    cleanupTempDir(tmpBinDir);
  }

  const expectedRoleTags = {
    coordinator: "总控协调",
    "prompt-refiner": "提示词润色",
    architect: "架构规划",
    "coder-sol": "核心编码",
    "coder-neon": "并行开发",
    "deep-solver": "难题攻坚",
    "vision-ui": "视觉排查",
    verifier: "代码审查"
  };
  for (const [roleKey, tag] of Object.entries(expectedRoleTags)) {
    assert.equal(ROLE_SHORT_TAGS[roleKey], tag, `ROLE_SHORT_TAGS['${roleKey}'] must be '${tag}'`);
    if (roleKey !== "coordinator") {
      assert.equal(ROLE_ROUTING_TABLE[roleKey]?.shortTag, tag, `ROLE_ROUTING_TABLE['${roleKey}'].shortTag must be '${tag}'`);
    }
  }

  // Sidecar NTFS Junction canonical path preservation check
  const sidecarSrc = fs.readFileSync(SIDECAR_SERVER_PATH, "utf8");
  assert.match(sidecarSrc, /fs\.realpathSync/, "Sidecar server.mjs must preserve fs.realpathSync NTFS Junction fix");

  // Sidecar UI HTML inline JS syntax + v1.3 Hive/Mentions, Always-Lit Queen, 3-Engine Slot Strip, Security & A11y checks
  const html = fs.readFileSync(SIDECAR_HTML_PATH, "utf8");
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch && scriptMatch[1].length > 1000, "index.html must contain inline script");
  new vm.Script(scriptMatch[1], { filename: "sidecars/colony-board/index.html" });

  assert.match(html, /viewBox="0 0 36 28"/, "index.html must contain inline vector SVG ant artwork");
  assert.match(html, /function hexSlots\(/, "index.html must contain flat-top hex nest layout algorithm");
  assert.doesNotMatch(html, /\.hv-ln\.link\b/, "index.html must not contain stale gray .hv-ln.link lines");
  assert.match(html, /data-nest-view="hive"/, "index.html must include Hive view toggle");
  assert.match(html, /data-nest-view="mentions"/, "index.html must include Mentions view toggle");
  assert.match(html, /id="nestPlayer"/, "index.html must include timeline replay bar");
  assert.match(html, /id="nestReplayPlay"/, "index.html must include replay play/pause button");
  assert.match(html, /id="nestReplaySlider"/, "index.html must include replay timeline slider");
  assert.match(html, /id="nestReplayLive"/, "index.html must include replay Live button");
  assert.match(html, /--eng-native:\s*#8b5cf6/i, "Antigravity engine color must be purple (#8b5cf6)");
  assert.match(html, /--eng-dsh:\s*#3b82f6/i, "DSH engine color must be blue (#3b82f6)");
  assert.match(html, /--eng-codex:\s*#10b981/i, "Codex engine color must be green (#10b981)");
  assert.match(html, /--ch-main:\s*#ef4444/i, "main channel color must be red (#ef4444)");
  assert.match(html, /--ch-plan:\s*#f59e0b/i, "plan channel color must be orange (#f59e0b)");
  assert.match(html, /--ch-code:\s*#3b82f6/i, "code channel color must be blue (#3b82f6)");
  assert.match(html, /--ch-verify:\s*#22c55e/i, "verify channel color must be light green (#22c55e)");
  assert.match(html, /function roleTagOf\(/, "index.html must render 1-2 word Chinese role tags");
  assert.match(html, /已完成子任务/, "index.html must label done state as 已完成子任务");

  // v1.2 + v1.3 UI contract checks
  assert.match(html, /window\.sidecar\.conversationId/, "index.html must wire window.sidecar.conversationId");
  assert.match(html, /function currentConvId\(/, "index.html must resolve conversationId via currentConvId()");
  assert.match(
    html,
    /liveMainWorkers\s*=\s*ants\.filter\([\s\S]*?a\.name\s*!==\s*"coordinator"[\s\S]*?a\.state\s*!==\s*"killed"[\s\S]*?===\s*"main"/,
    "index.html buildNestCells must require a non-killed worker ant on channel 'main' before creating #main chamber"
  );
  assert.match(
    html,
    /if\s*\(cnt\s*>\s*0\s*&&\s*chName\s*!==\s*"main"\)/,
    "index.html must NOT spawn #main chamber solely from main channel messages"
  );
  assert.match(
    html,
    /if\s*\(g\.id\s*===\s*"ch:main"\)\s*\{\s*return\s+g\.ants\.some\(\(a\)\s*=>\s*a\.name\s*!==\s*"coordinator"\s*&&\s*a\.state\s*!==\s*"killed"\)/,
    "index.html must filter out ch:main chamber when no live worker ant is assigned to main"
  );
  assert.match(html, /\.ant-chip\.st-done\b/, "index.html must style .ant-chip.st-done in muted gray");
  assert.match(html, /\.ov-member\.st-done\b/, "index.html must style .ov-member.st-done in muted gray");
  assert.match(html, /\.ant-chip\.eng-native\.st-working/, "index.html must highlight active .st-working chips in engine color");
  assert.match(html, /\.ov-member\.st-working\b/, "index.html must highlight active .ov-member.st-working cards");
  assert.match(html, /grayscale\(0\.88\)/, "index.html must mute completed/dormant ants with grayscale");
  assert.match(html, /id="nestHideDoneToggle"/, "index.html must provide nestHideDoneToggle checkbox");
  assert.match(html, /ui\.nestHideDone\s*=\s*el\.nestHideDoneToggle\.checked/, "index.html must bind nestHideDoneToggle to ui.nestHideDone");

  // v1.3 Point-to-Point Ant Curves + Mentions Lane Separation
  assert.match(html, /const\s+makeAntCurve\s*=/, "index.html v1.3 Hive must draw point-to-point ant-to-ant curves via makeAntCurve");
  assert.match(html, /allocateEdgeBend/, "index.html v1.3 Mentions must separate bidirectional lanes via allocateEdgeBend");
  assert.match(html, /<marker\s+id="hv-arr-beam"[^>]*orient="auto"/, "index.html Hive must define directed hv-arr-beam marker");
  assert.match(html, /<marker\s+id="hv-arr-active"[^>]*orient="auto"/, "index.html Hive must define directed hv-arr-active marker");
  assert.match(html, /<marker\s+id="hv-arr-done"[^>]*orient="auto"/, "index.html Hive must define directed hv-arr-done marker");
  assert.match(html, /<marker\s+id="mn-arr-active"[^>]*orient="auto"/, "index.html Mentions must define directed mn-arr-active marker");
  assert.match(html, /\.hv-ln\.handoff-active\b/, "index.html must style active handoff edges");
  assert.match(html, /\.hv-ln\.handoff-done\b/, "index.html must style completed handoff edges");
  assert.match(html, /marker-end="url\(#\$\{markerId\}\)"/, "index.html curved handoff paths must attach SVG arrowhead markers");

  // v1.3 Always-Lit Queen
  assert.match(html, /\.badge\.queen-live\b/, "index.html v1.3 must style always-lit gold .badge.queen-live");
  assert.match(html, /--eng-queen:/, "index.html v1.3 must define --eng-queen gold theme token");
  assert.doesNotMatch(
    html,
    /coordinator[^;\n]{0,60}state:\s*"done"/,
    "index.html v1.3 must NEVER dim coordinator with state: 'done'"
  );

  // v1.3 Unified 3-Engine Quota Cards with .slot-strip
  const slotStripDivs = html.match(/<div class="slot-strip">/g) || [];
  assert.ok(slotStripDivs.length >= 3, `index.html v1.3 must render .slot-strip on all 3 engine quota cards, found ${slotStripDivs.length}`);

  // v1.3 Security Whitelists, Cursor/Race Guard & Keyboard A11y
  assert.match(html, /function\s+safeStateClass\(/, "index.html v1.3 must define safeStateClass whitelist");
  assert.match(html, /function\s+safeChannelClass\(/, "index.html v1.3 must define safeChannelClass whitelist");
  assert.match(html, /function\s+safeEngineKey\(/, "index.html v1.3 must define safeEngineKey whitelist");
  assert.match(html, /function\s+safeKindClass\(/, "index.html v1.3 must define safeKindClass whitelist");
  assert.match(html, /fetchGen/, "index.html v1.3 must guard overlapping polls with monotonic fetchGen");
  assert.match(html, /new\s+AbortController\(/, "index.html v1.3 must abort superseded requests with AbortController");
  assert.match(html, /missingConversationId/, "index.html v1.3 must handle missingConversationId waiting state");
  assert.match(html, /class="hv-cell[^"]*"[^>]*tabindex="0"[^>]*role="button"/, "index.html v1.3 Hive cells must support keyboard tabindex='0' + role='button'");
  assert.match(html, /data-mn-ant=[^>]*tabindex="0"[^>]*role="button"/, "index.html v1.3 Mentions nodes must support keyboard tabindex='0' + role='button'");

  // Overview section order
  assert.match(html, /class="card goal-card"/, "index.html Overview must render top Goal card");
  assert.match(html, /class="wf-stack"/, "index.html Overview must render grouped workflow stack");
  assert.match(html, /class="wf-group/, "index.html Overview must render grouped workflow cards");
  assert.match(html, /class="wf-task-row\b/, "index.html Overview must render concise workflow task rows");
  assert.match(html, /class="ov-members-grid"/, "index.html Overview must render active/dormant members strip");
  assert.match(html, /\.slot-lamp\.native\.used/, "index.html must style Antigravity Codex-style highlight slot lamps");
  assert.match(html, /\.slot-lamp\.dsh\.used/, "index.html must style DSH Codex-style highlight slot lamps");
  assert.doesNotMatch(html, /id="refreshQuotaBtn"/, "refresh button must be moved out of top header into quota section");
  assert.match(html, /data-refresh-quota/, "quota section must contain inline refresh button");
  assert.match(html, /Gemini 5h/, "index.html must display Gemini 5h row");
  assert.match(html, /Gemini 周额度/, "index.html must display Gemini weekly quota row");
  assert.match(html, /id="pluginVersionTag"/, "index.html header must display plugin version tag");
  assert.match(html, /id="checkUpdateBtn"/, "index.html header must display check update button");
  assert.match(html, /id="autoUpdateToggleBtn"/, "index.html header must display auto-update toggle");
  assert.match(html, /el\.tabOverview\.innerHTML\s*=\s*goalHtml\s*\+\s*workflowHtml\s*\+\s*membersStripHtml\s*\+\s*quotaHtml/, "index.html Overview must order Goal -> Workflow -> Members -> Quota");

  // Swarm-style standby landing screen when no colony is active (hides main tabs/workspace)
  assert.match(html, /<body\s+class="is-standby">/, "index.html must boot in is-standby mode until an active colony is confirmed");
  assert.match(html, /body\.is-standby\s+\.tabs,[\s\S]*?display:\s*none\s*!important/, "index.html must hide main tabs and workspace panels in is-standby mode");
  assert.match(html, /id="standbyScreen"/, "index.html must render dedicated standbyScreen landing section");
  assert.match(html, /function\s+renderStandbyScreen\(/, "index.html must define renderStandbyScreen");
  assert.match(html, /function\s+syncStandbyMode\(/, "index.html must define syncStandbyMode");
});

test("2. Store migration, Zombie CLI Recovery (P0-1), Quota safe degradation, routing weights & JSONL parsers", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ant-colony-v13-unit-"));
  const dbPath = path.join(tmpDir, "legacy.db");
  const emptyCodexHome = path.join(tmpDir, "empty-codex-home");
  fs.mkdirSync(emptyCodexHome, { recursive: true });
  const { codexDir, dshDir } = createMockCliInstallDirs(tmpDir);

  const prevSkipLive = process.env.ANT_COLONY_SKIP_LIVE_QUOTA;
  const prevCodexHome = process.env.CODEX_HOME;
  const prevCodexInstall = process.env.CODEX_INSTALL_DIR;
  const prevDshInstall = process.env.DSH_INSTALL_DIR;
  const prevLsAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const prevCsrf = process.env.ANTIGRAVITY_CSRF_TOKEN;

  process.env.CODEX_INSTALL_DIR = codexDir;
  process.env.DSH_INSTALL_DIR = dshDir;

  try {
    // 2a. Simulate pre-v1.1 database
    const rawDb = new DatabaseSync(dbPath);
    rawDb.exec(`
      CREATE TABLE colonies (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, goal TEXT NOT NULL DEFAULT '',
        cwd TEXT NOT NULL DEFAULT '', max_codex_concurrency INTEGER NOT NULL DEFAULT 3,
        status TEXT NOT NULL DEFAULT 'active', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE ants (
        colony_id TEXT NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL, engine TEXT NOT NULL,
        model TEXT NOT NULL, effort TEXT NOT NULL DEFAULT '', sandbox TEXT NOT NULL DEFAULT 'read-only',
        cwd TEXT NOT NULL DEFAULT '', worktree INTEGER NOT NULL DEFAULT 0, channel TEXT NOT NULL DEFAULT 'main',
        state TEXT NOT NULL DEFAULT 'idle', session_id TEXT NOT NULL DEFAULT '', turns INTEGER NOT NULL DEFAULT 0,
        last_duration_ms INTEGER NOT NULL DEFAULT 0, last_error TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (colony_id, name)
      );
      CREATE TABLE messages (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, colony_id TEXT NOT NULL, channel TEXT NOT NULL DEFAULT 'main',
        sender TEXT NOT NULL, sender_engine TEXT NOT NULL DEFAULT '', sender_model TEXT NOT NULL DEFAULT '',
        recipient TEXT NOT NULL DEFAULT 'all', kind TEXT NOT NULL DEFAULT 'post', summary TEXT NOT NULL DEFAULT '',
        content TEXT NOT NULL, refs_json TEXT NOT NULL DEFAULT '[]', duration_ms INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
    `);
    rawDb.exec(`
      INSERT INTO colonies (id, title, goal, cwd, status, created_at, updated_at)
      VALUES ('col-old', 'Legacy Colony', '', '', 'done', 1000, 1000);
      INSERT INTO messages (colony_id, channel, sender, content, created_at)
      VALUES ('col-old', 'main', 'coordinator', 'legacy msg 1', 1001),
             ('col-old', 'code', 'worker-a', 'legacy msg 2', 1002);
    `);
    rawDb.close();

    const store = new ColonyStore(dbPath);
    try {
      const colCols = store.db.prepare("PRAGMA table_info(colonies)").all().map((c) => c.name);
      assert.ok(colCols.includes("conversation_id"), "Migration must add colonies.conversation_id");
      const msgSchema = store.db.prepare("PRAGMA table_info(messages)").all();
      assert.ok(msgSchema.find((c) => c.name === "colony_id")?.pk > 0, "messages PK must include colony_id");
      assert.ok(msgSchema.find((c) => c.name === "seq")?.pk > 0, "messages PK must include seq");
      assert.equal(store.getMessageBySeq("col-old", 1)?.content, "legacy msg 1");
      assert.equal(store.getMessageBySeq("col-old", 2)?.content, "legacy msg 2");
      const taskCols = store.db.prepare("PRAGMA table_info(tasks)").all().map((c) => c.name);
      assert.ok(taskCols.includes("group_id"), "Migration must add tasks.group_id");
      assert.ok(taskCols.includes("group_title"), "Migration must add tasks.group_title");
      assert.ok(taskCols.includes("group_desc"), "Migration must add tasks.group_desc");
      const idxRows = store.db.prepare("PRAGMA index_list(colonies)").all();
      assert.ok(idxRows.some((i) => i.name === "idx_colonies_conv"), "Migration must create idx_colonies_conv");

      const col = store.createColony({ id: "mig-1", title: "Migration Test", goal: "Verify migration" });
      // Per-colony seq must start cleanly at #1 even when col-old already had seq #1, #2
      const freshMsg1 = store.postMessage({ colonyId: col.id, channel: "main", sender: "coordinator", content: "fresh msg 1" });
      const freshMsg2 = store.postMessage({ colonyId: col.id, channel: "code", sender: "dsh-1", content: "fresh msg 2" });
      assert.equal(freshMsg1.seq, 1, "New colony/conversation must start message seq at #1");
      assert.equal(freshMsg2.seq, 2, "Second message in new colony must increment to #2");
      const oldMsg3 = store.postMessage({ colonyId: "col-old", channel: "main", sender: "coordinator", content: "legacy msg 3" });
      assert.equal(oldMsg3.seq, 3, "Existing colony keeps advancing from its own MAX(seq)");
      assert.equal(store.getMessageBySeq("col-old", 1)?.content, "legacy msg 1");
      assert.equal(store.getMessageBySeq(col.id, 1)?.content, "fresh msg 1");
      const isolatedRefs = store.getMessagesBySeqs(col.id, ["#1"]);
      assert.deepEqual(isolatedRefs.map((m) => m.content), ["fresh msg 1"]);
      store.upsertAnt({
        colonyId: col.id,
        name: "dsh-1",
        role: "prompt-refiner",
        engine: "dsh",
        model: "deepseek-flash",
        state: "done"
      });
      store.updateAntState(col.id, "dsh-1", { incrementTurn: true, addTokens: 420 });
      const migratedAnt = store.getAnt(col.id, "dsh-1");
      assert.equal(migratedAnt.total_tokens, 420);

      // Derived progress when tasks table is empty
      const derivedProg = store.getProgress(col.id);
      assert.equal(derivedProg.derived, true);
      assert.equal(derivedProg.total, 1);
      assert.equal(derivedProg.completed, 1);
      assert.equal(derivedProg.pct, 100);

      // 2a-2. P0-1: store.recoverOrphanedCliAnts() recovers orphaned codex/dsh working/queued ants & tasks,
      // while leaving native working ants & already-done CLI ants untouched!
      const zCol = store.createColony({ id: "zombie-col", title: "Zombie Test", goal: "Test P0-1 recovery" });
      store.upsertAnt({ colonyId: zCol.id, name: "codex-work", role: "coder-sol", engine: "codex", model: "gpt-6.2-sol", state: "working" });
      store.upsertAnt({ colonyId: zCol.id, name: "codex-queue", role: "coder-sol", engine: "codex", model: "gpt-6.2-sol", state: "queued" });
      store.upsertAnt({ colonyId: zCol.id, name: "dsh-work", role: "prompt-refiner", engine: "dsh", model: "deepseek-flash", state: "working" });
      store.upsertAnt({ colonyId: zCol.id, name: "native-work", role: "coder-neon", engine: "native", model: "gemini-4-neon-high", state: "working" });
      store.upsertAnt({ colonyId: zCol.id, name: "codex-done", role: "coder-sol", engine: "codex", model: "gpt-6.2-sol", state: "done" });

      store.upsertTask({ colonyId: zCol.id, taskId: "t-cw", title: "Codex Working", assignee: "codex-work", status: "working" });
      store.upsertTask({ colonyId: zCol.id, taskId: "t-cq", title: "Codex Queued", assignee: "codex-queue", status: "queued" });
      store.upsertTask({ colonyId: zCol.id, taskId: "t-dw", title: "DSH Working", assignee: "dsh-work", status: "working" });
      store.upsertTask({ colonyId: zCol.id, taskId: "t-nw", title: "Native Working", assignee: "native-work", status: "working" });
      store.upsertTask({ colonyId: zCol.id, taskId: "t-cd", title: "Codex Done", assignee: "codex-done", status: "done" });

      const rec = store.recoverOrphanedCliAnts();
      assert.equal(rec.recoveredAnts, 3);
      assert.equal(rec.recoveredTasks, 3);
      assert.equal(store.getAnt(zCol.id, "codex-work").state, "error");
      assert.match(store.getAnt(zCol.id, "codex-work").last_error, /MCP 服务已重启/);
      assert.equal(store.getAnt(zCol.id, "codex-queue").state, "error");
      assert.equal(store.getAnt(zCol.id, "dsh-work").state, "error");
      assert.equal(store.getAnt(zCol.id, "native-work").state, "working", "Native working ant must NOT be marked error");
      assert.equal(store.getAnt(zCol.id, "codex-done").state, "done", "Done CLI ant must stay done");

      assert.equal(store.getTask(zCol.id, "t-cw").status, "error");
      assert.equal(store.getTask(zCol.id, "t-cq").status, "error");
      assert.equal(store.getTask(zCol.id, "t-dw").status, "error");
      assert.equal(store.getTask(zCol.id, "t-nw").status, "working");
      assert.equal(store.getTask(zCol.id, "t-cd").status, "done");

      // Second call is idempotent
      const rec2 = store.recoverOrphanedCliAnts();
      assert.equal(rec2.recoveredAnts, 0);
      assert.equal(rec2.recoveredTasks, 0);

      // P0-1: runner.waitForCompletion() with omitted targetAnt MUST NOT hang when only a native ant is working!
      const unitRunner = new ColonyRunner(store);
      const t0 = Date.now();
      const waitNativeOnly = await unitRunner.waitForCompletion(zCol.id, { timeoutSec: 5 });
      assert.equal(waitNativeOnly.timedOut, false);
      assert.equal(waitNativeOnly.alreadyIdle, true);
      assert.ok(Date.now() - t0 < 1000, "waitForCompletion must return immediately when only native ants are working");

      // P0-2: assertValidSandbox unit check
      assert.deepEqual([...VALID_SANDBOXES], ["read-only", "workspace-write"]);
      assert.equal(assertValidSandbox("read-only"), "read-only");
      assert.equal(assertValidSandbox("workspace-write"), "workspace-write");
      assert.throws(() => assertValidSandbox("danger-full-access"), /Invalid sandbox/i);

      // 2b. Safe quota degradation (no live LS, no Codex rollout DB, skipLive=1)
      process.env.ANT_COLONY_SKIP_LIVE_QUOTA = "1";
      process.env.CODEX_HOME = emptyCodexHome;
      delete process.env.ANTIGRAVITY_LS_ADDRESS;
      delete process.env.ANTIGRAVITY_CSRF_TOKEN;
      resetQuotaMemoryCache();

      const degraded = await refreshQuotas(store, { force: true, colonyId: col.id, timeoutMs: 2000 });
      assert.equal(degraded.antigravity.available, false);
      assert.equal(degraded.antigravity.source, "unavailable");
      assert.equal(degraded.codex.available, false);
      assert.equal(degraded.codex.source, "unavailable");
      assert.equal(degraded.dsh.mode, "metered");
      assert.equal(degraded.dsh.colonyCalls, 1);
      assert.equal(degraded.dsh.colonyTokens, 420);
      assert.equal(degraded.dsh.remainingPct, undefined);
      assert.equal(degraded.dsh.effectiveRemainingPct, undefined);

      // 2c. quota_cache hydration + DSH quota_exceeded status + quota-aware routing weights
      const now = Date.now();
      store.setQuotaCache(
        "antigravity",
        {
          available: true,
          source: "live",
          stale: false,
          updatedAt: now,
          gemini: { mode: "percent", remainingPct: 85, resetAt: null, status: "ok" },
          claude: { mode: "percent", remainingPct: 70, resetAt: null, status: "ok" }
        },
        now
      );
      store.setQuotaCache(
        "codex",
        {
          mode: "percent",
          available: true,
          source: "live",
          stale: false,
          primaryRemainingPct: 15,
          secondaryRemainingPct: 80,
          effectiveRemainingPct: 15,
          updatedAt: now,
          status: "ok"
        },
        now
      );
      recordDshQuotaStatus(store, { status: "quota_exceeded", lastError: "HTTP 429 ACCOUNT_QUOTA_EXCEEDED" });
      resetQuotaMemoryCache();

      const hydrated = getCachedQuotas(store, { colonyId: col.id });
      assert.equal(hydrated.ttlMs, 300_000);
      assert.equal(hydrated.nextRefreshAt, hydrated.updatedAt + 300_000);
      assert.equal(hydrated.antigravity.gemini.remainingPct, 85);
      assert.equal(hydrated.codex.effectiveRemainingPct, 15);
      assert.equal(hydrated.dsh.status, "quota_exceeded");
      assert.equal(hydrated.dsh.mode, "metered");
      assert.equal(hydrated.dsh.remainingPct, undefined);
      assert.match(hydrated.dsh.note || "", /DSH CLI 未暴露钱包余额子命令/);

      // 2c-2. Zero-process rollout cache path for background auto-refresh (force=false)
      const mockCodexHome = path.join(tmpDir, "mock-codex-home");
      fs.mkdirSync(mockCodexHome, { recursive: true });
      const rolloutFile = path.join(mockCodexHome, "rollout-latest.jsonl");
      const freshIso = new Date(Date.now() - 60_000).toISOString();
      fs.writeFileSync(
        rolloutFile,
        JSON.stringify({
          timestamp: freshIso,
          payload: {
            type: "token_count",
            rate_limits: {
              primary: { used_percent: 25 },
              secondary: { used_percent: 10 },
              plan_type: "pro"
            }
          }
        }) + "\n",
        "utf8"
      );
      const state5Db = new DatabaseSync(path.join(mockCodexHome, "state_5.sqlite"));
      state5Db.exec("CREATE TABLE threads (rollout_path TEXT, updated_at INTEGER);");
      state5Db.prepare("INSERT INTO threads (rollout_path, updated_at) VALUES (?, ?)").run(rolloutFile, Date.now());
      state5Db.close();

      const silentCodex = await fetchCodexQuota({
        force: false,
        codexHome: mockCodexHome,
        codexBin: path.join(tmpDir, "must-not-spawn-codex.exe"),
        skipLive: false
      });
      assert.ok(silentCodex && silentCodex.available, "Background refresh must use fresh rollout snapshot with 0 processes");
      assert.equal(silentCodex.source, "rollout_cache");
      assert.equal(silentCodex.stale, false);
      assert.equal(silentCodex.primaryRemainingPct, 75);
      assert.equal(silentCodex.secondaryRemainingPct, 90);
      assert.equal(silentCodex.effectiveRemainingPct, 75);

      const dshSnap = buildDshQuotaSnapshot(store, col.id);
      assert.equal(dshSnap.status, "quota_exceeded");
      assert.equal(dshSnap.mode, "metered");

      const advice = computeQuotaAwareRouting(hydrated);
      assert.equal(advice.preferredPool, "gemini");
      assert.equal(advice.recommendedCodexConcurrency, 1, "Tight Codex (<25%) must reduce concurrency to 1");
      assert.ok(
        advice.primarySplitPct.gemini > advice.primarySplitPct.codex,
        "Abundant Gemini pool must receive higher share than tight Codex pool"
      );
      assert.equal(advice.pools.dsh.mode, "metered");
      assert.equal(advice.pools.dsh.remainingPct, undefined);

      // Dynamic Architect routing & weekly-window quota awareness
      const adviceTightGemClaude = computeQuotaAwareRouting({
        antigravity: {
          available: true,
          gemini: { remainingPct: 15, windowType: "5h", weeklyKnown: false },
          claude: { remainingPct: 95, windowType: "5h", weeklyKnown: false }
        },
        codex: { effectiveRemainingPct: 80, secondaryRemainingPct: 90 },
        dsh: { status: "ok" }
      });
      assert.equal(adviceTightGemClaude.preferredArchitect.engine, "native");
      assert.equal(adviceTightGemClaude.preferredArchitect.model, "claude-opus-5-5");
      assert.ok(
        adviceTightGemClaude.recommendations.some((r) => /周额度/.test(r)),
        "Must surface transparent weekly-quota visibility note when Antigravity only exposes 5h window"
      );

      const adviceTightGemCodex = computeQuotaAwareRouting({
        antigravity: {
          available: true,
          gemini: { remainingPct: 15, windowType: "5h", weeklyKnown: false },
          claude: { remainingPct: 40, windowType: "5h", weeklyKnown: false }
        },
        codex: { effectiveRemainingPct: 90, secondaryRemainingPct: 95 },
        dsh: { status: "ok" }
      });
      assert.equal(adviceTightGemCodex.preferredArchitect.engine, "codex");
      assert.equal(adviceTightGemCodex.preferredArchitect.model, "gpt-6.2-sol");

      const adviceModerateGemLead = computeQuotaAwareRouting({
        antigravity: {
          available: true,
          gemini: { remainingPct: 45, windowType: "5h", weeklyKnown: false },
          claude: { remainingPct: 95, windowType: "5h", weeklyKnown: false }
        },
        codex: { effectiveRemainingPct: 50, secondaryRemainingPct: 70 },
        dsh: { status: "ok" }
      });
      assert.equal(adviceModerateGemLead.preferredArchitect.model, "claude-opus-5-5");

      // Weekly short-board clamping & 7d conservative horizon penalty
      const adviceWeeklyCap = computeQuotaAwareRouting({
        antigravity: {
          available: true,
          gemini: { remainingPct: 85, weeklyRemainingPct: 18, weeklyKnown: true, windowType: "5h" },
          claude: { remainingPct: 90, weeklyKnown: true, windowType: "5h" }
        },
        codex: { effectiveRemainingPct: 70, secondaryRemainingPct: 85 },
        dsh: { status: "ok" }
      });
      assert.equal(adviceWeeklyCap.pools.gemini.remainingPct, 18);
      assert.equal(adviceWeeklyCap.pools.gemini.tier, "tight");
      assert.equal(adviceWeeklyCap.preferredArchitect.model, "claude-opus-5-5");

      const w5h = computeQuotaAwareRouting({
        antigravity: { available: true, gemini: { remainingPct: 70, windowType: "5h", weeklyKnown: true }, claude: { remainingPct: 70, windowType: "5h", weeklyKnown: true } },
        codex: { effectiveRemainingPct: 70, secondaryRemainingPct: 70 }
      });
      const w7d = computeQuotaAwareRouting({
        antigravity: { available: true, gemini: { remainingPct: 70, windowType: "7d", weeklyKnown: true }, claude: { remainingPct: 70, windowType: "5h", weeklyKnown: true } },
        codex: { effectiveRemainingPct: 70, secondaryRemainingPct: 70 }
      });
      assert.ok(w7d.pools.gemini.weight < w5h.pools.gemini.weight, "Multi-day 7d reset window must reduce weight conservatively");

      // Mock Antigravity LS RPC: verify GPT-OSS is excluded from Claude pool and Gemini splits 5h vs >24h weekly window
      const mockLsServer = http.createServer((req, res) => {
        const in3h = new Date(Date.now() + 3 * 3_600_000).toISOString();
        const in5d = new Date(Date.now() + 5 * 24 * 3_600_000).toISOString();
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            clientModelConfigs: [
              { label: "Gemini 4 Carbon", modelOrAlias: { model: "gemini-4-carbon-high" }, quotaInfo: { remainingFraction: 0.68, resetTime: in3h } },
              { label: "Gemini 4 Neon", modelOrAlias: { model: "gemini-4-neon-high" }, quotaInfo: { remainingFraction: 0.15, resetTime: in5d } },
              { label: "GPT-OSS 120B", modelOrAlias: { model: "gpt-oss-120b" }, quotaInfo: { remainingFraction: 1.0, resetTime: in3h } },
              { label: "Claude Opus 5.5", modelOrAlias: { model: "claude-opus-5.5" }, quotaInfo: { remainingFraction: 0.42, resetTime: in3h } }
            ]
          })
        );
      });
      await new Promise((r) => mockLsServer.listen(0, "127.0.0.1", r));
      try {
        const port = mockLsServer.address().port;
        const agMock = await fetchAntigravityQuota({
          timeoutMs: 3000,
          env: { ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${port}`, ANTIGRAVITY_CSRF_TOKEN: "test-csrf" }
        });
        assert.equal(agMock.gemini.primaryRemainingPct, 68, "Gemini 5h row must show 5h window (68%)");
        assert.equal(agMock.gemini.weeklyRemainingPct, 15, "Gemini weekly row must capture >24h window (15%)");
        assert.equal(agMock.gemini.effectiveRemainingPct, 15, "Gemini effective quota must be min(5h, weekly)");
        assert.equal(agMock.claude.primaryRemainingPct, 42, "Claude pool must reflect Claude Opus (42%), excluding GPT-OSS");
        assert.ok(
          agMock.claude.models.every((m) => !/gpt-oss/i.test(m.label)),
          "GPT-OSS must not pollute Claude pool models"
        );
      } finally {
        await new Promise((r) => mockLsServer.close(r));
      }
    } finally {
      store.close();
    }

    // 2d. JSONL token & error parsers for DSH and Codex
    const dshOk = parseDshJsonlOutput(
      [
        JSON.stringify({ type: "status", sessionId: "dsh-sess-1", usage: { inputTokens: 120, outputTokens: 80 } }),
        JSON.stringify({ type: "final", text: "## 核心目标\n完成 v1.3 验收", usage: { totalTokens: 200 } })
      ].join("\n"),
      ""
    );
    assert.equal(dshOk.sessionId, "dsh-sess-1");
    assert.equal(dshOk.totalTokens, 200);
    assert.equal(dshOk.quotaExceeded, false);
    assert.match(dshOk.finalText, /核心目标/);

    const dshLimit = parseDshJsonlOutput(
      JSON.stringify({ type: "error", code: "ACCOUNT_QUOTA_EXCEEDED", message: "Quota exceeded (429)" }),
      ""
    );
    assert.equal(dshLimit.quotaExceeded, true);

    const codexParsed = parseCodexJsonlOutput(
      [
        JSON.stringify({ type: "thread.started", thread_id: "thr-v13-abc" }),
        JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Done implementing module." } }),
        JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1500, output_tokens: 500 } })
      ].join("\n"),
      ""
    );
    assert.equal(codexParsed.sessionId, "thr-v13-abc");
    assert.equal(codexParsed.finalText, "Done implementing module.");
    assert.equal(codexParsed.totalTokens, 2000);
  } finally {
    resetQuotaMemoryCache();
    if (prevSkipLive === undefined) delete process.env.ANT_COLONY_SKIP_LIVE_QUOTA;
    else process.env.ANT_COLONY_SKIP_LIVE_QUOTA = prevSkipLive;
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
    if (prevCodexInstall === undefined) delete process.env.CODEX_INSTALL_DIR;
    else process.env.CODEX_INSTALL_DIR = prevCodexInstall;
    if (prevDshInstall === undefined) delete process.env.DSH_INSTALL_DIR;
    else process.env.DSH_INSTALL_DIR = prevDshInstall;
    if (prevLsAddr === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLsAddr;
    if (prevCsrf === undefined) delete process.env.ANTIGRAVITY_CSRF_TOKEN;
    else process.env.ANTIGRAVITY_CSRF_TOKEN = prevCsrf;
    cleanupTempDir(tmpDir);
  }
});

test("3. P0-4 Mock CLI Execution (ColonyRunner real turn, resume sandbox upgrade, semaphore queue, cancel & timeout, DSH .cmd >6000 guard)", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ant-colony-v13-runner-"));
  const dbPath = path.join(tmpDir, "runner.db");
  const { codexDir, dshDir } = createMockCliInstallDirs(tmpDir);

  const prevCodexInstall = process.env.CODEX_INSTALL_DIR;
  const prevDshInstall = process.env.DSH_INSTALL_DIR;
  process.env.CODEX_INSTALL_DIR = codexDir;
  process.env.DSH_INSTALL_DIR = dshDir;

  const store = new ColonyStore(dbPath);
  const runner = new ColonyRunner(store);

  try {
    const col = store.createColony({
      id: "runner-col",
      title: "Mock CLI Runner Test",
      goal: "Exercise Codex & DSH mock CLIs",
      cwd: tmpDir,
      maxCodexConcurrency: 1
    });

    // 3a. Real Codex turn completion + warm resume with sandbox/effort promotion
    store.upsertAnt({
      colonyId: col.id,
      name: "codex-a",
      role: "coder-sol",
      engine: "codex",
      model: "gpt-6.2-sol",
      effort: "medium",
      sandbox: "read-only",
      cwd: tmpDir,
      channel: "code",
      state: "idle"
    });
    store.upsertTask({ colonyId: col.id, taskId: "task-codex-a", title: "Mock Codex Turn", assignee: "codex-a", status: "queued" });

    const turn1 = await runner.runAntTurn({
      colonyId: col.id,
      name: "codex-a",
      prompt: "Audit module A MOCK_SESSION=thr-warm-777 MOCK_SLEEP_MS=20",
      taskId: "task-codex-a"
    });
    assert.equal(turn1.ok, true, `Expected mock Codex turn 1 to succeed: ${turn1.error}`);
    assert.equal(turn1.sessionId, "thr-warm-777");
    assert.equal(turn1.totalTokens, 500);
    const parsed1 = JSON.parse(turn1.content);
    assert.equal(parsed1.argv[0], "exec");
    assert.ok(parsed1.argv.includes("-s") && parsed1.argv.includes("read-only"));

    const antAfter1 = store.getAnt(col.id, "codex-a");
    assert.equal(antAfter1.state, "done");
    assert.equal(antAfter1.turns, 1);
    assert.equal(antAfter1.session_id, "thr-warm-777");
    assert.equal(antAfter1.total_tokens, 500);
    assert.equal(store.getTask(col.id, "task-codex-a").status, "done");

    // Promote sandbox & effort on resume while preserving session_id
    store.updateAntState(col.id, "codex-a", { sandbox: "workspace-write", effort: "high" });
    const turn2 = await runner.runAntTurn({
      colonyId: col.id,
      name: "codex-a",
      prompt: "Now fix bug MOCK_SESSION=thr-warm-777 MOCK_SLEEP_MS=20",
      resume: true,
      taskId: "task-codex-a"
    });
    assert.equal(turn2.ok, true);
    assert.equal(turn2.sessionId, "thr-warm-777");
    const parsed2 = JSON.parse(turn2.content);
    assert.equal(parsed2.argv[0], "exec");
    assert.equal(parsed2.argv[1], "resume");
    assert.ok(parsed2.argv.includes("sandbox_mode=workspace-write"), `Expected sandbox_mode=workspace-write in ${JSON.stringify(parsed2.argv)}`);
    assert.ok(parsed2.argv.includes("model_reasoning_effort=high"), `Expected model_reasoning_effort=high in ${JSON.stringify(parsed2.argv)}`);
    assert.ok(parsed2.argv.includes("thr-warm-777"), "Expected preserved session_id in resume argv");
    assert.ok(!parsed2.argv.includes("-s"), "codex exec resume must NOT pass -s");
    assert.equal(store.getAnt(col.id, "codex-a").turns, 2);
    assert.equal(store.getAnt(col.id, "codex-a").total_tokens, 1000);

    // 3b. Codex semaphore queue (maxCodexConcurrency === 1): 2nd ant queues while 1st runs
    store.upsertAnt({ colonyId: col.id, name: "q-1", role: "coder-sol", engine: "codex", model: "gpt-6.2-sol", sandbox: "read-only", cwd: tmpDir, state: "idle" });
    store.upsertAnt({ colonyId: col.id, name: "q-2", role: "coder-sol", engine: "codex", model: "gpt-6.2-sol", sandbox: "read-only", cwd: tmpDir, state: "idle" });

    const p1 = runner.runAntTurn({ colonyId: col.id, name: "q-1", prompt: "Work 1 MOCK_SLEEP_MS=300" });
    const p2 = runner.runAntTurn({ colonyId: col.id, name: "q-2", prompt: "Work 2 MOCK_SLEEP_MS=100" });
    await new Promise((r) => setTimeout(r, 40));
    const midSlots = runner.getSlotStats(col.id);
    assert.equal(midSlots.activeCodex, 1);
    assert.equal(midSlots.queuedCodex, 1);
    assert.equal(store.getAnt(col.id, "q-2").state, "queued");

    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    assert.equal(runner.getSlotStats(col.id).activeCodex, 0);
    assert.equal(runner.getSlotStats(col.id).queuedCodex, 0);

    // 3c. Kill / cancel running + queued ants cleanly
    store.upsertAnt({ colonyId: col.id, name: "kill-run", role: "coder-sol", engine: "codex", model: "gpt-6.2-sol", sandbox: "read-only", cwd: tmpDir, state: "idle" });
    store.upsertAnt({ colonyId: col.id, name: "kill-queue", role: "coder-sol", engine: "codex", model: "gpt-6.2-sol", sandbox: "read-only", cwd: tmpDir, state: "idle" });

    const pKillRun = runner.runAntTurn({ colonyId: col.id, name: "kill-run", prompt: "Slow MOCK_SLEEP_MS=20000" });
    const pKillQueue = runner.runAntTurn({ colonyId: col.id, name: "kill-queue", prompt: "Queued MOCK_SLEEP_MS=20000" });
    await new Promise((r) => setTimeout(r, 80));

    store.updateAntState(col.id, "kill-queue", { state: "killed" });
    assert.equal(runner.cancelAnt(col.id, "kill-queue"), true);
    const resKillQueue = await pKillQueue;
    assert.equal(resKillQueue.ok, false);
    assert.equal(resKillQueue.skipped, true);

    store.updateAntState(col.id, "kill-run", { state: "killed" });
    assert.equal(runner.cancelAnt(col.id, "kill-run"), true);
    const resKillRun = await pKillRun;
    assert.equal(resKillRun.ok, false);
    assert.equal(resKillRun.skipped, true);
    assert.equal(runner.getSlotStats(col.id).activeCodex, 0);
    assert.equal(runner.getSlotStats(col.id).queuedCodex, 0);

    // 3d. Timeout cancellation (fast sub-second idleTimeoutMs override + 15s floor unit check)
    store.upsertAnt({ colonyId: col.id, name: "timeout-ant", role: "coder-sol", engine: "codex", model: "gpt-6.2-sol", sandbox: "read-only", cwd: tmpDir, state: "idle" });
    store.upsertTask({ colonyId: col.id, taskId: "task-timeout", title: "Timeout Test", assignee: "timeout-ant", status: "queued" });
    const resTimeout = await runner.runAntTurn({
      colonyId: col.id,
      name: "timeout-ant",
      prompt: "Hang MOCK_SLEEP_MS=5000",
      timeoutSec: 15,
      idleTimeoutMs: 280,
      maxTimeoutMs: 1200,
      taskId: "task-timeout"
    });
    assert.equal(resTimeout.ok, false);
    assert.match(resTimeout.error || "", /timed out/i);
    assert.equal(store.getAnt(col.id, "timeout-ant").state, "error");
    assert.equal(store.getTask(col.id, "task-timeout").status, "error");
    assert.equal(runner.getSlotStats(col.id).activeCodex, 0);

    // 3e. DSH direct JS entrypoint handles >6000-char prompt cleanly, whereas Windows .cmd shim without JS entry triggers >6000-char guard
    store.upsertAnt({
      colonyId: col.id,
      name: "dsh-refiner",
      role: "prompt-refiner",
      engine: "dsh",
      model: "deepseek-flash",
      sandbox: "read-only",
      cwd: tmpDir,
      channel: "plan",
      state: "idle"
    });
    const bigPrompt = "需求详情：" + "A".repeat(6200);
    const dshJsRes = await runner.runAntTurn({
      colonyId: col.id,
      name: "dsh-refiner",
      prompt: bigPrompt
    });
    assert.equal(dshJsRes.ok, true, `Direct DSH JS entry must accept >6000-char prompt, got: ${dshJsRes.error}`);
    assert.equal(dshJsRes.totalTokens, 150);
    assert.equal(dshJsRes.sessionId, "dsh-mock-sess-1");

    if (process.platform === "win32") {
      const cmdOnlyDshDir = path.join(tmpDir, "dsh-cmd-only");
      fs.mkdirSync(cmdOnlyDshDir, { recursive: true });
      fs.writeFileSync(path.join(cmdOnlyDshDir, "dsh.cmd"), "@echo off\r\necho shim\r\n", "utf8");
      process.env.DSH_INSTALL_DIR = cmdOnlyDshDir;

      const dshCmdGuard = await runner.runAntTurn({
        colonyId: col.id,
        name: "dsh-refiner",
        prompt: bigPrompt
      });
      assert.equal(dshCmdGuard.ok, false);
      assert.match(dshCmdGuard.error || "", /exceeds safe Windows \.cmd limit \(6000 chars\)/i);
      assert.match(dshCmdGuard.error || "", /DSH_INSTALL_DIR/);
    }
  } finally {
    runner.shutdownAll();
    store.close();
    if (prevCodexInstall === undefined) delete process.env.CODEX_INSTALL_DIR;
    else process.env.CODEX_INSTALL_DIR = prevCodexInstall;
    if (prevDshInstall === undefined) delete process.env.DSH_INSTALL_DIR;
    else process.env.DSH_INSTALL_DIR = prevDshInstall;
    cleanupTempDir(tmpDir);
  }
});

test("4. Live MCP v1.3 E2E (1.3.0 schema, 1-conv=1-colony, dormant reuse, sandbox/effort upgrade, P0-1/P0-2, 0-byte stderr)", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ant-colony-v13-mcp-"));
  const workspaceDir = path.join(tmpDir, "workspace");
  const subDir = path.join(workspaceDir, "pkg-a");
  const outsideDir = path.join(tmpDir, "outside-secret");
  fs.mkdirSync(subDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  const dbPath = path.join(tmpDir, "colony-v13.db");
  const emptyCodexHome = path.join(tmpDir, "codex-home");
  fs.mkdirSync(emptyCodexHome, { recursive: true });
  const { codexDir, dshDir, codexJsPath, dshJsPath } = createMockCliInstallDirs(tmpDir);

  // Pre-seed an orphaned CLI ant & task BEFORE starting MCP server to verify startup P0-1 recovery
  const seedStore = new ColonyStore(dbPath);
  seedStore.createColony({ id: "pre-restart", title: "Pre-Restart Colony", goal: "Test startup recovery", cwd: workspaceDir, conversationId: "conv-pre" });
  seedStore.upsertAnt({ colonyId: "pre-restart", name: "stale-codex", role: "coder-sol", engine: "codex", model: "gpt-6.2-sol", state: "working", cwd: workspaceDir });
  seedStore.upsertTask({ colonyId: "pre-restart", taskId: "task-stale-codex", title: "Interrupted Codex", assignee: "stale-codex", status: "working" });
  seedStore.close();

  const client = new McpTestClient(dbPath, {
    CODEX_HOME: emptyCodexHome,
    CODEX_INSTALL_DIR: codexDir,
    DSH_INSTALL_DIR: dshDir
  });

  try {
    // 4.1 Protocol handshake (1.3.0) + tools/list v1.3 schema verification
    const initResp = await client.request("initialize", { protocolVersion: "2024-11-05" });
    assert.equal(initResp.jsonrpc, "2.0");
    assert.equal(initResp.result.serverInfo.name, "ant-colony");
    assert.equal(initResp.result.serverInfo.version, "1.5.0");
    assert.equal(initResp.result.protocolVersion, "2024-11-05");
    assert.ok(initResp.result.capabilities.tools);

    client.notify("notifications/initialized");
    assert.deepEqual((await client.request("ping")).result, {});
    assert.equal((await client.request("nonexistent/method")).error?.code, -32601);

    const listResp = await client.request("tools/list");
    const toolsByName = new Map(listResp.result.tools.map((t) => [t.name, t]));
    assert.deepEqual(Array.from(toolsByName.keys()), EXPECTED_TOOLS);
    for (const tool of listResp.result.tools) {
      assert.ok(tool.inputSchema?.properties?.conversationId, `Tool '${tool.name}' must accept conversationId`);
    }
    assert.ok(toolsByName.get("colony_refine_prompt").inputSchema.properties.taskTitle, "colony_refine_prompt must expose taskTitle");
    assert.deepEqual(
      toolsByName.get("colony_send").inputSchema.properties.sandbox.enum,
      ["read-only", "workspace-write"],
      "colony_send.sandbox must have strict enum"
    );
    assert.ok(toolsByName.get("colony_send").inputSchema.properties.effort, "colony_send must expose effort");
    assert.ok(toolsByName.get("colony_post").inputSchema.properties.durationMs, "colony_post must expose durationMs");
    assert.ok(toolsByName.get("colony_post").inputSchema.properties.totalTokens, "colony_post must expose totalTokens");
    assert.ok(toolsByName.get("colony_post").inputSchema.properties.sessionId, "colony_post must expose sessionId");

    // Verify startup P0-1 recovery marked pre-restart orphaned CLI ant & task as error
    const preStatus = await client.callTool("colony_status", { colonyId: "pre-restart", conversationId: "conv-pre" });
    assert.equal(preStatus.isError, false);
    assert.equal(preStatus.data.serverVersion, "1.5.0");
    assert.equal(preStatus.data.ants.find((a) => a.name === "stale-codex").state, "error");
    assert.equal(preStatus.data.tasks.find((t) => t.task_id === "task-stale-codex").status, "error");

    // 4.2 colony_models v1.3 fields (serverVersion, codexConcurrency, portable mock binaries)
    const modelsRes = await client.callTool("colony_models", {});
    assert.equal(modelsRes.isError, false);
    assert.equal(modelsRes.data.ok, true);
    assert.equal(modelsRes.data.serverVersion, "1.5.0");
    assert.ok(modelsRes.data.codexConcurrency && typeof modelsRes.data.codexConcurrency.maxCodexConcurrency === "number");
    assert.equal(modelsRes.data.hardMaxCodexConcurrency, 4);
    assert.equal(modelsRes.data.roleRouting.architect.engine, "native");
    assert.equal(modelsRes.data.roleRouting.architect.model, "gemini-4-carbon-high");
    assert.equal(modelsRes.data.dshModels.length, 1);
    assert.equal(modelsRes.data.dshModels[0].id, "deepseek-flash");
    assert.equal(modelsRes.data.quotas?.dsh?.mode, "metered");
    assert.equal(modelsRes.data.quotas?.dsh?.remainingPct, undefined);
    assert.equal(path.resolve(modelsRes.data.binaries.codex), path.resolve(codexJsPath));
    assert.equal(path.resolve(modelsRes.data.binaries.dsh), path.resolve(dshJsPath));

    // 4.3 1-Conversation = 1-Accumulating-Colony (omitted colonyId)
    const convId = "conv-v13-accum-001";
    const initRound1 = await client.callTool("colony_init", {
      conversationId: convId,
      title: "v1.3 Accumulating Colony",
      goal: "Round 1 goal",
      cwd: workspaceDir,
      maxCodexConcurrency: 99
    });
    assert.equal(initRound1.isError, false);
    assert.equal(initRound1.data.serverVersion, "1.5.0");
    assert.equal(initRound1.data.reusedColony, false);
    assert.equal(initRound1.data.configConfirmed, false, "New colony must start unconfirmed before role config gate");
    assert.equal(initRound1.data.roleConfig?.mode, "economy", "Default roleConfig mode should be economy");
    assert.equal(initRound1.data.roleConfig?.roles?.architect?.model, "gemini-4-neon-high");
    assert.equal(initRound1.data.roleConfig?.roles?.["light-task"]?.model, "gpt-6.2-sol");
    assert.equal(initRound1.data.roleConfig?.roles?.["light-task"]?.effort, "high");
    assert.equal(initRound1.data.roleConfig?.roles?.["verifier-native"]?.model, "gemini-4-hydrogen-high");
    assert.equal(initRound1.data.roleConfig?.roles?.["verifier-codex"]?.model, "gpt-6.1-sol");
    assert.equal(initRound1.data.roleConfig?.roles?.["verifier-codex"]?.effort, "high");
    assert.equal(initRound1.data.roleConfig?.roles?.["vision-ui"]?.model, "gpt-6.1-terra");
    assert.equal(initRound1.data.roleConfig?.roles?.["vision-ui"]?.effort, "high");
    assert.equal(initRound1.data.roleConfig?.roles?.["image-gen"]?.model, "image-generator");
    assert.ok(
      initRound1.data.modelCatalog?.some((m) => m.model === "gemini-4-carbon-high"),
      "Full modelCatalog must include gemini-4-carbon-high for all-Carbon overrides"
    );
    assert.equal(initRound1.data.colony.max_codex_concurrency, 4, "maxCodexConcurrency must clamp at 4");
    assert.match(initRound1.data.colony.id, /^conv-/);
    const accumColonyId = initRound1.data.colony.id;

    // Non-blocking role config check + 5% weekly / 15% 5h automatic quota replacement tests
    const adviceH5Low = computeQuotaAwareRouting(
      {
        antigravity: {
          available: true,
          gemini: { remainingPct: 14, primaryRemainingPct: 14, weeklyRemainingPct: 80, windowType: "5h" },
          claude: { remainingPct: 85, primaryRemainingPct: 85, weeklyRemainingPct: 90, windowType: "5h" }
        },
        codex: { installed: true, usable: true, primaryRemainingPct: 75, secondaryRemainingPct: 80, effectiveRemainingPct: 75 }
      },
      { mode: "economy" }
    );
    assert.equal(adviceH5Low.effectiveRoles.architect.replaced, true, "5h < 15% MUST trigger automatic replacement");
    assert.equal(adviceH5Low.preferredArchitect.engine, "native");
    assert.equal(adviceH5Low.preferredArchitect.model, "claude-opus-5-5");

    const adviceWeeklyLow = computeQuotaAwareRouting(
      {
        antigravity: {
          available: true,
          gemini: { remainingPct: 4, primaryRemainingPct: 90, weeklyRemainingPct: 4, windowType: "7d" },
          claude: { remainingPct: 4, primaryRemainingPct: 90, weeklyRemainingPct: 4, windowType: "7d" }
        },
        codex: { installed: true, usable: true, primaryRemainingPct: 80, secondaryRemainingPct: 70, effectiveRemainingPct: 70 }
      },
      { mode: "economy" }
    );
    assert.equal(adviceWeeklyLow.effectiveRoles.architect.replaced, true, "Weekly < 5% MUST trigger automatic replacement");
    assert.equal(adviceWeeklyLow.preferredArchitect.engine, "codex");
    assert.equal(adviceWeeklyLow.preferredArchitect.model, "gpt-6.2-sol");

    const adviceHealthy = computeQuotaAwareRouting(
      {
        antigravity: {
          available: true,
          gemini: { remainingPct: 16, primaryRemainingPct: 16, weeklyRemainingPct: 6, windowType: "5h" },
          claude: { remainingPct: 95, primaryRemainingPct: 95, weeklyRemainingPct: 95, windowType: "5h" }
        },
        codex: { installed: true, usable: true, primaryRemainingPct: 90, secondaryRemainingPct: 90, effectiveRemainingPct: 90 }
      },
      { mode: "economy" }
    );
    assert.equal(adviceHealthy.effectiveRoles.architect.replaced, false, "5h >= 15% and weekly >= 5% must keep configured model");
    assert.equal(adviceHealthy.preferredArchitect.model, "gemini-4-neon-high");

    // Configure via colony_configure: switch to performance one-click preset (architect = gemini-4-carbon-high) & confirm!
    const cfgRes = await client.callTool("colony_configure", {
      conversationId: convId,
      mode: "performance",
      applyPreset: true,
      confirm: true
    });
    assert.equal(cfgRes.isError, false);
    assert.equal(cfgRes.data.configConfirmed, true);
    assert.equal(cfgRes.data.roleConfig.mode, "performance");
    assert.equal(cfgRes.data.roleConfig.roles.architect.model, "gemini-4-carbon-high");

    // P0-2: colony_init rejects non-existent cwd
    const badInitCwd = await client.callTool("colony_init", {
      conversationId: "conv-bad-cwd",
      title: "Bad CWD",
      cwd: path.join(tmpDir, "does-not-exist-xyz")
    });
    assert.equal(badInitCwd.isError, true);
    assert.match(badInitCwd.data.error, /does not exist/i);

    // Stage 1: colony_refine_prompt with taskTitle via mock DSH
    const refineRes = await client.callTool("colony_refine_prompt", {
      conversationId: convId,
      rawPrompt: "实现一个带缓存复用的任务编排器",
      taskTitle: "润色任务编排需求"
    });
    assert.equal(refineRes.isError, false);
    assert.equal(refineRes.data.engine, "dsh");
    assert.equal(refineRes.data.model, "deepseek-flash");
    assert.equal(refineRes.data.totalTokens, 150);
    assert.match(refineRes.data.refinedSpec, /Refined spec/);

    // Stage 2: colony_plan (native Gemini 4 Carbon) + P0-2 workspace escape check
    const badPlanCwd = await client.callTool("colony_plan", {
      conversationId: convId,
      spec: "Escape test",
      cwd: outsideDir
    });
    assert.equal(badPlanCwd.isError, true);
    assert.match(badPlanCwd.data.error, /escapes outside colony workspace root/i);

    const planRes = await client.callTool("colony_plan", {
      conversationId: convId,
      spec: "Plan v1.3 features cleanly.",
      cwd: subDir,
      taskTitle: "架构方案规划 (Carbon)"
    });
    assert.equal(planRes.isError, false);
    assert.equal(planRes.data.engine, "native");
    assert.equal(planRes.data.model, "gemini-4-carbon-high");
    assert.equal(planRes.data.autoSelectedArchitect, true);

    // 4.4 P0-1: colony_wait without targetAnt does NOT hang while native architect is working!
    const tWait0 = Date.now();
    const waitNoHang = await client.callTool("colony_wait", {
      conversationId: convId,
      timeoutSec: 5
    });
    assert.equal(waitNoHang.isError, false);
    assert.equal(waitNoHang.data.wait.alreadyIdle, true);
    assert.ok(Date.now() - tWait0 < 2000, "colony_wait must not hang on working native ant");

    // 4.5 P0-1: colony_wait(targetAnt='architect') wakes immediately when colony_post(markAntState='done') fires,
    // AND colony_post auto-computes durationMs + persists totalTokens & sessionId!
    await new Promise((r) => setTimeout(r, 25));
    const waitTargetPromise = client.callTool("colony_wait", {
      conversationId: convId,
      targetAnt: "architect",
      since: planRes.data.briefSeq,
      timeoutSec: 10
    });
    await new Promise((r) => setTimeout(r, 40));

    const archPost = await client.callTool("colony_post", {
      conversationId: convId,
      sender: "architect",
      recipient: "coordinator",
      channel: "plan",
      kind: "plan",
      content: "架构方案定稿：先审计再原地升权修复。",
      markAntState: "done",
      totalTokens: 1234,
      sessionId: "native-arch-sess-01"
    });
    assert.equal(archPost.isError, false);
    assert.ok(archPost.data.durationMs >= 20, `Expected auto-computed durationMs >= 20, got ${archPost.data.durationMs}`);
    assert.equal(archPost.data.totalTokens, 1234);

    const waitTargetRes = await waitTargetPromise;
    assert.equal(waitTargetRes.isError, false);
    assert.equal(waitTargetRes.data.wait.timedOut, false);
    assert.equal(waitTargetRes.data.wait.finishedAnt, "architect");
    assert.equal(waitTargetRes.data.wait.ok, true);

    const statusAfterArch = await client.callTool("colony_status", { conversationId: convId });
    const archAnt = statusAfterArch.data.ants.find((a) => a.name === "architect");
    assert.equal(archAnt.state, "done");
    assert.equal(archAnt.total_tokens, 1234);
    assert.equal(archAnt.session_id, "native-arch-sess-01");
    assert.ok(archAnt.last_duration_ms >= 20);

    // 4.6 P0-2 Security Validation: invalid sandbox enum, invalid cwd escape, DSH non-read-only & non-prompt-refiner
    const badSandboxSpawn = await client.callTool("colony_spawn", {
      conversationId: convId,
      name: "bad-sb",
      role: "coder-sol",
      engine: "codex",
      model: "gpt-6.2-sol",
      sandbox: "danger-full-access",
      brief: "Must fail"
    });
    assert.equal(badSandboxSpawn.isError, true);
    assert.match(badSandboxSpawn.data.error, /Invalid sandbox/i);

    const badCwdSpawn = await client.callTool("colony_spawn", {
      conversationId: convId,
      name: "bad-cwd",
      role: "coder-neon",
      engine: "native",
      model: "gemini-4-neon-high",
      cwd: outsideDir,
      brief: "Must fail workspace boundary check"
    });
    assert.equal(badCwdSpawn.isError, true);
    assert.match(badCwdSpawn.data.error, /escapes outside colony workspace root/i);

    const badDshSandboxSpawn = await client.callTool("colony_spawn", {
      conversationId: convId,
      name: "bad-dsh-sb",
      role: "prompt-refiner",
      engine: "dsh",
      model: "deepseek-flash",
      sandbox: "workspace-write",
      brief: "Must block non-read-only on DSH"
    });
    assert.equal(badDshSandboxSpawn.isError, true);
    assert.match(badDshSandboxSpawn.data.error, /read-only/i);

    const badDshSendSandbox = await client.callTool("colony_send", {
      conversationId: convId,
      to: "prompt-refiner",
      message: "Try escalating DSH to workspace-write",
      sandbox: "workspace-write"
    });
    assert.equal(badDshSendSandbox.isError, true);
    assert.match(badDshSendSandbox.data.error, /read-only/i);

    // 4.7 Dormant Ant Reuse & Cache Preservation (reuseCandidates + reuseHint + colony_send sandbox/effort upgrade)
    const spawnAuditor = await client.callTool("colony_spawn", {
      conversationId: convId,
      name: "auditor-sol",
      role: "coder-sol",
      engine: "codex",
      model: "gpt-6.2-sol",
      effort: "low",
      sandbox: "read-only",
      channel: "verify",
      taskTitle: "只读审计代码",
      brief: "Read-only audit MOCK_SESSION=thr-audit-888 MOCK_SLEEP_MS=20",
      wait: true
    });
    assert.equal(spawnAuditor.isError, false);
    assert.equal(spawnAuditor.data.ant.state, "done");
    assert.equal(spawnAuditor.data.ant.sandbox, "read-only");
    assert.equal(spawnAuditor.data.ant.effort, "low");
    assert.equal(spawnAuditor.data.ant.session_id, "thr-audit-888");

    // Spawning another ant with same engine/role while auditor-sol is dormant MUST return reuseCandidates & reuseHint
    const spawnSibling = await client.callTool("colony_spawn", {
      conversationId: convId,
      name: "sibling-sol",
      role: "coder-sol",
      engine: "codex",
      model: "gpt-6.2-sol",
      sandbox: "read-only",
      channel: "code",
      taskTitle: "测试复用提示",
      brief: "Sibling check MOCK_SESSION=thr-sib-999 MOCK_SLEEP_MS=20",
      wait: true
    });
    assert.equal(spawnSibling.isError, false);
    assert.ok(Array.isArray(spawnSibling.data.reuseCandidates) && spawnSibling.data.reuseCandidates.length >= 1);
    const cand = spawnSibling.data.reuseCandidates.find((c) => c.name === "auditor-sol");
    assert.ok(cand, "reuseCandidates must include dormant auditor-sol");
    assert.equal(cand.hasSession, true);
    assert.match(spawnSibling.data.reuseHint || "", /colony_send/);

    // Invalid sandbox in colony_send rejected
    const badSandboxSend = await client.callTool("colony_send", {
      conversationId: convId,
      to: "auditor-sol",
      message: "Bad sandbox test",
      sandbox: "unrestricted"
    });
    assert.equal(badSandboxSend.isError, true);
    assert.match(badSandboxSend.data.error, /Invalid sandbox/i);

    // v1.4.0 Prompt Cache Safety: promoting sandbox AND actively changing effort ('low' -> 'high')
    // resets session_id + injected_seqs_json and runs a clean cold exec (never reusing stale reasoning cache)
    const upgradeSend = await client.callTool("colony_send", {
      conversationId: convId,
      to: "auditor-sol",
      message: "Apply fix in place MOCK_SESSION=thr-audit-888 MOCK_SLEEP_MS=20",
      sandbox: "workspace-write",
      effort: "high",
      wait: true
    });
    assert.equal(upgradeSend.isError, false);
    assert.equal(upgradeSend.data.sessionReset, true);
    assert.equal(upgradeSend.data.resumedSession, false);
    assert.equal(upgradeSend.data.promptCachePreserved, false);
    assert.equal(upgradeSend.data.ant.sandbox, "workspace-write");
    assert.equal(upgradeSend.data.ant.effort, "high");
    assert.equal(upgradeSend.data.ant.session_id, "thr-audit-888");
    const upgradeOutput = JSON.parse(upgradeSend.data.content);
    assert.ok(!upgradeOutput.argv.includes("resume"), "Active effort change must perform cold exec, not resume");
    assert.ok(upgradeOutput.argv.includes("-s") && upgradeOutput.argv.includes("workspace-write"));
    assert.ok(upgradeOutput.argv.includes("model_reasoning_effort=high"));

    // Mark colony done, then call colony_init again with SAME conversationId and OMITTED colonyId -> reusedColony: true, status: done -> active!
    const markDone = await client.callTool("colony_post", {
      conversationId: convId,
      sender: "coordinator",
      kind: "done",
      content: "Round 1 finished."
    });
    assert.equal(markDone.isError, false);
    assert.equal((await client.callTool("colony_status", { conversationId: convId })).data.colony.status, "done");

    const initRound2 = await client.callTool("colony_init", {
      conversationId: convId,
      title: "v1.3 Accumulating Colony (Round 2)",
      goal: "Round 2 follow-up goal"
    });
    assert.equal(initRound2.isError, false);
    assert.equal(initRound2.data.reusedColony, true, "Second colony_init in same conversation MUST reuse existing colony");
    assert.equal(initRound2.data.colony.id, accumColonyId, "Reused colony ID must match exactly");
    assert.equal(initRound2.data.colony.status, "active", "Reused colony must reactivate from done -> active");

    const afterRound2Status = await client.callTool("colony_status", { conversationId: convId });
    assert.ok(afterRound2Status.data.ants.some((a) => a.name === "auditor-sol"), "Existing ants must be preserved across rounds");
    assert.ok(afterRound2Status.data.tasks.length >= 4, "Existing tasks must accumulate across rounds");

    // Verify 0-byte stderr across the entire MCP server run
    assert.equal(
      Buffer.byteLength(client.stderrText, "utf8"),
      0,
      `v1.3 MCP server emitted unexpected stderr: ${JSON.stringify(client.stderrText)}`
    );
  } finally {
    await client.close();
    cleanupTempDir(tmpDir);
  }
});

test("5. Sidecar v1.3 (strict missingConversationId refusal, 3-engine engineSlots, nextCursor/hasMore paging, per-conv isolation, HTTP security & sanitizeTaskTitle)", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ant-colony-v13-sidecar-"));
  const dbPath = path.join(tmpDir, "sidecar-v13.db");
  const emptyCodexHome = path.join(tmpDir, "codex-home");
  fs.mkdirSync(emptyCodexHome, { recursive: true });

  // 5a. sanitizeTaskTitle portable checks (NO personal usernames)
  assert.equal(
    sanitizeTaskTitle("你是资深后端开发工程师，负责实现会话隔离与自动唤醒逻辑。补充完整测试"),
    "负责实现会话隔离与自动唤醒逻辑"
  );
  const cnOwnCleaned = sanitizeTaskTitle("你独占 C:\\Users\\dev\\.gemini\\config\\plugins\\ant-colony\\server\\store.mjs，修复任务标题清洗");
  assert.doesNotMatch(cnOwnCleaned, /你独占|C:\\/i);
  assert.equal(cnOwnCleaned, "修复任务标题清洗");
  assert.equal(
    sanitizeTaskTitle("You are a senior QA engineer. Verify v1.3 store.mjs isolation."),
    "Verify v1.3 store.mjs isolation"
  );
  const longCleaned = sanitizeTaskTitle("实现一个超级详细且覆盖多会话严格隔离与休眠蚁群自动唤醒的端到端自动化验证测试套件以及看板UI渲染检查");
  assert.ok(longCleaned.length <= 48 && longCleaned.endsWith("…"));

  // 5b. Populate temp DB with multi-conversation colonies, 3-engine ants & 6 messages for paging tests
  const store = new ColonyStore(dbPath);
  const msgSeqs = [];
  try {
    store.createColony({ id: "col-a", title: "Alpha Colony", goal: "Conv A", maxCodexConcurrency: 3, conversationId: "conv-A" });
    store.createColony({ id: "col-b", title: "Beta Colony", goal: "Conv B", maxCodexConcurrency: 2, conversationId: "conv-B" });

    store.upsertAnt({ colonyId: "col-a", name: "native-1", role: "coder-neon", engine: "native", model: "gemini-4-neon-high", channel: "code", state: "working" });
    store.upsertAnt({ colonyId: "col-a", name: "codex-1", role: "coder-sol", engine: "codex", model: "gpt-6.2-sol", channel: "code", state: "working" });
    store.upsertAnt({ colonyId: "col-a", name: "codex-2", role: "coder-sol", engine: "codex", model: "gpt-6.2-sol", channel: "code", state: "queued" });
    store.upsertAnt({ colonyId: "col-a", name: "dsh-1", role: "prompt-refiner", engine: "dsh", model: "deepseek-flash", channel: "plan", state: "working" });
    store.upsertAnt({ colonyId: "col-a", name: "qa-done", role: "verifier", engine: "native", model: "gemini-4-hydrogen-high", channel: "verify", state: "done" });

    store.upsertTask({
      colonyId: "col-a",
      taskId: "T-ui-1",
      title: "你是前端工程师，升级三引擎并发槽位条。",
      assignee: "native-1",
      status: "working",
      groupId: "ui-upgrade",
      groupTitle: "看板可视化升级",
      groupDesc: "三引擎槽位与点对点箭头"
    });

    for (let i = 1; i <= 6; i++) {
      const m = store.postMessage({
        colonyId: "col-a",
        channel: i <= 2 ? "plan" : "code",
        sender: i === 1 ? "coordinator" : "native-1",
        recipient: "all",
        kind: "post",
        content: `Message #${i} for incremental paging`
      });
      msgSeqs.push(m.seq);
    }
    store.postMessage({ colonyId: "col-b", channel: "main", sender: "coordinator", content: "Conv B private msg" });
  } finally {
    store.close();
  }

  // 5c. Direct Sidecar Server exports: strict embedded mode missingConversationId refusal, engineSlots, nextCursor/hasMore
  const prevDbPath = process.env.ANT_COLONY_DB_PATH;
  const prevSkipLive = process.env.ANT_COLONY_SKIP_LIVE_QUOTA;
  const prevCodexHome = process.env.CODEX_HOME;
  process.env.ANT_COLONY_DB_PATH = dbPath;
  process.env.ANT_COLONY_SKIP_LIVE_QUOTA = "1";
  process.env.CODEX_HOME = emptyCodexHome;
  resetQuotaMemoryCache();

  try {
    // Embedded sidecar mode WITHOUT conversationId MUST strictly refuse global fallback
    const missingConv = getStatePayload({}, { mode: "sidecar" });
    assert.equal(missingConv.ok, true);
    assert.equal(missingConv.mode, "sidecar");
    assert.equal(missingConv.isolatedByConversation, true);
    assert.equal(missingConv.missingConversationId, true);
    assert.equal(missingConv.colony, null);
    assert.deepEqual(missingConv.colonies, []);
    assert.deepEqual(missingConv.ants, []);
    assert.deepEqual(missingConv.messages, []);
    assert.equal(missingConv.head, 0);
    assert.equal(missingConv.nextCursor, 0);
    assert.equal(missingConv.hasMore, false);
    assert.equal(missingConv.engineSlots?.native?.unlimited, true);
    assert.equal(missingConv.engineSlots?.codex?.hardMax, 4);
    assert.equal(missingConv.engineSlots?.dsh?.unlimited, true);

    // Embedded handleSelectColony without conversationId returns 403
    const missingConvSelect = handleSelectColony({ colonyId: "col-a" }, { mode: "sidecar" });
    assert.equal(missingConvSelect.ok, false);
    assert.equal(missingConvSelect.status, 403);

    // Embedded handleRefreshQuotas without conversationId succeeds without leaking global colony
    const missingConvRefresh = await handleRefreshQuotas({}, { mode: "sidecar" });
    assert.equal(missingConvRefresh.ok, true);
    assert.equal(missingConvRefresh.mode, "sidecar");

    // Embedded sidecar mode WITH conversationId='conv-A': 3-engine engineSlots verification
    const stateA = getStatePayload({ conversationId: "conv-A" }, { mode: "sidecar" });
    assert.equal(stateA.missingConversationId, false);
    assert.equal(stateA.isolatedByConversation, true);
    assert.equal(stateA.colony?.id, "col-a");
    assert.deepEqual(stateA.colonies.map((c) => c.id), ["col-a"]);
    assert.equal(stateA.engineSlots.native.active, 1);
    assert.equal(stateA.engineSlots.native.unlimited, true);
    assert.deepEqual(stateA.engineSlots.native.activeAnts, ["native-1"]);
    assert.equal(stateA.engineSlots.codex.active, 1);
    assert.equal(stateA.engineSlots.codex.queued, 1);
    assert.equal(stateA.engineSlots.codex.max, 3);
    assert.equal(stateA.engineSlots.codex.hardMax, 4);
    assert.deepEqual(stateA.engineSlots.codex.activeAnts, ["codex-1"]);
    assert.deepEqual(stateA.engineSlots.codex.queuedAnts, ["codex-2"]);
    assert.equal(stateA.engineSlots.dsh.active, 1);
    assert.equal(stateA.engineSlots.dsh.unlimited, true);
    assert.deepEqual(stateA.engineSlots.dsh.activeAnts, ["dsh-1"]);

    // Incremental nextCursor / hasMore paging
    const page1 = getStatePayload(
      { conversationId: "conv-A", sinceHead: msgSeqs[0], limit: 2, clientColonyId: "col-a" },
      { mode: "sidecar" }
    );
    assert.equal(page1.incremental, true);
    assert.equal(page1.unchanged, false);
    assert.equal(page1.messages.length, 2);
    assert.deepEqual(page1.messages.map((m) => m.seq), [msgSeqs[1], msgSeqs[2]]);
    assert.equal(page1.hasMore, true);
    assert.equal(page1.nextCursor, msgSeqs[2]);

    const page2 = getStatePayload(
      { conversationId: "conv-A", sinceHead: page1.nextCursor, limit: 10, clientColonyId: "col-a" },
      { mode: "sidecar" }
    );
    assert.equal(page2.incremental, true);
    assert.equal(page2.messages.length, 3);
    assert.deepEqual(page2.messages.map((m) => m.seq), [msgSeqs[3], msgSeqs[4], msgSeqs[5]]);
    assert.equal(page2.hasMore, false);
    assert.equal(page2.nextCursor, page2.head);

    const pageUpToDate = getStatePayload(
      { conversationId: "conv-A", sinceHead: page2.nextCursor, limit: 10, clientColonyId: "col-a" },
      { mode: "sidecar" }
    );
    assert.equal(pageUpToDate.incremental, true);
    assert.equal(pageUpToDate.unchanged, true);
    assert.equal(pageUpToDate.hasMore, false);
    assert.deepEqual(pageUpToDate.messages, []);

    // Sidecar /api/role-config: missing conversationId refused in sidecar mode; valid conversation saves & confirms!
    const missingConvCfg = handleRoleConfigUpdate({ mode: "economy", applyPreset: true }, { mode: "sidecar" });
    assert.equal(missingConvCfg.ok, false);
    assert.equal(missingConvCfg.status, 403);

    const sidecarCfgSave = handleRoleConfigUpdate(
      {
        conversationId: "conv-A",
        colonyId: "col-a",
        mode: "economy",
        applyPreset: true,
        roles: { "coder-native": { engine: "native", model: "gemini-4-carbon-high", effort: "high" } },
        confirm: true
      },
      { mode: "sidecar" }
    );
    assert.equal(sidecarCfgSave.ok, true);
    assert.equal(sidecarCfgSave.configConfirmed, true);
    assert.equal(sidecarCfgSave.roleConfig.roles.architect.model, "gemini-4-neon-high");
    assert.equal(sidecarCfgSave.roleConfig.roles["coder-native"].model, "gemini-4-carbon-high");
    const stateAfterCfg = getStatePayload({ conversationId: "conv-A" }, { mode: "sidecar" });
    assert.equal(stateAfterCfg.configConfirmed, true);
    assert.equal(stateAfterCfg.roleConfig.roles["coder-native"].model, "gemini-4-carbon-high");

    await new Promise((r) => setTimeout(r, 30));
  } finally {
    closeRuntimeStore();
    if (prevDbPath === undefined) delete process.env.ANT_COLONY_DB_PATH;
    else process.env.ANT_COLONY_DB_PATH = prevDbPath;
    if (prevSkipLive === undefined) delete process.env.ANT_COLONY_SKIP_LIVE_QUOTA;
    else process.env.ANT_COLONY_SKIP_LIVE_QUOTA = prevSkipLive;
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
  }

  // 5d. Live Sidecar standalone HTTP server E2E (/health 1.3.0, security headers, CORS/Origin/413/415/405, per-conv isolation, 0-byte stderr)
  const sidecarProc = spawn(process.execPath, [SIDECAR_SERVER_PATH], {
    cwd: path.dirname(SIDECAR_SERVER_PATH),
    env: {
      ...process.env,
      ANT_COLONY_DB_PATH: dbPath,
      CODEX_HOME: emptyCodexHome,
      ANT_COLONY_SKIP_LIVE_QUOTA: "1",
      SIDECAR_FORCE_HTTP: "1",
      ANT_COLONY_PORT: "0"
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true
  });

  let sidecarStderr = "";
  sidecarProc.stderr.setEncoding("utf8");
  sidecarProc.stderr.on("data", (d) => {
    sidecarStderr += d;
  });

  const baseUrl = await new Promise((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(
      () => reject(new Error(`v1.3 Sidecar failed to start: ${buf} | stderr: ${sidecarStderr}`)),
      8000
    );
    sidecarProc.stdout.setEncoding("utf8");
    sidecarProc.stdout.on("data", (chunk) => {
      buf += chunk;
      const m = buf.match(/http:\/\/127\.0\.0\.1:(\d+)/);
      if (m) {
        clearTimeout(timer);
        resolve(m[0]);
      }
    });
    sidecarProc.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`v1.3 Sidecar exited prematurely with code ${code}: ${sidecarStderr}`));
    });
  });

  try {
    const htmlRes = await fetch(`${baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    assert.ok(htmlRes.headers.get("content-security-policy"));
    assert.equal(htmlRes.headers.get("x-content-type-options"), "nosniff");
    assert.match(await htmlRes.text(), /<title>Ant Colony<\/title>/);

    // GET /health => 1.3.0
    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    const healthJson = await healthRes.json();
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.mode, "standalone");
    assert.equal(healthJson.version, "1.5.0");

    // HTTP Security checks
    assert.equal((await fetch(`${baseUrl}/api/state`)).status, 405);
    assert.equal(
      (await fetch(`${baseUrl}/api/state`, { method: "POST", headers: { "Content-Type": "text/plain" }, body: "{}" })).status,
      415
    );
    assert.equal(
      (await fetch(`${baseUrl}/api/state`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
        body: "{}"
      })).status,
      403
    );
    assert.equal(
      (await fetch(`${baseUrl}/api/state`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "http://127.0.0.1:1" },
        body: "{}"
      })).status,
      403
    );
    assert.equal(
      (await fetch(`${baseUrl}/api/state`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pad: "x".repeat(70 * 1024) })
      })).status,
      413
    );

    const postJson = async (endpoint, body) => {
      const res = await fetch(`${baseUrl}${endpoint}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: baseUrl },
        body: JSON.stringify(body)
      });
      return { status: res.status, json: await res.json() };
    };

    const httpA = await postJson("/api/state", { conversationId: "conv-A" });
    assert.equal(httpA.status, 200);
    assert.equal(httpA.json.colony?.id, "col-a");
    assert.equal(httpA.json.engineSlots?.native?.active, 1);
    assert.equal(httpA.json.engineSlots?.codex?.active, 1);
    assert.equal(httpA.json.engineSlots?.codex?.queued, 1);
    assert.equal(httpA.json.engineSlots?.dsh?.active, 1);
    assert.equal(httpA.json.hasMore, false);
    assert.equal(httpA.json.nextCursor, httpA.json.head);

    const httpC = await postJson("/api/state", { conversationId: "conv-C", colonyId: "col-a" });
    assert.equal(httpC.status, 200);
    assert.equal(httpC.json.isolatedByConversation, true);
    assert.equal(httpC.json.colony, null);
    assert.deepEqual(httpC.json.colonies, []);

    const crossSelect = await postJson("/api/select", { conversationId: "conv-B", colonyId: "col-a" });
    assert.equal(crossSelect.status, 403);
    assert.match(crossSelect.json.error, /does not belong to this conversation/i);

    const standaloneAll = await postJson("/api/state", { conversationId: "" });
    assert.equal(standaloneAll.status, 200);
    assert.equal(standaloneAll.json.isolatedByConversation, false);
    assert.equal(standaloneAll.json.colonies.length, 2);
    assert.equal(standaloneAll.json.pluginVersion, "1.5.0");
    assert.equal(standaloneAll.json.autoUpdateEnabled, false);

    // /api/auto-update persistence
    const autoOn = await postJson("/api/auto-update", { enabled: true });
    assert.equal(autoOn.status, 200);
    assert.equal(autoOn.json.enabled, true);
    const afterAuto = await postJson("/api/state", { conversationId: "" });
    assert.equal(afterAuto.json.autoUpdateEnabled, true);
    const badAuto = await postJson("/api/auto-update", { enabled: "yes" });
    assert.equal(badAuto.status, 400);

    assert.equal(
      Buffer.byteLength(sidecarStderr, "utf8"),
      0,
      `v1.3 Sidecar emitted unexpected stderr: ${JSON.stringify(sidecarStderr)}`
    );
  } finally {
    sidecarProc.kill("SIGTERM");
    await new Promise((r) => {
      if (sidecarProc.exitCode !== null) return r();
      const t = setTimeout(r, 3000);
      sidecarProc.once("exit", () => {
        clearTimeout(t);
        r();
      });
    });
    cleanupTempDir(tmpDir);
  }
});

test("6. Activity-aware CLI watchdog: idle timeout, live heartbeat auto-extension, hard ceiling & early session_id preservation", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ant-colony-watchdog-"));
  const dbPath = path.join(tmpDir, "colony.db");
  const prevCodexInstall = process.env.CODEX_INSTALL_DIR;

  try {
    // 6a. Silent hung process rejects cleanly as unconnected timeout
    await assert.rejects(
      spawnCliWithStdin(process.execPath, ["-e", "setTimeout(()=>{}, 5000)"], {
        cwd: tmpDir,
        stdinText: "",
        timeoutMs: 220,
        maxTimeoutMs: 1200
      }),
      /timed out.*no output received/i
    );

    // 6b. Connected streaming process auto-extends idle timer past base timeoutMs and completes
    const streamScript =
      "let n=0; const iv=setInterval(()=>{ console.log('tick-'+(++n)); if(n>=6){ clearInterval(iv); process.exit(0); } }, 85);";
    const streamRes = await spawnCliWithStdin(process.execPath, ["-e", streamScript], {
      cwd: tmpDir,
      stdinText: "",
      timeoutMs: 240,
      maxTimeoutMs: 1800
    });
    assert.equal(streamRes.code, 0);
    assert.match(streamRes.stdout, /tick-6/);

    // 6c. Infinite chattering stream is still capped by hard maxTimeoutMs ceiling
    await assert.rejects(
      spawnCliWithStdin(process.execPath, ["-e", "setInterval(()=>console.log('alive'), 50)"], {
        cwd: tmpDir,
        stdinText: "",
        timeoutMs: 220,
        maxTimeoutMs: 450
      }),
      /exceeded max active runtime/i
    );

    // 6d. ColonyRunner persists streamed session_id early so even a stalled/timed-out ant remains resumable
    const mockCodexRoot = path.join(tmpDir, "mock-codex-watchdog");
    const mockCodexJs = path.join(mockCodexRoot, "bin", "codex.js");
    fs.mkdirSync(path.dirname(mockCodexJs), { recursive: true });
    fs.writeFileSync(
      mockCodexJs,
      `#!/usr/bin/env node
process.stdin.resume();
process.stdin.on("end", () => {
  process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "thr-early-live-999" }) + "\\n");
  setTimeout(() => {}, 5000);
});
`,
      "utf8"
    );
    process.env.CODEX_INSTALL_DIR = mockCodexRoot;

    const store = new ColonyStore(dbPath);
    try {
      store.createColony({ id: "col-wd", conversationId: "conv-wd", title: "Watchdog Test", cwd: tmpDir });
      store.upsertAnt({
        colonyId: "col-wd",
        name: "coder-wd",
        role: "coder-sol",
        engine: "codex",
        model: "gpt-6.2-sol",
        effort: "medium",
        sandbox: "workspace-write",
        cwd: tmpDir,
        channel: "code",
        state: "idle"
      });
      const runner = new ColonyRunner(store);
      const runRes = await runner.runAntTurn({
        colonyId: "col-wd",
        name: "coder-wd",
        prompt: "stream thread.started then stall",
        idleTimeoutMs: 250,
        maxTimeoutMs: 1000
      });
      assert.equal(runRes.ok, false);
      assert.match(runRes.error, /idle timed out.*without output/i);
      const antAfter = store.getAnt("col-wd", "coder-wd");
      assert.equal(antAfter.state, "error");
      assert.equal(antAfter.session_id, "thr-early-live-999");
    } finally {
      store.close();
    }
  } finally {
    if (prevCodexInstall === undefined) delete process.env.CODEX_INSTALL_DIR;
    else process.env.CODEX_INSTALL_DIR = prevCodexInstall;
    cleanupTempDir(tmpDir);
  }
});

test("7. Updater SemVer/GitHub check, merged LS GetUserStatus quota & missing-vs-broken CLI graceful fallback", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ant-colony-v13-upd-cli-"));
  const dbPath = path.join(tmpDir, "upd-cli.db");
  const prevCodexInstall = process.env.CODEX_INSTALL_DIR;
  const prevDshInstall = process.env.DSH_INSTALL_DIR;
  const prevPath = process.env.PATH;
  const prevLsAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const prevCsrf = process.env.ANTIGRAVITY_CSRF_TOKEN;

  try {
    // 7a. Updater SemVer & release/manifest check
    assert.equal(readLocalVersion(PLUGIN_ROOT), "1.5.0");
    assert.equal(compareVersions("1.5.0", "1.4.0"), 1);
    assert.equal(compareVersions("v1.3.1", "1.3.1"), 0);
    assert.equal(parseVersion("1.3.1-beta.1")?.pre[0], "beta");

    const checkUpdateAvailable = createVersionChecker({
      pluginRoot: tmpDir,
      getCurrentVersion: () => "1.3.1",
      fetchImpl: async (url) => {
        if (String(url).includes("/releases/latest")) {
          return new Response(
            JSON.stringify({ tag_name: "v1.4.0", draft: false, prerelease: false, published_at: "2026-12-01T00:00:00Z" }),
            { status: 200, headers: { "content-type": "application/json" } }
          );
        }
        return new Response("{}", { status: 404 });
      }
    });
    const updRes = await checkUpdateAvailable("manual", { fresh: true });
    assert.equal(updRes.ok, true);
    assert.equal(updRes.status, "update");
    assert.equal(updRes.latestVersion, "1.4.0");

    // 7b. Merged GetUserStatus + GetCascadeModelConfigData quota enrichment
    const lsServer = http.createServer((req, res) => {
      const in3h = new Date(Date.now() + 3 * 3_600_000).toISOString();
      const in4d = new Date(Date.now() + 4 * 24 * 3_600_000).toISOString();
      res.writeHead(200, { "Content-Type": "application/json" });
      if (req.url.includes("GetUserStatus")) {
        res.end(
          JSON.stringify({
            userStatus: {
              cascadeModelConfigData: {
                clientModelConfigs: [
                  { label: "Gemini 4 Neon (High)", modelOrAlias: { model: "gemini-4-neon-high" }, quotaInfo: { remainingFraction: 0.15, resetTime: in4d } },
                  { label: "Gemini 4 Hydrogen (High)", modelOrAlias: { model: "gemini-4-hydrogen-high" }, quotaInfo: { remainingFraction: 0.92, resetTime: in3h } }
                ]
              }
            }
          })
        );
        return;
      }
      res.end(
        JSON.stringify({
          clientModelConfigs: [
            { label: "Gemini 4 Hydrogen (High)", modelOrAlias: { model: "gemini-4-hydrogen-high" }, quotaInfo: { remainingFraction: 0.92, resetTime: in3h } },
            { label: "Claude Opus 4.6 (Thinking)", modelOrAlias: { model: "claude-opus-4-6-thinking" }, quotaInfo: { remainingFraction: 0.88, resetTime: in3h } },
            { label: "GPT-OSS 120B", modelOrAlias: { model: "gpt-oss-120b" }, quotaInfo: { remainingFraction: 1.0, resetTime: in3h } }
          ]
        })
      );
    });
    await new Promise((r) => lsServer.listen(0, "127.0.0.1", r));
    try {
      const port = lsServer.address().port;
      const mergedQuota = await fetchAntigravityQuota({
        timeoutMs: 3000,
        env: { ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${port}`, ANTIGRAVITY_CSRF_TOKEN: "csrf-merged" }
      });
      assert.equal(mergedQuota.gemini.primaryRemainingPct, 92);
      assert.equal(mergedQuota.gemini.weeklyRemainingPct, 15, "GetUserStatus weekly Neon quota (15%) must merge cleanly");
      assert.equal(mergedQuota.gemini.effectiveRemainingPct, 15);
      assert.equal(mergedQuota.claude.effectiveRemainingPct, 88);
    } finally {
      await new Promise((r) => lsServer.close(r));
    }

    // 7c. Missing CLIs fall back to Antigravity native WITHOUT error; installed-but-broken CLIs DO error!
    const missingCodexDir = path.join(tmpDir, "missing-codex");
    const missingDshDir = path.join(tmpDir, "missing-dsh");
    process.env.CODEX_INSTALL_DIR = missingCodexDir;
    process.env.DSH_INSTALL_DIR = missingDshDir;

    assert.equal(detectCliStatus("codex").installed, false);
    assert.equal(detectCliStatus("dsh").installed, false);

    const store = new ColonyStore(dbPath);
    try {
      const col = store.createColony({ id: "fallback-col", conversationId: "conv-fallback", title: "Fallback Test", cwd: tmpDir });
      const snap = getCachedQuotas(store, { colonyId: col.id });
      assert.equal(snap.codex.status, "not_installed");
      assert.equal(snap.dsh.status, "not_installed");
      const advice = computeQuotaAwareRouting(snap);
      assert.equal(advice.primarySplitPct.gemini, 100);
      assert.equal(advice.primarySplitPct.codex, 0);
      assert.equal(advice.recommendedCodexConcurrency, 0);
    } finally {
      store.close();
    }

    // MCP E2E: missing DSH + missing Codex succeed seamlessly with native substitution (no errors)
    const mcpMissingClient = new McpTestClient(path.join(tmpDir, "mcp-missing.db"), {
      CODEX_INSTALL_DIR: missingCodexDir,
      DSH_INSTALL_DIR: missingDshDir
    });
    try {
      await mcpMissingClient.request("initialize");
      const initRes = await mcpMissingClient.callTool("colony_init", {
        conversationId: "conv-miss-1",
        title: "No CLI Fallback",
        cwd: tmpDir
      });
      assert.equal(initRes.isError, false);
      const cfgMiss = await mcpMissingClient.callTool("colony_configure", {
        conversationId: "conv-miss-1",
        mode: "economy",
        applyPreset: true,
        confirm: true
      });
      assert.equal(cfgMiss.isError, false);
      const refRes = await mcpMissingClient.callTool("colony_refine_prompt", {
        conversationId: "conv-miss-1",
        rawPrompt: "Add login rate limit"
      });
      assert.equal(refRes.isError, false);
      assert.equal(refRes.data.fallback, "native");
      assert.equal(refRes.data.installed, false);

      const spawnRes = await mcpMissingClient.callTool("colony_spawn", {
        conversationId: "conv-miss-1",
        name: "worker-fallback",
        role: "coder-sol",
        engine: "codex",
        model: "gpt-6.2-sol",
        sandbox: "workspace-write",
        taskTitle: "Fallback to native when Codex absent",
        brief: "Implement feature"
      });
      assert.equal(spawnRes.isError, false);
      assert.equal(spawnRes.data.substitutedFrom, "codex");
      assert.equal(spawnRes.data.ant.engine, "native");
      assert.equal(mcpMissingClient.stderrText, "");
    } finally {
      await mcpMissingClient.close();
    }

    // Broken installed CLI MUST raise an explicit diagnostic error
    const brokenDshDir = path.join(tmpDir, "broken-dsh");
    const brokenDshJs = path.join(brokenDshDir, "lib", "bin.js");
    fs.mkdirSync(path.dirname(brokenDshJs), { recursive: true });
    fs.writeFileSync(brokenDshJs, "#!/usr/bin/env node\nconsole.error('broken cli cfg'); process.exit(2);\n", "utf8");
    const brokenCodexDir = path.join(tmpDir, "broken-codex");
    const brokenCodexJs = path.join(brokenCodexDir, "bin", "codex.js");
    fs.mkdirSync(path.dirname(brokenCodexJs), { recursive: true });
    fs.writeFileSync(brokenCodexJs, "#!/usr/bin/env node\nconsole.error('broken codex'); process.exit(2);\n", "utf8");

    const mcpBrokenClient = new McpTestClient(path.join(tmpDir, "mcp-broken.db"), {
      CODEX_INSTALL_DIR: brokenCodexDir,
      DSH_INSTALL_DIR: brokenDshDir
    });
    try {
      await mcpBrokenClient.request("initialize");
      await mcpBrokenClient.callTool("colony_init", {
        conversationId: "conv-broken-1",
        title: "Broken CLI Error Check",
        cwd: tmpDir
      });
      await mcpBrokenClient.callTool("colony_configure", {
        conversationId: "conv-broken-1",
        mode: "economy",
        applyPreset: true,
        confirm: true
      });
      const refBroken = await mcpBrokenClient.callTool("colony_refine_prompt", {
        conversationId: "conv-broken-1",
        rawPrompt: "Should fail loudly when DSH exists yet fails"
      });
      assert.equal(refBroken.isError, true);
      assert.match(refBroken.data.error, /无法正常运行/);

      const spawnBroken = await mcpBrokenClient.callTool("colony_spawn", {
        conversationId: "conv-broken-1",
        name: "worker-broken",
        role: "coder-sol",
        engine: "codex",
        model: "gpt-6.2-sol",
        taskTitle: "Broken Codex must fail loudly",
        brief: "Test error"
      });
      assert.equal(spawnBroken.isError, true);
      assert.match(spawnBroken.data.error, /无法正常运行/);
    } finally {
      await mcpBrokenClient.close();
    }
  } finally {
    if (prevCodexInstall === undefined) delete process.env.CODEX_INSTALL_DIR;
    else process.env.CODEX_INSTALL_DIR = prevCodexInstall;
    if (prevDshInstall === undefined) delete process.env.DSH_INSTALL_DIR;
    else process.env.DSH_INSTALL_DIR = prevDshInstall;
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    if (prevLsAddr === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLsAddr;
    if (prevCsrf === undefined) delete process.env.ANTIGRAVITY_CSRF_TOKEN;
    else process.env.ANTIGRAVITY_CSRF_TOKEN = prevCsrf;
    cleanupTempDir(tmpDir);
  }
});

test("8. Dark-theme dropdown & Day/Night/Auto switcher, Role Identity cold-vs-warm cache, Store indexes, CLI cache & MCP context hygiene", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ant-colony-v13-reg-"));
  const dbPath = path.join(tmpDir, "reg.db");
  const { codexDir, dshDir } = createMockCliInstallDirs(tmpDir);
  const prevCodexInstall = process.env.CODEX_INSTALL_DIR;
  const prevDshInstall = process.env.DSH_INSTALL_DIR;

  try {
    // 8a. Dark-theme model config dropdown fix + Day/Night/Auto adaptive theme switcher in index.html
    const html = fs.readFileSync(SIDECAR_HTML_PATH, "utf8");
    assert.match(html, /--ac-surface-1:/, "index.html must define --ac-surface-1 token (fixes transparent dark select)");
    assert.match(html, /--ac-surface-2:/, "index.html must define --ac-surface-2 token");
    assert.match(html, /--ac-elevated:/, "index.html must define --ac-elevated token for opaque dropdown panels");
    assert.match(html, /:root\[data-theme="dark"\]/, "index.html must define dark theme surface overrides");
    assert.match(html, /:root\[data-theme-mode="light"\]/, "index.html must allow explicit Light mode to override dark host vars");
    assert.match(html, /:root\[data-theme-mode="dark"\]/, "index.html must allow explicit Dark mode to override light host vars");
    assert.match(html, /select,\s*input,\s*textarea\s*\{\s*color-scheme:\s*var\(--ac-scheme\);/, "Native controls must bind color-scheme");
    assert.match(html, /select option,\s*select optgroup\s*\{[\s\S]*?background-color:\s*var\(--ac-elevated\)/, "Native options must set opaque dark-safe bg");
    assert.match(html, /id="themeSwitcher"/, "index.html header must render Day/Night/Auto theme switcher");
    assert.match(html, /data-theme-set="auto"/, "themeSwitcher must include Auto button");
    assert.match(html, /data-theme-set="light"/, "themeSwitcher must include Light button");
    assert.match(html, /data-theme-set="dark"/, "themeSwitcher must include Dark button");
    assert.match(html, /THEME_STORAGE_KEY\s*=\s*"ant-colony-theme-mode"/, "Theme switcher must persist in localStorage");
    assert.match(html, /id="cfgDropdownPortal"[^>]*role="listbox"/, "Model config dropdown must render via portaled ARIA listbox");
    assert.match(html, /cfg-dd-trigger/, "Model config must expose custom combobox triggers");
    assert.match(html, /lastConfigSig/, "renderConfig must memoize DOM signature to prevent 2.5s poll clobbering");
    assert.match(html, /ui\.cfgOpenStage/, "renderConfig must protect an open model config dropdown across polls");
    assert.match(html, /--col:\s*1200px;/, "Unified single-column width --col must be 1200px for crisp alignment across IDE panes");
    assert.match(
      html,
      /html\[data-theme-mode="dark"\][\s\S]*?background:\s*var\(--ac-bg\)\s*!important/,
      "Explicit dark/light mode must override host-injected html/body canvas background with !important"
    );
    assert.match(html, /function\s+applyCanvasThemeOverride\(/, "index.html must enforce html/body inline canvas background override via applyCanvasThemeOverride");
    assert.match(html, /themeObserver\?\.takeRecords\(\)/, "applyCanvasThemeOverride must flush MutationObserver records to prevent loops");

    // 8b. Role Identity Constraints: compact cold contract vs zero-bloat warm-cache resumption
    const expectedProfiles = [
      "prompt-refiner",
      "architect",
      "coder-sol",
      "coder-neon",
      "deep-solver",
      "vision-ui",
      "verifier",
      "light-task",
      "default"
    ];
    for (const key of expectedProfiles) {
      const p = ROLE_IDENTITY_PROFILES[key];
      assert.ok(p && p.persona && p.scope && p.qualityBar && p.outputContract, `Missing profile fields for '${key}'`);
    }
    assert.equal(resolveRoleIdentityProfile("coder-codex").id, "coder-sol");
    assert.equal(resolveRoleIdentityProfile("verifier-native").id, "verifier");
    assert.equal(resolveRoleIdentityProfile("frontend-tweaker").id, "vision-ui");
    assert.equal(resolveRoleIdentityProfile("custom-quant-researcher").id, "default");
    assert.equal(resolveRoleIdentityProfile("build-master").id, "default");
    assert.equal(resolveRoleIdentityProfile("console-operator").id, "default");

    const coldContract = buildRoleIdentityConstraint({
      role: "coder-sol",
      name: "worker-1",
      sandbox: "workspace-write",
      channel: "code",
      taskTitle: "实现缓存优化",
      isWarmResume: false
    });
    assert.match(coldContract, /^【角色身份契约（代号 @worker-1 \| 专家身份：核心编码专家 \| 当前职责：实现缓存优化 \| 频道 #code）】/);
    assert.equal(coldContract.split("\n").length, 5, "Cold role contract must be compact 5 lines");
    assert.match(coldContract, /你是「核心编码专家」，现在需要完成「实现缓存优化」。/);
    assert.match(coldContract, /workspace-write/);

    const customCold = buildRoleIdentityConstraint({ role: "data-pipeline", isWarmResume: false });
    assert.match(customCold, /自定义角色：data-pipeline/);

    // Warm resume with unchanged sandbox & role => empty string (0 extra tokens, preserves Prompt Cache)
    assert.equal(
      buildRoleIdentityConstraint({
        role: "coder-sol",
        name: "worker-1",
        sandbox: "workspace-write",
        isWarmResume: true,
        previousSandbox: "workspace-write",
        previousRole: "coder-sol"
      }),
      ""
    );

    // Warm resume with sandbox upgrade => 1-line delta only
    const warmDelta = buildRoleIdentityConstraint({
      role: "coder-sol",
      name: "worker-1",
      sandbox: "workspace-write",
      isWarmResume: true,
      previousSandbox: "read-only",
      previousRole: "coder-sol"
    });
    assert.match(warmDelta, /^【增量状态更新（延续既有角色约束与热缓存）】/);
    assert.equal(warmDelta.split("\n").length, 1);
    assert.match(warmDelta, /read-only → 已升权为 workspace-write/);

    // composeIsolatedPrompt cold vs warm + idempotency + opt-out
    const coldPrompt = composeIsolatedPrompt("实现功能 X", [], {
      role: "coder-sol",
      name: "c1",
      sandbox: "workspace-write",
      isWarmResume: false
    });
    assert.match(coldPrompt, /^【角色身份契约/);
    assert.match(coldPrompt, /实现功能 X$/);

    const optOutPrompt = composeIsolatedPrompt("实现功能 X", [], {
      role: "coder-sol",
      name: "c1",
      sandbox: "workspace-write",
      roleIdentity: false
    });
    assert.equal(optOutPrompt, "实现功能 X");

    const idempotentPrompt = composeIsolatedPrompt(coldPrompt, [], {
      role: "coder-sol",
      name: "c1",
      sandbox: "workspace-write"
    });
    assert.equal(idempotentPrompt.match(/【角色身份契约/g)?.length, 1, "composeIsolatedPrompt must not duplicate existing role contract");

    const warmUnchangedPrompt = composeIsolatedPrompt("继续补测", [], {
      role: "coder-sol",
      name: "c1",
      sandbox: "workspace-write",
      isWarmResume: true,
      previousSandbox: "workspace-write",
      previousRole: "coder-sol"
    });
    assert.equal(warmUnchangedPrompt, "继续补测", "Warm resume without changes must send zero boilerplate");

    const warmUpgradedPrompt = composeIsolatedPrompt("原地修复 bug", [], {
      role: "coder-sol",
      name: "c1",
      sandbox: "workspace-write",
      isWarmResume: true,
      previousSandbox: "read-only",
      previousRole: "coder-sol"
    });
    assert.match(warmUpgradedPrompt, /^【增量状态更新/);
    assert.doesNotMatch(warmUpgradedPrompt, /【角色身份契约/);

    // 8c. SQLite PRAGMAs + 5 new hot-path indexes, CLI status caching, and bounded stream buffer
    const store = new ColonyStore(dbPath);
    try {
      const jm = String(store.db.prepare("PRAGMA journal_mode").get()?.journal_mode || "").toLowerCase();
      const syncMode = Number(store.db.prepare("PRAGMA synchronous").get()?.synchronous);
      const tempStore = Number(store.db.prepare("PRAGMA temp_store").get()?.temp_store);
      const cacheSize = Number(store.db.prepare("PRAGMA cache_size").get()?.cache_size);
      assert.equal(jm, "wal");
      assert.equal(syncMode, 1, "PRAGMA synchronous must be NORMAL (1)");
      assert.equal(tempStore, 2, "PRAGMA temp_store must be MEMORY (2)");
      assert.ok(cacheSize <= -16000, `PRAGMA cache_size must be <= -16000, got ${cacheSize}`);

      const allIndexes = store.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
        .all()
        .map((r) => r.name);
      for (const idxName of [
        "idx_messages_colony_channel_seq",
        "idx_ants_engine_state",
        "idx_ants_colony_engine",
        "idx_tasks_colony_assignee_updated",
        "idx_colonies_updated_at"
      ]) {
        assert.ok(allIndexes.includes(idxName), `Missing hot-path SQLite index: ${idxName}`);
      }
    } finally {
      store.close();
    }

    // CLI status short-TTL cache (hit, force refresh)
    assert.equal(CLI_STATUS_CACHE_TTL_MS, 15_000);
    const cacheTestCodexDir = path.join(tmpDir, "cache-codex");
    const cacheCodexJs = path.join(cacheTestCodexDir, "bin", "codex.js");
    const counterFile = path.join(tmpDir, "version-hits.txt");
    fs.mkdirSync(path.dirname(cacheCodexJs), { recursive: true });
    fs.writeFileSync(
      cacheCodexJs,
      `#!/usr/bin/env node\nconst fs=require("node:fs");\nfs.appendFileSync(${JSON.stringify(counterFile)}, "1");\nconsole.log("codex-mock 1.0.0");\n`,
      "utf8"
    );
    process.env.CODEX_INSTALL_DIR = cacheTestCodexDir;
    clearCliStatusCache();
    const s1 = detectCliStatus("codex", { checkHealth: true });
    const s2 = detectCliStatus("codex", { checkHealth: true });
    assert.equal(s1.usable, true);
    assert.equal(s2.usable, true);
    assert.equal(fs.readFileSync(counterFile, "utf8").length, 1, "Second detectCliStatus within TTL must hit cache without re-spawning --version");
    const s3 = detectCliStatus("codex", { checkHealth: true, force: true });
    assert.equal(s3.usable, true);
    assert.equal(fs.readFileSync(counterFile, "utf8").length, 2, "detectCliStatus(force:true) must bypass cache");

    // Bounded stream buffer caps huge stdout while preserving head + tail
    const boundedStream = await spawnCliWithStdin(
      process.execPath,
      [
        "-e",
        "process.stdout.write('HEAD_MARKER_123\\n'); for (let i=0;i<200;i++) process.stdout.write('X'.repeat(500)+'\\n'); process.stdout.write('TAIL_MARKER_999\\n');"
      ],
      { cwd: tmpDir, stdinText: "", timeoutMs: 5000, maxStdoutChars: 32 * 1024 }
    );
    assert.equal(boundedStream.code, 0);
    assert.ok(boundedStream.stdout.length <= 32 * 1024 + 64, `Bounded stdout exceeded cap: ${boundedStream.stdout.length}`);
    assert.match(boundedStream.stdout, /HEAD_MARKER_123/, "Bounded buffer must preserve head marker");
    assert.match(boundedStream.stdout, /TAIL_MARKER_999/, "Bounded buffer must preserve tail marker");

    // 8d. Live MCP E2E: roleConstraint / cold vs warm prompt delivery + MCP context hygiene
    const mcpDbPath = path.join(tmpDir, "mcp-hygiene.db");
    const client = new McpTestClient(mcpDbPath, {
      CODEX_INSTALL_DIR: codexDir,
      DSH_INSTALL_DIR: dshDir
    });
    try {
      await client.request("initialize", { protocolVersion: "2024-11-05" });

      // Compact JSON serialization (no pretty-print indentation bloat)
      const initRaw = await client.request("tools/call", {
        name: "colony_init",
        arguments: { conversationId: "conv-hygiene-1", title: "Context Hygiene Test", cwd: tmpDir }
      });
      const initRawText = initRaw.result.content[0].text;
      assert.doesNotMatch(initRawText, /^\{\n  "/, "MCP tool responses must use compact JSON serialization");
      const initData = JSON.parse(initRawText);
      assert.equal(initData.colony.role_config_json, undefined, "formatColonyForMcp must strip duplicated role_config_json");
      assert.ok(Array.isArray(initData.modelCatalog), "Unconfirmed colony_init must still provide modelCatalog");

      // Confirm config, then re-init same conversation => redundant static catalog omitted
      const cfg = await client.callTool("colony_configure", {
        conversationId: "conv-hygiene-1",
        mode: "economy",
        applyPreset: true,
        confirm: true
      });
      assert.equal(cfg.isError, false);
      assert.equal(cfg.data.modelCatalog, undefined, "colony_configure must omit redundant static modelCatalog");

      const reInit = await client.callTool("colony_init", {
        conversationId: "conv-hygiene-1",
        title: "Round 2 Confirmed",
        cwd: tmpDir
      });
      assert.equal(reInit.data.reusedColony, true);
      assert.equal(reInit.data.configConfirmed, true);
      assert.equal(reInit.data.modelCatalog, undefined, "Confirmed colony_init must omit redundant modelCatalog");
      assert.equal(reInit.data.configStages, undefined, "Confirmed colony_init must omit redundant configStages");

      // Native spawn returns compact roleConstraint (and respects roleIdentity: false)
      const nativeSpawn = await client.callTool("colony_spawn", {
        conversationId: "conv-hygiene-1",
        name: "native-dev",
        role: "coder-neon",
        engine: "native",
        model: "gemini-4-neon-high",
        sandbox: "workspace-write",
        taskTitle: "测试原生角色契约",
        brief: "实现模块 A"
      });
      assert.equal(nativeSpawn.isError, false);
      assert.match(nativeSpawn.data.roleConstraint || "", /^【角色身份契约/);

      const nativeOptOut = await client.callTool("colony_spawn", {
        conversationId: "conv-hygiene-1",
        name: "native-raw",
        role: "coder-neon",
        engine: "native",
        model: "gemini-4-neon-high",
        roleIdentity: false,
        taskTitle: "测试关闭角色契约",
        brief: "原始指令"
      });
      assert.equal(nativeOptOut.isError, false);
      assert.equal(nativeOptOut.data.roleConstraint, undefined);

      // Mark native-dev done with sessionId, then send sandbox change => promptCachePreserved + roleDelta
      await client.callTool("colony_post", {
        conversationId: "conv-hygiene-1",
        sender: "native-dev",
        channel: "code",
        kind: "done",
        content: "Done round 1",
        markAntState: "done",
        sessionId: "native-sess-1"
      });
      const nativeWarm = await client.callTool("colony_send", {
        conversationId: "conv-hygiene-1",
        to: "native-dev",
        sandbox: "read-only",
        message: "Now review only"
      });
      assert.equal(nativeWarm.isError, false);
      assert.equal(nativeWarm.data.promptCachePreserved, true);
      assert.match(nativeWarm.data.roleDelta || "", /^【增量状态更新/);
      assert.equal(nativeWarm.data.roleConstraint, undefined);

      // Codex cold spawn injects Role Identity Contract into Turn 1 prompt
      const codexCold = await client.callTool("colony_spawn", {
        conversationId: "conv-hygiene-1",
        name: "codex-cache-ant",
        role: "coder-sol",
        engine: "codex",
        model: "gpt-6.2-sol",
        sandbox: "read-only",
        taskTitle: "验证冷派角色契约",
        brief: "Audit auth flow MOCK_SESSION=thr-cache-1 MOCK_SLEEP_MS=15",
        wait: true
      });
      assert.equal(codexCold.isError, false);
      const coldPayload = JSON.parse(codexCold.data.content);
      assert.match(coldPayload.promptPreview, /^【角色身份契约/, "Turn 1 Codex prompt must begin with Role Identity Contract");

      // Codex warm send (unchanged sandbox) preserves Prompt Cache with ZERO role boilerplate
      const codexWarmSame = await client.callTool("colony_send", {
        conversationId: "conv-hygiene-1",
        to: "codex-cache-ant",
        message: "FOLLOWUP_ONLY_CHECK MOCK_SESSION=thr-cache-1 MOCK_SLEEP_MS=15",
        wait: true
      });
      assert.equal(codexWarmSame.isError, false);
      assert.equal(codexWarmSame.data.promptCachePreserved, true);
      assert.equal(codexWarmSame.data.resumedSession, true);
      const warmSamePayload = JSON.parse(codexWarmSame.data.content);
      assert.match(warmSamePayload.promptPreview, /^FOLLOWUP_ONLY_CHECK/, "Unchanged warm resume must NOT re-inject role boilerplate");

      // Codex warm send (sandbox upgrade read-only -> workspace-write) injects 1-line delta only
      const codexWarmUpgrade = await client.callTool("colony_send", {
        conversationId: "conv-hygiene-1",
        to: "codex-cache-ant",
        sandbox: "workspace-write",
        message: "APPLY_FIX_NOW MOCK_SESSION=thr-cache-1 MOCK_SLEEP_MS=15",
        wait: true
      });
      assert.equal(codexWarmUpgrade.isError, false);
      assert.equal(codexWarmUpgrade.data.promptCachePreserved, true);
      const warmUpgradePayload = JSON.parse(codexWarmUpgrade.data.content);
      assert.match(warmUpgradePayload.promptPreview, /^【增量状态更新/, "Sandbox upgrade on warm resume must prepend 1-line delta");
      assert.doesNotMatch(warmUpgradePayload.promptPreview, /【角色身份契约/, "Warm resume must NOT re-inject full 5-line role contract");

      // Bounded board feed (>2400 chars) vs full explicit seqs fetch + compact colony_wait
      const hugeBody = "BIG_REPORT_" + "Z".repeat(3200);
      const bigPost = await client.callTool("colony_post", {
        conversationId: "conv-hygiene-1",
        sender: "coordinator",
        channel: "code",
        kind: "post",
        content: hugeBody
      });
      assert.equal(bigPost.isError, false);
      const bigSeq = bigPost.data.seq;

      const boardFeed = await client.callTool("colony_board", {
        conversationId: "conv-hygiene-1",
        since: bigSeq - 1
      });
      const feedMsg = boardFeed.data.messages.find((m) => m.seq === bigSeq);
      assert.equal(feedMsg.truncated, true, "colony_board feed mode must truncate oversized message >2400 chars");
      assert.equal(feedMsg.fullLength, hugeBody.length);
      assert.match(feedMsg.content, /colony_board\(seqs:\[/);

      const boardFull = await client.callTool("colony_board", {
        conversationId: "conv-hygiene-1",
        seqs: [bigSeq]
      });
      assert.equal(boardFull.data.messages[0].content, hugeBody, "colony_board(seqs:[n]) must return full untruncated content");
      assert.equal(boardFull.data.messages[0].truncated, undefined);

      const waitCompact = await client.callTool("colony_wait", {
        conversationId: "conv-hygiene-1",
        since: bigSeq - 1,
        compact: true,
        timeoutSec: 5
      });
      const waitCompactMsg = waitCompact.data.newMessages.find((m) => m.seq === bigSeq);
      assert.ok(waitCompactMsg && waitCompactMsg.summary, "colony_wait(compact:true) must preserve summary");
      assert.equal(waitCompactMsg.content, undefined, "colony_wait(compact:true) must omit full content");

      const waitBounded = await client.callTool("colony_wait", {
        conversationId: "conv-hygiene-1",
        since: bigSeq - 1,
        timeoutSec: 5
      });
      const waitBoundedMsg = waitBounded.data.newMessages.find((m) => m.seq === bigSeq);
      assert.equal(waitBoundedMsg.truncated, true, "colony_wait default mode must bound oversized messages >1600 chars");
      assert.equal(waitBoundedMsg.fullLength, hugeBody.length);

      assert.equal(Buffer.byteLength(client.stderrText, "utf8"), 0, `Unexpected MCP stderr: ${client.stderrText}`);
    } finally {
      await client.close();
    }
  } finally {
    clearCliStatusCache();
    if (prevCodexInstall === undefined) delete process.env.CODEX_INSTALL_DIR;
    else process.env.CODEX_INSTALL_DIR = prevCodexInstall;
    if (prevDshInstall === undefined) delete process.env.DSH_INSTALL_DIR;
    else process.env.DSH_INSTALL_DIR = prevDshInstall;
    cleanupTempDir(tmpDir);
  }
});

test("9. Style C (Frosted Tactile Dock) visual contract, workspace cards, micro-interactions & CSP zero-external-resource checks", () => {
  const html = fs.readFileSync(SIDECAR_HTML_PATH, "utf8");

  // 9a. Dual-theme tokens: Pearl Frosted Light (#f1f2ee + deepened #4d8f00) & Dark Studio (#0e1013 + electric #d4ff33)
  const lightRootMatch = html.match(/:root\s*\{([\s\S]*?)\}/);
  assert.ok(lightRootMatch, "index.html must define light :root token block");
  const lightRootCss = lightRootMatch[1];
  assert.match(lightRootCss, /--ac-bg:\s*#f1f2ee;/i, "Light theme must define pearl frosted --ac-bg: #f1f2ee");
  assert.match(lightRootCss, /--ac-glass:\s*rgba\(/, "Light theme must define frosted --ac-glass surface token");
  assert.match(lightRootCss, /--ac-glass-line:\s*rgba\(/, "Light theme must define --ac-glass-line border token");
  assert.match(lightRootCss, /--ac-float:\s*#ffffff;/i, "Light theme must define --ac-float token");
  assert.match(lightRootCss, /--ac-lime:\s*#4d8f00;/i, "Light theme must define deepened high-visibility green --ac-lime: #4d8f00");
  assert.match(lightRootCss, /--ac-lime-ink:\s*#ffffff;/i, "Light theme must pair deepened --ac-lime with crisp --ac-lime-ink: #ffffff");
  assert.match(lightRootCss, /--ac-lime-text:\s*#3b6e00;/i, "Light theme must define AA+ legible --ac-lime-text: #3b6e00");
  assert.match(lightRootCss, /--ac-ring:\s*var\(--ac-lime\);/, "Focus ring --ac-ring must bind to var(--ac-lime)");
  assert.match(lightRootCss, /--ac-card-rim:\s*inset\s+0\s+1px\s+0\s+rgba\(/, "Light theme must define top-edge --ac-card-rim highlight");
  assert.match(lightRootCss, /--ac-card-shadow:\s*var\(--ac-card-rim\),\s*var\(--ac-shadow-sm\);/, "--ac-card-shadow must compose --ac-card-rim with --ac-shadow-sm");

  const darkRootMatch = html.match(
    /:root\[data-theme="dark"\]:not\(\[data-theme-mode="light"\]\),\s*:root\[data-theme-mode="dark"\]\s*\{([\s\S]*?)\}/
  );
  assert.ok(darkRootMatch, "index.html must define dark theme token block");
  const darkRootCss = darkRootMatch[1];
  assert.match(darkRootCss, /--ac-bg:\s*#0e1013;/i, "Dark theme must define --ac-bg: #0e1013");
  assert.match(darkRootCss, /--ac-lime:\s*#d4ff33;/i, "Dark theme must keep electric acid-lime --ac-lime: #d4ff33");
  assert.match(darkRootCss, /--ac-lime-ink:\s*#0e1013;/i, "Dark theme must pair electric --ac-lime with --ac-lime-ink: #0e1013");
  assert.match(darkRootCss, /--ac-glass:\s*rgba\(/, "Dark theme must define frosted --ac-glass surface token");
  assert.match(darkRootCss, /--ac-glass-line:\s*rgba\(/, "Dark theme must define --ac-glass-line border token");
  assert.match(darkRootCss, /--ac-cta-bg:\s*#d4ff33;/i, "Dark theme CTA background --ac-cta-bg must be acid-lime #d4ff33");
  assert.match(darkRootCss, /--ac-cta-fg:\s*#0e1013;/i, "Dark theme CTA foreground --ac-cta-fg must be #0e1013");
  assert.match(darkRootCss, /--ac-primary:\s*var\(--ac-lime\);/, "Dark theme --ac-primary must bind to var(--ac-lime)");
  assert.match(darkRootCss, /--ac-card-rim:\s*inset\s+0\s+1px\s+0\s+rgba\(/, "Dark theme must define subtle --ac-card-rim highlight");

  // 9b. Bottom floating frosted navigation dock (.tabs), #tabsIndicator + central glowing '+' hub button
  assert.match(
    html,
    /\.tabs\s*\{[\s\S]*?position:\s*fixed;[\s\S]*?bottom:\s*max\(16px,\s*env\(safe-area-inset-bottom\)\);[\s\S]*?grid-template-columns:\s*repeat\(5,\s*minmax\(0,\s*1fr\)\);[\s\S]*?border:\s*1\.5px\s+solid\s+var\(--ac-glass-line\);[\s\S]*?border-radius:\s*999px;[\s\S]*?background:\s*var\(--ac-glass\);[\s\S]*?backdrop-filter:\s*blur\(24px\)\s+saturate\(160%\);/,
    "Bottom floating frosted dock (.tabs) must use fixed 5-column frosted pill layout with blur(24px) saturate(160%)"
  );
  assert.match(html, /<span\s+id="tabsIndicator"\s+aria-hidden="true"><\/span>/, "Dock .tabs must include decorative #tabsIndicator element");
  assert.match(
    html,
    /#tabsIndicator\s*\{[\s\S]*?width:\s*var\(--tab-indicator-width,\s*0px\);[\s\S]*?transform:\s*translateX\(var\(--tab-indicator-x,\s*0px\)\);[\s\S]*?border-radius:\s*999px;/,
    "#tabsIndicator must animate via --tab-indicator-width / --tab-indicator-x CSS vars in capsule shape"
  );
  assert.match(
    html,
    /\.tabs\[data-animate-indicator\]\s+#tabsIndicator\s*\{[\s\S]*?transition:\s*transform\b[\s\S]*?width\b/,
    ".tabs[data-animate-indicator] #tabsIndicator must transition transform and width"
  );
  assert.match(
    html,
    /\.tab\.tab-hub\s*\{[\s\S]*?border-radius:\s*50%;[\s\S]*?color:\s*var\(--ac-lime-ink\);[\s\S]*?background:\s*var\(--ac-lime\);[\s\S]*?box-shadow:\s*var\(--ov-hub-shadow\);/,
    "Central dock hub button (.tab.tab-hub) must render theme-adaptive glowing lime circle via --ov-hub-shadow"
  );
  assert.match(
    html,
    /<button\s+type="button"\s+class="tab tab-hub"\s+role="tab"\s+data-tab="members"[^>]*>[\s\S]*?<path\s+d="M12 5v14M5 12h14"\/>[\s\S]*?<span\s+class="tab-tooltip"[^>]*>Hub<\/span>/,
    "Dock DOM must include central glowing '+' hub button (.tab.tab-hub) with Hub tooltip"
  );
  assert.match(
    html,
    /function\s+syncTabIndicator\([\s\S]*?--tab-indicator-x[\s\S]*?--tab-indicator-width/,
    "index.html must define syncTabIndicator() updating --tab-indicator-x and --tab-indicator-width"
  );
  assert.match(
    html,
    /new\s+ResizeObserver\(\(\)\s*=>\s*syncTabIndicator\(\{\s*immediate:\s*true\s*\}\)\)/,
    "tabsObserver ResizeObserver must keep #tabsIndicator aligned on layout changes"
  );

  // 9c. Circular progress SVG (.goal-ring) in Colony Goal card
  assert.match(html, /\.goal-ring\s*\{[\s\S]*?width:\s*74px;[\s\S]*?height:\s*74px;/, "Colony Goal card must style 74x74 .goal-ring SVG");
  assert.match(html, /\.goal-ring\s+\.track\s*\{\s*stroke:\s*var\(--ac-surface-2\);\s*\}/, ".goal-ring .track must bind to --ac-surface-2");
  assert.match(
    html,
    /\.goal-ring\s+\.fill\s*\{[\s\S]*?stroke:\s*var\(--ac-lime\);[\s\S]*?stroke-linecap:\s*round;[\s\S]*?transform:\s*rotate\(-90deg\);/,
    ".goal-ring .fill must stroke in var(--ac-lime) starting at 12 o'clock"
  );
  assert.match(
    html,
    /<svg\s+class="goal-ring"\s+width="74"\s+height="74"\s+viewBox="0 0 74 74"\s+aria-hidden="true">[\s\S]*?<circle\s+class="track"[\s\S]*?<circle\s+class="fill"[^>]*pathLength="100"\s+stroke-dasharray="\$\{donePct\} 100"\/>/,
    "renderOverview must render circular progress SVG (.goal-ring) driven by donePct"
  );

  // 9d. Hive Workspace: 4-segment channel filter, 3-layer stacked ACTIVE WORKER card & 3D tilted channel cards
  assert.match(
    html,
    /\.workspace-filters\s*\{[\s\S]*?grid-template-columns:\s*repeat\(4,\s*minmax\(0,\s*1fr\)\);/,
    "Hive Workspace must define 4-column segmented filter bar (.workspace-filters)"
  );
  assert.match(
    html,
    /\.workspace-filter\[aria-pressed="true"\]\s*\{[\s\S]*?background:\s*var\(--ac-float\);/,
    "Active workspace filter pill must elevate with var(--ac-float)"
  );
  assert.match(
    html,
    /const\s+WORKSPACE_FILTERS\s*=\s*\[[\s\S]*?id:\s*"all"[\s\S]*?id:\s*"plan"[\s\S]*?id:\s*"code"[\s\S]*?id:\s*"verify"[\s\S]*?\];/,
    "WORKSPACE_FILTERS must define the 4 channel filter segments (all, plan, code, verify)"
  );
  assert.match(
    html,
    /<h2\s+id="overviewWorkspaceTitle"\s+class="workspace-title">Hive Workspace<\/h2>[\s\S]*?<div\s+class="workspace-filters"\s+role="group"/,
    "renderWorkspaceHtml must render Hive Workspace heading with .workspace-filters group"
  );
  assert.match(
    html,
    /\.workspace-worker-stack::before,\s*\.workspace-worker-stack::after\s*\{[\s\S]*?z-index:\s*-1;[\s\S]*?background:\s*var\(--ac-card\);/,
    ".workspace-worker-stack must render tactile 3-layer stacked card depth via ::before and ::after"
  );
  assert.match(
    html,
    /\.workspace-worker-stack::after\s*\{\s*z-index:\s*-2;/,
    ".workspace-worker-stack::after must form the deepest third stack layer (z-index: -2)"
  );
  assert.match(
    html,
    /<div\s+class="workspace-worker-stack">[\s\S]*?<article\s+class="workspace-worker"[\s\S]*?ACTIVE WORKER[\s\S]*?class="cfg-btn-primary workspace-inspect"\s+data-magnetic/,
    "renderWorkspaceHtml must render 3-layer stacked ACTIVE WORKER card with magnetic Inspect button"
  );
  assert.match(
    html,
    /\.workspace-channel-stack::before\s*\{[\s\S]*?background:\s*var\(--ac-glass\);[\s\S]*?transform:\s*rotate\(1deg\);/,
    ".workspace-channel-stack::before must provide frosted tilted backing layer"
  );
  assert.match(
    html,
    /\.workspace-channel-stack:nth-child\(1\)\s*\{\s*--channel-tilt:\s*-2\.6deg;\s*\}[\s\S]*?\.workspace-channel-stack:nth-child\(2\)\s*\{\s*--channel-tilt:\s*1\.8deg;\s*\}[\s\S]*?\.workspace-channel-stack:nth-child\(3\)\s*\{\s*--channel-tilt:\s*-1deg;\s*\}/,
    "Channel cards must define staggered --channel-tilt angles (-2.6deg, 1.8deg, -1deg)"
  );
  assert.match(
    html,
    /\.workspace-channel\s*\{[\s\S]*?transform:\s*rotate\(var\(--channel-tilt,\s*0deg\)\);/,
    ".workspace-channel must rotate by var(--channel-tilt)"
  );
  assert.match(
    html,
    /\.workspace-channel:is\(:hover,\s*:focus-visible\)\s*\{\s*transform:\s*translateY\(-2px\)\s+rotate\(0deg\);\s*\}/,
    ".workspace-channel must straighten on hover/focus-visible"
  );
  assert.match(
    html,
    /<div\s+class="workspace-channel-stack">[\s\S]*?<button\s+type="button"\s+class="workspace-channel"\s+data-jump-channel="\$\{id\}"/,
    "renderWorkspaceHtml must render tilted .workspace-channel-stack cards"
  );

  // 9d-2. Style C v2 pixel-precision typography, dual-weight worker title & hover-expanding worker deck
  assert.doesNotMatch(
    html,
    /font-variation-settings:\s*[^;]*(?:wdth|ROND)/i,
    "Style C v2 must NOT apply squeezed wdth/ROND font-variation-settings"
  );
  assert.match(html, /\.goal-kpi\s*\{[\s\S]*?font-size:\s*42px;/, "Style C v2 .goal-kpi must use 42px proportional font size");
  assert.match(html, /\.workspace-title\s*\{[^}]*font-size:\s*18\.5px;/, "Style C v2 .workspace-title must use 18.5px proportional font size");
  assert.match(html, /\.workspace-worker\s+h3\s*\{[\s\S]*?font-size:\s*24px;/, "Style C v2 .workspace-worker h3 must use 24px proportional font size");
  assert.match(html, /\.workspace-channel\s+strong\s*\{[^}]*font-size:\s*19px;/, "Style C v2 .workspace-channel strong must use 19px proportional font size");
  assert.match(html, /\.q-metric-kpi\s*\{[\s\S]*?font-size:\s*36px;/, "Style C v2 .q-metric-kpi must use 36px proportional font size");

  assert.match(html, /\.worker-title-name\s*\{\s*font-weight:\s*700;\s*\}/, "Style C v2 .worker-title-name must render in bold (700)");
  assert.match(html, /\.worker-title-sep,\s*\.worker-title-model\s*\{\s*font-weight:\s*400;\s*\}/, "Style C v2 .worker-title-model must contrast in regular weight (400)");
  assert.match(
    html,
    /<h3><strong\s+class="worker-title-name">\$\{esc\(worker\.name\)\}<\/strong>[\s\S]*?<span\s+class="worker-title-model">\$\{esc\(worker\.model\)\}<\/span>/,
    "renderWorkspaceHtml must render dual-weight worker-title-name / worker-title-model heading"
  );

  assert.match(
    html,
    /\.workspace-worker-deck\s*\{[\s\S]*?--deck-spread:/,
    "Style C v2 must define .workspace-worker-deck container with --deck-spread"
  );
  assert.match(
    html,
    /\.worker-deck-card\[data-deck-idx="1"\][\s\S]*?\.worker-deck-card\[data-deck-idx="2"\][\s\S]*?\.worker-deck-card\[data-deck-idx="3"\]/,
    "Style C v2 must define stacked & fanned .worker-deck-card offsets for data-deck-idx 1..3"
  );
  assert.match(
    html,
    /\.workspace-worker-deck:has\(\.worker-deck-card:nth-child\(2\)\):not\(\.is-settling\):hover\s*\{[\s\S]*?--deck-expand:\s*1;[\s\S]*?padding-bottom:\s*var\(--deck-spread\);/,
    "Style C v2 .workspace-worker-deck must fan out multi-card stack on hover"
  );
  assert.match(
    html,
    /<div\s+class="workspace-worker-deck[\s\S]*?data-card-count="\$\{backCards\.length \+ 1\}"[\s\S]*?<article\s+class="worker-deck-card"\s+data-deck-idx="0"/,
    "renderWorkspaceHtml must render .workspace-worker-deck with front .worker-deck-card data-deck-idx='0'"
  );
  assert.match(
    html,
    /<article\s+class="worker-deck-card"\s+data-deck-idx="\$\{index \+ 1\}"[\s\S]*?class="worker-deck-pick"/,
    "renderWorkspaceHtml must render selectable back .worker-deck-card items with dynamic data-deck-idx"
  );

  // 9e. Worker-style quota cards with vertical glass tubes
  assert.doesNotMatch(html, /<div\b[^>]*\sclass="(?:[^"\r\n]*\s)?q-metric-card(?=\s|")/, "Quota panel must omit the retired .q-metric-card markup");
  assert.match(html, /\.q-tube-rack\s*\{[^}]*\balign-items:\s*flex-end;/, "Quota tube rack must align the tubes at the bottom");
  assert.match(html, /\.q-tube\s*\{[^}]*\bheight:\s*\d+px;/, "Quota panel must style vertical .q-tube containers");
  assert.match(html, /\.q-tube-liquid\s*\{[^}]*\bbackground:\s*linear-gradient\([^}]*var\(--tube-color,\s*var\(--eng-native\)\)/, "Tube liquid must use the engine color in its gradient");

  const quotaPanel = html.match(/\bfunction\s+renderQuotaPanelHtml\([\s\S]*?^      \}/m)?.[0];
  assert.ok(quotaPanel, "index.html must define renderQuotaPanelHtml");
  const quotaKickers = [...quotaPanel.matchAll(/<div class="q-worker-top">\s*<span class="q-worker-kicker">([^<]+)<\/span>/g)];
  assert.deepEqual(quotaKickers.map(([, label]) => label), ["NATIVE POOLS", "CODEX CLI", "DSH METERED"], "Quota cards must render the three worker-style header capsules");
  assert.match(
    quotaPanel,
    /const renderTubeHtml\s*=[\s\S]*?const validPct\s*=\s*clampPct\(pct\);\s*const liquidHeight\s*=\s*unknown\s*\?\s*\d+\s*:\s*validPct === null\s*\?\s*0\s*:\s*validPct;[\s\S]*?const liqClasses\s*=\s*\[\s*"q-tube-liquid",[\s\S]*?<div class="q-tube"[^>]*>\s*<div class="q-tube-chamber">\s*<div class="\$\{liqClasses\}" style="height:\$\{liquidHeight\}%;--tube-color:\$\{color\};"/,
    "renderTubeHtml must apply the quota percentage and engine color to the liquid inside each tube"
  );
  const quotaTubes = [...quotaPanel.matchAll(/\$\{renderTubeHtml\(\{\s*label:\s*"([^"]+)",\s*pct:\s*([\w.]+),.*?\bcolor:\s*"var\((--eng-[\w-]+)\)"/g)];
  assert.deepEqual(
    quotaTubes.map(([, label, pct, color]) => [label, pct, color]),
    [
      ["Gemini 5h", "gem5h", "--eng-native"],
      ["Gemini 周额度", "gem7d", "--eng-native"],
      ["Claude 池", "claPct", "--eng-native"],
      ["5h 窗口", "cdx5h", "--eng-codex"],
      ["7d 窗口", "cdx7d", "--eng-codex"],
      ["按量活性", "dshStatusInfo.pct", "--eng-dsh"]
    ],
    "renderQuotaPanelHtml must render each quota tube with its own percentage and engine color"
  );

  // 9f. Command-palette acid-lime dropdown shortcut hint bar & delegated magnetic primary buttons
  assert.match(
    html,
    /\.cfg-dd-opt:is\(:hover,\s*:focus-visible,\s*\.is-focused,\s*\[aria-selected="true"\]\)\s*\{[\s\S]*?background:\s*var\(--ac-lime\);[\s\S]*?color:\s*var\(--ac-lime-ink\);/,
    "Command-palette dropdown options (.cfg-dd-opt) must highlight active/hovered rows in --ac-lime / --ac-lime-ink"
  );
  assert.match(html, /\.cfg-dd-options\s*\{/, "Dropdown portal must style scrollable .cfg-dd-options wrapper");
  assert.match(html, /\.cfg-dd-kbd-bar\s*\{/, "Dropdown portal must style .cfg-dd-kbd-bar keyboard hint footer");
  assert.match(html, /\.cfg-dd-kbd-bar\s+kbd\s*\{/, "Dropdown keyboard hint footer must style <kbd> keycaps");
  assert.match(
    html,
    /<div class="cfg-dd-kbd-bar"[^>]*>[\s\S]*?<kbd>↑↓<\/kbd>[\s\S]*?<kbd>↵<\/kbd>[\s\S]*?<kbd>ESC<\/kbd>[\s\S]*?<\/div>/,
    "openConfigDropdown must render .cfg-dd-kbd-bar with ↑↓, ↵, and ESC shortcut hints"
  );

  assert.match(
    html,
    /\[data-magnetic\]\s*\{[\s\S]*?translate:\s*var\(--magnetic-x,\s*0px\)\s+var\(--magnetic-y,\s*0px\);/,
    "CSS must bind [data-magnetic] translation to --magnetic-x and --magnetic-y"
  );
  assert.match(
    html,
    /@media\s*\(prefers-reduced-motion:\s*reduce\),\s*\(pointer:\s*coarse\)\s*\{\s*\[data-magnetic\]\s*\{\s*translate:\s*none;\s*\}\s*\}/,
    "CSS must disable [data-magnetic] motion for reduced-motion and coarse pointers"
  );
  assert.match(
    html,
    /function\s+bindMagneticButtons\(\)\s*\{[\s\S]*?document\.addEventListener\("pointermove"[\s\S]*?closest\?\.\("\[data-magnetic\]:enabled"\)[\s\S]*?--magnetic-x[\s\S]*?--magnetic-y[\s\S]*?document\.addEventListener\("pointerout"[\s\S]*?document\.addEventListener\("pointercancel"/,
    "index.html must implement delegated bindMagneticButtons() on document pointermove/pointerout/pointercancel"
  );
  assert.match(html, /\bbindMagneticButtons\(\);/, "index.html must invoke bindMagneticButtons() during initialization");
  const magneticButtonMatches = html.match(/<button\b[^>]*\bdata-magnetic\b/g) || [];
  assert.ok(
    magneticButtonMatches.length >= 4,
    `Primary CTA buttons must carry data-magnetic attribute (expected >= 4, found ${magneticButtonMatches.length})`
  );

  // 9g. CSP zero-external-resource check (<head> and <style> must not load external http(s) styles/scripts/fonts)
  const headMatch = html.match(/<head\b[^>]*>([\s\S]*?)<\/head>/i);
  assert.ok(headMatch, "index.html must contain a <head> block");
  const headContent = headMatch[1];
  assert.doesNotMatch(
    headContent,
    /https?:\/\//i,
    "CSP violation: <head> must NOT reference any external http(s):// stylesheets, scripts, or fonts"
  );
  assert.doesNotMatch(
    headContent,
    /<link\b[^>]*href=["'](?:https?:)?\/\//i,
    "CSP violation: <head> must NOT contain external or protocol-relative <link> resources"
  );
  assert.doesNotMatch(
    headContent,
    /<script\b[^>]*src=["'](?:https?:)?\/\//i,
    "CSP violation: <head> must NOT contain external or protocol-relative <script> tags"
  );

  const styleBlocks = [...html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)].map((m) => m[1]);
  assert.ok(styleBlocks.length >= 1, "index.html must contain inline <style> block");
  const allStyles = styleBlocks.join("\n");
  assert.doesNotMatch(
    allStyles,
    /https?:\/\//i,
    "CSP violation: <style> must NOT reference any external http(s):// resources"
  );
  assert.doesNotMatch(
    allStyles,
    /@import\b/i,
    "CSP violation: <style> must NOT use @import rules"
  );
  assert.doesNotMatch(
    allStyles,
    /url\(\s*['"]?(?:https?:)?\/\//i,
    "CSP violation: <style> must NOT load external or protocol-relative url() assets/fonts"
  );

  // 9h. Frosted backdrop, expandable Overview cards, Hive Workspace wheel cycling & viewport-fixed dock
  assert.match(
    html,
    /\.app-glass-sheet\s*\{[\s\S]*?position:\s*fixed;[\s\S]*?backdrop-filter:\s*blur\(/,
    "Wave 2 must render full-viewport frosted glass backdrop (.app-glass-sheet)"
  );
  assert.match(
    html,
    /<div class="header-right-grp">\s*<span\b[^>]*\bid="pluginVersionTag"[^>]*>v\d+\.\d+\.\d+[^<]*<\/span>\s*<button\b[^>]*\bid="headerMenuToggle"/,
    "Header must display the version beside the menu toggle"
  );
  assert.match(
    allStyles,
    /#headerMenu\s+#checkUpdateBtn,\s*#headerMenu\s+#autoUpdateToggleBtn\s*\{[^}]*\bmin-height:\s*40px;/,
    "Both update buttons in the header menu must be at least 40px tall"
  );
  assert.match(html, /class="q-deck-stage"/, "Quota panel must render Z-stacked .q-deck-stage deck");
  assert.match(html, /\.q-deck-card\[data-deck-pos="0"\][\s\S]*?\.q-deck-card\[data-deck-pos="1"\][\s\S]*?\.q-deck-card\[data-deck-pos="2"\]/, "Stacked quota deck must style 3 Z-depth card positions (0..2)");
  assert.match(html, /data-toggle-quota-expand/, "Quota deck header must expose top-right Expand/Collapse button");
  assert.match(html, /\.quota-card\.is-expanded\s+\.q-deck-stage\s*\{[\s\S]*?grid-template-columns:\s*repeat\(3,\s*minmax\(0,\s*1fr\)\);/, "Expanded quota deck must spread all 3 engine cards horizontally across 3 columns");
  assert.match(html, /ui\.quotaDeckIndex/, "Quota deck active card index must persist in ui state across polls");
  assert.match(html, /ui\.quotaDeckExpanded/, "Quota deck expanded state must persist in ui state across polls");
  assert.match(html, /addEventListener\(\s*"wheel"[\s\S]*?q-deck-stage/, "Quota deck must support mouse-wheel cycling between engine cards");
  assert.match(
    allStyles,
    /\.q-deck-stage\[data-quota-deck="stacked"\]\s+\.q-deck-card\s*>\s*\.q-tile\s+\.slot-strip\s*\{[^}]*\bmax-height:\s*0;[^}]*\bopacity:\s*0;/,
    "Stacked quota cards must collapse the concurrency slots at rest"
  );
  assert.match(
    allStyles,
    /\.q-deck-stage\[data-quota-deck="stacked"\]:is\(:hover,\s*:focus-within,\s*\.is-slot-peek\)\s+\.q-deck-card\[data-deck-pos="0"\]\s*>\s*\.q-tile\s+\.slot-strip\s*\{[^}]*\bmax-height:\s*[1-9]\d*px;[^}]*\bopacity:\s*1;/,
    "Stacked quota cards must reveal the front card's concurrency slots on hover or focus"
  );
  assert.match(
    html,
    /#tab-overview\.active\s*\{[^}]*grid-template-areas:\s*"goal quota"\s*"workspace workspace";[^}]*align-items:\s*stretch;/,
    "Desktop Overview must align Goal and quota above a full-width Hive Workspace"
  );
  assert.match(html, /#tab-overview\.active\s*>\s*\.ov-workspace\s*\{[^}]*grid-area:\s*workspace;/, "Hive Workspace must occupy the bottom Overview grid area");
  assert.match(html, /\.workspace-grid\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*[\d.]+fr\)\s+minmax\(0,\s*[\d.]+fr\);/, "Wide Hive Workspace must lay out the worker deck and channels side by side");
  assert.match(
    allStyles,
    /#tab-overview\.active:has\(\s*>\s*\.ov-goal-wrap\.is-expanded\s*\)\s*\{[^}]*grid-template-areas:\s*"quota workspace"\s*"goal goal";/,
    "Expanding Goal must place it below quota and Workspace"
  );
  assert.match(
    allStyles,
    /#tab-overview\.active:has\(\s*>\s*\.quota-card\.is-expanded\s*\)\s*\{[^}]*grid-template-areas:\s*"goal workspace"\s*"quota quota";/,
    "Expanding quota must place it below Goal and Workspace"
  );
  assert.match(html, /\boverviewWidePanel:\s*"workspace",/, "Overview must default to a wide Workspace");
  assert.match(
    html,
    /const isWorkspaceWide\s*=\s*ui\.overviewWidePanel === "workspace";\s*const expandWsBtnHtml\s*=\s*!isWorkspaceWide\s*\?\s*`<button\b[^>]*\bdata-toggle-workspace-expand\b/,
    "Narrow Workspace must expose a control to move it back to the wide row"
  );
  assert.match(
    html,
    /closest\("\[data-toggle-workspace-expand\]"\)\)\s*\{\s*ui\.overviewWidePanel\s*=\s*"workspace";\s*ui\.workflowExpanded\s*=\s*false;\s*ui\.quotaDeckExpanded\s*=\s*false;/,
    "Expanding Workspace must collapse both Goal and quota"
  );
  assert.match(
    html,
    /closest\("\[data-toggle-quota-expand\]"\)[^{]*\{\s*ui\.quotaDeckExpanded\s*=\s*!ui\.quotaDeckExpanded;\s*ui\.overviewWidePanel\s*=\s*ui\.quotaDeckExpanded\s*\?\s*"quota"\s*:\s*"workspace";\s*ui\.workflowExpanded\s*=\s*false;/,
    "The quota toggle must collapse Goal and switch the wide row between quota and Workspace"
  );

  assert.match(html, /const embeddedWorkflowHtml\s*=\s*`<section class="ov-wf-card ov-wf-embedded"/, "Overview must render the embedded Workflow section");
  assert.match(
    html,
    /const goalHtml\s*=\s*`<div class="ov-goal-wrap\$\{isWfExpanded\s*\?\s*" is-expanded"\s*:\s*""\}"[\s\S]*?<section class="card goal-card">[\s\S]*?\$\{embeddedWorkflowHtml\}\s*<\/section>/,
    "Goal card must contain Workflow and apply its expansion state to the Goal wrapper"
  );
  assert.match(html, /<button\b[^>]*class="q-deck-expand-btn"\s+data-toggle-workflow-expand\s+aria-expanded="\$\{String\(isWfExpanded\)\}"/, "Workflow toggle must share the quota expand button style and expose its expanded state");
  assert.match(html, /<div class="goal-head-actions">[\s\S]*?\$\{expandWorkflowBtnHtml\}\s*<\/div>/, "Goal header actions must contain the Workflow toggle");
  assert.match(html, /const isWfExpanded\s*=\s*Boolean\(ui\.workflowExpanded\);/, "Workflow rendering must use the stored expansion state");
  assert.match(
    html,
    /closest\("\[data-toggle-workflow-expand\]"\)\)\s*\{\s*ui\.workflowExpanded\s*=\s*!ui\.workflowExpanded;\s*ui\.overviewWidePanel\s*=\s*ui\.workflowExpanded\s*\?\s*"goal"\s*:\s*"workspace";\s*ui\.quotaDeckExpanded\s*=\s*false;/,
    "The Workflow toggle must collapse quota and switch the wide row between Goal and Workspace"
  );
  assert.match(
    allStyles,
    /\.ov-goal-wrap\.is-expanded\s+\.ov-wf-card\.ov-wf-embedded\s+\.wf-stack\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\);/,
    "Expanded Workflow must give each task group the full card width"
  );
  assert.match(html, /#tab-overview\.active\s*>\s*\.ov-goal-wrap\.is-expanded\s*,[^{}]*\{[^}]*grid-column:\s*1\s*\/\s*-1;/, "Expanded Goal and Workflow must span both Overview columns");
  assert.match(html, /\.goal-ring\s+\.fill\[data-empty="1"\]\s*\{[^}]*opacity:\s*0;/, "Goal ring must hide the stroke to avoid a green dot at 0% completion");
  assert.match(
    html,
    /<circle class="fill"\s+data-empty="\$\{donePct === 0\s*\?\s*"1"\s*:\s*"0"\}"[^\r\n]*stroke-dasharray="\$\{donePct\} 100"/,
    "Goal ring must bind its empty state and stroke length to the completion percentage"
  );
  assert.doesNotMatch(
    allStyles,
    /\.goal-ring\s+circle\s*\{[^}]*\bvector-effect:\s*non-scaling-stroke\b/,
    "Goal ring stroke must scale with its SVG so the ring closes at 100%"
  );

  assert.match(allStyles, /\.nest-detail-title\s*>\s*span\s*\{[^}]*\bdisplay:\s*block;/, "Nest detail subtitle must use a direct-child rule");
  assert.doesNotMatch(allStyles, /\.nest-detail-title\s+span\s*\{/, "Nest detail badges inside the title must stay inline");

  const overviewWheel = html.match(/el\.tabOverview\.addEventListener\(\s*"wheel",([\s\S]*?)\{\s*passive:\s*false\s*\}\s*\);/)?.[1];
  assert.ok(overviewWheel, "Overview must attach a non-passive wheel listener");
  assert.match(
    overviewWheel,
    /const workerDeck\s*=\s*ev\.target\.closest\?\.\("\.workspace-worker-deck"\);\s*if\s*\(workerDeck && ui\.state\)\s*\{[\s\S]*?if\s*\(roster\.length <= 1\)\s*return;\s*ev\.preventDefault\(\);[\s\S]*?if\s*\(now < ui\.workerWheelLockUntil\)\s*return;\s*ui\.workerWheelLockUntil\s*=\s*now \+ 180;/,
    "Worker deck wheel handler must intercept scrolling for multiple workers and throttle switching to 180 ms"
  );
  assert.match(
    overviewWheel,
    /const step\s*=\s*delta > 0\s*\?\s*1\s*:\s*-1;\s*const nextIdx\s*=\s*\(curIdx \+ step \+ roster\.length\)\s*%\s*roster\.length;[\s\S]*?ui\.overviewWorker\s*=\s*roster\[nextIdx\]\.name;\s*renderOverview\(ui\.state,\s*true,\s*\{\s*settleDeck:\s*true\s*\}\);/,
    "Worker deck wheel handler must cycle through the roster and render the selected worker"
  );
  assert.doesNotMatch(
    html,
    /\.overview-dock-slot\s+\.tabs\s*\{[\s\S]*?position:\s*absolute/,
    "Floating bottom dock (.tabs) must remain viewport-fixed and NEVER be downgraded to position: absolute"
  );
});

test("10. Update reload modes, Git config preservation, external paths & Token usage", async (t) => {
  // 10a. Reload classification and precedence, including Windows path separators
  for (const [files, mode] of [
    [["sidecars/colony-board/index.html", "plugin.json"], "hot_ui"],
    [["sidecars/colony-board/server.mjs"], "hot_sidecar"],
    [["server/updater.mjs"], "hot_sidecar"],
    [["server/mcp-server.mjs"], "reload_window"],
    [["mcp_config.json", "server/updater.mjs"], "reload_window"],
    [["sidecars\\colony-board\\sidecar.json"], "reload_window"]
  ]) {
    assert.equal(classifyReloadMode(files), mode, files.join(", "));
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ant-colony-update-token-"));
  const configPath = path.join(tmpDir, "local-config.json");
  const dbPath = path.join(tmpDir, "token-usage.db");
  const envOverrides = {
    ANT_COLONY_LOCAL_CONFIG_PATH: configPath,
    ANT_COLONY_DB_PATH: dbPath,
    ANT_COLONY_SKIP_LIVE_QUOTA: "1",
    CODEX_INSTALL_DIR: undefined,
    DSH_INSTALL_DIR: undefined,
    CODEX_HOME: undefined,
    GIT_CONFIG_GLOBAL: path.join(tmpDir, "empty-gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ALLOW_PROTOCOL: "file",
    GIT_DIR: undefined,
    GIT_WORK_TREE: undefined
  };
  const previousEnv = Object.keys(envOverrides).map((key) => [key, process.env[key]]);
  t.after(() => {
    closeRuntimeStore();
    resetQuotaMemoryCache();
    for (const [key, value] of previousEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    cleanupTempDir(tmpDir);
  });
  for (const [key, value] of Object.entries(envOverrides)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  // 10b. External config allowlist and process environment precedence
  const fileCli = createMockCliInstallDirs(path.join(tmpDir, "file-config"));
  const envCli = createMockCliInstallDirs(path.join(tmpDir, "env-config"));
  const fileHome = path.join(tmpDir, "file-codex-home");
  const envHome = path.join(tmpDir, "env-codex-home");
  const pathConfig = {
    DSH_INSTALL_DIR: fileCli.dshDir,
    CODEX_INSTALL_DIR: fileCli.codexDir,
    CODEX_HOME: fileHome
  };
  fs.writeFileSync(configPath, JSON.stringify({ ...pathConfig, SECRET_KEY: "ignored-fixture-value" }));
  assert.equal(resolveLocalConfigPath(), configPath);
  assert.deepEqual(readLocalPluginConfig(), pathConfig);
  assert.equal(resolveDshBin(), fileCli.dshJsPath);
  assert.equal(resolveCodexBin(), fileCli.codexJsPath);
  process.env.DSH_INSTALL_DIR = envCli.dshDir;
  process.env.CODEX_INSTALL_DIR = envCli.codexDir;
  assert.equal(resolveDshBin(), envCli.dshJsPath);
  assert.equal(resolveCodexBin(), envCli.codexJsPath);

  // 10c. Real SQLite sidecar payload: recent task usage, fallback, colony and all-colony totals
  process.env.CODEX_HOME = envHome;
  const store = new ColonyStore(dbPath);
  try {
    store.createColony({ id: "tokens", title: "Token usage", conversationId: "conv-tokens" });
    store.createColony({ id: "other", title: "Other colony", conversationId: "conv-other" });
    for (const [colonyId, engine, model, turns] of [
      ["tokens", "native", "gemini-4-neon-high", [11]],
      ["tokens", "codex", "gpt-6.2-sol", [75, 25]],
      ["tokens", "dsh", "deepseek-flash", [60]],
      ["other", "dsh", "deepseek-flash", [40]]
    ]) {
      store.upsertAnt({ colonyId, name: engine, role: "worker", engine, model });
      for (const addTokens of turns) store.updateAntState(colonyId, engine, { incrementTurn: true, addTokens });
    }
    for (const totalTokens of [75, 25, 0]) {
      store.postMessage({ colonyId: "tokens", sender: "codex", content: "Fixture turn", totalTokens });
    }
    store.setQuotaCache("codex", { available: true });
    store.setQuotaCache("antigravity", { available: true });
  } finally {
    store.close();
  }
  resetQuotaMemoryCache();
  const payload = getStatePayload({ conversationId: "conv-tokens" }, { mode: "sidecar" });
  assert.equal(payload.colony?.id, "tokens");
  assert.deepEqual(payload.engineTokenStats, {
    native: { colonyTokens: 11, colonyCalls: 1, totalTokens: 11 },
    codex: { colonyTokens: 100, colonyCalls: 2, totalTokens: 100 },
    dsh: { colonyTokens: 60, colonyCalls: 1, totalTokens: 100 }
  });
  assert.deepEqual(
    Object.fromEntries(payload.ants.filter((ant) => ant.name !== "coordinator").map((ant) =>
      [ant.name, [ant.currentTaskTokens, ant.colonyTokens]]
    )),
    { native: [11, 11], codex: [25, 100], dsh: [60, 60] }
  );
  closeRuntimeStore();

  // 10d. Dashboard gradients, Token KPIs, local fonts and update reload handling
  const html = fs.readFileSync(SIDECAR_HTML_PATH, "utf8");
  const head = html.match(/<head\b[^>]*>([\s\S]*?)<\/head>/i)?.[1];
  const styles = [...html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)].map((match) => match[1]).join("\n");
  assert.ok(head, "Dashboard must have a <head> block");
  assert.ok(styles, "Dashboard must have inline styles");
  assert.match(styles, /\.m-row\s*\{[^}]*background:\s*linear-gradient\(\s*135deg,\s*color-mix\(in srgb,\s*var\(--m-eng-color\)/);
  assert.match(html, /class="m-row eng-\$\{engKey\}[^"\r\n]*"[\s\S]*?class="m-tok-kpi\$\{[^}]+\}"[\s\S]*?<strong>\$\{esc\(tokMainVal\)\}<\/strong>/);
  assert.match(html, /a\.currentTaskTokens[\s\S]*?a\.colonyTokens[\s\S]*?a\.total_tokens[\s\S]*?const taskTokens\s*=\s*hasExplicitCur\s*\?\s*rawCurTok[\s\S]*?\?\s*rawColTok[\s\S]*?\?\s*rawAntTok/);
  assert.match(html, /isNativeHostPool\s*\?\s*"宿主计入"/);
  assert.match(styles, /\.msg-row\s*\{[^}]*background:\s*linear-gradient\(\s*135deg,\s*color-mix\(in srgb,\s*var\(--msg-eng-color\)/);
  assert.match(html, /\bart\.className\s*=\s*\x60msg-row\s+\$\{chCls\}\s+eng-\$\{engKey\}/);
  for (const engine of ["queen", "native", "codex", "dsh"]) {
    assert.match(styles, new RegExp("\\.msg-row\\.eng-" + engine + "\\s*\\{\\s*--msg-eng-color:\\s*var\\(--eng-" + engine + "\\);"));
  }
  assert.match(html, /const aggregateEngineStats\s*=\s*\(key\)\s*=>\s*\{\s*const serverStat\s*=\s*state\.engineTokenStats\?\.\[key\];[\s\S]*?matchedAnts\.reduce/);
  assert.match(html, /class="q-token-stat"[^>]*>[\s\S]*?class="q-token-stat-val"><b>\$\{esc\(mainTxt\)\}<\/b>\$\{callsTxt\}/);
  const quotaEngines = ["native", "codex", "dsh"];
  assert.deepEqual([...html.matchAll(/const (\w+)TokStat\s*=\s*aggregateEngineStats\("\1"\)/g)].map((match) => match[1]), quotaEngines);
  assert.deepEqual([...html.matchAll(/\$\{renderTokenStatHtml\((\w+)TokStat,/g)].map((match) => match[1]), quotaEngines);
  assert.match(styles, /--ac-font-display:\s*[^;]*"HarmonyOS Sans SC"[^;]*"Noto Sans CJK SC"[^;]*;/);
  assert.match(styles, /--ac-font-ui:\s*[^;]*"HarmonyOS Sans SC"[^;]*"Noto Sans CJK SC"[^;]*;/);
  assert.match(styles, /font-family:\s*var\(--ac-font-display\);/);
  assert.match(styles, /font-family:\s*var\(--ac-font-ui\);/);
  assert.doesNotMatch(styles, /["'](?:wdth|ROND)["']/i);
  assert.doesNotMatch(head, /https?:\/\/|<(?:link|script)\b[^>]*\b(?:href|src)=["']\/\//i);
  assert.doesNotMatch(styles, /https?:\/\/|@import\b|url\(\s*["']?\/\//i);

  const hotReload = html.match(/\bfunction scheduleHotReloadForUpdate\(res\)\s*\{[\s\S]*?^ {6}\}/m)?.[0];
  assert.ok(hotReload, "Dashboard must define scheduleHotReloadForUpdate");
  const timers = [];
  let reloads = 0;
  let sidecarReady = false;
  const scheduleReload = vm.runInNewContext(hotReload + "\nscheduleHotReloadForUpdate", {
    ui: { bootUiMtime: 1 },
    setTimeout: (callback, delay) => timers.push({ callback, delay }),
    setInterval: (callback) => timers.push({ callback }),
    clearInterval: () => {},
    apiGet: async (url) => {
      assert.equal(url, "/api/state?since=0");
      if (!sidecarReady) throw new Error("Sidecar restarting");
      return { uiMtime: 1 };
    },
    window: { location: { reload: () => { reloads += 1; } } }
  });
  scheduleReload({ status: "updated", reloadMode: "reload_window" });
  assert.equal(timers.length, 0);
  assert.equal(reloads, 0);
  scheduleReload({ status: "updated", reloadMode: "hot_ui" });
  assert.equal(timers.length, 1);
  const uiReload = timers.shift();
  assert.equal(uiReload.delay, 600);
  assert.equal(reloads, 0);
  uiReload.callback();
  assert.equal(reloads, 1);
  scheduleReload({ status: "updated", reloadMode: "hot_sidecar" });
  assert.equal(timers.length, 1);
  const sidecarProbe = timers.shift().callback;
  await sidecarProbe();
  assert.equal(reloads, 1);
  sidecarReady = true;
  await sidecarProbe();
  assert.equal(reloads, 2);
  assert.match(html, /st\.reloadMode === "reload_window"\)\s*\{\s*el\.updateBannerText\.textContent\s*=[^\r\n]*请重载一次 Antigravity 窗口/);
  assert.match(html, /Array\.isArray\(st\.preservedLocalConfigs\)[\s\S]*?（已自动保留本机路径配置）/);
  assert.match(html, /\bscheduleHotReloadForUpdate\(res\);/);
  assert.ok(fs.existsSync(path.join(PLUGIN_ROOT, ".gitattributes")), "Plugin must contain .gitattributes");

  // 10e. Real Git update against a local bare origin, with no network or user Git config
  const git = (cwd, ...args) => {
    const res = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true, timeout: 10_000 });
    assert.ifError(res.error);
    assert.equal(res.status, 0, "git " + args.join(" ") + ": " + res.stderr);
    return res.stdout.trimEnd();
  };
  const configureAuthor = (repo) => {
    git(repo, "config", "user.name", "Ant Colony smoke test");
    git(repo, "config", "user.email", "smoke@example.invalid");
  };
  const origin = path.join(tmpDir, "origin.git");
  const publisher = path.join(tmpDir, "publisher");
  const install = path.join(tmpDir, "install");
  const mcpConfig = "mcp_config.json";
  const sidecarConfig = "sidecars/colony-board/sidecar.json";
  const uiFile = "sidecars/colony-board/index.html";
  const routingFile = "server/routing.mjs";
  const writeJson = (root, file, value) => fs.writeFileSync(path.join(root, file), JSON.stringify(value, null, 2) + "\n");
  git(tmpDir, "init", "--bare", "--initial-branch=main", origin);
  git(tmpDir, "init", "--initial-branch=main", publisher);
  configureAuthor(publisher);
  git(publisher, "remote", "add", "origin", origin);
  fs.mkdirSync(path.dirname(path.join(publisher, sidecarConfig)), { recursive: true });
  fs.mkdirSync(path.dirname(path.join(publisher, routingFile)), { recursive: true });
  writeJson(publisher, mcpConfig, { mcpServers: { ant_colony: { command: "node" } } });
  writeJson(publisher, sidecarConfig, { command: "node" });
  fs.writeFileSync(path.join(publisher, uiFile), "<p>Before</p>\n");
  fs.writeFileSync(path.join(publisher, routingFile), "export const route = 1;\n");
  const publish = (version) => {
    writeJson(publisher, "plugin.json", { version });
    git(publisher, "add", "--all");
    git(publisher, "commit", "-m", "Fixture release " + version);
    git(publisher, "push", "origin", "main");
  };
  publish("1.0.0");
  git(tmpDir, "clone", origin, install);
  configureAuthor(install);
  const applyUpdate = () => applyPluginUpdate({
    pluginRoot: install,
    fetchImpl: () => assert.fail("A local Git update must not fetch an archive")
  });

  const strayPath = path.join(install, "stray.tmp");
  fs.writeFileSync(strayPath, "Local untracked content\n");
  assert.equal(git(install, "status", "--short"), "?? stray.tmp");
  fs.writeFileSync(path.join(publisher, uiFile), "<p>After</p>\n");
  publish("1.0.1");
  const uiUpdate = await applyUpdate();
  assert.equal(uiUpdate.status, "updated", uiUpdate.error);
  assert.equal(uiUpdate.version, "1.0.1");
  assert.equal(uiUpdate.reloadMode, "hot_ui");
  assert.deepEqual(uiUpdate.changedFiles.sort(), ["plugin.json", uiFile]);
  assert.deepEqual(uiUpdate.preservedLocalConfigs, []);
  assert.equal(uiUpdate.retriedDirect, false);
  assert.equal(fs.readFileSync(strayPath, "utf8"), "Local untracked content\n");

  const localMcp = { mcpServers: { ant_colony: { command: "node", env: { DSH_INSTALL_DIR: envCli.dshDir } } } };
  const localSidecar = { command: path.join(tmpDir, "local-node", "node.exe") };
  writeJson(install, mcpConfig, localMcp);
  writeJson(install, sidecarConfig, localSidecar);
  git(install, "add", "--", mcpConfig);
  fs.writeFileSync(path.join(publisher, routingFile), "export const route = 2;\n");
  publish("1.0.2");
  const serverUpdate = await applyUpdate();
  assert.equal(serverUpdate.status, "updated", serverUpdate.error);
  assert.equal(serverUpdate.version, "1.0.2");
  assert.equal(serverUpdate.reloadMode, "hot_sidecar");
  assert.deepEqual(serverUpdate.changedFiles.sort(), ["plugin.json", routingFile]);
  assert.deepEqual(serverUpdate.preservedLocalConfigs.sort(), [mcpConfig, sidecarConfig]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(install, mcpConfig), "utf8")), localMcp);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(install, sidecarConfig), "utf8")), localSidecar);
  assert.equal(git(install, "diff", "--cached", "--name-only"), mcpConfig);
  assert.equal(git(install, "stash", "list"), "");

  const dirtyPath = path.join(install, routingFile);
  fs.writeFileSync(dirtyPath, "export const route = 99;\n");
  publish("1.0.3");
  const blockedUpdate = await applyUpdate();
  assert.equal(blockedUpdate.ok, false);
  assert.equal(blockedUpdate.reason, "dirtyWorktree");
  assert.match(blockedUpdate.error, /server\/routing\.mjs/);
  assert.equal(readLocalVersion(install), "1.0.2");
  assert.equal(fs.readFileSync(dirtyPath, "utf8"), "export const route = 99;\n");

  // 10f. CODEX_HOME precedence in the CLI subprocess environment
  const readSpawnedHome = async () => {
    const res = await spawnCliWithStdin(process.execPath, ["-e", "process.stdout.write(process.env.CODEX_HOME || '')"], {
      cwd: tmpDir,
      stdinText: "",
      timeoutMs: 5_000
    });
    assert.equal(res.code, 0, res.stderr);
    return res.stdout;
  };
  delete process.env.CODEX_HOME;
  assert.equal(await readSpawnedHome(), fileHome);
  process.env.CODEX_HOME = envHome;
  assert.equal(await readSpawnedHome(), envHome);
});

test("11. Floating HUD v1.3.7 (hud-launcher, Sidecar HTTP bridge, /hud & /api/hud/* APIs, hud.html CSP & diffHudEvents, index.html launcher, hud-host.ps1 PS5.1 AST & -SelfTest)", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ant-colony-hud-test11-"));
  const dbPath = path.join(tmpDir, "hud-t11.db");
  const emptyCodexHome = path.join(tmpDir, "codex-home");
  fs.mkdirSync(emptyCodexHome, { recursive: true });

  const prevDbPath = process.env.ANT_COLONY_DB_PATH;
  const prevSkipLive = process.env.ANT_COLONY_SKIP_LIVE_QUOTA;
  const prevCodexHome = process.env.CODEX_HOME;

  t.after(async () => {
    closeActiveHudProcess();
    closeAllHudStreamClients();
    resetSidecarHostFocus();
    await closeHudHttpBridge();
    closeRuntimeStore();
    resetQuotaMemoryCache();
    if (prevDbPath === undefined) delete process.env.ANT_COLONY_DB_PATH;
    else process.env.ANT_COLONY_DB_PATH = prevDbPath;
    if (prevSkipLive === undefined) delete process.env.ANT_COLONY_SKIP_LIVE_QUOTA;
    else process.env.ANT_COLONY_SKIP_LIVE_QUOTA = prevSkipLive;
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
    cleanupTempDir(tmpDir);
  });

  // 11a. Syntax, security redlines & hud-launcher.mjs / hud-host-mac.js / hud-worker.js unit contracts
  for (const jsFile of [HUD_LAUNCHER_PATH, HUD_MAC_HOST_PATH, HUD_WORKER_PATH]) {
    const chk = spawnSync(process.execPath, ["--check", jsFile], { encoding: "utf8", windowsHide: true });
    assert.equal(chk.status, 0, `node --check failed for ${path.basename(jsFile)}: ${chk.stderr}`);
    assert.equal(chk.stderr, "", `Unexpected stderr checking ${path.basename(jsFile)}`);
    const src = fs.readFileSync(jsFile, "utf8").replace(/^\s*\/\/.*$/gm, "");
    assert.doesNotMatch(src, /auth\.json|\.credentials\.yaml/i, `${path.basename(jsFile)} must not reference credentials`);
  }

  const launcherSrc = fs.readFileSync(HUD_LAUNCHER_PATH, "utf8");
  assert.match(launcherSrc, /windowsHide:\s*true/, "hud-launcher.mjs must spawn PowerShell with windowsHide: true");

  assert.equal(normalizeHudTheme("DARK"), "dark");
  assert.equal(normalizeHudTheme("light"), "light");
  assert.equal(normalizeHudTheme("invalid"), "auto");
  const hudSkins = ["frosted", "lumina", "aegis", "mochi", "tactile", "cyber", "tokusatsu", "meadow", "avengers"];
  assert.equal(normalizeHudSkin("TACTILE"), "tactile");
  assert.equal(normalizeHudSkin("cyber"), "cyber");
  assert.equal(normalizeHudSkin("frosted"), "frosted");
  assert.equal(normalizeHudSkin("unknown"), "frosted");
  assert.equal(sanitizeHudColonyId("col_123:abc-1.0"), "col_123:abc-1.0");
  assert.equal(sanitizeHudColonyId("bad; rm -rf /"), "");
  assert.equal(normalizeLoopbackApiBase("http://127.0.0.1:39421/"), "http://127.0.0.1:39421");
  assert.equal(normalizeLoopbackApiBase("http://localhost:8080"), "http://localhost:8080");
  assert.equal(normalizeLoopbackApiBase("http://[::1]:9000"), "http://[::1]:9000");
  assert.equal(normalizeLoopbackApiBase("https://127.0.0.1:39421"), "");
  assert.equal(normalizeLoopbackApiBase("http://evil.example:80"), "");
  assert.equal(buildHudUrl("http://127.0.0.1:39421", { colonyId: "col-1", theme: "dark" }), "http://127.0.0.1:39421/hud?colonyId=col-1&theme=dark");
  assert.equal(buildHudUrl("http://127.0.0.1:39421", { colonyId: "col-1", theme: "dark", skin: "frosted" }), "http://127.0.0.1:39421/hud?colonyId=col-1&theme=dark");
  assert.equal(buildHudUrl("http://127.0.0.1:39421", { colonyId: "col-1", theme: "dark", skin: "cyber" }), "http://127.0.0.1:39421/hud?colonyId=col-1&theme=dark&skin=cyber");
  assert.equal(buildHudUrl("http://127.0.0.1:39421", { theme: "auto" }), "http://127.0.0.1:39421/hud");

  const winArgs = buildWindowsHudSpawnArgs({
    scriptPath: "C:\\mock\\hud-host.ps1",
    apiBase: "http://127.0.0.1:39421",
    colonyId: "col-1",
    theme: "dark"
  });
  assert.ok(winArgs.includes("-WindowStyle") && winArgs.includes("Hidden"));
  assert.ok(winArgs.includes("-STA"), "Windows WPF HUD must run in STA apartment");
  assert.ok(winArgs.includes("-ExecutionPolicy") && winArgs.includes("Bypass"));
  assert.ok(winArgs.includes("-ApiBase") && winArgs.includes("http://127.0.0.1:39421"));
  assert.ok(winArgs.includes("-ColonyId") && winArgs.includes("col-1"));
  assert.ok(winArgs.includes("-Theme") && winArgs.includes("dark"));
  assert.ok(!winArgs.includes("-Skin"), "Default frosted skin must omit -Skin flag");

  const winCyberArgs = buildWindowsHudSpawnArgs({
    scriptPath: "C:\\mock\\hud-host.ps1",
    apiBase: "http://127.0.0.1:39421",
    colonyId: "col-1",
    theme: "dark",
    skin: "cyber"
  });
  assert.ok(winCyberArgs.includes("-Skin") && winCyberArgs.includes("cyber"), "Non-default skin must pass -Skin flag");

  for (const skin of [...hudSkins.slice(3), "unknown"]) {
    const expectedSkin = skin === "unknown" ? "frosted" : skin;
    const apiBase = "http://127.0.0.1:39421";
    assert.equal(normalizeHudSkin(skin), expectedSkin, skin);
    const url = new URL(buildHudUrl(apiBase, { skin }));
    const args = buildWindowsHudSpawnArgs({ scriptPath: "C:\\mock\\hud-host.ps1", apiBase, skin });
    const skinFlag = args.indexOf("-Skin");
    if (expectedSkin === "frosted") {
      assert.equal(url.searchParams.has("skin"), false, "Unknown skin must use the default HUD URL");
      assert.equal(skinFlag, -1, "Unknown skin must use the default WPF palette");
    } else {
      assert.equal(url.searchParams.get("skin"), expectedSkin, skin);
      assert.notEqual(skinFlag, -1, skin);
      assert.equal(args[skinFlag + 1], expectedSkin, skin);
    }
  }

  // Absolute PowerShell resolution + fallback
  const psAbs = resolveWindowsPowerShellExecutable({
    fsImpl: { existsSync: () => true },
    env: { SystemRoot: "C:\\Windows" }
  });
  assert.match(psAbs, /WindowsPowerShell[\\/]v1\.0[\\/]powershell\.exe$/i);
  assert.equal(
    resolveWindowsPowerShellExecutable({ fsImpl: { existsSync: () => false }, env: { SystemRoot: "C:\\Windows" } }),
    "powershell.exe"
  );

  // NODE_TEST_CONTEXT suppresses real OS spawns unless custom spawnImpl is injected
  assert.equal(isHudSpawnSuppressedInTests(), true);
  const testSuppressedLaunch = launchFloatingHud({
    apiBase: "http://127.0.0.1:39421",
    colonyId: "col-test",
    theme: "dark",
    platform: "darwin"
  });
  assert.equal(testSuppressedLaunch.ok, true);
  assert.equal(testSuppressedLaunch.mode, "browser_fallback");
  assert.equal(testSuppressedLaunch.reason, "test_context_suppressed");
  assert.equal(testSuppressedLaunch.hudUrl, "http://127.0.0.1:39421/hud?colonyId=col-test&theme=dark");

  // Injectable Windows native spawn (absolute PowerShell, -STA, detached:false, ANT_COLONY_HUD_PARENT_PID, active tracking)
  const spawnCalls = [];
  let unrefCalled = false;
  let killedWinPid = false;
  const mockWinLaunch = launchFloatingHud({
    apiBase: "http://127.0.0.1:39421",
    colonyId: "col-win",
    theme: "light",
    skin: "tactile",
    platform: "win32",
    scriptPath: HUD_HOST_PS1_PATH,
    fsImpl: { existsSync: () => true },
    spawnImpl: (cmd, args, opts) => {
      spawnCalls.push({ cmd, args, opts });
      return { pid: 4242, exitCode: null, killed: false, on() {}, unref() { unrefCalled = true; }, kill() { killedWinPid = true; } };
    }
  });
  assert.equal(mockWinLaunch.ok, true);
  assert.equal(mockWinLaunch.mode, "windows_native");
  assert.equal(mockWinLaunch.pid, 4242);
  assert.equal(spawnCalls.length, 1);
  assert.match(spawnCalls[0].cmd, /WindowsPowerShell[\\/]v1\.0[\\/]powershell\.exe$/i);
  assert.equal(spawnCalls[0].opts.windowsHide, true);
  assert.equal(spawnCalls[0].opts.detached, false, "Windows powershell.exe must not use detached:true (DETACHED_PROCESS causes instant exit 0)");
  assert.equal(spawnCalls[0].opts.shell, false);
  assert.equal(spawnCalls[0].opts.env?.ANT_COLONY_HUD_PARENT_PID, String(process.pid));
  assert.ok(spawnCalls[0].args.includes("-Skin") && spawnCalls[0].args.includes("tactile"));
  assert.equal(unrefCalled, true);
  assert.equal(getActiveHudProcess()?.pid, 4242);
  closeActiveHudProcess();
  assert.equal(killedWinPid, true);
  assert.equal(getActiveHudProcess(), null);

  // Injectable macOS native JXA launch (`macos_native`) + Linux `unsupported_platform` fallback
  const macCalls = [];
  const mockMacNative = launchFloatingHud({
    apiBase: "http://127.0.0.1:39421",
    colonyId: "col-mac",
    theme: "dark",
    skin: "cyber",
    platform: "darwin",
    macScriptPath: HUD_MAC_HOST_PATH,
    fsImpl: { existsSync: () => true },
    spawnImpl: (cmd, args, opts) => {
      macCalls.push({ cmd, args, opts });
      return { pid: 5151, exitCode: null, killed: false, on() {}, unref() {}, kill() {} };
    }
  });
  assert.equal(mockMacNative.ok, true);
  assert.equal(mockMacNative.mode, "macos_native");
  assert.equal(mockMacNative.pid, 5151);
  assert.equal(macCalls.length, 1);
  assert.equal(macCalls[0].cmd, "osascript");
  assert.deepEqual(macCalls[0].args, ["-l", "JavaScript", HUD_MAC_HOST_PATH]);
  assert.equal(macCalls[0].opts.env?.ANT_COLONY_HUD_URL, "http://127.0.0.1:39421/hud?colonyId=col-mac&theme=dark&skin=cyber");
  closeActiveHudProcess();

  const mockLinuxFallback = launchFloatingHud({
    apiBase: "http://127.0.0.1:39421",
    colonyId: "col-lin",
    theme: "dark",
    platform: "linux",
    spawnImpl: () => assert.fail("Linux should return browser_fallback without spawning")
  });
  assert.equal(mockLinuxFallback.ok, true);
  assert.equal(mockLinuxFallback.mode, "browser_fallback");
  assert.equal(mockLinuxFallback.reason, "unsupported_platform");

  const badBaseLaunch = launchFloatingHud({ apiBase: "https://evil.example" });
  assert.equal(badBaseLaunch.ok, false);

  // 11b. Seed DB + verify SidecarApp lazy HTTP bridge + live /hud, /api/hud/ping, /api/hud/state, /api/hud/launch
  const store = new ColonyStore(dbPath);
  try {
    store.createColony({ id: "hud-active", conversationId: "conv-hud-a", title: "Active HUD Colony", goal: "Working colony", cwd: tmpDir });
    store.confirmColonyRoleConfig("hud-active", null, { confirmed: true });
    store.upsertAnt({ colonyId: "hud-active", name: "worker-1", role: "coder-sol", engine: "codex", model: "gpt-6.2-sol", state: "working" });
    store.updateAntState("hud-active", "worker-1", { addTokens: 1500 });
    store.upsertTask({ colonyId: "hud-active", taskId: "ht-1", title: "Active task", assignee: "worker-1", status: "working" });
    for (let i = 1; i <= 25; i++) {
      store.postMessage({ colonyId: "hud-active", channel: "code", sender: "worker-1", content: `HUD message #${i}` });
    }

    store.createColony({ id: "hud-idle-newer", conversationId: "conv-hud-b", title: "Newer Idle Colony", goal: "Finished", cwd: tmpDir, status: "done" });
    store.upsertAnt({ colonyId: "hud-idle-newer", name: "done-1", role: "coder-neon", engine: "native", model: "gemini-4-neon-high", state: "done" });
    store.upsertTask({ colonyId: "hud-idle-newer", taskId: "ht-2", title: "Done task", assignee: "done-1", status: "done" });
    store.db.prepare("UPDATE colonies SET updated_at = ? WHERE id = ?").run(Date.now() + 60_000, "hud-idle-newer");
  } finally {
    store.close();
  }

  process.env.ANT_COLONY_DB_PATH = dbPath;
  process.env.ANT_COLONY_SKIP_LIVE_QUOTA = "1";
  process.env.CODEX_HOME = emptyCodexHome;
  resetQuotaMemoryCache();

  // Direct handler + lazy HTTP bridge lifecycle
  const directPing = getHudPingPayload({ mode: "sidecar" });
  assert.equal(directPing.ok, true);
  assert.equal(directPing.mode, "sidecar");
  const directAuto = getHudStatePayload({ followMode: "auto" }, { mode: "sidecar" });
  assert.equal(directAuto.ok, true);
  assert.equal(directAuto.followedColonyId, "hud-active", "auto mode must prioritize working colony over newer idle colony");
  assert.equal(directAuto.messages.length, 20, "HUD state messages must cap at latest 20");
  assert.equal(directAuto.engineTokenStats.codex.tokens, 1500);

  const bridge = await ensureHudHttpBridge({
    createServer: () => createStandaloneServer({ closeStoreOnClose: false }),
    preferredPort: 0
  });
  assert.ok(getActiveHudHttpBridge() === bridge);
  assert.match(bridge.apiBase, /^http:\/\/127\.0\.0\.1:\d+$/);

  const bridgePing = await (await fetch(`${bridge.apiBase}/api/hud/ping`)).json();
  assert.equal(bridgePing.ok, true);
  const bridgeLaunch = await handleHudLaunch({ colonyId: "hud-active", theme: "dark", preferBrowser: true }, { mode: "sidecar" });
  assert.equal(bridgeLaunch.ok, true);
  assert.equal(bridgeLaunch.mode, "browser_fallback");
  assert.equal(bridgeLaunch.apiBase, bridge.apiBase);

  await closeHudHttpBridge();
  assert.equal(getActiveHudHttpBridge(), null, "closeHudHttpBridge must cleanly stop and clear bridge");
  closeRuntimeStore();

  // Live standalone Sidecar HTTP server check for /hud, /api/hud/ping, /api/hud/state, /api/hud/launch & 0-byte stderr
  const hudSidecarProc = spawn(process.execPath, [SIDECAR_SERVER_PATH], {
    cwd: path.dirname(SIDECAR_SERVER_PATH),
    env: {
      ...process.env,
      ANT_COLONY_DB_PATH: dbPath,
      CODEX_HOME: emptyCodexHome,
      ANT_COLONY_SKIP_LIVE_QUOTA: "1",
      SIDECAR_FORCE_HTTP: "1",
      ANT_COLONY_PORT: "0"
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true
  });
  let hudSidecarStderr = "";
  hudSidecarProc.stderr.setEncoding("utf8");
  hudSidecarProc.stderr.on("data", (d) => { hudSidecarStderr += d; });

  const hudBaseUrl = await new Promise((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(() => reject(new Error(`HUD Sidecar start timeout: ${buf} | ${hudSidecarStderr}`)), 8000);
    hudSidecarProc.stdout.setEncoding("utf8");
    hudSidecarProc.stdout.on("data", (chunk) => {
      buf += chunk;
      const m = buf.match(/http:\/\/127\.0\.0\.1:(\d+)/);
      if (m) { clearTimeout(timer); resolve(m[0]); }
    });
  });

  try {
    const hudHtmlRes = await fetch(`${hudBaseUrl}/hud`);
    assert.equal(hudHtmlRes.status, 200);
    assert.ok(hudHtmlRes.headers.get("content-security-policy"), "GET /hud must include strict CSP header");
    assert.equal(hudHtmlRes.headers.get("x-content-type-options"), "nosniff");
    assert.match(await hudHtmlRes.text(), /id="hudPill"/);

    assert.equal((await fetch(`${hudBaseUrl}/api/hud/state`)).status, 405);
    assert.equal((await fetch(`${hudBaseUrl}/api/hud/state`, { method: "POST", headers: { "Content-Type": "text/plain" }, body: "{}" })).status, 415);
    assert.equal((await fetch(`${hudBaseUrl}/api/hud/state`, { method: "POST", headers: { "Content-Type": "application/json", Origin: "https://evil.example" }, body: "{}" })).status, 403);

    // No-Origin native WPF request succeeds
    const noOriginState = await fetch(`${hudBaseUrl}/api/hud/state`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ followMode: "auto" })
    });
    assert.equal(noOriginState.status, 200);
    const noOriginJson = await noOriginState.json();
    assert.equal(noOriginJson.followedColonyId, "hud-active");

    // Locked mode + missing colonyId graceful fallback to auto
    const lockedJson = await (await fetch(`${hudBaseUrl}/api/hud/state`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ followMode: "locked", colonyId: "hud-idle-newer" })
    })).json();
    assert.equal(lockedJson.followMode, "locked");
    assert.equal(lockedJson.followedColonyId, "hud-idle-newer");

    const fallbackJson = await (await fetch(`${hudBaseUrl}/api/hud/state`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ followMode: "locked", colonyId: "deleted-colony" })
    })).json();
    assert.equal(fallbackJson.followMode, "auto");
    assert.equal(fallbackJson.followedColonyId, "hud-active");

    const httpLaunch = await (await fetch(`${hudBaseUrl}/api/hud/launch`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: hudBaseUrl },
      body: JSON.stringify({ colonyId: "hud-active", theme: "light", skin: "cyber", preferBrowser: true })
    })).json();
    assert.equal(httpLaunch.ok, true);
    assert.equal(httpLaunch.mode, "browser_fallback");
    assert.equal(httpLaunch.hudUrl, `${hudBaseUrl}/hud?colonyId=hud-active&theme=light&skin=cyber`);

    // GET /hud-worker.js anti-throttle ticker asset
    const workerRes = await fetch(`${hudBaseUrl}/hud-worker.js`);
    assert.equal(workerRes.status, 200);
    assert.match(workerRes.headers.get("content-type") || "", /application\/javascript/i);
    assert.equal(workerRes.headers.get("x-content-type-options"), "nosniff");
    assert.match(await workerRes.text(), /postMessage/);

    // Local theme assets must be served as WebP and stay within the asset root.
    for (const file of ["tokusatsu-scene.webp", "meadow-near.webp", "avengers-scene.webp"]) {
      const assetRes = await fetch(hudBaseUrl + "/assets/themes/" + file);
      assert.equal(assetRes.status, 200, file);
      assert.equal(assetRes.headers.get("content-type"), "image/webp", file);
      assert.equal(assetRes.headers.get("x-content-type-options"), "nosniff", file);
      assert.equal(Buffer.from(await assetRes.arrayBuffer()).toString("ascii", 8, 12), "WEBP", file);
    }
    const { hostname, port } = new URL(hudBaseUrl);
    for (const assetPath of ["/assets/../server.mjs", "/assets/%2e%2e/server.mjs"]) {
      // An options path preserves the original request target, including dot segments.
      const status = await new Promise((resolve, reject) => {
        const req = http.get({ hostname, port, path: assetPath, signal: AbortSignal.timeout(5000) }, (res) => {
          res.resume();
          resolve(res.statusCode);
        });
        req.on("error", reject);
      });
      assert.ok(status === 403 || status === 404, assetPath + " returned " + status);
    }

    // GET /api/hud/stream SSE live push (405 on POST, 403 on evil Origin, 200 event: state on valid GET)
    assert.equal((await fetch(`${hudBaseUrl}/api/hud/stream`, { method: "POST" })).status, 405);
    assert.equal((await fetch(`${hudBaseUrl}/api/hud/stream`, { headers: { Origin: "https://evil.example" } })).status, 403);
    const sseAbort = new AbortController();
    const sseRes = await fetch(`${hudBaseUrl}/api/hud/stream?followMode=auto`, { signal: sseAbort.signal });
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.headers.get("content-type") || "", /text\/event-stream/i);
    const sseReader = sseRes.body.getReader();
    const sseDecoder = new TextDecoder();
    let sseChunk = "";
    try {
      while (!sseChunk.includes("event: state") || !sseChunk.includes("\n\n")) {
        const { value, done } = await sseReader.read();
        if (done) break;
        sseChunk += sseDecoder.decode(value, { stream: true });
      }
    } finally {
      sseAbort.abort();
      try { await sseReader.cancel(); } catch {}
    }
    assert.match(sseChunk, /event:\s*state/);
    assert.match(sseChunk, /"followedColonyId":"hud-active"/);

    assert.equal(Buffer.byteLength(hudSidecarStderr, "utf8"), 0, `HUD Sidecar emitted stderr: ${hudSidecarStderr}`);
  } finally {
    hudSidecarProc.kill("SIGTERM");
    await new Promise((r) => {
      if (hudSidecarProc.exitCode !== null) return r();
      const t = setTimeout(r, 3000);
      hudSidecarProc.once("exit", () => { clearTimeout(t); r(); });
    });
  }

  // Multi-window-safe 3-tier Auto-Follow (working > hostFocusEvent > newest idle; passive poll ignored)
  const focusStore = new ColonyStore(dbPath);
  try {
    focusStore.updateAntState("hud-active", "worker-1", { state: "done" });
    focusStore.upsertTask({ colonyId: "hud-active", taskId: "ht-1", title: "Active task", assignee: "worker-1", status: "done" });
  } finally {
    focusStore.close();
  }
  resetSidecarHostFocus();
  // Explicit hostFocusEvent on conv-hud-a focuses hud-active (older) over hud-idle-newer
  getStatePayload({ conversationId: "conv-hud-a", hostFocusEvent: true }, { mode: "sidecar" });
  assert.equal(getLastSidecarHostFocus()?.conversationId, "conv-hud-a");
  // Passive poll on conv-hud-b without hostFocusEvent MUST NOT hijack focus
  getStatePayload({ conversationId: "conv-hud-b" }, { mode: "sidecar" });
  assert.equal(getLastSidecarHostFocus()?.conversationId, "conv-hud-a", "Passive poll must not overwrite hostFocusEvent");
  const focusedAuto = getHudStatePayload({ followMode: "auto" }, { mode: "sidecar" });
  assert.equal(focusedAuto.followedColonyId, "hud-active", "Tier-2 focused conversation must beat newer unfocused idle colony");
  resetSidecarHostFocus();
  const newestFallback = getHudStatePayload({ followMode: "auto" }, { mode: "sidecar" });
  assert.equal(newestFallback.followedColonyId, "hud-idle-newer", "Tier-3 fallback must pick most recently updated idle colony");
  closeRuntimeStore();

  // 11c. hud.html CSP, inline JS syntax, diffHudEvents unit tests & index.html #hudLaunchBtn contract
  const hudHtml = fs.readFileSync(HUD_HTML_PATH, "utf8");
  const hudScriptMatch = hudHtml.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(hudScriptMatch && hudScriptMatch[1].length > 1000, "hud.html must contain inline <script>");
  new vm.Script(hudScriptMatch[1], { filename: "sidecars/colony-board/hud.html" });

  assert.doesNotMatch(hudHtml, /https?:\/\//i, "CSP violation: hud.html must NOT reference external http(s):// resources");
  assert.doesNotMatch(hudHtml, /@import\b/i, "CSP violation: hud.html must NOT use @import");
  assert.doesNotMatch(hudHtml, /auth\.json|\.credentials\.yaml/i, "Security violation: hud.html must NOT reference credentials");

  // Extract pure diffHudEvents & helpers from hud.html and unit-test them directly
  const hudPureStart = hudHtml.indexOf("function esc(str)");
  const hudPureEnd = hudHtml.indexOf("function pushDanmakuEvents(events)");
  assert.ok(hudPureStart > 0 && hudPureEnd > hudPureStart, "hud.html must expose pure diffHudEvents & shouldShowDanmaku block");
  const hudPrefs = { danmakuMode: "all" };
  const hudEngine = vm.runInNewContext(
    hudHtml.slice(hudPureStart, hudPureEnd) + "\n({ diffHudEvents, shouldShowDanmaku })",
    { prefs: hudPrefs }
  );

  // Zero stale spam on initial load
  const snap0 = {
    followedColonyId: "col-dm",
    configConfirmed: true,
    progress: { total: 2, completed: 0, working: 1, queued: 1, error: 0, pct: 0 },
    ants: [
      { name: "ant-a", engine: "codex", model: "gpt-6.2-sol", state: "working", last_duration_ms: 0 },
      { name: "ant-b", engine: "native", model: "gemini-4-neon-high", state: "queued", last_duration_ms: 0 }
    ],
    tasks: [
      { task_id: "t1", title: "实现功能 A", assignee: "ant-a", status: "working" },
      { task_id: "t2", title: "核验功能 B", assignee: "ant-b", status: "queued" }
    ]
  };
  assert.equal(hudEngine.diffHudEvents(null, snap0).length, 0, "First load must emit zero danmaku");

  // Transitions: t1 done + t2 working (dispatch) + ant-err error
  const snap1 = {
    followedColonyId: "col-dm",
    configConfirmed: true,
    progress: { total: 2, completed: 1, working: 1, queued: 0, error: 1, pct: 50 },
    ants: [
      { name: "ant-a", engine: "codex", model: "gpt-6.2-sol", state: "done", last_duration_ms: 42000 },
      { name: "ant-b", engine: "native", model: "gemini-4-neon-high", state: "working", last_duration_ms: 0 },
      { name: "ant-err", engine: "codex", model: "gpt-6.2-sol", state: "error", last_error: "单测失败" }
    ],
    tasks: [
      { task_id: "t1", title: "实现功能 A", assignee: "ant-a", status: "done" },
      { task_id: "t2", title: "核验功能 B", assignee: "ant-b", status: "working" }
    ]
  };
  const evs1 = hudEngine.diffHudEvents(snap0, snap1);
  assert.ok(evs1.some((e) => e.kind === "done" && e.text.includes("@ant-a") && e.text.includes("42s")));
  assert.ok(evs1.some((e) => e.kind === "dispatch" && e.text.includes("@ant-b")));
  assert.ok(evs1.some((e) => e.kind === "error" && e.clickable === true && e.antName === "ant-err"));

  // Danmaku filter modes: all / alerts / off
  hudPrefs.danmakuMode = "all";
  assert.equal(evs1.filter((e) => hudEngine.shouldShowDanmaku(e)).length, evs1.length);
  hudPrefs.danmakuMode = "alerts";
  assert.deepEqual(Array.from(evs1).filter((e) => hudEngine.shouldShowDanmaku(e)).map((e) => e.kind), ["error"]);
  hudPrefs.danmakuMode = "off";
  assert.equal(evs1.filter((e) => hudEngine.shouldShowDanmaku(e)).length, 0);

  // 100% milestone event
  const snapDone = {
    followedColonyId: "col-dm",
    configConfirmed: true,
    progress: { total: 2, completed: 2, working: 0, queued: 0, error: 0, pct: 100 },
    engineTokenStats: { totalTokens: 12500 },
    ants: [
      { name: "ant-a", engine: "codex", model: "gpt-6.2-sol", state: "done" },
      { name: "ant-b", engine: "native", model: "gemini-4-neon-high", state: "done" }
    ],
    tasks: [
      { task_id: "t1", title: "实现功能 A", assignee: "ant-a", status: "done" },
      { task_id: "t2", title: "核验功能 B", assignee: "ant-b", status: "done" }
    ]
  };
  const evsDone = hudEngine.diffHudEvents(snap1, snapDone);
  assert.ok(evsDone.some((e) => e.kind === "milestone" && e.text.includes("2/2 任务全部完成")));

  // Main board and HUD 6-skin system, gallery, parallax and live HUD contracts
  assert.match(hudHtml, /id="skinBtn"/, "hud.html must include #skinBtn palette toggle");
  assert.match(hudHtml, /EventSource\(/, "hud.html must connect to SSE live stream");
  assert.match(hudHtml, /\/api\/hud\/stream/, "hud.html must subscribe to /api/hud/stream");
  assert.match(hudHtml, /hud-worker\.js/, "hud.html must wire hud-worker.js anti-throttle ticker");

  const indexHtml = fs.readFileSync(SIDECAR_HTML_PATH, "utf8");
  for (const [file, page] of [["hud.html", hudHtml], ["index.html", indexHtml]]) {
    const skinList = page.match(/\bconst\s+VALID_SKINS\s*=\s*(?:new Set\(\s*)?(\[[^\]]*\])/);
    assert.ok(skinList, file + " must define selectable skins");
    assert.deepEqual(JSON.parse(skinList[1]), hudSkins, file + " skin order");
    for (const skin of hudSkins.slice(1)) {
      assert.ok(page.includes(':root[data-skin="' + skin + '"]'), file + " must style " + skin);
    }
    assert.doesNotMatch(page, /https?:\/\/|@import\b/i, file + " must keep resources local");
    assert.doesNotMatch(page, /(?:\b(?:src|href|srcset|poster)\s*=\s*|url\(\s*)["']?\s*\/\//i, file + " must omit protocol-relative resources");
    assert.doesNotMatch(page, /\b(?:wdth|ROND)\b/i, file + " must omit unsupported font axes");
  }
  assert.match(indexHtml, /id="skinSwitcher"/, "index.html header must render #skinSwitcher");
  assert.match(indexHtml, /id="skinGalleryTrigger"[^>]*aria-controls="skinGalleryPopover"/, "Gallery trigger must reference its popover");
  assert.match(indexHtml, /id="skinGalleryPopover"[^>]*role="dialog"/, "Gallery must render a dialog");
  assert.deepEqual([...indexHtml.matchAll(/\bdata-skin-set="([^"]+)"/g)].map((match) => match[1]), hudSkins, "Gallery must offer all six skins in order");
  assert.match(indexHtml, /id="parallaxStage"[^>]*>[\s\S]*?class="plx-layer plx-scene"[\s\S]*?class="plx-layer plx-mid"[\s\S]*?class="plx-layer plx-near"/, "Parallax stage must render scene, midground and foreground layers");
  assert.match(indexHtml, /reducedMq:\s*window\.matchMedia\s*\?\s*window\.matchMedia\("\(prefers-reduced-motion:\s*reduce\)"\)/, "Parallax must check the system reduced-motion preference");
  assert.match(indexHtml, /class="app-glass-sheet"/, "Gallery skins must retain the glass backdrop");
  assert.match(indexHtml, /\.app-glass-sheet\s*\{[^}]*backdrop-filter:\s*var\(--ac-canvas-blur\)/, "Glass backdrop must use the canvas blur token");
  assert.match(indexHtml, /--ac-canvas-blur:\s*blur\(/, "Canvas blur token must define a blur filter");
  assert.match(indexHtml, /ant-colony-skin/, "index.html must persist selected skin in localStorage");
  assert.match(indexHtml, /hostFocusEvent/, "index.html must emit hostFocusEvent for multi-window-safe HUD auto-follow");
  assert.match(indexHtml, /id="hudLaunchBtn"/, "index.html header must render #hudLaunchBtn");
  assert.match(indexHtml, /id="hudToast"/, "index.html must include #hudToast feedback pill");
  assert.match(indexHtml, /\/api\/hud\/launch/, "index.html #hudLaunchBtn must call /api/hud/launch");
  assert.match(indexHtml, /documentPictureInPicture/, "index.html must support Document Picture-in-Picture browser fallback");

  // 11d. Windows native WPF host (hud-host.ps1): UTF-8 BOM, security redline, WS_EX_NOACTIVATE, 6 skins, PS 5.1 AST parse & -SelfTest
  const psBytes = fs.readFileSync(HUD_HOST_PS1_PATH);
  assert.ok(psBytes.length >= 3 && psBytes[0] === 0xef && psBytes[1] === 0xbb && psBytes[2] === 0xbf, "hud-host.ps1 must have UTF-8 BOM for PowerShell 5.1 compatibility");
  const psText = psBytes.toString("utf8");
  assert.doesNotMatch(psText, /auth\.json|\.credentials\.yaml/i, "hud-host.ps1 must never reference credentials");
  assert.match(psText, /WS_EX_NOACTIVATE/, "hud-host.ps1 must set WS_EX_NOACTIVATE to avoid stealing focus");
  assert.match(psText, /MA_NOACTIVATE/, "hud-host.ps1 must handle WM_MOUSEACTIVATE with MA_NOACTIVATE");
  assert.match(psText, /\[string\]\$Skin\s*=\s*"frosted"/, "hud-host.ps1 must expose -Skin parameter defaulting to frosted");
  assert.match(psText, /BtnSkin/, "hud-host.ps1 must render BtnSkin skin-cycling button");
  assert.match(psText, /ANT_COLONY_HUD_PARENT_PID/, "hud-host.ps1 must support ParentPid orphan auto-exit");
  assert.match(psText, /Write-HudCrashLog/, "hud-host.ps1 must include bounded crash log diagnostics");

  if (process.platform === "win32") {
    const parseRes = spawnSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        `$t=$null;$e=$null;[void][System.Management.Automation.Language.Parser]::ParseFile(${JSON.stringify(HUD_HOST_PS1_PATH)},[ref]$t,[ref]$e);if($e.Count -gt 0){$e|Out-String|Write-Error;exit 1};Write-Output "PARSE_OK"`
      ],
      { encoding: "utf8", windowsHide: true, timeout: 15_000 }
    );
    assert.equal(parseRes.status, 0, `hud-host.ps1 PS 5.1 parse failed: ${parseRes.stderr}`);
    assert.match(parseRes.stdout, /PARSE_OK/);

    const selfTestRes = spawnSync(
      "powershell.exe",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-STA", "-File", HUD_HOST_PS1_PATH, "-Skin", "cyber", "-Theme", "dark", "-SelfTest"],
      { encoding: "utf8", windowsHide: true, timeout: 25_000 }
    );
    assert.equal(selfTestRes.status, 0, `hud-host.ps1 -SelfTest failed: ${selfTestRes.stderr}`);
    assert.match(selfTestRes.stdout, /SELFTEST_OK/);
    assert.match(selfTestRes.stdout, /\bpalettes=18\b/);
    assert.match(selfTestRes.stdout, /noactivate=ok/);
  }
});

test("12. Wave 3 Failover Progress Recovery (100% on replacement), Persistent English Incident Log & Smooth Top-Center HUD", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ant-colony-wave3-t12-"));
  const dbPath = path.join(tmpDir, "wave3-unit.db");
  const mcpDbPath = path.join(tmpDir, "wave3-mcp.db");
  const emptyCodexHome = path.join(tmpDir, "codex-home");
  fs.mkdirSync(emptyCodexHome, { recursive: true });
  const { codexDir, dshDir } = createMockCliInstallDirs(tmpDir);

  const prevDbPath = process.env.ANT_COLONY_DB_PATH;
  const prevSkipLive = process.env.ANT_COLONY_SKIP_LIVE_QUOTA;
  const prevCodexHome = process.env.CODEX_HOME;

  t.after(() => {
    closeRuntimeStore();
    resetQuotaMemoryCache();
    if (prevDbPath === undefined) delete process.env.ANT_COLONY_DB_PATH;
    else process.env.ANT_COLONY_DB_PATH = prevDbPath;
    if (prevSkipLive === undefined) delete process.env.ANT_COLONY_SKIP_LIVE_QUOTA;
    else process.env.ANT_COLONY_SKIP_LIVE_QUOTA = prevSkipLive;
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
    cleanupTempDir(tmpDir);
  });

  // 12a. Store incidents table, recovered task progress exclusion & conditional zombie incident
  const store = new ColonyStore(dbPath);
  try {
    const cleanCol = store.createColony({ id: "w3-clean", conversationId: "conv-w3-clean", title: "Clean Colony", cwd: tmpDir });
    store.upsertTask({ colonyId: cleanCol.id, taskId: "ct-1", title: "Clean task", assignee: "dev-1", status: "done" });
    assert.deepEqual(store.listIncidents(cleanCol.id, 50), [], "Clean colony with zero issues must have empty incidents []");
    const cleanProg = store.getProgress(cleanCol.id);
    assert.equal(cleanProg.pct, 100);
    assert.equal(cleanProg.recovered, 0);
    assert.equal(cleanProg.error, 0);

    // No stale CLI ants => recoverOrphanedCliAnts creates 0 incidents
    const noZombies = store.recoverOrphanedCliAnts();
    assert.equal(noZombies.recoveredAnts, 0);
    assert.deepEqual(store.listIncidents(cleanCol.id, 50), []);

    // Simulate 300s timeout on failCol -> open English incident -> replacement completes -> 100% / error: 0 / recovered: 1 / resolved incident
    const failCol = store.createColony({ id: "w3-fail", conversationId: "conv-w3-fail", title: "Failover Colony", cwd: tmpDir });
    store.upsertAnt({ colonyId: failCol.id, name: "coder-sol", role: "coder-sol", engine: "codex", model: "gpt-6.2-sol", state: "error", lastError: "CLI timed out after 300s" });
    store.upsertAnt({ colonyId: failCol.id, name: "coder-neon", role: "coder-neon", engine: "native", model: "gemini-4-neon-high", state: "working" });
    store.upsertTask({ colonyId: failCol.id, taskId: "ft-1", title: "HUD drag animation", assignee: "coder-sol", status: "error" });
    store.upsertTask({ colonyId: failCol.id, taskId: "ft-2", title: "Skin tokens", assignee: "coder-neon", status: "done" });
    store.recordIncident({
      colonyId: failCol.id,
      severity: "error",
      kind: "timeout",
      failedAnt: "coder-sol",
      taskId: "ft-1",
      message: '[timeout] @coder-sol timed out after 300s on "HUD drag animation"; awaiting replacement.'
    });

    const beforeProg = store.getProgress(failCol.id);
    assert.equal(beforeProg.error, 1);
    assert.equal(beforeProg.pct, 50);
    assert.equal(store.listIncidents(failCol.id)[0].resolved, 0);

    // Replace ft-1 with ft-1-fix assigned to coder-neon and mark done
    store.upsertTask({
      colonyId: failCol.id,
      taskId: "ft-1-fix",
      title: "HUD drag animation",
      assignee: "coder-neon",
      status: "done",
      replacesTaskId: "ft-1"
    });

    assert.equal(store.getTask(failCol.id, "ft-1").status, "recovered", "Superseded error task must become 'recovered'");
    assert.notEqual(store.getAnt(failCol.id, "coder-sol").state, "error", "Replaced ant's stale error state must be cleared");
    const afterProg = store.getProgress(failCol.id);
    assert.equal(afterProg.total, 2, "Recovered task must be excluded from active total");
    assert.equal(afterProg.completed, 2);
    assert.equal(afterProg.error, 0, "Recovered task must not count as active error");
    assert.equal(afterProg.recovered, 1);
    assert.equal(afterProg.pct, 100, "Completed replacement must yield 100% progress");

    const resolvedIncs = store.listIncidents(failCol.id, 50);
    assert.equal(resolvedIncs.length, 1);
    assert.equal(resolvedIncs[0].resolved, 1);
    assert.equal(resolvedIncs[0].replacement_ant, "coder-neon");
    assert.match(resolvedIncs[0].message, /replaced by @coder-neon and completed/i);

    // Zombie CLI recovery records an English [zombie_recovery] incident only when a stale CLI ant exists
    const zCol = store.createColony({ id: "w3-zombie", conversationId: "conv-w3-z", title: "Zombie Incident", cwd: tmpDir });
    store.upsertAnt({ colonyId: zCol.id, name: "stale-codex", role: "coder-sol", engine: "codex", model: "gpt-6.2-sol", state: "working" });
    store.upsertTask({ colonyId: zCol.id, taskId: "zt-1", title: "Stale job", assignee: "stale-codex", status: "working" });
    const zRes = store.recoverOrphanedCliAnts();
    assert.equal(zRes.recoveredAnts, 1);
    const zIncs = store.listIncidents(zCol.id, 50);
    assert.ok(zIncs.some((i) => i.kind === "zombie_recovery" && /\[zombie_recovery\]/i.test(i.message)));
  } finally {
    store.close();
  }

  // 12b. Live MCP E2E failover (replacesTaskId, colony_plan tasks reassignment, colony_kill resolveErrors) + Sidecar & HUD API parity
  const client = new McpTestClient(mcpDbPath, {
    CODEX_HOME: emptyCodexHome,
    CODEX_INSTALL_DIR: codexDir,
    DSH_INSTALL_DIR: dshDir
  });
  try {
    await client.request("initialize", { protocolVersion: "2024-11-05" });

    // Clean colony via MCP -> incidents: []
    const cleanInit = await client.callTool("colony_init", {
      conversationId: "conv-mcp-clean",
      title: "MCP Clean Colony",
      cwd: tmpDir
    });
    assert.equal(cleanInit.isError, false);
    const cleanStatus = await client.callTool("colony_status", { conversationId: "conv-mcp-clean" });
    assert.deepEqual(cleanStatus.data.incidents, []);
    assert.equal(cleanStatus.data.progress.recovered, 0);

    // Failover colony via MCP
    const failInit = await client.callTool("colony_init", {
      conversationId: "conv-mcp-failover",
      title: "MCP Failover E2E",
      cwd: tmpDir
    });
    assert.equal(failInit.isError, false);
    await client.callTool("colony_configure", {
      conversationId: "conv-mcp-failover",
      mode: "economy",
      applyPreset: true,
      confirm: true
    });

    // Spawn worker-bad and fail it with 300s timeout via colony_post(markAntState='error')
    const spBad = await client.callTool("colony_spawn", {
      conversationId: "conv-mcp-failover",
      name: "worker-bad",
      role: "coder-neon",
      engine: "native",
      model: "gemini-4-neon-high",
      sandbox: "workspace-write",
      taskTitle: "Implement smooth HUD hover",
      brief: "Implement hover animation"
    });
    assert.equal(spBad.isError, false);
    const failedTaskId = spBad.data.task.task_id;

    const errPost = await client.callTool("colony_post", {
      conversationId: "conv-mcp-failover",
      sender: "worker-bad",
      channel: "code",
      kind: "post",
      markAntState: "error",
      taskId: failedTaskId,
      content: "Timed out after 300s waiting for worker response"
    });
    assert.equal(errPost.isError, false);

    const statusDuringErr = await client.callTool("colony_status", { conversationId: "conv-mcp-failover" });
    assert.equal(statusDuringErr.data.progress.error, 1);
    assert.ok(statusDuringErr.data.incidents.length >= 1);
    assert.equal(statusDuringErr.data.incidents[0].resolved, 0);
    assert.match(statusDuringErr.data.incidents[0].message, /\[timeout\]/i);

    // Spawn replacement with replacesTaskId + replacesAnt and complete it via colony_post(markAntState='done')
    const spRep = await client.callTool("colony_spawn", {
      conversationId: "conv-mcp-failover",
      name: "worker-good",
      role: "coder-neon",
      engine: "native",
      model: "gemini-4-neon-high",
      sandbox: "workspace-write",
      taskTitle: "Implement smooth HUD hover",
      replacesTaskId: failedTaskId,
      replacesAnt: "worker-bad",
      brief: "Complete hover animation cleanly"
    });
    assert.equal(spRep.isError, false);
    const repTaskId = spRep.data.task.task_id;

    const donePost = await client.callTool("colony_post", {
      conversationId: "conv-mcp-failover",
      sender: "worker-good",
      channel: "code",
      kind: "done",
      markAntState: "done",
      taskId: repTaskId,
      content: "Completed smooth HUD hover animation cleanly."
    });
    assert.equal(donePost.isError, false);

    // Also verify colony_plan({ tasks: [...] }) reassignment error -> done & colony_kill(replacedBy, resolveErrors: true)
    await client.callTool("colony_plan", {
      conversationId: "conv-mcp-failover",
      tasks: [
        { taskId: "plan-err-1", title: "Secondary task", assignee: "worker-bad", status: "error", channel: "code" }
      ]
    });
    await client.callTool("colony_plan", {
      conversationId: "conv-mcp-failover",
      tasks: [
        { taskId: "plan-err-1", title: "Secondary task", assignee: "worker-good", status: "done", channel: "code" }
      ]
    });
    await client.callTool("colony_kill", {
      conversationId: "conv-mcp-failover",
      name: "worker-bad",
      replacedBy: "worker-good",
      resolveErrors: true
    });

    const finalMcpStatus = await client.callTool("colony_status", { conversationId: "conv-mcp-failover" });
    assert.equal(finalMcpStatus.data.progress.pct, 100, "Recovered MCP colony must reach 100%");
    assert.equal(finalMcpStatus.data.progress.error, 0, "Recovered MCP colony must have 0 active errors");
    assert.equal(finalMcpStatus.data.progress.completed, finalMcpStatus.data.progress.total);
    assert.ok(finalMcpStatus.data.progress.recovered >= 1, "progress.recovered must track superseded tasks");
    assert.equal(finalMcpStatus.data.tasks.find((tk) => tk.task_id === failedTaskId)?.status, "recovered");
    assert.ok(finalMcpStatus.data.incidents.length >= 1);
    assert.ok(finalMcpStatus.data.incidents.every((inc) => inc.resolved === 1), "All failover incidents must be resolved");
    assert.ok(finalMcpStatus.data.incidents.some((inc) => inc.replacement_ant === "worker-good"));

    assert.equal(Buffer.byteLength(client.stderrText, "utf8"), 0, `Wave 3 MCP emitted stderr: ${client.stderrText}`);
  } finally {
    await client.close();
  }

  // Verify Sidecar /api/state and HUD /api/hud/state parity against mcpDbPath
  process.env.ANT_COLONY_DB_PATH = mcpDbPath;
  process.env.ANT_COLONY_SKIP_LIVE_QUOTA = "1";
  process.env.CODEX_HOME = emptyCodexHome;
  resetQuotaMemoryCache();
  closeRuntimeStore();

  const sidecarClean = getStatePayload({ conversationId: "conv-mcp-clean" }, { mode: "sidecar" });
  assert.deepEqual(sidecarClean.incidents, [], "Sidecar /api/state must return incidents: [] for clean colony");

  const sidecarRecovered = getStatePayload({ conversationId: "conv-mcp-failover" }, { mode: "sidecar" });
  assert.equal(sidecarRecovered.progress.pct, 100);
  assert.equal(sidecarRecovered.progress.error, 0);
  assert.ok(sidecarRecovered.progress.recovered >= 1);
  assert.ok(Array.isArray(sidecarRecovered.incidents) && sidecarRecovered.incidents.length >= 1);
  assert.ok(sidecarRecovered.incidents.every((inc) => inc.resolved === 1));

  const hudRecovered = getHudStatePayload({ followMode: "locked", colonyId: sidecarRecovered.colony.id }, { mode: "sidecar" });
  assert.equal(hudRecovered.progress.pct, 100);
  assert.equal(hudRecovered.progress.error, 0);
  assert.ok(hudRecovered.progress.recovered >= 1);
  assert.ok(Array.isArray(hudRecovered.incidents) && hudRecovered.incidents.length >= 1);
  closeRuntimeStore();

  // 12c. UI & Native WPF Wave 3 Contracts (index.html, hud.html, hud-host.ps1, SKILL.md)
  const indexHtml = fs.readFileSync(SIDECAR_HTML_PATH, "utf8");
  assert.match(indexHtml, /id="incidentLogPanel"/, "index.html must render conditional #incidentLogPanel");
  assert.match(indexHtml, /<h3 class="inc-title">Incident Log<\/h3>/, "Incident Log heading must be in English");
  assert.match(indexHtml, /"RESOLVED"\s*:\s*"OPEN"/, "Incident Log rows must render RESOLVED / OPEN badges");
  assert.match(indexHtml, /\.wf-task-row\.st-recovered\b/, "index.html must style recovered task rows distinctly");
  assert.match(indexHtml, /if\s*\(incidents\.length\s*>\s*0\)/, "Incident Log must be strictly omitted when incidents array is empty");

  const hudHtml = fs.readFileSync(HUD_HTML_PATH, "utf8");
  assert.match(hudHtml, /\.hud-pill\s*\{[\s\S]*?width:\s*min\(262px,\s*100%\);[\s\S]*?height:\s*36px;/, "hud.html collapsed pill must be narrower 262x36px");
  assert.match(hudHtml, /cubic-bezier\(0\.22,\s*1,\s*0\.36,\s*1\)/, "hud.html must use smooth cubic-bezier(0.22, 1, 0.36, 1) expand/collapse morph");
  assert.match(hudHtml, /if\s*\(s\s*===\s*"recovered"\)\s*return\s*"recovered";/, "hud.html normalizeTaskStatus must preserve 'recovered'");

  // Unit-test hud.html computeProgress with recovered tasks
  const hudPureStart = hudHtml.indexOf("function esc(str)");
  const hudPureEnd = hudHtml.indexOf("function pushDanmakuEvents(events)");
  const hudHelper = vm.runInNewContext(
    hudHtml.slice(hudPureStart, hudPureEnd) + "\n({ normalizeTaskStatus, computeProgress })",
    { prefs: { danmakuMode: "all" } }
  );
  assert.equal(hudHelper.normalizeTaskStatus("recovered"), "recovered");
  const hudProg = hudHelper.computeProgress({
    tasks: [
      { task_id: "1", status: "recovered" },
      { task_id: "2", status: "done" },
      { task_id: "3", status: "done" }
    ]
  });
  assert.equal(hudProg.total, 2);
  assert.equal(hudProg.completed, 2);
  assert.equal(hudProg.error, 0);
  assert.equal(hudProg.recovered, 1);
  assert.equal(hudProg.pct, 100);

  const psText = fs.readFileSync(HUD_HOST_PS1_PATH, "utf8");
  assert.match(psText, /function\s+Compute-DefaultTopCenterAnchor\b/, "hud-host.ps1 must define Compute-DefaultTopCenterAnchor");
  assert.match(psText, /Width="262"\s+Height="36"/, "hud-host.ps1 PillBorder must be narrower 262x36");
  assert.match(psText, /CubicEase/, "hud-host.ps1 must animate expand/collapse smoothly with CubicEase");
  assert.match(psText, /DragMove\(\)/, "hud-host.ps1 must preserve smooth DragMove() dragging");
  assert.match(psText, /"recovered"/, "hud-host.ps1 must handle 'recovered' task status");

  const skillMd = fs.readFileSync(path.join(PLUGIN_ROOT, "skills", "ant-colony", "SKILL.md"), "utf8");
  assert.match(skillMd, /replacesTaskId/, "SKILL.md must document replacesTaskId failover recovery");
});

test("13. Wave 4 Live Telemetry, Effort Watchdog + 1-Shot Warm Auto-Resume, injected_seqs Dedup, compactWithAnchors, FTS5 Search, Checkpoint & Codex Backpressure", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ant-colony-wave4-t13-"));
  const dbPath = path.join(tmpDir, "wave4-unit.db");
  const mcpDbPath = path.join(tmpDir, "wave4-mcp.db");
  const emptyCodexHome = path.join(tmpDir, "codex-home");
  fs.mkdirSync(emptyCodexHome, { recursive: true });
  const { codexDir, dshDir } = createMockCliInstallDirs(tmpDir);

  const prevDbPath = process.env.ANT_COLONY_DB_PATH;
  const prevSkipLive = process.env.ANT_COLONY_SKIP_LIVE_QUOTA;
  const prevCodexHome = process.env.CODEX_HOME;
  const prevCodexInstall = process.env.CODEX_INSTALL_DIR;
  const prevDshInstall = process.env.DSH_INSTALL_DIR;

  t.after(() => {
    closeRuntimeStore();
    resetQuotaMemoryCache();
    clearCliStatusCache();
    if (prevDbPath === undefined) delete process.env.ANT_COLONY_DB_PATH;
    else process.env.ANT_COLONY_DB_PATH = prevDbPath;
    if (prevSkipLive === undefined) delete process.env.ANT_COLONY_SKIP_LIVE_QUOTA;
    else process.env.ANT_COLONY_SKIP_LIVE_QUOTA = prevSkipLive;
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
    if (prevCodexInstall === undefined) delete process.env.CODEX_INSTALL_DIR;
    else process.env.CODEX_INSTALL_DIR = prevCodexInstall;
    if (prevDshInstall === undefined) delete process.env.DSH_INSTALL_DIR;
    else process.env.DSH_INSTALL_DIR = prevDshInstall;
    cleanupTempDir(tmpDir);
  });

  // 13a. P0-1 Telemetry helpers + P0-2 Effort watchdog + 1-shot warm auto-resume + P1-3 Codex backpressure
  assert.equal(computeKillRecommendation(45), "DO_NOT_KILL (active)");
  assert.equal(computeKillRecommendation(150), "WARN_SLOW");
  assert.equal(computeKillRecommendation(260), "STALE");

  assert.equal(resolveEffortIdleTimeoutSec("medium"), 300);
  assert.equal(resolveEffortIdleTimeoutSec("high"), 480);
  assert.equal(resolveEffortIdleTimeoutSec("xhigh"), 600);

  assert.equal(extractActivitySummaryFromJsonlEvent({ type: "thread.started" }), "session started");
  assert.match(
    extractActivitySummaryFromJsonlEvent({ type: "item.started", item: { type: "command_execution", command: "npm test" } }),
    /running:.*npm test/i
  );
  assert.match(
    extractActivitySummaryFromJsonlEvent({ type: "item.completed", item: { type: "file_change", path: "server/runners.mjs" } }),
    /editing.*runners\.mjs/i
  );
  assert.equal(
    extractActivitySummaryFromJsonlEvent({ type: "item.started", item: { type: "reasoning" } }),
    "reasoning"
  );

  // P0-4 compactWithAnchors preserves genuine FAIL/Error/file:line anchors while ignoring "0 errors" / "fail 0"
  const noisePad = Array.from({ length: 40 }, (_, i) => `info line ${i}: 0 errors, fail 0, 0 failed, all green`).join("\n");
  const sampleLog = [
    "Conclusion: module verification started.",
    noisePad,
    "AssertionError: expected 100 at server/store.mjs:412",
    "FAIL test_recovery_progress",
    noisePad,
    "Final verdict: FAIL (1 blocking assertion)"
  ].join("\n");
  const compacted = compactWithAnchors(sampleLog, 460);
  assert.ok(compacted.length <= 460, `compactWithAnchors exceeded maxChars: ${compacted.length}`);
  assert.match(compacted, /AssertionError|FAIL/, "compactWithAnchors must retain genuine error anchor");
  assert.match(compacted, /server\/store\.mjs:412/, "compactWithAnchors must retain file:line anchor");
  assert.match(compacted, /Final verdict: FAIL/, "compactWithAnchors must retain tail summary");

  // Mock Codex CLI that emits session_id + live command event then stalls on Turn 1, and succeeds on warm resume!
  const autoResumeCodexDir = path.join(tmpDir, "mock-codex-autoresume");
  const autoResumeCodexJs = path.join(autoResumeCodexDir, "bin", "codex.js");
  fs.mkdirSync(path.dirname(autoResumeCodexJs), { recursive: true });
  fs.writeFileSync(
    autoResumeCodexJs,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
let stdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => { stdin += c; });
process.stdin.on("end", () => {
  const isResume = args.includes("resume");
  if (!isResume) {
    process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "thr-w4-live-55" }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "item.started", item: { type: "command_execution", command: "node --test" } }) + "\\n");
    setTimeout(() => {}, 10000);
    return;
  }
  const effortArg = args.find((a) => a.startsWith("model_reasoning_effort=")) || "";
  process.stdout.write(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify({ resumed: true, effortArg, prompt: stdin.trim() }) } }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 120, output_tokens: 80 } }) + "\\n");
  process.exit(0);
});
`,
    "utf8"
  );
  process.env.CODEX_INSTALL_DIR = autoResumeCodexDir;
  clearCliStatusCache();

  const unitStore = new ColonyStore(dbPath);
  const unitRunner = new ColonyRunner(unitStore);
  try {
    const col = unitStore.createColony({ id: "w4-runner", conversationId: "conv-w4-r", title: "Wave 4 Runner", cwd: tmpDir, maxCodexConcurrency: 3 });
    unitStore.upsertAnt({
      colonyId: col.id,
      name: "sol-resume",
      role: "coder-sol",
      engine: "codex",
      model: "gpt-6.2-sol",
      effort: "high",
      sandbox: "read-only",
      cwd: tmpDir,
      channel: "code",
      state: "idle"
    });

    // Trigger continuous telemetry capture (after session_id) + 1-shot warm auto-resume stepping effort high -> medium
    let observedLiveActivity = null;
    const turnPromise = unitRunner.runAntTurn({
      colonyId: col.id,
      name: "sol-resume",
      prompt: "Long deep reasoning task",
      idleTimeoutMs: 650,
      maxTimeoutMs: 6000,
      allowAutoResume: true
    });
    const pollDeadline = Date.now() + 2000;
    while (Date.now() < pollDeadline) {
      const midLive = unitRunner.getLiveActivities(col.id);
      const hit = midLive.find((a) => a.name === "sol-resume");
      if (hit) {
        observedLiveActivity = hit;
        if (/running:.*node --test/i.test(String(hit.lastActivitySummary || ""))) break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }

    const resumedTurn = await turnPromise;
    assert.ok(observedLiveActivity, "Continuous JSONL telemetry must track active ant after session_id");
    assert.match(observedLiveActivity.lastActivitySummary, /running:.*node --test/i);
    assert.equal(observedLiveActivity.killRecommendation, "DO_NOT_KILL (active)");

    assert.equal(resumedTurn.ok, true, `Expected 1-shot warm auto-resume to succeed: ${resumedTurn.error}`);
    assert.equal(resumedTurn.sessionId, "thr-w4-live-55", "Warm auto-resume must preserve liveSessionId");
    const parsedResume = JSON.parse(resumedTurn.content);
    assert.equal(parsedResume.resumed, true);
    assert.equal(parsedResume.effortArg, "model_reasoning_effort=medium", "Warm auto-resume on timeout must step down effort high -> medium");
    assert.match(parsedResume.prompt, /Continue from your last state/i);

    const autoResumeIncs = unitStore.listIncidents(col.id, 10);
    assert.ok(autoResumeIncs.some((i) => i.kind === "auto_resume" && i.resolved === 1 && /\[auto_resume\]/i.test(i.message)));

    // P1-3 Codex backpressure after 2 failures within 120s
    const tNow = Date.now();
    assert.equal(unitRunner.recordCodexFailure("HTTP 429 rate_limit", tNow), false);
    assert.equal(unitRunner.recordCodexFailure("idle timed out", tNow + 1000), true);
    const bpSlots = unitRunner.getSlotStats(col.id);
    assert.equal(bpSlots.codexBackpressure, true);
    assert.equal(bpSlots.maxCodexConcurrency, 1, "Codex backpressure must throttle effective concurrency to 1");
    assert.equal(bpSlots.configuredMaxCodexConcurrency, 3, "Configured concurrency must remain preserved under backpressure");
  } finally {
    unitRunner.shutdownAll();
    unitStore.close();
  }

  // 13b. Live MCP E2E: exact 13 tools, P0-3 injected_seqs dedup, P1-1 FTS5 colony_board(query), P1-2 checkpoint + Failover Frontier Delta, Sidecar & HUD parity
  process.env.CODEX_INSTALL_DIR = codexDir;
  process.env.DSH_INSTALL_DIR = dshDir;
  clearCliStatusCache();

  const client = new McpTestClient(mcpDbPath, {
    CODEX_HOME: emptyCodexHome,
    CODEX_INSTALL_DIR: codexDir,
    DSH_INSTALL_DIR: dshDir
  });
  try {
    await client.request("initialize", { protocolVersion: "2024-11-05" });
    const toolsList = await client.request("tools/list");
    assert.deepEqual(toolsList.result.tools.map((tool) => tool.name), EXPECTED_TOOLS, "Wave 4 must preserve exact 13 MCP tools");

    const init = await client.callTool("colony_init", { conversationId: "conv-w4-mcp", title: "Wave 4 Context E2E", goal: "Verify FTS5, checkpoint & dedup", cwd: tmpDir });
    assert.equal(init.isError, false);
    const colId = init.data.colony.id;
    await client.callTool("colony_configure", { conversationId: "conv-w4-mcp", mode: "economy", applyPreset: true, confirm: true });

    // Seed messages for FTS5 search (English + CJK) & contextRefs deduplication
    const post1 = await client.callTool("colony_post", {
      conversationId: "conv-w4-mcp",
      sender: "architect",
      channel: "plan",
      kind: "plan",
      content: "Architecture decision: use SQLite FTS5 unicode61 with CJK bigram fallback for progressive disclosure."
    });
    const post2 = await client.callTool("colony_post", {
      conversationId: "conv-w4-mcp",
      sender: "verifier",
      channel: "verify",
      kind: "review",
      content: "验证报告：前端悬浮窗热缓存去重与背压降级逻辑均已确认。"
    });
    const seq1 = post1.data.seq;
    const seq2 = post2.data.seq;

    // P1-1 FTS5 search via colony_board(query) (both English FTS5 and CJK substring fallback)
    const searchEn = await client.callTool("colony_board", { conversationId: "conv-w4-mcp", query: "progressive disclosure" });
    assert.equal(searchEn.isError, false);
    assert.ok(searchEn.data.messages.some((m) => m.seq === seq1), "FTS5 query must find matching English message");

    const searchCjk = await client.callTool("colony_board", { conversationId: "conv-w4-mcp", query: "热缓存去重" });
    assert.equal(searchCjk.isError, false);
    assert.ok(searchCjk.data.messages.some((m) => m.seq === seq2), "FTS5/LIKE fallback query must find CJK phrase");

    // P0-3 Per-session injected_seqs deduplication on warm colony_send
    const coldSpawn = await client.callTool("colony_spawn", {
      conversationId: "conv-w4-mcp",
      name: "dedup-sol",
      role: "coder-sol",
      engine: "codex",
      model: "gpt-6.2-sol",
      sandbox: "read-only",
      contextRefs: [`#${seq1}`],
      brief: "Turn 1 brief MOCK_SESSION=thr-dedup-1 MOCK_SLEEP_MS=15",
      wait: true
    });
    assert.equal(coldSpawn.isError, false);

    // Warm colony_send passing ALREADY-injected #seq1 plus NEW #seq2 => must skip #seq1 body and emit 1-line cache pointer!
    const warmDedup = await client.callTool("colony_send", {
      conversationId: "conv-w4-mcp",
      to: "dedup-sol",
      contextRefs: [`#${seq1}`, `#${seq2}`],
      message: "Turn 2 delta MOCK_SESSION=thr-dedup-1 MOCK_SLEEP_MS=15",
      wait: true
    });
    assert.equal(warmDedup.isError, false);
    assert.equal(warmDedup.data.promptCachePreserved, true);
    const warmDedupOut = JSON.parse(warmDedup.data.content);
    assert.match(warmDedupOut.promptPreview, /已注入前置引用：#/, "Warm colony_send must replace already-injected #seq with 1-line cache pointer");

    // P1-2 Deterministic Checkpoint via colony_status(includeCheckpoint: true) + Failover Frontier Delta on replacesTaskId
    const spFail = await client.callTool("colony_spawn", {
      conversationId: "conv-w4-mcp",
      name: "fail-ant",
      role: "coder-neon",
      engine: "native",
      model: "gemini-4-neon-high",
      taskTitle: "Build geometry kernel",
      brief: "Build kernel"
    });
    await client.callTool("colony_post", {
      conversationId: "conv-w4-mcp",
      sender: "fail-ant",
      channel: "code",
      markAntState: "error",
      taskId: spFail.data.task.task_id,
      content: "Timed out after 300s on geometry kernel"
    });

    const spReplacement = await client.callTool("colony_spawn", {
      conversationId: "conv-w4-mcp",
      name: "replace-sol",
      role: "coder-sol",
      engine: "codex",
      model: "gpt-6.2-sol",
      sandbox: "read-only",
      replacesTaskId: spFail.data.task.task_id,
      replacesAnt: "fail-ant",
      taskTitle: "Finish geometry kernel",
      brief: "Finish kernel MOCK_SESSION=thr-rep-1 MOCK_SLEEP_MS=15",
      wait: true
    });
    assert.equal(spReplacement.isError, false);
    const repPayload = JSON.parse(spReplacement.data.content);
    assert.match(repPayload.promptPreview, /Failover Frontier Delta|【角色身份契约/, "Replacement spawn must succeed cleanly with Failover Frontier Delta");

    const statusWithCp = await client.callTool("colony_status", { conversationId: "conv-w4-mcp", includeCheckpoint: true });
    assert.equal(statusWithCp.isError, false);
    assert.ok(Array.isArray(statusWithCp.data.liveActivity), "colony_status must include liveActivity array");
    assert.equal(typeof statusWithCp.data.codexBackpressure, "boolean");
    assert.ok(typeof statusWithCp.data.checkpoint === "string" && statusWithCp.data.checkpoint.length > 40, "colony_status(includeCheckpoint:true) must return deterministic checkpoint");
    assert.ok(statusWithCp.data.checkpoint.length <= 4600, "Checkpoint must be strictly byte/char bounded");
    assert.match(statusWithCp.data.checkpoint, /Wave 4 Context E2E/);

    // Persist live activity + backpressure on mcpDbPath and verify Sidecar /api/state & HUD /api/hud/state surface them
    const s2 = new ColonyStore(mcpDbPath);
    try {
      s2.updateAntState(colId, "dedup-sol", { state: "working", lastActivityAt: Date.now(), lastActivitySummary: "running: node --test" });
      s2.setSetting("codex_backpressure_until", String(Date.now() + 60_000));
    } finally {
      s2.close();
    }

    process.env.ANT_COLONY_DB_PATH = mcpDbPath;
    process.env.ANT_COLONY_SKIP_LIVE_QUOTA = "1";
    process.env.CODEX_HOME = emptyCodexHome;
    resetQuotaMemoryCache();
    closeRuntimeStore();

    const scState = getStatePayload({ conversationId: "conv-w4-mcp" }, { mode: "sidecar" });
    assert.equal(scState.codexBackpressure, true, "Sidecar /api/state must surface codexBackpressure");
    assert.equal(scState.ants.find((a) => a.name === "dedup-sol")?.last_activity_summary, "running: node --test");

    const hudState = getHudStatePayload({ followMode: "locked", colonyId: colId }, { mode: "sidecar" });
    assert.equal(hudState.codexBackpressure, true, "HUD /api/hud/state must surface codexBackpressure");
    assert.equal(hudState.ants.find((a) => a.name === "dedup-sol")?.last_activity_summary, "running: node --test");
    closeRuntimeStore();

    assert.equal(Buffer.byteLength(client.stderrText, "utf8"), 0, `Wave 4 MCP emitted stderr: ${client.stderrText}`);
  } finally {
    await client.close();
  }

  // 13c. Wave 4 UI & Native WPF Contracts (index.html, hud.html, hud-host.ps1, SKILL.md)
  const indexHtml = fs.readFileSync(SIDECAR_HTML_PATH, "utf8");
  assert.match(indexHtml, /\.live-activity-pill\b/, "index.html must style .live-activity-pill");
  assert.match(indexHtml, /renderLiveActivityPillHtml/, "index.html must render live activity pills");
  assert.match(indexHtml, /背压限流中/, "index.html Codex quota tile must surface 背压限流中 badge");

  const hudHtml = fs.readFileSync(HUD_HTML_PATH, "utf8");
  assert.match(hudHtml, /id="footCdxBp"/, "hud.html footer must include #footCdxBp backpressure tag");
  assert.match(hudHtml, /last_activity_summary/, "hud.html must display ant.last_activity_summary");

  const psText = fs.readFileSync(HUD_HOST_PS1_PATH, "utf8");
  assert.match(psText, /function\s+Format-AntActivityDisplay\b/, "hud-host.ps1 must define Format-AntActivityDisplay");
  assert.match(psText, /codexBackpressure/, "hud-host.ps1 must handle codexBackpressure footer indicator");

  const skillText = fs.readFileSync(path.join(PLUGIN_ROOT, "skills", "ant-colony", "SKILL.md"), "utf8");
  assert.match(skillText, /includeCheckpoint/, "SKILL.md must document colony_status(includeCheckpoint: true)");
  assert.match(skillText, /killRecommendation/, "SKILL.md must document killRecommendation anti-blind-kill rule");
});

test("14. Wave 5 Dual-PID Liveness & WAL Checkpoint, Live-Handle waitForCompletion, Authoritative roleConfig + Cross-Engine Slot Isolation + configDriftHint, nativeConvId & reuseCandidates, Codex Archive/Unarchive/--ephemeral & Config UI Contracts", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ant-colony-wave5-t14-"));
  const unitDbPath = path.join(tmpDir, "wave5-unit.db");
  const waitDbPath = path.join(tmpDir, "wave5-wait.db");
  const mcpDbPath = path.join(tmpDir, "wave5-mcp.db");
  const emptyCodexHome = path.join(tmpDir, "empty-codex-home");
  const missingLocalCfg = path.join(tmpDir, "missing-local-config.json");
  const archiveLogPath = path.join(tmpDir, "archive-calls.jsonl");
  fs.mkdirSync(emptyCodexHome, { recursive: true });
  const { dshDir } = createMockCliInstallDirs(tmpDir);

  // Dedicated mock Codex CLI that logs archive/unarchive invocations and echoes exec/resume argv (including --ephemeral)
  const mockCodexDir = path.join(tmpDir, "mock-codex-wave5");
  const mockCodexJs = path.join(mockCodexDir, "bin", "codex.js");
  fs.mkdirSync(path.dirname(mockCodexJs), { recursive: true });
  fs.writeFileSync(
    mockCodexJs,
    `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const logFile = ${JSON.stringify(archiveLogPath)};
if (args[0] === "archive" || args[0] === "unarchive") {
  fs.appendFileSync(logFile, JSON.stringify(args) + "\\n", "utf8");
  process.exit(0);
}
let stdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => { stdin += c; });
process.stdin.on("end", () => {
  const prompt = stdin.trim();
  const sleepMatch = prompt.match(/MOCK_SLEEP_MS=(\\d+)/);
  const delayMs = sleepMatch ? Number(sleepMatch[1]) : 10;
  const finish = () => {
    const isResume = args.includes("resume");
    const sessMatch = prompt.match(/MOCK_SESSION=([a-zA-Z0-9_-]+)/);
    const sessionId = sessMatch ? sessMatch[1] : (isResume ? "thr-w5-resumed" : "thr-w5-1001");
    if (!isResume) {
      process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: sessionId }) + "\\n");
    }
    const payload = { mock: "codex", argv: args, isResume, promptPreview: prompt.slice(0, 120) };
    process.stdout.write(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify(payload) } }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100, output_tokens: 60 } }) + "\\n");
    process.exit(0);
  };
  if (delayMs > 0) setTimeout(finish, delayMs);
  else finish();
});
`,
    "utf8"
  );

  const prevDbPath = process.env.ANT_COLONY_DB_PATH;
  const prevSkipLive = process.env.ANT_COLONY_SKIP_LIVE_QUOTA;
  const prevLocalCfg = process.env.ANT_COLONY_LOCAL_CONFIG_PATH;
  const prevCodexHome = process.env.CODEX_HOME;
  const prevCodexInstall = process.env.CODEX_INSTALL_DIR;
  const prevDshInstall = process.env.DSH_INSTALL_DIR;

  t.after(() => {
    closeRuntimeStore();
    resetQuotaMemoryCache();
    clearCliStatusCache();
    if (prevDbPath === undefined) delete process.env.ANT_COLONY_DB_PATH;
    else process.env.ANT_COLONY_DB_PATH = prevDbPath;
    if (prevSkipLive === undefined) delete process.env.ANT_COLONY_SKIP_LIVE_QUOTA;
    else process.env.ANT_COLONY_SKIP_LIVE_QUOTA = prevSkipLive;
    if (prevLocalCfg === undefined) delete process.env.ANT_COLONY_LOCAL_CONFIG_PATH;
    else process.env.ANT_COLONY_LOCAL_CONFIG_PATH = prevLocalCfg;
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
    if (prevCodexInstall === undefined) delete process.env.CODEX_INSTALL_DIR;
    else process.env.CODEX_INSTALL_DIR = prevCodexInstall;
    if (prevDshInstall === undefined) delete process.env.DSH_INSTALL_DIR;
    else process.env.DSH_INSTALL_DIR = prevDshInstall;
    cleanupTempDir(tmpDir);
  });

  process.env.ANT_COLONY_SKIP_LIVE_QUOTA = "1";
  process.env.ANT_COLONY_LOCAL_CONFIG_PATH = missingLocalCfg;
  process.env.CODEX_HOME = emptyCodexHome;
  process.env.CODEX_INSTALL_DIR = mockCodexDir;
  process.env.DSH_INSTALL_DIR = dshDir;
  clearCliStatusCache();

  // 14a. Dual-PID liveness, 90s heartbeat grace & safe PRAGMA wal_checkpoint(TRUNCATE) in store.close()
  assert.equal(isPidAlive(process.pid), true, "Current process.pid must be detected as alive");
  assert.equal(isPidAlive(0), false, "PID 0 must not be treated as alive");
  assert.equal(isPidAlive(-1), false, "Negative PID must not be treated as alive");
  const deadPid = isPidAlive(999999) ? 2147483640 : 999999;
  assert.equal(isPidAlive(deadPid), false, `Sentinel deadPid ${deadPid} must not be alive`);

  const storeSrc = fs.readFileSync(path.join(PLUGIN_ROOT, "server", "store.mjs"), "utf8");
  assert.match(
    storeSrc,
    /close\(\)\s*\{[\s\S]*?PRAGMA wal_checkpoint\(TRUNCATE\);/,
    "store.close() must safely invoke PRAGMA wal_checkpoint(TRUNCATE)"
  );

  const pidStore = new ColonyStore(unitDbPath);
  const nowTs = Date.now();
  const staleAt = nowTs - 120_000;
  const freshAt = nowTs - 10_000;
  const pidCol = pidStore.createColony({ id: "w5-pid", title: "Dual PID Guard", cwd: tmpDir });

  pidStore.upsertAnt({
    colonyId: pidCol.id,
    name: "live-owner",
    role: "coder-sol",
    engine: "codex",
    model: "gpt-6.2-sol",
    state: "working",
    ownerPid: process.pid,
    workerPid: 0
  });
  pidStore.updateAntState(pidCol.id, "live-owner", { lastActivityAt: staleAt });
  pidStore.upsertAnt({
    colonyId: pidCol.id,
    name: "live-worker",
    role: "coder-sol",
    engine: "codex",
    model: "gpt-6.2-sol",
    state: "working",
    ownerPid: deadPid,
    workerPid: process.pid
  });
  pidStore.updateAntState(pidCol.id, "live-worker", { lastActivityAt: staleAt });
  pidStore.upsertAnt({
    colonyId: pidCol.id,
    name: "fresh-hb",
    role: "prompt-refiner",
    engine: "dsh",
    model: "deepseek-flash",
    state: "working",
    ownerPid: deadPid,
    workerPid: deadPid
  });
  pidStore.updateAntState(pidCol.id, "fresh-hb", { lastActivityAt: freshAt });

  const skipRec = pidStore.recoverOrphanedCliAnts({ now: nowTs });
  assert.equal(skipRec.recoveredAnts, 0, "Live owner_pid, live worker_pid, and <90s heartbeat must all be skipped");
  assert.equal(skipRec.skippedLive, 3);
  assert.equal(pidStore.getAnt(pidCol.id, "live-owner").state, "working");
  assert.equal(pidStore.getAnt(pidCol.id, "live-worker").state, "working");
  assert.equal(pidStore.getAnt(pidCol.id, "fresh-hb").state, "working");

  pidStore.upsertAnt({
    colonyId: pidCol.id,
    name: "true-orphan",
    role: "coder-sol",
    engine: "codex",
    model: "gpt-6.2-sol",
    state: "working",
    ownerPid: deadPid,
    workerPid: deadPid
  });
  pidStore.updateAntState(pidCol.id, "true-orphan", { lastActivityAt: staleAt });
  pidStore.upsertTask({
    colonyId: pidCol.id,
    taskId: "t-orphan",
    title: "Orphaned Codex task",
    assignee: "true-orphan",
    status: "working"
  });

  const orphanRec = pidStore.recoverOrphanedCliAnts({ now: nowTs });
  assert.equal(orphanRec.recoveredAnts, 1, "Only dead-PID stale-heartbeat ant must be recovered");
  assert.equal(orphanRec.recoveredTasks, 1);
  assert.equal(orphanRec.skippedLive, 3);
  assert.equal(pidStore.getAnt(pidCol.id, "live-owner").state, "working");
  assert.equal(pidStore.getAnt(pidCol.id, "live-worker").state, "working");
  assert.equal(pidStore.getAnt(pidCol.id, "fresh-hb").state, "working");

  const recoveredAnt = pidStore.getAnt(pidCol.id, "true-orphan");
  assert.equal(recoveredAnt.state, "error");
  assert.equal(recoveredAnt.owner_pid, 0);
  assert.equal(recoveredAnt.worker_pid, 0);
  assert.equal(pidStore.getTask(pidCol.id, "t-orphan").status, "error");
  const pidIncs = pidStore.listIncidents(pidCol.id, 10);
  assert.ok(
    pidIncs.some((inc) => inc.kind === "zombie_recovery" && inc.failed_ant === "true-orphan"),
    "Recovering a true orphan must write a zombie_recovery incident"
  );

  pidStore.close();
  const walFile = `${unitDbPath}-wal`;
  if (fs.existsSync(walFile)) {
    assert.equal(fs.statSync(walFile).size, 0, "WAL file must be truncated cleanly after store.close()");
  }

  // 14b. waitForCompletion() merges live in-memory runningProcs & liveActivities over DB 'error'
  const waitStore = new ColonyStore(waitDbPath);
  const waitRunner = new ColonyRunner(waitStore);
  try {
    const wCol = waitStore.createColony({ id: "w5-wait", title: "Live Handle Merge", cwd: tmpDir });
    waitStore.upsertAnt({
      colonyId: wCol.id,
      name: "live-proc",
      role: "coder-sol",
      engine: "codex",
      model: "gpt-6.2-sol",
      state: "error"
    });
    waitRunner.runningProcs.set(`${wCol.id}:live-proc`, {
      engine: "codex",
      child: { killed: false, exitCode: null }
    });

    let settledProc = false;
    const pWaitProc = waitRunner.waitForCompletion(wCol.id, { targetAnt: "live-proc", timeoutSec: 5 }).then((res) => {
      settledProc = true;
      return res;
    });
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(settledProc, false, "waitForCompletion must NOT return alreadyIdle when runningProcs holds a live child");
    waitRunner.notifyAntFinished(wCol.id, "live-proc", true, { seq: 1 });
    const resProc = await pWaitProc;
    assert.equal(resProc.timedOut, false);
    assert.equal(resProc.alreadyIdle, undefined);
    assert.equal(resProc.finishedAnt, "live-proc");
    assert.equal(resProc.ok, true);
    waitRunner.runningProcs.clear();

    waitStore.upsertAnt({
      colonyId: wCol.id,
      name: "live-act",
      role: "coder-sol",
      engine: "codex",
      model: "gpt-6.2-sol",
      state: "error"
    });
    waitRunner.liveActivities.set(`${wCol.id}:live-act`, {
      engine: "codex",
      pidAlive: true
    });

    let settledAct = false;
    const pWaitAct = waitRunner.waitForCompletion(wCol.id, { timeoutSec: 5 }).then((res) => {
      settledAct = true;
      return res;
    });
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(settledAct, false, "waitForCompletion (omitted targetAnt) must NOT return alreadyIdle when liveActivities has pidAlive=true");
    waitRunner.notifyAntFinished(wCol.id, "live-act", true, { seq: 2 });
    const resAct = await pWaitAct;
    assert.equal(resAct.timedOut, false);
    assert.equal(resAct.alreadyIdle, undefined);
    assert.equal(resAct.finishedAnt, "live-act");
    assert.equal(resAct.ok, true);
    waitRunner.liveActivities.clear();
  } finally {
    waitRunner.shutdownAll();
    waitStore.close();
  }

  // 14c. buildCodexArchiveArgs & runCodexArchiveCmd unit checks (strictly against mock script)
  assert.deepEqual(buildCodexArchiveArgs("thr-abc-123", "archive"), ["archive", "thr-abc-123"]);
  assert.deepEqual(buildCodexArchiveArgs("thr-abc-123", "unarchive"), ["unarchive", "thr-abc-123"]);
  assert.throws(() => buildCodexArchiveArgs("thr-abc-123", "delete"), /Invalid Codex archive action/i);
  assert.throws(() => buildCodexArchiveArgs("bad id; rm -rf", "archive"), /Invalid Codex sessionId/i);

  const archUnit = await runCodexArchiveCmd("thr-unit-1", "archive", { binPath: mockCodexJs, timeoutMs: 3000 });
  const unarchUnit = await runCodexArchiveCmd("thr-unit-1", "unarchive", { binPath: mockCodexJs, timeoutMs: 3000 });
  assert.equal(archUnit.ok, true, archUnit.error);
  assert.equal(unarchUnit.ok, true, unarchUnit.error);

  const readArchiveLog = () => {
    if (!fs.existsSync(archiveLogPath)) return [];
    return fs
      .readFileSync(archiveLogPath, "utf8")
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  };
  assert.deepEqual(readArchiveLog(), [
    ["archive", "thr-unit-1"],
    ["unarchive", "thr-unit-1"]
  ]);

  // 14d. Temp MCP E2E: authoritative roleConfig, forceModel, cross-engine slot isolation, configDriftHint,
  //      saveAsDefault: false, native_conv_id + reuseCandidates, --ephemeral, mock archive on done & unarchive on send
  const client = new McpTestClient(mcpDbPath, {
    CODEX_HOME: emptyCodexHome,
    CODEX_INSTALL_DIR: mockCodexDir,
    DSH_INSTALL_DIR: dshDir,
    ANT_COLONY_LOCAL_CONFIG_PATH: missingLocalCfg
  });
  try {
    await client.request("initialize", { protocolVersion: "2024-11-05" });
    const toolsList = await client.request("tools/list");
    assert.deepEqual(
      toolsList.result.tools.map((tool) => tool.name),
      EXPECTED_TOOLS,
      "Wave 5 must preserve exact 13 MCP tools"
    );

    const initA = await client.callTool("colony_init", {
      conversationId: "conv-t14-a",
      title: "Wave 5 RoleConfig E2E",
      goal: "Test authoritative roleConfig and archive lifecycle",
      cwd: tmpDir
    });
    assert.equal(initA.isError, false);
    assert.equal(typeof initA.data.configUpdatedAt, "number");

    const cfgGlobal = await client.callTool("colony_configure", {
      conversationId: "conv-t14-a",
      mode: "economy",
      applyPreset: true,
      lowQuotaFallback: false,
      saveAsDefault: true,
      confirm: true
    });
    assert.equal(cfgGlobal.isError, false);
    assert.ok(cfgGlobal.data.configUpdatedAt > 0);

    // Spawn dormant codex ant under initial coder-codex (gpt-6.2-sol)
    const spOldCoder = await client.callTool("colony_spawn", {
      conversationId: "conv-t14-a",
      name: "coder-old",
      role: "coder-sol",
      engine: "codex",
      model: "gpt-6.2-sol",
      sandbox: "read-only",
      brief: "Initial task MOCK_SESSION=thr-t14-old MOCK_SLEEP_MS=10",
      wait: true
    });
    assert.equal(spOldCoder.isError, false);
    assert.equal(spOldCoder.data.ant.model, "gpt-6.2-sol");
    assert.equal(spOldCoder.data.ant.session_id, "thr-t14-old");

    // Verify native_conv_id persistence across spawn -> post -> reuseCandidates -> send
    const spNative = await client.callTool("colony_spawn", {
      conversationId: "conv-t14-a",
      name: "native-reuse",
      role: "coder-neon",
      engine: "native",
      model: "gemini-4-neon-high",
      nativeConvId: "conv-sub-t14-123",
      brief: "Native subagent task"
    });
    assert.equal(spNative.isError, false);
    assert.equal(spNative.data.ant.native_conv_id, "conv-sub-t14-123");

    await client.callTool("colony_post", {
      conversationId: "conv-t14-a",
      sender: "native-reuse",
      channel: "code",
      markAntState: "done",
      nativeConvId: "conv-sub-t14-456",
      content: "Finished native turn."
    });

    const spProbe = await client.callTool("colony_spawn", {
      conversationId: "conv-t14-a",
      name: "native-probe",
      role: "coder-neon",
      engine: "native",
      model: "gemini-4-neon-high",
      brief: "Probe reuse candidates"
    });
    assert.equal(spProbe.isError, false);
    const reuseHit = (spProbe.data.reuseCandidates || []).find((c) => c.name === "native-reuse");
    assert.ok(reuseHit, "reuseCandidates must surface dormant native-reuse ant");
    assert.equal(reuseHit.nativeConvId, "conv-sub-t14-456", "reuseCandidates must expose persisted nativeConvId");

    const sendNative = await client.callTool("colony_send", {
      conversationId: "conv-t14-a",
      to: "native-reuse",
      nativeConvId: "conv-sub-t14-789",
      message: "Follow-up native turn"
    });
    assert.equal(sendNative.isError, false);
    assert.equal(sendNative.data.ant.native_conv_id, "conv-sub-t14-789");

    // Mid-flight colony-only roleConfig update (saveAsDefault: false must NOT overwrite global template)
    const cfgLocal = await client.callTool("colony_configure", {
      conversationId: "conv-t14-a",
      mode: "economy",
      lowQuotaFallback: false,
      saveAsDefault: false,
      confirm: true,
      roles: {
        architect: { engine: "native", model: "claude-opus-5.5", effort: "high" },
        "coder-codex": { engine: "codex", model: "gpt-6.1-sol", effort: "high" },
        "verifier-native": { engine: "native", model: "claude-opus-5.5", effort: "high" },
        "verifier-codex": { engine: "codex", model: "gpt-6.2-sol", effort: "high" }
      }
    });
    assert.equal(cfgLocal.isError, false);

    // New colony must still inherit original global defaults, NOT the saveAsDefault: false override
    const initGlobal = await client.callTool("colony_init", {
      conversationId: "conv-t14-global",
      title: "Global Template Check",
      goal: "Verify saveAsDefault=false isolation",
      cwd: tmpDir
    });
    assert.equal(initGlobal.isError, false);
    assert.equal(initGlobal.data.roleConfig.roles.architect.model, "gemini-4-neon-high");
    assert.equal(initGlobal.data.roleConfig.roles["coder-codex"].model, "gpt-6.2-sol");
    assert.equal(initGlobal.data.roleConfig.roles["verifier-native"].model, "gemini-4-hydrogen-high");
    assert.equal(initGlobal.data.roleConfig.roles["verifier-codex"].model, "gpt-6.1-sol");

    // colony_plan must obey updated colony roleConfig when forceModel is not set
    const planApplied = await client.callTool("colony_plan", {
      conversationId: "conv-t14-a",
      engine: "native",
      model: "gemini-4-carbon-high",
      spec: "Architecture spec v1"
    });
    assert.equal(planApplied.isError, false);
    assert.equal(planApplied.data.model, "claude-opus-5-5");
    assert.deepEqual(planApplied.data.appliedConfigOverride, {
      from: "native:gemini-4-carbon-high",
      to: "native:claude-opus-5-5",
      stageId: "architect"
    });
    assert.ok(planApplied.data.configUpdatedAt > 0);

    await client.callTool("colony_post", {
      conversationId: "conv-t14-a",
      sender: "architect",
      channel: "plan",
      markAntState: "done",
      content: "Plan v1 complete."
    });

    // colony_plan with forceModel: true overrides configured slot cleanly
    const planForced = await client.callTool("colony_plan", {
      conversationId: "conv-t14-a",
      engine: "native",
      model: "gemini-4-carbon-high",
      forceModel: true,
      spec: "Architecture spec forced"
    });
    assert.equal(planForced.isError, false);
    assert.equal(planForced.data.model, "gemini-4-carbon-high");
    assert.equal(planForced.data.appliedConfigOverride, undefined);

    // Cross-engine verifier slot isolation: verifier+codex -> verifier-codex (NOT verifier-native)
    const spVerifierCodex = await client.callTool("colony_spawn", {
      conversationId: "conv-t14-a",
      name: "v-codex",
      role: "verifier",
      engine: "codex",
      model: "gpt-6.1-sol",
      sandbox: "read-only",
      brief: "Cross-engine verify MOCK_SESSION=thr-t14-vc MOCK_SLEEP_MS=10",
      wait: true
    });
    assert.equal(spVerifierCodex.isError, false);
    assert.equal(spVerifierCodex.data.ant.engine, "codex");
    assert.equal(spVerifierCodex.data.ant.model, "gpt-6.2-sol");
    assert.deepEqual(spVerifierCodex.data.appliedConfigOverride, {
      from: "codex:gpt-6.1-sol",
      to: "codex:gpt-6.2-sol",
      stageId: "verifier-codex"
    });

    const spVerifierNative = await client.callTool("colony_spawn", {
      conversationId: "conv-t14-a",
      name: "v-native",
      role: "verifier",
      engine: "native",
      model: "gemini-4-hydrogen-high",
      brief: "Native verify"
    });
    assert.equal(spVerifierNative.isError, false);
    assert.equal(spVerifierNative.data.ant.engine, "native");
    assert.equal(spVerifierNative.data.ant.model, "claude-opus-5-5");
    assert.deepEqual(spVerifierNative.data.appliedConfigOverride, {
      from: "native:gemini-4-hydrogen-high",
      to: "native:claude-opus-5-5",
      stageId: "verifier-native"
    });

    // colony_spawn with forceModel: true overrides configured coder-codex
    const spForcedCoder = await client.callTool("colony_spawn", {
      conversationId: "conv-t14-a",
      name: "coder-forced",
      role: "coder-sol",
      engine: "codex",
      model: "gpt-6.2-sol",
      forceModel: true,
      sandbox: "read-only",
      brief: "Forced coder MOCK_SESSION=thr-t14-cf MOCK_SLEEP_MS=10",
      wait: true
    });
    assert.equal(spForcedCoder.isError, false);
    assert.equal(spForcedCoder.data.ant.model, "gpt-6.2-sol");
    assert.equal(spForcedCoder.data.appliedConfigOverride, undefined);

    // Ephemeral codex run passes --ephemeral and does not persist session_id
    const spEphem = await client.callTool("colony_spawn", {
      conversationId: "conv-t14-a",
      name: "ephem-ant",
      role: "coder-sol",
      engine: "codex",
      model: "gpt-6.1-sol",
      sandbox: "read-only",
      ephemeral: true,
      brief: "Ephemeral probe MOCK_SLEEP_MS=10",
      wait: true
    });
    assert.equal(spEphem.isError, false);
    const ephemOut = JSON.parse(spEphem.data.content);
    assert.ok(ephemOut.argv.includes("--ephemeral"), "ephemeral=true must pass --ephemeral to codex CLI");
    assert.equal(spEphem.data.ant.session_id, "", "ephemeral=true must skip persisting session_id");

    // Dormant coder-old (gpt-6.2-sol) vs updated coder-codex (gpt-6.1-sol) emits configDriftHint while keeping warm cache
    const sendDrift = await client.callTool("colony_send", {
      conversationId: "conv-t14-a",
      to: "coder-old",
      message: "Follow-up delta MOCK_SESSION=thr-t14-old MOCK_SLEEP_MS=10",
      wait: true
    });
    assert.equal(sendDrift.isError, false);
    assert.ok(sendDrift.data.configUpdatedAt > 0);
    assert.match(sendDrift.data.configDriftHint || "", /coder-codex/);
    assert.match(sendDrift.data.configDriftHint || "", /gpt-6\.1-sol/);
    assert.equal(sendDrift.data.resumedSession, true);
    assert.equal(sendDrift.data.promptCachePreserved, true);

    // Coordinator kind='done' triggers background mock codex archive; subsequent colony_send triggers serial unarchive
    const finishPost = await client.callTool("colony_post", {
      conversationId: "conv-t14-a",
      sender: "coordinator",
      channel: "main",
      kind: "done",
      content: "Colony complete."
    });
    assert.equal(finishPost.isError, false);

    const pollArchiveEnd = Date.now() + 2500;
    let archivedLogged = false;
    while (Date.now() < pollArchiveEnd) {
      const entries = readArchiveLog();
      if (entries.some((a) => a[0] === "archive" && a[1] === "thr-t14-old")) {
        archivedLogged = true;
        const stCheck = await client.callTool("colony_status", { conversationId: "conv-t14-a" });
        const cOld = stCheck.data.ants.find((a) => a.name === "coder-old");
        if (Number(cOld?.codex_archived || 0) === 1) break;
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(archivedLogged, true, "coordinator kind='done' must invoke mock codex archive in background");
    const stArchived = await client.callTool("colony_status", { conversationId: "conv-t14-a" });
    assert.equal(stArchived.data.ants.find((a) => a.name === "coder-old")?.codex_archived, 1);

    const sendUnarchive = await client.callTool("colony_send", {
      conversationId: "conv-t14-a",
      to: "coder-old",
      message: "Reopen after archive MOCK_SESSION=thr-t14-old MOCK_SLEEP_MS=10",
      wait: true
    });
    assert.equal(sendUnarchive.isError, false);
    assert.equal(sendUnarchive.data.ant.codex_archived, 0, "colony_send must clear codex_archived after serial unarchive");
    assert.ok(
      readArchiveLog().some((a) => a[0] === "unarchive" && a[1] === "thr-t14-old"),
      "colony_send on archived Codex ant must invoke mock codex unarchive before resume"
    );

    assert.equal(Buffer.byteLength(client.stderrText, "utf8"), 0, `Wave 5 MCP emitted stderr: ${client.stderrText}`);
  } finally {
    await client.close();
  }

  // 14e. Sidecar handleRoleConfigUpdate & getStatePayload (codexAutoArchive + saveAsDefault) + index.html contracts
  process.env.ANT_COLONY_DB_PATH = mcpDbPath;
  process.env.ANT_COLONY_SKIP_LIVE_QUOTA = "1";
  process.env.CODEX_HOME = emptyCodexHome;
  resetQuotaMemoryCache();
  closeRuntimeStore();

  const initialSidecar = getStatePayload({ conversationId: "conv-t14-a" }, { mode: "sidecar" });
  assert.equal(initialSidecar.codexAutoArchive, true, "codexAutoArchive must default to true");

  const localSidecarUpdate = handleRoleConfigUpdate(
    {
      conversationId: "conv-t14-a",
      codexAutoArchive: false,
      saveAsDefault: false,
      roles: {
        architect: { engine: "native", model: "gemini-4-argon-high", effort: "high" }
      }
    },
    { mode: "sidecar" }
  );
  assert.equal(localSidecarUpdate.ok, true);
  assert.equal(localSidecarUpdate.codexAutoArchive, false);

  const afterLocalState = getStatePayload({ conversationId: "conv-t14-a" }, { mode: "sidecar" });
  assert.equal(afterLocalState.codexAutoArchive, false);
  assert.equal(afterLocalState.roleConfig.roles.architect.model, "gemini-4-argon-high");

  const globalUnchangedState = getStatePayload({ conversationId: "conv-t14-global" }, { mode: "sidecar" });
  assert.equal(
    globalUnchangedState.roleConfig.roles.architect.model,
    "gemini-4-neon-high",
    "Sidecar saveAsDefault=false must NOT overwrite global template"
  );

  const globalSidecarUpdate = handleRoleConfigUpdate(
    {
      conversationId: "conv-t14-a",
      codexAutoArchive: true,
      saveAsDefault: true,
      roles: {
        architect: { engine: "native", model: "claude-sonnet-5.5", effort: "high" }
      }
    },
    { mode: "sidecar" }
  );
  assert.equal(globalSidecarUpdate.ok, true);
  assert.equal(globalSidecarUpdate.codexAutoArchive, true);
  assert.equal(getStatePayload({ conversationId: "conv-t14-a" }, { mode: "sidecar" }).codexAutoArchive, true);
  closeRuntimeStore();

  const checkGlobalStore = new ColonyStore(mcpDbPath);
  try {
    assert.equal(
      checkGlobalStore.getGlobalRoleConfig().roles.architect.model,
      "claude-sonnet-5-5",
      "Sidecar saveAsDefault=true must normalize legacy claude-sonnet-5.5 to claude-sonnet-5-5"
    );
  } finally {
    checkGlobalStore.close();
  }

  // index.html Config UI + zero-external-link + zero wdth|ROND + frosted blur + 2.5D skin checks
  const indexHtml = fs.readFileSync(SIDECAR_HTML_PATH, "utf8");
  const scriptMatch = indexHtml.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch && scriptMatch[1].length > 1000, "index.html must contain inline script");
  new vm.Script(scriptMatch[1], { filename: "sidecars/colony-board/index.html" });

  assert.match(indexHtml, /data-cfg-opt="codexAutoArchive"/, "index.html must expose codexAutoArchive toggle");
  assert.match(indexHtml, /data-cfg-opt="saveAsDefault"/, "index.html must expose saveAsDefault toggle");
  assert.match(indexHtml, /保存后下次派活立即按此表路由/, "index.html must show immediate routing hint copy");
  assert.doesNotMatch(indexHtml, /https?:\/\//i, "index.html must contain zero http(s):// external URLs");
  assert.doesNotMatch(indexHtml, /@import\b/i, "index.html must contain zero @import statements");
  assert.doesNotMatch(indexHtml, /url\(\s*["']?\/\//i, "index.html must contain zero protocol-relative url(//)");
  assert.doesNotMatch(indexHtml, /\b(?:wdth|ROND)\b/, "index.html must contain zero wdth/ROND variable font axes");
  assert.match(
    indexHtml,
    /\.app-glass-sheet\s*\{[\s\S]*?backdrop-filter:\s*(?:blur\(|var\(--ac-canvas-blur\))/,
    ".app-glass-sheet must keep backdrop-filter blur"
  );
  assert.match(indexHtml, /--ac-canvas-blur:\s*blur\(/, "--ac-canvas-blur must define blur(...)");
  assert.match(indexHtml, /id="parallaxStage"/, "index.html must preserve #parallaxStage");
  for (const skin of ["frosted", "lumina", "aegis", "mochi", "tactile", "cyber", "tokusatsu", "meadow", "avengers"]) {
    assert.ok(indexHtml.includes(`"${skin}"`), `index.html must preserve skin '${skin}'`);
  }
});

test("15. v1.4.0 Full-Stack Regression (expertTitle, two-step model/effort, presets, cache safety, null-quota guard, tiered timeout/persistent, codex:image_gen, app-server fallback, Sidecar/UI/HUD)", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ant-colony-v140-reg-"));
  const isoCodexHome = path.join(tmpDir, "isolated-codex-home");
  fs.mkdirSync(isoCodexHome, { recursive: true });
  const prevEnv = {
    ANT_COLONY_DB_PATH: process.env.ANT_COLONY_DB_PATH,
    ANT_COLONY_SKIP_LIVE_QUOTA: process.env.ANT_COLONY_SKIP_LIVE_QUOTA,
    CODEX_HOME: process.env.CODEX_HOME,
    CODEX_INSTALL_DIR: process.env.CODEX_INSTALL_DIR,
    DSH_INSTALL_DIR: process.env.DSH_INSTALL_DIR,
    CODEX_TRANSPORT: process.env.CODEX_TRANSPORT
  };
  const restoreEnv = () => {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  t.after(() => {
    closeRuntimeStore();
    resetQuotaMemoryCache();
    clearCliStatusCache();
    restoreEnv();
    cleanupTempDir(tmpDir);
  });

  // 15.1 routing.mjs: expertTitle, split/compose, presets, dynamic Codex catalog, legacy migration, dual image-gen
  assert.equal(ROLE_EXPERT_TITLES.coordinator, "总控架构蚁后");
  assert.equal(ROLE_EXPERT_TITLES["coder-sol"], "核心编码专家");
  assert.equal(ROLE_EXPERT_TITLES["image-gen"], "视觉生图专家");
  assert.equal(sanitizeExpertTitle("  架构\n规划\t专家\u0007  "), "架构 规划 专家");
  assert.equal(Array.from(sanitizeExpertTitle("一二三四五六七八九十一二三四五六七八九十多余字符")).length, 20);
  assert.equal(resolveExpertTitle("coder-sol"), "核心编码专家");
  assert.equal(resolveExpertTitle("coder-sol", "并发调度专家"), "并发调度专家");
  assert.equal(resolveExpertTitle("poster-gen"), "视觉生图专家");
  assert.equal(resolveExpertTitle("unknown-custom"), "专业协作专家");

  assert.deepEqual(splitNativeModelId("claude-opus-5.5"), { baseModel: "claude-opus-5-5", effort: "" });
  assert.deepEqual(splitNativeModelId("claude-sonnet-5.5", "high"), { baseModel: "claude-sonnet-5-5", effort: "high" });
  assert.deepEqual(splitNativeModelId("gemini-4-neon-xhigh"), { baseModel: "gemini-4-neon", effort: "xhigh" });
  assert.deepEqual(splitNativeModelId("gemini-helium-medium"), { baseModel: "gemini-helium", effort: "medium" });
  assert.deepEqual(splitNativeModelId("gemini-3.8-flash-high"), { baseModel: "gemini-3.8-flash", effort: "" });
  assert.equal(composeNativeModelId("claude-opus-5.5", "high"), "claude-opus-5-5");
  assert.equal(composeNativeModelId("gemini-4-neon", "xhigh"), "gemini-4-neon-xhigh");
  assert.equal(composeNativeModelId("gemini-helium", "low"), "gemini-helium-low");
  assert.equal(composeNativeModelId("gemini-helium", "persistent"), "gemini-helium-xhigh");
  assert.equal(composeNativeModelId("image-generator", "high"), "image-generator");

  // Presets: economy = high (NO Astra anywhere), performance = flagship
  for (const [slotId, cfg] of Object.entries(RECOMMENDED_PRESETS.economy)) {
    assert.doesNotMatch(cfg.model, /astra/i, `economy slot '${slotId}' must NEVER default to Astra`);
    if (cfg.engine !== "dsh" && slotId !== "image-gen") {
      assert.equal(cfg.effort, "high", `economy slot '${slotId}' must default to 'high' effort`);
    }
  }
  assert.equal(RECOMMENDED_PRESETS.economy.architect.model, "gemini-4-neon-high");
  assert.equal(RECOMMENDED_PRESETS.performance.architect.model, "gemini-4-carbon-high");
  assert.equal(RECOMMENDED_PRESETS.performance["coder-native"].model, "gemini-4-neon-xhigh");
  assert.equal(RECOMMENDED_PRESETS.performance["coder-codex"].model, "gpt-6.3-astra");
  assert.equal(RECOMMENDED_PRESETS.performance["verifier-native"].model, "claude-opus-5-5");
  assert.equal(RECOMMENDED_PRESETS.performance["vision-ui"].effort, "xhigh");
  assert.deepEqual(RECOMMENDED_CHOICES_BY_MODE.economy["image-gen"], ["native:image-generator", "codex:image_gen"]);
  assert.deepEqual(RECOMMENDED_CHOICES_BY_MODE.performance["image-gen"], ["native:image-generator", "codex:image_gen"]);

  // Dynamic models_cache.json in isolated CODEX_HOME
  process.env.CODEX_HOME = isoCodexHome;
  fs.writeFileSync(
    path.join(isoCodexHome, "models_cache.json"),
    JSON.stringify({
      models: [
        {
          slug: "gpt-6.3-astra",
          display_name: "GPT-6.3-Astra",
          context_window: 272000,
          default_reasoning_level: "low",
          supported_reasoning_levels: ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"]
        },
        {
          slug: "gpt-6.2-sol",
          display_name: "GPT-6.2-Sol",
          context_window: 500000,
          default_reasoning_level: "high",
          supported_reasoning_levels: ["low", "medium", "high", "xhigh"]
        }
      ]
    }),
    "utf8"
  );
  const dynCodex = loadCodexModelCatalog();
  const astraItem = dynCodex.find((m) => m.slug === "gpt-6.3-astra");
  assert.ok(astraItem && astraItem.highCost === true, "gpt-6.3-astra must be flagged highCost");
  assert.ok(astraItem.efforts.includes("persistent"), "dynamic catalog must preserve persistent effort");
  assert.equal(astraItem.defaultEffort, "low");

  const fullCatalog = getConfigurableModelCatalog(dynCodex);
  const codexImgItem = fullCatalog.find((m) => m.engine === "codex" && m.model === "image_gen");
  assert.ok(codexImgItem && codexImgItem.hostedSubModel === true && codexImgItem.efforts.length === 0);
  assert.ok(fullCatalog.some((m) => m.engine === "native" && m.model === "image-generator" && m.hostedSubModel === true));
  assert.ok(fullCatalog.some((m) => m.engine === "native" && m.baseModel === "gemini-helium"));

  // Legacy role_config_json read-time zero-loss migration
  const migratedCfg = normalizeRoleConfig(
    {
      mode: "economy",
      roles: {
        architect: { engine: "native", model: "claude-opus-5.5", effort: "xhigh" },
        "coder-native": { engine: "native", model: "gemini-4-argon-high", effort: "high" },
        "verifier-native": { engine: "native", model: "claude-sonnet-5.5" },
        "image-gen": { engine: "codex", model: "image_gen", effort: "high" }
      }
    },
    { codexCatalog: dynCodex }
  );
  assert.equal(migratedCfg.roles.architect.model, "claude-opus-5-5");
  assert.equal(migratedCfg.roles.architect.effort, "high", "unsupported claude xhigh must clamp to high");
  assert.equal(migratedCfg.roles["coder-native"].model, "gemini-4-argon-high", "legacy custom model preserved");
  assert.equal(migratedCfg.roles["verifier-native"].model, "claude-sonnet-5-5");
  assert.equal(migratedCfg.roles["image-gen"].engine, "codex");
  assert.equal(migratedCfg.roles["image-gen"].model, "image_gen");
  assert.equal(migratedCfg.roles["image-gen"].effort, "");

  // Dual image-gen exempt from low-quota text fallback
  const exhaustedQuotas = {
    antigravity: {
      available: true,
      gemini: { primaryRemainingPct: 1, weeklyRemainingPct: 1, effectiveRemainingPct: 1 },
      claude: { primaryRemainingPct: 1, weeklyRemainingPct: 1, effectiveRemainingPct: 1 }
    },
    codex: { installed: true, usable: true, primaryRemainingPct: 1, secondaryRemainingPct: 1, effectiveRemainingPct: 1 },
    dsh: { status: "quota_exceeded", installed: true }
  };
  for (const [eng, mod] of [["native", "image-generator"], ["codex", "image_gen"]]) {
    const res = resolveModelWithQuotaFallback({
      stageId: "image-gen",
      role: "image-gen",
      engine: eng,
      model: mod,
      quotas: exhaustedQuotas,
      lowQuotaFallback: true
    });
    assert.equal(res.replaced, false, `${eng}:${mod} must be exempt from low-quota text fallback`);
    assert.equal(res.engine, eng);
    assert.equal(res.model, mod);
  }

  // 15.2 store.mjs: idempotent migration + token accumulation + expert_title persistence
  const dbPath = path.join(tmpDir, "v140.db");
  const legacyRaw = new DatabaseSync(dbPath);
  legacyRaw.exec(`
    CREATE TABLE colonies (
      id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL DEFAULT '', title TEXT NOT NULL, goal TEXT NOT NULL DEFAULT '',
      cwd TEXT NOT NULL DEFAULT '', max_codex_concurrency INTEGER NOT NULL DEFAULT 3, status TEXT NOT NULL DEFAULT 'active',
      role_config_json TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE ants (
      colony_id TEXT NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL, engine TEXT NOT NULL, model TEXT NOT NULL,
      effort TEXT NOT NULL DEFAULT '', sandbox TEXT NOT NULL DEFAULT 'read-only', cwd TEXT NOT NULL DEFAULT '',
      worktree INTEGER NOT NULL DEFAULT 0, channel TEXT NOT NULL DEFAULT 'main', state TEXT NOT NULL DEFAULT 'idle',
      session_id TEXT NOT NULL DEFAULT '', turns INTEGER NOT NULL DEFAULT 0, total_tokens INTEGER NOT NULL DEFAULT 0,
      last_duration_ms INTEGER NOT NULL DEFAULT 0, last_error TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (colony_id, name)
    );
    CREATE TABLE messages (
      colony_id TEXT NOT NULL, seq INTEGER NOT NULL, channel TEXT NOT NULL DEFAULT 'main', sender TEXT NOT NULL,
      sender_engine TEXT NOT NULL DEFAULT '', sender_model TEXT NOT NULL DEFAULT '', recipient TEXT NOT NULL DEFAULT 'all',
      kind TEXT NOT NULL DEFAULT 'post', summary TEXT NOT NULL DEFAULT '', content TEXT NOT NULL,
      refs_json TEXT NOT NULL DEFAULT '[]', duration_ms INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL,
      PRIMARY KEY (colony_id, seq)
    );
    INSERT INTO colonies (id, conversation_id, title, role_config_json, created_at, updated_at)
    VALUES ('col-leg', 'conv-leg', 'Legacy', '{"mode":"economy","roles":{"architect":{"engine":"native","model":"claude-opus-5.5","effort":"high"}}}', 1000, 1000);
    INSERT INTO ants (colony_id, name, role, engine, model, state, created_at, updated_at)
    VALUES ('col-leg', 'old-coder', 'coder-sol', 'codex', 'gpt-6.2-sol', 'done', 1000, 1000);
  `);
  legacyRaw.close();

  const s1 = new ColonyStore(dbPath);
  const antCols = s1.db.prepare("PRAGMA table_info(ants)").all().map((c) => c.name);
  const msgCols = s1.db.prepare("PRAGMA table_info(messages)").all().map((c) => c.name);
  for (const col of ["expert_title", "input_tokens", "cached_input_tokens", "reasoning_tokens"]) {
    assert.ok(antCols.includes(col), `ants missing migrated column '${col}'`);
  }
  for (const col of ["input_tokens", "cached_input_tokens", "reasoning_tokens"]) {
    assert.ok(msgCols.includes(col), `messages missing migrated column '${col}'`);
  }
  assert.equal(s1.getColony("col-leg").role_config_json.includes("claude-opus-5.5"), true, "raw legacy JSON untouched on disk");
  s1.upsertAnt({
    colonyId: "col-leg",
    name: "exp-worker",
    role: "coder-sol",
    engine: "codex",
    model: "gpt-6.2-sol",
    expertTitle: "事务引擎\n专家",
    state: "working"
  });
  s1.upsertAnt({
    colonyId: "col-leg",
    name: "exp-worker",
    role: "coder-sol",
    engine: "codex",
    model: "gpt-6.2-sol",
    expertTitle: "",
    state: "done"
  });
  s1.updateAntState("col-leg", "exp-worker", {
    addTokens: 1000,
    addInputTokens: 600,
    addCachedInputTokens: 450,
    addReasoningTokens: 120
  });
  s1.updateAntState("col-leg", "exp-worker", {
    addTokens: 500,
    addInputTokens: 400,
    addCachedInputTokens: 200,
    addReasoningTokens: 80
  });
  const postedTok = s1.postMessage({
    colonyId: "col-leg",
    channel: "code",
    sender: "exp-worker",
    content: "cache metrics msg",
    inputTokens: 400,
    cachedInputTokens: 200,
    reasoningTokens: 80
  });
  assert.equal(postedTok.input_tokens ?? postedTok.inputTokens, 400);
  assert.equal(postedTok.cached_input_tokens ?? postedTok.cachedInputTokens, 200);
  assert.equal(postedTok.reasoning_tokens ?? postedTok.reasoningTokens, 80);
  s1.close();

  // Re-open to verify idempotency & persistence
  const s2 = new ColonyStore(dbPath);
  const expAnt = s2.getAnt("col-leg", "exp-worker");
  assert.equal(expAnt.expert_title, "事务引擎 专家", "empty re-upsert must not wipe existing expert_title");
  assert.equal(expAnt.total_tokens, 1500);
  assert.equal(expAnt.input_tokens, 1000);
  assert.equal(expAnt.cached_input_tokens, 650);
  assert.equal(expAnt.reasoning_tokens, 200);

  // 15.3 quota.mjs: all-null fetch does not overwrite valid cache & uses 15s short cooldown; poisoned DB row does not lock 5m
  assert.equal(QUOTA_FAILURE_TTL_MS, 15_000);
  const qNow = Date.now();
  s2.setQuotaCache(
    "antigravity",
    {
      available: true,
      source: "live",
      stale: false,
      updatedAt: qNow - 400_000,
      gemini: { mode: "percent", remainingPct: 72, effectiveRemainingPct: 72, status: "ok" },
      claude: { mode: "percent", remainingPct: 64, effectiveRemainingPct: 64, status: "ok" }
    },
    qNow - 400_000
  );
  s2.setQuotaCache(
    "codex",
    {
      mode: "percent",
      available: true,
      source: "live",
      stale: false,
      primaryRemainingPct: 81,
      secondaryRemainingPct: 88,
      effectiveRemainingPct: 81,
      updatedAt: qNow - 400_000,
      status: "ok"
    },
    qNow - 400_000
  );
  process.env.ANT_COLONY_SKIP_LIVE_QUOTA = "1";
  resetQuotaMemoryCache();
  const afterFail = await refreshQuotas(s2, { force: true, timeoutMs: 500 });
  assert.equal(afterFail.antigravity.gemini.effectiveRemainingPct, 72, "all-null fetch must NOT overwrite valid Gemini cache");
  assert.equal(afterFail.codex.effectiveRemainingPct, 81, "all-null fetch must NOT overwrite valid Codex cache");
  assert.ok(afterFail.updatedAt <= qNow - 390_000, "all-null fetch must NOT forge a fresh updatedAt");

  // Poisoned all-null SQLite cache row with fresh updated_at must NOT be treated as fresh 5m cache
  const poisonDbPath = path.join(tmpDir, "poison-quota.db");
  const ps = new ColonyStore(poisonDbPath);
  const pNow = Date.now();
  ps.setQuotaCache(
    "antigravity",
    {
      available: false,
      source: "unavailable",
      stale: true,
      gemini: { effectiveRemainingPct: null },
      claude: { effectiveRemainingPct: null }
    },
    pNow
  );
  ps.setQuotaCache(
    "codex",
    {
      available: false,
      source: "unavailable",
      stale: true,
      primaryRemainingPct: null,
      secondaryRemainingPct: null,
      effectiveRemainingPct: null
    },
    pNow
  );
  resetQuotaMemoryCache();
  const poisonedSnap = getCachedQuotas(ps);
  assert.equal(poisonedSnap.antigravity.stale, true, "poisoned all-null antigravity quota row must stay stale");
  assert.equal(poisonedSnap.codex.stale, true, "poisoned all-null codex quota row must stay stale");
  const triggeredDespitePoison = triggerQuotaRefresh(ps, { force: false, timeoutMs: 500 });
  assert.equal(triggeredDespitePoison, true, "poisoned all-null quota row must NOT lock 5m fresh cache");
  const shortCooldownCheck = await refreshQuotas(ps, { force: false, timeoutMs: 500 });
  assert.equal(shortCooldownCheck.antigravity.gemini.effectiveRemainingPct, null);
  assert.equal(shortCooldownCheck.antigravity.stale, true);
  assert.equal(shortCooldownCheck.codex.stale, true);
  // Immediately after all-null refresh, 15s short cooldown suppresses thrashing
  assert.equal(triggerQuotaRefresh(ps, { force: false, timeoutMs: 500 }), false, "15s failure cooldown should suppress immediate retry");
  ps.close();
  s2.close();

  // 15.4 runners.mjs & app-server-client.mjs
  assert.deepEqual(
    ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"].map((e) => resolveEffortIdleTimeoutSec(e)),
    [180, 300, 480, 600, 720, 900, 900]
  );
  assert.equal(computeKillRecommendation(100, "persistent"), "DO_NOT_KILL (active)");
  assert.equal(computeKillRecommendation(500, "persistent"), "WARN_SLOW");
  assert.equal(computeKillRecommendation(900, "persistent"), "STALE");
  assert.equal(computeKillRecommendation(300, "high"), "WARN_SLOW");
  assert.equal(computeKillRecommendation(480, "high"), "STALE");
  assert.equal(stepDownEffortOnTimeout("persistent"), "ultra");
  assert.equal(stepDownEffortOnTimeout("ultra"), "max");
  assert.equal(stepDownEffortOnTimeout("max"), "xhigh");
  assert.equal(stepDownEffortOnTimeout("xhigh"), "high");
  assert.equal(stepDownEffortOnTimeout("high"), "medium");

  assert.equal(isCodexImageGenModel("codex", "image_gen"), true);
  assert.equal(isCodexImageGenModel("native", "image-generator"), false);
  const imgPrefix1 = buildCodexImageGenPromptPrefix(1700000000000);
  const imgPrefix2 = buildCodexImageGenPromptPrefix(1700000000000);
  assert.match(imgPrefix1, /image_gen/);
  assert.match(imgPrefix1, /ant-colony-img-\d{14}-[a-z0-9]+\.png/);
  assert.notEqual(imgPrefix1, imgPrefix2, "image_gen suggested filename must be unique");

  const parsedTok = parseCodexJsonlOutput(
    [
      JSON.stringify({ type: "thread.started", thread_id: "thr-tok-1" }),
      JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "ok" } }),
      JSON.stringify({
        type: "turn.completed",
        usage: {
          input_tokens: 1000,
          output_tokens: 200,
          cached_input_tokens: 750,
          output_tokens_details: { reasoning_tokens: 110 }
        }
      }),
      JSON.stringify({
        type: "turn.completed",
        usage: {
          input_tokens: 500,
          output_tokens: 100,
          input_tokens_details: { cached_tokens: 250 },
          reasoning_tokens: 40
        }
      })
    ].join("\n"),
    ""
  );
  assert.equal(parsedTok.sessionId, "thr-tok-1");
  assert.equal(parsedTok.totalTokens, 1800);
  assert.equal(parsedTok.inputTokens, 1500);
  assert.equal(parsedTok.cachedInputTokens, 1000);
  assert.equal(parsedTok.reasoningTokens, 150);

  // Mock codex.js for persistent no-retry, codex:image_gen args, and app-server fallback
  const mockCodexDir = path.join(tmpDir, "mock-codex-v14");
  const mockDshDir = path.join(tmpDir, "mock-dsh-v14");
  const mockCodexJs = path.join(mockCodexDir, "bin", "codex.js");
  const mockDshJs = path.join(mockDshDir, "lib", "bin.js");
  const attemptLog = path.join(tmpDir, "codex-attempts.jsonl");
  fs.mkdirSync(path.dirname(mockCodexJs), { recursive: true });
  fs.mkdirSync(path.dirname(mockDshJs), { recursive: true });
  fs.writeFileSync(
    mockCodexJs,
    `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "app-server") {
  let buf = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buf += chunk;
    const lines = buf.split(/\\r?\\n/);
    buf = lines.pop() || "";
    for (const line of lines) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (msg.method === "initialize") {
        const out = JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { server: "mock" } }) + "\\n";
        process.stdout.write(out.slice(0, 12));
        setTimeout(() => process.stdout.write(out.slice(12)), 5);
      } else if (msg.method === "thread/start") {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { threadId: "thr-as-1" } }) + "\\n");
      } else if (msg.method === "turn/start") {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { turn: { status: "started" } } }) + "\\n");
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "item/completed", params: { threadId: "thr-as-1", item: { type: "agent_message", text: "app-server-ok" } } }) + "\\n");
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "thr-as-1", usage: { input_tokens: 200, output_tokens: 50, cached_input_tokens: 150, reasoning_tokens: 25 } } }) + "\\n");
      } else if (msg.method === "test/hang") {
        // intentionally never reply to verify timeout
      } else if (msg.method === "test/crash") {
        process.exit(2);
      }
    }
  });
  return;
}
let stdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => { stdin += c; });
process.stdin.on("end", () => {
  fs.appendFileSync(${JSON.stringify(attemptLog)}, JSON.stringify({ args, len: stdin.length }) + "\\n", "utf8");
  if (stdin.includes("MOCK_PERSISTENT_HANG")) {
    process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "thr-persist-1" }) + "\\n");
    setTimeout(() => process.exit(0), 10000);
    return;
  }
  const isResume = args.includes("resume");
  if (!isResume) {
    process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "thr-v14-exec" }) + "\\n");
  }
  process.stdout.write(JSON.stringify({
    type: "item.completed",
    item: {
      type: "agent_message",
      text: JSON.stringify({
        args,
        hasImgGuard: stdin.includes("ant-colony-img-"),
        hasExpertHeader: stdin.includes("专家身份：SQL性能专家")
      })
    }
  }) + "\\n");
  process.stdout.write(JSON.stringify({
    type: "turn.completed",
    usage: { input_tokens: 300, output_tokens: 100, cached_input_tokens: 210, reasoning_tokens: 30 }
  }) + "\\n");
  process.exit(0);
});
`,
    "utf8"
  );
  fs.writeFileSync(mockDshJs, `process.exit(0);\n`, "utf8");
  process.env.CODEX_INSTALL_DIR = mockCodexDir;
  process.env.DSH_INSTALL_DIR = mockDshDir;
  clearCliStatusCache();

  // AppServerPool mock JSON-RPC (handshake, split chunk, timeout, crash)
  assert.equal(isAppServerEnabled({ CODEX_TRANSPORT: "app-server" }), true);
  assert.equal(isAppServerEnabled({ CODEX_TRANSPORT: "exec" }), false);
  const pool = new AppServerPool({ binPath: mockCodexJs, cwd: tmpDir, requestTimeoutMs: 600 });
  const tStart = await pool.request("thread/start", { cwd: tmpDir });
  assert.equal(tStart.threadId, "thr-as-1");
  await assert.rejects(() => pool.request("test/hang", {}, { timeoutMs: 250 }), /timed out/i);
  const crashSeen = new Promise((resolve) => pool.once("crash", resolve));
  pool.request("test/crash", {}, { timeoutMs: 500 }).catch(() => {});
  await crashSeen;
  assert.equal(pool.isAlive(), false);
  pool.close();

  // Runner persistent no-retry, image_gen guard, and app-server success + fallback to exec
  const rDbPath = path.join(tmpDir, "runner-v14.db");
  const rStore = new ColonyStore(rDbPath);
  const runnerCol = rStore.createColony({ id: "col-r14", title: "Runner v1.4", cwd: tmpDir });
  const runner = new ColonyRunner(rStore);
  try {
    // persistent effort must NOT auto-retry on idle timeout
    rStore.upsertAnt({
      colonyId: runnerCol.id,
      name: "persist-ant",
      role: "coder-sol",
      engine: "codex",
      model: "gpt-6.3-astra",
      effort: "persistent",
      sandbox: "read-only",
      cwd: tmpDir,
      state: "idle"
    });
    const beforeAttempts = fs.existsSync(attemptLog) ? fs.readFileSync(attemptLog, "utf8").trim().split(/\r?\n/).filter(Boolean).length : 0;
    const persistRes = await runner.runAntTurn({
      colonyId: runnerCol.id,
      name: "persist-ant",
      prompt: "MOCK_PERSISTENT_HANG",
      idleTimeoutMs: 350,
      maxTimeoutMs: 1200,
      allowAutoResume: true
    });
    assert.equal(persistRes.ok, false, "persistent hang must fail on idle timeout");
    assert.match(persistRes.error || "", /timed?\s*out/i);
    const afterAttempts = fs.readFileSync(attemptLog, "utf8").trim().split(/\r?\n/).filter(Boolean).length;
    assert.equal(afterAttempts - beforeAttempts, 1, "persistent effort must NOT auto-retry after timeout");

    // codex:image_gen requires workspace-write
    rStore.upsertAnt({
      colonyId: runnerCol.id,
      name: "img-ro",
      role: "image-gen",
      engine: "codex",
      model: "image_gen",
      effort: "",
      sandbox: "read-only",
      cwd: tmpDir,
      state: "idle"
    });
    const imgRoRes = await runner.runAntTurn({ colonyId: runnerCol.id, name: "img-ro", prompt: "Draw icon" });
    assert.equal(imgRoRes.ok, false, "codex:image_gen read-only must fail");
    assert.match(imgRoRes.error || "", /workspace-write/i);

    // codex:image_gen with workspace-write omits -m image_gen and injects unique filename prefix
    rStore.upsertAnt({
      colonyId: runnerCol.id,
      name: "img-rw",
      role: "image-gen",
      engine: "codex",
      model: "image_gen",
      effort: "",
      sandbox: "workspace-write",
      cwd: tmpDir,
      state: "idle"
    });
    const imgTurn = await runner.runAntTurn({ colonyId: runnerCol.id, name: "img-rw", prompt: "Draw ant logo" });
    assert.equal(imgTurn.ok, true, `codex:image_gen workspace-write failed: ${imgTurn.error || ""}`);
    const imgPayload = JSON.parse(imgTurn.content);
    assert.ok(!imgPayload.args.includes("-m") && !imgPayload.args.includes("image_gen"), "codex:image_gen must omit -m image_gen");
    assert.equal(imgPayload.hasImgGuard, true, "codex:image_gen must prepend unique filename guard");
    assert.equal(imgTurn.cachedInputTokens, 210);
    assert.equal(imgTurn.reasoningTokens, 30);

    // Opt-in CODEX_TRANSPORT=app-server executes via JSON-RPC, and broken pool falls back cleanly to exec
    process.env.CODEX_TRANSPORT = "app-server";
    rStore.upsertAnt({
      colonyId: runnerCol.id,
      name: "as-ant",
      role: "coder-sol",
      engine: "codex",
      model: "gpt-6.2-sol",
      effort: "high",
      sandbox: "read-only",
      cwd: tmpDir,
      state: "idle"
    });
    const asTurn = await runner.runAntTurn({ colonyId: runnerCol.id, name: "as-ant", prompt: "Hello app-server" });
    assert.equal(asTurn.ok, true, `app-server turn failed: ${asTurn.error || ""}`);
    assert.equal(asTurn.content, "app-server-ok");
    assert.equal(asTurn.cachedInputTokens, 150);

    runner._getAppServerPool = () => ({
      on() {},
      removeListener() {},
      async request() { throw new Error("simulated app-server failure"); },
      close() {}
    });
    const fbTurn = await runner.runAntTurn({ colonyId: runnerCol.id, name: "as-ant", prompt: "Fallback to exec" });
    assert.equal(fbTurn.ok, true, `app-server fallback turn failed: ${fbTurn.error || ""}`);
    const fbParsed = JSON.parse(fbTurn.content);
    assert.ok(fbParsed.args.includes("exec"), "app-server failure must seamlessly fall back to codex exec");
  } finally {
    delete process.env.CODEX_TRANSPORT;
    if (prevEnv.CODEX_TRANSPORT !== undefined) process.env.CODEX_TRANSPORT = prevEnv.CODEX_TRANSPORT;
    runner._appServerPool?.close?.();
    rStore.close();
  }

  // 15.5 mcp-server.mjs E2E (13 tools, v1.4.0, switch_model/send cache safety, effort drift, expertTitle, quotaRoutingAdvice, image_gen guard)
  const mcpDbPath = path.join(tmpDir, "mcp-v14.db");
  const client = new McpTestClient(mcpDbPath, {
    CODEX_INSTALL_DIR: mockCodexDir,
    DSH_INSTALL_DIR: mockDshDir,
    CODEX_HOME: isoCodexHome,
    CODEX_TRANSPORT: "exec"
  });
  try {
    const init = await client.request("initialize", { protocolVersion: "2024-11-05" });
    assert.equal(init.result.serverInfo.version, "1.5.0");
    client.notify("notifications/initialized");
    const tools = (await client.request("tools/list")).result.tools;
    assert.equal(tools.length, 13);
    assert.deepEqual(tools.map((x) => x.name), EXPECTED_TOOLS);

    await client.callTool("colony_init", {
      conversationId: "conv-v14-mcp",
      title: "v1.4.0 MCP E2E",
      cwd: tmpDir
    });
    await client.callTool("colony_configure", {
      conversationId: "conv-v14-mcp",
      mode: "economy",
      applyPreset: true,
      confirm: true,
      roles: {
        "coder-codex": { engine: "codex", model: "gpt-6.2-sol", effort: "high" }
      }
    });

    // Reject codex:image_gen without workspace-write
    const badImg = await client.callTool("colony_spawn", {
      conversationId: "conv-v14-mcp",
      name: "img-bad",
      role: "image-gen",
      engine: "codex",
      model: "image_gen",
      forceModel: true,
      sandbox: "read-only",
      brief: "Generate banner"
    });
    assert.equal(badImg.isError, true);
    assert.match(badImg.data.error, /workspace-write/i);

    // Spawn codex worker with custom expertTitle + verify quotaRoutingAdvice + contract header
    const sp = await client.callTool("colony_spawn", {
      conversationId: "conv-v14-mcp",
      name: "sql-ant",
      role: "coder-sol",
      expertTitle: "SQL性能专家",
      engine: "codex",
      model: "gpt-6.2-sol",
      effort: "high",
      sandbox: "read-only",
      taskTitle: "优化索引查询",
      brief: "Tune index query",
      wait: true
    });
    assert.equal(sp.isError, false);
    assert.ok(sp.data.quotaRoutingAdvice, "colony_spawn must return quotaRoutingAdvice");
    assert.equal(sp.data.ant.expertTitle, "SQL性能专家");
    assert.equal(JSON.parse(sp.data.content).hasExpertHeader, true, "codex first-dispatch stdin prompt must contain expertTitle role contract header");
    assert.equal(sp.data.ant.cachedInputTokens, 210);
    assert.equal(sp.data.ant.reasoningTokens, 30);

    // Spawn native probe sees expertTitle in roleConstraint AND reuseCandidates; colony_status exposes expertTitle & token breakdown
    const probe = await client.callTool("colony_spawn", {
      conversationId: "conv-v14-mcp",
      name: "probe-native",
      role: "coder-sol",
      expertTitle: "架构审查专家",
      engine: "native",
      model: "gemini-4-neon-high",
      forceModel: true,
      brief: "Probe reuse"
    });
    assert.match(probe.data.roleConstraint || "", /专家身份：架构审查专家/, "native colony_spawn must return expertTitle in roleConstraint");
    const rc = (probe.data.reuseCandidates || []).find((c) => c.name === "sql-ant");
    assert.equal(rc?.expertTitle, "SQL性能专家");
    const st = await client.callTool("colony_status", { conversationId: "conv-v14-mcp" });
    const sqlStatus = st.data.ants.find((a) => a.name === "sql-ant");
    assert.equal(sqlStatus.expertTitle, "SQL性能专家");
    assert.equal(sqlStatus.cachedInputTokens, 210);

    // Effort drift detected in configDriftHint
    await client.callTool("colony_configure", {
      conversationId: "conv-v14-mcp",
      mode: "economy",
      confirm: true,
      roles: {
        "coder-codex": { engine: "codex", model: "gpt-6.2-sol", effort: "xhigh" }
      }
    });
    const sendDrift = await client.callTool("colony_send", {
      conversationId: "conv-v14-mcp",
      to: "sql-ant",
      message: "Keep same effort",
      wait: true
    });
    assert.match(sendDrift.data.configDriftHint || "", /xhigh/, "configDriftHint must detect effort drift");
    assert.equal(sendDrift.data.promptCachePreserved, true);

    // No-op switch_model preserves session_id & promptCachePreserved: true
    const swNoop = await client.callTool("colony_switch_model", {
      conversationId: "conv-v14-mcp",
      name: "sql-ant",
      model: "gpt-6.2-sol",
      effort: "high"
    });
    assert.equal(swNoop.data.sessionReset, false);
    assert.equal(swNoop.data.promptCachePreserved, true);

    // Active effort change in colony_switch_model clears session_id & promptCachePreserved: false
    const swEffort = await client.callTool("colony_switch_model", {
      conversationId: "conv-v14-mcp",
      name: "sql-ant",
      model: "gpt-6.2-sol",
      effort: "xhigh"
    });
    assert.equal(swEffort.data.sessionReset, true);
    assert.equal(swEffort.data.promptCachePreserved, false);
    assert.equal(swEffort.data.ant.session_id, "");

    // Re-seed session then active model change clears session_id
    await client.callTool("colony_send", {
      conversationId: "conv-v14-mcp",
      to: "sql-ant",
      message: "Reseed session",
      wait: true
    });
    const swModel = await client.callTool("colony_switch_model", {
      conversationId: "conv-v14-mcp",
      name: "sql-ant",
      model: "gpt-6.1-sol"
    });
    assert.equal(swModel.data.sessionReset, true);
    assert.equal(swModel.data.promptCachePreserved, false);
    assert.equal(swModel.data.ant.session_id, "");

    // Active effort change in colony_send resets session & promptCachePreserved: false
    await client.callTool("colony_send", {
      conversationId: "conv-v14-mcp",
      to: "sql-ant",
      message: "Seed again",
      wait: true
    });
    const sendEffortChange = await client.callTool("colony_send", {
      conversationId: "conv-v14-mcp",
      to: "sql-ant",
      effort: "medium",
      message: "Change effort",
      wait: true
    });
    assert.equal(sendEffortChange.data.sessionReset, true);
    assert.equal(sendEffortChange.data.promptCachePreserved, false);

    assert.equal(Buffer.byteLength(client.stderrText, "utf8"), 0, `v1.4.0 MCP stderr: ${client.stderrText}`);
  } finally {
    await client.close();
  }

  // 15.6 Sidecar payloads (cacheStats.hitRatePct & expertTitle fallback) + UI/HUD/PS1 contracts
  const uiDbPath = path.join(tmpDir, "sidecar-v14.db");
  const uiStore = new ColonyStore(uiDbPath);
  const cFull = uiStore.createColony({ id: "col-ui-full", conversationId: "conv-ui-full", title: "Full Stats" });
  uiStore.upsertAnt({ colonyId: cFull.id, name: "a1", role: "coder-sol", engine: "codex", model: "gpt-6.2-sol", expertTitle: "", state: "working" });
  uiStore.updateAntState(cFull.id, "a1", { addInputTokens: 1000, addCachedInputTokens: 680, addReasoningTokens: 90, addTokens: 1200 });
  const cEmpty = uiStore.createColony({ id: "col-ui-empty", conversationId: "conv-ui-empty", title: "Empty Stats" });
  uiStore.close();

  process.env.ANT_COLONY_DB_PATH = uiDbPath;
  process.env.ANT_COLONY_SKIP_LIVE_QUOTA = "1";
  resetQuotaMemoryCache();
  closeRuntimeStore();

  const fullState = getStatePayload({ conversationId: "conv-ui-full" }, { mode: "sidecar" });
  assert.equal(fullState.cacheStats.inputTokens, 1000);
  assert.equal(fullState.cacheStats.cachedInputTokens, 680);
  assert.equal(fullState.cacheStats.reasoningTokens, 90);
  assert.equal(fullState.cacheStats.hitRatePct, 68);
  assert.equal(fullState.ants.find((a) => a.name === "a1")?.expertTitle, "核心编码专家");

  const emptyState = getStatePayload({ conversationId: "conv-ui-empty" }, { mode: "sidecar" });
  assert.equal(emptyState.cacheStats.hitRatePct, null);
  assert.equal(emptyState.colony.id, cEmpty.id);

  const hudFull = getHudStatePayload({ conversationId: "conv-ui-full" }, { mode: "sidecar" });
  assert.equal(hudFull.cacheStats.hitRatePct, 68);
  assert.equal(hudFull.ants.find((a) => a.name === "a1")?.expertTitle, "核心编码专家");
  closeRuntimeStore();

  const idxHtml = fs.readFileSync(SIDECAR_HTML_PATH, "utf8");
  const idxScript = idxHtml.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(idxScript);
  new vm.Script(idxScript[1], { filename: "sidecars/colony-board/index.html" });
  assert.match(idxHtml, /function getDedupedBaseCatalog\(/);
  assert.match(idxHtml, /role="radiogroup"/);
  assert.match(idxHtml, /<details class="cfg-advanced"/);
  assert.match(idxHtml, /cfgAdvancedOpen:\s*Boolean\(ui\.cfgAdvancedOpen\)/);
  assert.match(idxHtml, /⚠ 高耗/);
  assert.match(idxHtml, /宿主自动选版（免 Key）/);
  assert.match(idxHtml, /:root\[data-skin="tactile"\][^{]*\.cfg-effort-seg/);
  assert.doesNotMatch(idxHtml, /https?:\/\//i);
  assert.doesNotMatch(idxHtml, /@import\b/i);
  assert.doesNotMatch(idxHtml, /url\(\s*["']?\/\//i);
  assert.doesNotMatch(idxHtml, /\b(?:wdth|ROND)\b/);

  const hudHtml = fs.readFileSync(HUD_HTML_PATH, "utf8");
  const hudScript = hudHtml.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(hudScript);
  new vm.Script(hudScript[1], { filename: "sidecars/colony-board/hud.html" });
  assert.match(hudHtml, /hud-expert-tag/);

  // hud-host.ps1: UTF-8 BOM + 9-skin palette token check (full PS 5.1 AST & -SelfTest palettes=18 verified in Test 11d)
  const ps1Bytes = fs.readFileSync(HUD_HOST_PS1_PATH);
  assert.deepEqual([...ps1Bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf], "hud-host.ps1 must preserve UTF-8 BOM");
  const ps1Src = ps1Bytes.toString("utf8");
  for (const s of ["lumina", "aegis", "mochi"]) {
    assert.ok(ps1Src.includes(`"${s}"`), `hud-host.ps1 must support flagship skin '${s}'`);
  }
});

test("16. v1.5.0 Performance Engine, UX Upgrades & 3 Flagship Architectural UIs (storeRevision, withTransaction, backpressure, expired quota, stateRev/gzip/SSE, lumina/aegis/mochi)", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ant-colony-v150-reg-"));
  const isoCodexHome = path.join(tmpDir, "iso-codex-home");
  fs.mkdirSync(isoCodexHome, { recursive: true });
  const prevEnv = {
    ANT_COLONY_DB_PATH: process.env.ANT_COLONY_DB_PATH,
    ANT_COLONY_SKIP_LIVE_QUOTA: process.env.ANT_COLONY_SKIP_LIVE_QUOTA,
    CODEX_HOME: process.env.CODEX_HOME,
    CODEX_INSTALL_DIR: process.env.CODEX_INSTALL_DIR,
    DSH_INSTALL_DIR: process.env.DSH_INSTALL_DIR
  };

  try {
    // 16.1 ColonyStore v1.5.0: getStoreRevision(), nested withTransaction(), 4 new composite indexes & lightweight includeContent:false projection
    const dbPath = path.join(tmpDir, "store-v150.db");
    const store = new ColonyStore(dbPath);
    try {
      const rev0 = store.getStoreRevision();
      assert.match(rev0, /^\d+:\d+$/);
      const col = store.createColony({ id: "col-v150", conversationId: "conv-v150", title: "v1.5.0 Perf Suite", goal: "Verify perf & flagship UIs", cwd: tmpDir });
      const rev1 = store.getStoreRevision();
      assert.notEqual(rev1, rev0, "getStoreRevision must advance on local writes");

      // Verify all 9 hot-path indexes (5 classic + 4 new v1.5.0 composite indexes)
      const idxNames = store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((r) => r.name);
      for (const reqIdx of [
        "idx_messages_colony_channel_seq",
        "idx_ants_engine_state",
        "idx_ants_colony_engine",
        "idx_tasks_colony_assignee_updated",
        "idx_colonies_updated_at",
        "idx_ants_colony_created",
        "idx_tasks_colony_created",
        "idx_incidents_colony_rep",
        "idx_messages_colony_sender_seq"
      ]) {
        assert.ok(idxNames.includes(reqIdx), `Missing required SQLite index: ${reqIdx}`);
      }

      // Re-entrant withTransaction: inner rollback must roll back nested savepoint while keeping outer transaction intact
      store.withTransaction(() => {
        store.upsertAnt({ colonyId: col.id, name: "outer-ant", role: "coder-sol", engine: "codex", model: "gpt-6.2-sol", state: "idle" });
        assert.throws(() => {
          store.withTransaction(() => {
            store.upsertAnt({ colonyId: col.id, name: "inner-rolled-back", role: "coder-sol", engine: "codex", model: "gpt-6.2-sol", state: "idle" });
            throw new Error("abort-inner");
          });
        }, /abort-inner/);
      });
      assert.ok(store.getAnt(col.id, "outer-ant"), "Outer transaction write must commit");
      assert.equal(store.getAnt(col.id, "inner-rolled-back"), null, "Inner failed savepoint must roll back cleanly");

      // Lightweight includeContent: false column projection
      const hugeBody = "HUGE_PAYLOAD_" + "X".repeat(8000);
      store.postMessage({ colonyId: col.id, sender: "outer-ant", recipient: "coordinator", channel: "code", kind: "done", content: hugeBody, totalTokens: 500 });
      const projected = store.readBoard(col.id, { includeContent: false });
      assert.equal(projected.length, 1);
      assert.ok(projected[0].content.length <= 400, `Expected projected content <= 400 chars, got ${projected[0].content.length}`);
      const fullRead = store.readBoard(col.id, { includeContent: true });
      assert.equal(fullRead[0].content.length, hugeBody.length);
    } finally {
      store.close();
    }

    // 16.2 ColonyRunner _releaseCodexSlot strict backpressure enforcement & expired low-quota window self-healing
    const bpDbPath = path.join(tmpDir, "bp-v150.db");
    const bpStore = new ColonyStore(bpDbPath);
    const { codexDir, dshDir } = createMockCliInstallDirs(tmpDir);
    process.env.CODEX_INSTALL_DIR = codexDir;
    process.env.DSH_INSTALL_DIR = dshDir;
    process.env.CODEX_HOME = isoCodexHome;
    try {
      const bpCol = bpStore.createColony({ id: "col-bp", conversationId: "conv-bp", title: "Backpressure", cwd: tmpDir, maxCodexConcurrency: 3 });
      for (const n of ["c1", "c2", "c3", "c4"]) {
        bpStore.upsertAnt({ colonyId: bpCol.id, name: n, role: "coder-sol", engine: "codex", model: "gpt-6.2-sol", sandbox: "read-only", cwd: tmpDir, state: "idle" });
      }
      const bpRunner = new ColonyRunner(bpStore);
      // Force backpressure cap = 1 (2 consecutive failures)
      bpRunner.recordCodexFailure("429 rate limit");
      bpRunner.recordCodexFailure("429 rate limit");
      assert.equal(bpRunner.getMaxCodexConcurrency(bpCol.id), 1, "Backpressure must cap concurrency to 1");

      let peakActive = 0;
      const sampleTimer = setInterval(() => {
        peakActive = Math.max(peakActive, bpRunner.getSlotStats(bpCol.id).activeCodex);
      }, 15);
      sampleTimer.unref();
      try {
        const runs = await Promise.all([
          bpRunner.runAntTurn({ colonyId: bpCol.id, name: "c1", prompt: "Work MOCK_SLEEP_MS=80" }),
          bpRunner.runAntTurn({ colonyId: bpCol.id, name: "c2", prompt: "Work MOCK_SLEEP_MS=80" }),
          bpRunner.runAntTurn({ colonyId: bpCol.id, name: "c3", prompt: "Work MOCK_SLEEP_MS=80" })
        ]);
        assert.ok(runs.every((r) => r.ok), "Queued Codex ants must drain cleanly under backpressure=1");
        assert.ok(peakActive <= 1, `Expected activeCodex <= 1 under backpressure, got peak ${peakActive}`);
      } finally {
        clearInterval(sampleTimer);
        bpRunner.shutdownAll();
      }

      // Expired resetAt window self-healing in routing/quota
      const pastIso = new Date(Date.now() - 120_000).toISOString();
      bpStore.setQuotaCache("codex", {
        provider: "codex",
        status: "quota_exceeded",
        effectiveRemainingPct: 0,
        primaryRemainingPct: 0,
        primaryResetAt: pastIso,
        secondaryRemainingPct: 80,
        ordinaryUsageAllowed: false,
        updatedAt: Date.now() - 10_000
      });
      resetQuotaMemoryCache();
      const qCached = getCachedQuotas(bpStore, bpCol.id);
      assert.notEqual(qCached.codex.status, "quota_exceeded", "Expired primaryResetAt low-quota lock must self-heal");
      assert.ok((qCached.codex.effectiveRemainingPct ?? 100) >= 50, "Expired primary window must fall back to healthy secondary or neutral pct");
    } finally {
      bpStore.close();
    }

    // 16.3 Live MCP v1.5.0 Ergonomics: colony_status(compact:true) + upfront reuseCandidates, colony_wait openIncidents/waitAdvice/channel/recipient, colony_plan configuredArch fallback
    const mcpDbPath = path.join(tmpDir, "mcp-v150.db");
    const client = new McpTestClient(mcpDbPath, {
      CODEX_HOME: isoCodexHome,
      CODEX_INSTALL_DIR: codexDir,
      DSH_INSTALL_DIR: dshDir,
      ANT_COLONY_SKIP_LIVE_QUOTA: "1"
    });
    try {
      await client.request("initialize", { protocolVersion: "2024-11-05" });
      client.notify("notifications/initialized");
      const convId = "conv-v150-mcp";
      await client.callTool("colony_init", { conversationId: convId, title: "v1.5.0 MCP", goal: "Test ergonomics", cwd: tmpDir });
      await client.callTool("colony_configure", {
        conversationId: convId,
        mode: "economy",
        applyPreset: true,
        confirm: true
      });

      // colony_plan with omitted model respects confirmed economy architect ('gemini-4-neon-high') when live quota is absent
      const planAuto = await client.callTool("colony_plan", {
        conversationId: convId,
        goal: "Design v1.5.0 architecture"
      });
      assert.equal(planAuto.isError, false);
      assert.equal(planAuto.data.model, "gemini-4-neon-high", "colony_plan auto-selection must respect confirmed roleConfig architect");
      await client.callTool("colony_post", {
        conversationId: convId,
        sender: "architect",
        recipient: "coordinator",
        channel: "plan",
        kind: "plan",
        content: "Plan ready",
        markAntState: "done",
        nativeConvId: "native-conv-arch-150"
      });

      // Spawn a warm Codex ant so reuseCandidates is populated upfront in colony_status
      await client.callTool("colony_spawn", {
        conversationId: convId,
        name: "warm-coder",
        role: "coder-sol",
        expertTitle: "后端加速专家",
        engine: "codex",
        model: "gpt-6.2-sol",
        sandbox: "read-only",
        brief: "Audit SQL",
        wait: true
      });

      const fullStatus = await client.callTool("colony_status", { conversationId: convId });
      const compactStatus = await client.callTool("colony_status", { conversationId: convId, compact: true });
      assert.ok(Array.isArray(fullStatus.data.reuseCandidates) && fullStatus.data.reuseCandidates.some((r) => r.name === "warm-coder"), "colony_status must expose upfront reuseCandidates");
      assert.ok(
        JSON.stringify(compactStatus.data).length < JSON.stringify(fullStatus.data).length,
        "colony_status(compact: true) must shrink serialized payload size"
      );

      const waitCheck = await client.callTool("colony_wait", { conversationId: convId, since: 0, timeoutSec: 5 });
      assert.equal(waitCheck.isError, false);
      assert.ok(waitCheck.data.newMessages.length >= 2);
      assert.ok(waitCheck.data.newMessages.every((m) => typeof m.channel === "string" && typeof m.recipient === "string"), "colony_wait newMessages must include channel & recipient");
      assert.equal(Buffer.byteLength(client.stderrText, "utf8"), 0);
    } finally {
      await client.close();
    }

    // 16.4 Sidecar HTTP v1.5.0: stateRev unchanged short-circuit (preserving hostFocusEvent), staticRev dedup, pre-cached Gzip + 304 ETag, and /api/state/stream WAL SSE
    const scDbPath = path.join(tmpDir, "sc-v150.db");
    const scSeed = new ColonyStore(scDbPath);
    scSeed.createColony({ id: "col-sc-150", conversationId: "conv-sc-150", title: "Sidecar v1.5.0", goal: "Test SSE & Gzip", cwd: tmpDir });
    scSeed.upsertAnt({ colonyId: "col-sc-150", name: "mochi-worker", role: "coder-sol", expertTitle: "萌系UI专家", engine: "codex", model: "gpt-6.2-sol", state: "working" });
    scSeed.close();

    const scProc = spawn(process.execPath, [SIDECAR_SERVER_PATH], {
      cwd: path.dirname(SIDECAR_SERVER_PATH),
      env: {
        ...process.env,
        ANT_COLONY_DB_PATH: scDbPath,
        CODEX_HOME: isoCodexHome,
        ANT_COLONY_SKIP_LIVE_QUOTA: "1",
        SIDECAR_FORCE_HTTP: "1",
        ANT_COLONY_PORT: "0"
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });
    let scStderr = "";
    scProc.stderr.setEncoding("utf8");
    scProc.stderr.on("data", (d) => { scStderr += d; });

    const scBaseUrl = await new Promise((resolve, reject) => {
      let out = "";
      const timer = setTimeout(() => reject(new Error(`Sidecar v1.5.0 start timeout: ${out} | ${scStderr}`)), 8000);
      scProc.stdout.setEncoding("utf8");
      scProc.stdout.on("data", (c) => {
        out += c;
        const m = out.match(/http:\/\/127\.0\.0\.1:(\d+)/);
        if (m) { clearTimeout(timer); resolve(m[0]); }
      });
    });

    try {
      // Gzip + ETag 304 on GET /
      const gzRes = await new Promise((resolve, reject) => {
        const u = new URL(scBaseUrl + "/");
        http.get({ hostname: u.hostname, port: u.port, path: "/", headers: { "Accept-Encoding": "gzip" } }, (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => resolve({ statusCode: res.statusCode, headers: res.headers, rawBytes: Buffer.concat(chunks).length }));
        }).on("error", reject);
      });
      assert.equal(gzRes.statusCode, 200);
      assert.equal(gzRes.headers["content-encoding"], "gzip", "GET / with Accept-Encoding: gzip must serve pre-compressed gzip");
      assert.ok(gzRes.headers.etag, "GET / must include ETag header");
      assert.ok(gzRes.rawBytes < 220_000, `Expected gzipped index.html < 220KB, got ${gzRes.rawBytes}B`);

      const notModRes = await fetch(`${scBaseUrl}/`, { headers: { "If-None-Match": gzRes.headers.etag } });
      assert.equal(notModRes.status, 304, "Matching If-None-Match must return 304 Not Modified");

      // stateRev short-circuit & staticRev omission on POST /api/state
      const firstState = await (await fetch(`${scBaseUrl}/api/state`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: scBaseUrl },
        body: JSON.stringify({ conversationId: "conv-sc-150" })
      })).json();
      assert.equal(firstState.ok, true);
      assert.ok(typeof firstState.stateRev === "string" && firstState.stateRev.length > 0);
      assert.ok(typeof firstState.staticRev === "string" && firstState.staticRev.length > 0);
      assert.ok(Array.isArray(firstState.modelCatalog) && firstState.modelCatalog.length > 0);

      const shortCircuit = await (await fetch(`${scBaseUrl}/api/state`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: scBaseUrl },
        body: JSON.stringify({ conversationId: "conv-sc-150", clientStateRev: firstState.stateRev, clientStaticRev: firstState.staticRev })
      })).json();
      assert.equal(shortCircuit.unchanged, true, "Matching clientStateRev must short-circuit with unchanged: true");
      assert.equal(shortCircuit.ants, undefined, "Short-circuited state response must omit heavy entity arrays");

      // Mutate DB externally and verify staticOmitted: true when only dynamic state changed
      const writer = new ColonyStore(scDbPath);
      writer.postMessage({ colonyId: "col-sc-150", sender: "mochi-worker", recipient: "coordinator", channel: "code", kind: "status", content: "Progress update" });
      writer.close();

      const deltaState = await (await fetch(`${scBaseUrl}/api/state`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: scBaseUrl },
        body: JSON.stringify({ conversationId: "conv-sc-150", clientStateRev: firstState.stateRev, clientStaticRev: firstState.staticRev })
      })).json();
      assert.notEqual(deltaState.stateRev, firstState.stateRev, "External WAL write must advance stateRev");
      assert.equal(deltaState.staticOmitted, true, "Matching clientStaticRev must omit static catalog on delta updates");
      assert.equal(deltaState.modelCatalog, undefined);

      // GET /api/state/stream SSE live push & security checks
      assert.equal((await fetch(`${scBaseUrl}/api/state/stream`, { method: "POST" })).status, 405);
      assert.equal((await fetch(`${scBaseUrl}/api/state/stream`, { headers: { Origin: "https://evil.example" } })).status, 403);
      const sseCtrl = new AbortController();
      const streamRes = await fetch(`${scBaseUrl}/api/state/stream?conversationId=conv-sc-150`, { signal: sseCtrl.signal });
      assert.equal(streamRes.status, 200);
      assert.match(streamRes.headers.get("content-type") || "", /text\/event-stream/i);
      const reader = streamRes.body.getReader();
      const dec = new TextDecoder();
      let sseBuf = "";
      try {
        while (!sseBuf.includes("data:") || !sseBuf.includes("\n\n")) {
          const { value, done } = await reader.read();
          if (done) break;
          sseBuf += dec.decode(value, { stream: true });
        }
      } finally {
        sseCtrl.abort();
        try { await reader.cancel(); } catch {}
      }
      assert.match(sseBuf, /stateRev/);
      assert.equal(Buffer.byteLength(scStderr, "utf8"), 0, `Sidecar v1.5.0 emitted stderr: ${scStderr}`);
    } finally {
      scProc.kill("SIGTERM");
      await new Promise((r) => {
        if (scProc.exitCode !== null) return r();
        const t = setTimeout(r, 3000);
        scProc.once("exit", () => { clearTimeout(t); r(); });
      });
    }

    // 16.5 Flagship Architectural UIs ('lumina', 'aegis', 'mochi') & UX Power Tools Contract Verification
    const idxHtml = fs.readFileSync(SIDECAR_HTML_PATH, "utf8");
    for (const flagship of ["lumina", "aegis", "mochi"]) {
      assert.match(idxHtml, new RegExp(`:root\\[data-skin="${flagship}"\\]`), `index.html must define flagship skin '${flagship}'`);
    }
    assert.match(idxHtml, /dataset\.uiArch/, "index.html must switch architectural UI mode via data-ui-arch");
    assert.match(idxHtml, /id="tacticalTelemetryBar"/, "Aegis sci-fi mode must include #tacticalTelemetryBar");
    assert.match(idxHtml, /antSvgLuminaHtml|antSvgAegisHtml|antSvgMochiHtml/, "index.html must include polymorphic SVG ant renderers for lumina/aegis/mochi");
    assert.match(idxHtml, /data-live-elapsed-since/, "index.html must render live stopwatch timestamps for active workers");
    assert.match(idxHtml, /content-visibility:\s*auto/, "Board message rows must enable content-visibility: auto");
    assert.match(idxHtml, /data-paused="1"/, "index.html must pause CSS animations when hidden");
    assert.match(idxHtml, /复盘/, "index.html must provide 1-click colony retro Markdown export");
    assert.match(idxHtml, /仅看交付/, "Board toolbar must provide deliverables quick filter");
    assert.match(
      idxHtml,
      /:root\[data-skin="mochi"\]\s+\.skin-gallery-popover\s*\{[^}]*\bposition:\s*fixed;/,
      "Mochi skin must keep .skin-gallery-popover position: fixed so opening gallery never expands header"
    );
  } finally {
    closeRuntimeStore();
    resetQuotaMemoryCache();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    cleanupTempDir(tmpDir);
  }
});
