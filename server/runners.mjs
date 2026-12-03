// Official CLI Runner Engine for Ant Colony v1.3 (Codex CLI + DSH CLI only — NEVER reverse proxy)
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import {
  DEFAULT_MAX_CODEX_CONCURRENCY,
  HARD_MAX_CODEX_CONCURRENCY,
  buildRoleIdentityConstraint
} from "./routing.mjs";

export const EFFORT_PATTERN = /^[a-z0-9_-]+$/i;
export const VALID_SANDBOXES = Object.freeze(["read-only", "workspace-write"]);
export const CLI_STATUS_CACHE_TTL_MS = 15_000;
const CLI_STATUS_NEGATIVE_TTL_MS = 3_000;
const QUOTA_ERROR_PATTERN = /ACCOUNT_QUOTA_EXCEEDED|\b429\b|quota[_ ]?exceeded|rate[_ ]?limit/i;
const DSH_WIN_CMD_MAX_PROMPT_CHARS = 6000;
const DEFAULT_MAX_STDOUT_CHARS = 4 * 1024 * 1024;
const DEFAULT_MAX_STDERR_CHARS = 1 * 1024 * 1024;
const STREAM_HEAD_RESERVE_CHARS = 16 * 1024;
const MAX_JSONL_CARRY_CHARS = 64 * 1024;
const LOCAL_PATH_KEYS = ["CODEX_INSTALL_DIR", "CODEX_HOME", "DSH_INSTALL_DIR"];

const _cliStatusCache = new Map();

export function clearCliStatusCache() {
  _cliStatusCache.clear();
}

export function resolveLocalConfigPath() {
  const override = process.env.ANT_COLONY_LOCAL_CONFIG_PATH?.trim();
  return override
    ? path.resolve(override)
    : path.join(os.homedir(), ".gemini", "antigravity", "plugin_data", "ant-colony", "local-config.json");
}

export function readLocalPluginConfig() {
  const config = {};
  try {
    const source = JSON.parse(fs.readFileSync(resolveLocalConfigPath(), "utf8").replace(/^\uFEFF/, ""));
    for (const key of LOCAL_PATH_KEYS) {
      const value = source?.[key];
      if (typeof value === "string" && value.trim()) config[key] = value.trim();
    }
  } catch {}
  return config;
}

function getConfiguredCliPath(key, localConfig) {
  return process.env[key]?.trim() || localConfig[key] || "";
}

function getCliEnvFingerprint(eng) {
  const configPath = resolveLocalConfigPath();
  const installDir = eng === "codex" ? "CODEX_INSTALL_DIR" : "DSH_INSTALL_DIR";
  return [
    process.env[installDir] || "",
    process.env.CODEX_HOME || "",
    process.env.Path || process.env.PATH || "",
    configPath,
    safeFileMtimeMs(configPath)
  ].join("\0");
}

function safeFileMtimeMs(filePath) {
  if (!filePath) return -1;
  try {
    return fs.statSync(filePath).mtimeMs;
  } catch {
    return -1;
  }
}

export function assertValidEffort(effort) {
  if (effort === undefined || effort === null || effort === "") return "";
  const str = String(effort);
  if (!EFFORT_PATTERN.test(str)) {
    throw new Error(`Invalid Codex reasoning effort '${str}': must match /^[a-z0-9_-]+$/i.`);
  }
  return str;
}

export function assertValidSandbox(sandbox, fallback = null) {
  if (sandbox === undefined || sandbox === null) {
    if (fallback !== null) return fallback;
    throw new Error(`Invalid sandbox '${sandbox}': must be one of ${VALID_SANDBOXES.join(", ")}.`);
  }
  const str = String(sandbox).trim();
  if (!VALID_SANDBOXES.includes(str)) {
    throw new Error(`Invalid sandbox '${sandbox}': must be one of ${VALID_SANDBOXES.join(", ")}.`);
  }
  return str;
}

function resolveBin(candidates, fallback) {
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  return fallback;
}

function findInPath(cmdNames) {
  const rawPath = process.env.Path || process.env.PATH || "";
  const dirs = rawPath
    .split(path.delimiter)
    .map((d) => d.trim())
    .filter(Boolean);
  for (const dir of dirs) {
    for (const name of cmdNames) {
      const full = path.join(dir, name);
      try {
        if (fs.existsSync(full) && fs.statSync(full).isFile()) {
          return full;
        }
      } catch {}
    }
  }
  return null;
}

function collectOrderedInstallDirs({ configuredDir, pathHit, legacyWinDir }) {
  const dirs = [];
  const seen = new Set();
  const add = (dir) => {
    if (!dir) return;
    const clean = path.resolve(dir);
    const key = process.platform === "win32" ? clean.toLowerCase() : clean;
    if (seen.has(key)) return;
    if (!fs.existsSync(clean)) return;
    seen.add(key);
    dirs.push(clean);
  };

  if (configuredDir) {
    // An explicit installation directory selects a single CLI installation.
    add(configuredDir);
    return dirs;
  }

  if (pathHit) {
    const hitDir = path.dirname(pathHit);
    add(hitDir);
    // Support Unix global prefix layout (<prefix>/bin/<cmd> -> <prefix>/lib/node_modules/...)
    const parentDir = path.dirname(hitDir);
    if (parentDir && parentDir !== hitDir) {
      add(parentDir);
    }
  }

  // Optional last-resort legacy Windows fallback ONLY if the directory actually exists on disk
  if (process.platform === "win32" && legacyWinDir && fs.existsSync(legacyWinDir)) {
    add(legacyWinDir);
  }

  return dirs;
}

function findFileShallow(rootDir, targetFileName, maxDepth = 3) {
  if (!rootDir || !fs.existsSync(rootDir)) return null;
  const targetLower = targetFileName.toLowerCase();
  const stack = [{ dir: rootDir, depth: 0 }];
  while (stack.length > 0) {
    const { dir, depth } = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isFile() && entry.name.toLowerCase() === targetLower) {
        return fullPath;
      }
      if (entry.isDirectory() && depth < maxDepth) {
        stack.push({ dir: fullPath, depth: depth + 1 });
      }
    }
  }
  return null;
}

export function resolveNativeCodexExe() {
  const exeName = process.platform === "win32" ? "codex.exe" : "codex";
  const configuredDir = getConfiguredCliPath("CODEX_INSTALL_DIR", readLocalPluginConfig());
  const pathHit = configuredDir ? null : findInPath(
    process.platform === "win32" ? ["codex.exe", "codex.cmd", "codex.ps1", "codex"] : ["codex"]
  );
  const installDirs = collectOrderedInstallDirs({
    configuredDir,
    pathHit,
    legacyWinDir: "E:\\ChatGPTData\\OpenAI\\Tools\\codex"
  });

  let platformTargets;
  if (process.platform === "win32") {
    platformTargets =
      process.arch === "arm64"
        ? [
            { pkg: "codex-win32-arm64", triple: "aarch64-pc-windows-msvc" },
            { pkg: "codex-win32-x64", triple: "x86_64-pc-windows-msvc" }
          ]
        : [
            { pkg: "codex-win32-x64", triple: "x86_64-pc-windows-msvc" },
            { pkg: "codex-win32-arm64", triple: "aarch64-pc-windows-msvc" }
          ];
  } else if (process.platform === "darwin") {
    platformTargets =
      process.arch === "arm64"
        ? [
            { pkg: "codex-darwin-arm64", triple: "aarch64-apple-darwin" },
            { pkg: "codex-darwin-x64", triple: "x86_64-apple-darwin" }
          ]
        : [
            { pkg: "codex-darwin-x64", triple: "x86_64-apple-darwin" },
            { pkg: "codex-darwin-arm64", triple: "aarch64-apple-darwin" }
          ];
  } else {
    platformTargets =
      process.arch === "arm64"
        ? [
            { pkg: "codex-linux-arm64", triple: "aarch64-unknown-linux-musl" },
            { pkg: "codex-linux-x64", triple: "x86_64-unknown-linux-musl" }
          ]
        : [
            { pkg: "codex-linux-x64", triple: "x86_64-unknown-linux-musl" },
            { pkg: "codex-linux-arm64", triple: "aarch64-unknown-linux-musl" }
          ];
  }

  for (const dir of installDirs) {
    const candidates = [];
    const vendorRoots = [];
    const nmBases = [path.join(dir, "node_modules"), path.join(dir, "lib", "node_modules")];

    for (const nmBase of nmBases) {
      for (const { pkg, triple } of platformTargets) {
        const nestedVendor = path.join(nmBase, "@openai", "codex", "node_modules", "@openai", pkg, "vendor");
        const hoistedVendor = path.join(nmBase, "@openai", pkg, "vendor");
        const pkgVendor = path.join(nmBase, "@openai", "codex", "vendor");
        vendorRoots.push(nestedVendor, hoistedVendor, pkgVendor);

        // Prefer both current (`vendor/<triple>/bin/codex.exe`) and legacy (`vendor/<triple>/codex/codex.exe`) layouts
        candidates.push(
          path.join(nestedVendor, triple, "bin", exeName),
          path.join(nestedVendor, triple, "codex", exeName),
          path.join(hoistedVendor, triple, "bin", exeName),
          path.join(hoistedVendor, triple, "codex", exeName),
          path.join(pkgVendor, triple, "bin", exeName),
          path.join(pkgVendor, triple, "codex", exeName)
        );
      }
    }
    candidates.push(path.join(dir, exeName));

    const directHit = resolveBin(candidates, null);
    if (directHit) return directHit;

    for (const vendorRoot of vendorRoots) {
      const found = findFileShallow(vendorRoot, exeName, 3);
      if (found) return found;
    }
  }

  if (pathHit && process.platform === "win32" && /\.exe$/i.test(pathHit)) {
    return pathHit;
  }

  return null;
}

export function resolveCodexBin() {
  const configuredDir = getConfiguredCliPath("CODEX_INSTALL_DIR", readLocalPluginConfig());
  const pathHit = configuredDir ? null : findInPath(
    process.platform === "win32" ? ["codex.cmd", "codex.exe", "codex.ps1", "codex"] : ["codex"]
  );
  const installDirs = collectOrderedInstallDirs({
    configuredDir,
    pathHit,
    legacyWinDir: "E:\\ChatGPTData\\OpenAI\\Tools\\codex"
  });

  for (const dir of installDirs) {
    const found = resolveBin(
      [
        path.join(dir, "node_modules", "@openai", "codex", "bin", "codex.js"),
        path.join(dir, "lib", "node_modules", "@openai", "codex", "bin", "codex.js"),
        path.join(dir, "bin", "codex.js"),
        path.join(dir, "codex.exe"),
        path.join(dir, "codex.cmd"),
        path.join(dir, "codex")
      ],
      null
    );
    if (found) return found;
  }

  return configuredDir ? "" : pathHit || "codex";
}

function resolveDshJsEntryFromShim(binPath) {
  if (!binPath) return null;
  if (/\.(m?js|cjs)$/i.test(binPath)) return fs.existsSync(binPath) ? binPath : null;
  if (!path.isAbsolute(binPath)) return null;

  const dir = path.dirname(binPath);
  const directCandidate = resolveBin(
    [
      path.join(dir, "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js"),
      path.join(dir, "..", "lib", "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js"),
      path.join(dir, "lib", "bin.js")
    ],
    null
  );
  if (directCandidate) return directCandidate;

  // Inspect .cmd/.ps1 shim for an explicit relative JS entrypoint target
  if (/\.(cmd|bat|ps1)$/i.test(binPath) && fs.existsSync(binPath)) {
    try {
      const content = fs.readFileSync(binPath, "utf8");
      const m = content.match(/(?:%~dp0|\$basedir)[\\/]+([^\s"']+\.(?:m?js|cjs))/i);
      if (m && m[1]) {
        const candidate = path.resolve(dir, m[1].replace(/[\\/]+/g, path.sep));
        if (fs.existsSync(candidate)) return candidate;
      }
    } catch {}
  }
  return null;
}

export function resolveDshBin() {
  const configuredDir = getConfiguredCliPath("DSH_INSTALL_DIR", readLocalPluginConfig());
  const pathHit = configuredDir ? null : findInPath(
    process.platform === "win32" ? ["dsh.cmd", "dsh.ps1", "dsh.exe", "dsh"] : ["dsh"]
  );
  const installDirs = collectOrderedInstallDirs({
    configuredDir,
    pathHit,
    legacyWinDir: "E:\\DeepseekData\\dsh-cli"
  });

  for (const dir of installDirs) {
    const found = resolveBin(
      [
        path.join(dir, "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js"),
        path.join(dir, "lib", "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js"),
        path.join(dir, "lib", "bin.js"),
        path.join(dir, "dsh.cmd"),
        path.join(dir, "dsh.exe"),
        path.join(dir, "dsh")
      ],
      null
    );
    if (found) {
      const jsFromShim = resolveDshJsEntryFromShim(found);
      return jsFromShim || found;
    }
  }

  if (pathHit) {
    const jsFromShim = resolveDshJsEntryFromShim(pathHit);
    return jsFromShim || pathHit;
  }

  return configuredDir ? "" : "dsh";
}

function runQuickVersionCheck(bin, args = ["--version"], timeoutMs = 2500) {
  const isJsEntry = /\.(m?js|cjs)$/i.test(bin);
  const isWinCmd = !isJsEntry && process.platform === "win32" && /\.(cmd|bat)$/i.test(bin);
  const cmd = isJsEntry ? process.execPath : isWinCmd ? "cmd.exe" : bin;
  const cmdArgs = isJsEntry ? [bin, ...args] : isWinCmd ? ["/d", "/s", "/c", bin, ...args] : args;
  try {
    const res = spawnSync(cmd, cmdArgs, {
      encoding: "utf8",
      input: "",
      windowsHide: true,
      timeout: timeoutMs,
      env: buildSpawnEnv()
    });
    if (res.error) {
      return { ok: false, version: "", error: res.error.message || String(res.error) };
    }
    if (res.status !== 0) {
      const detail = String(res.stderr || res.stdout || "").trim().slice(0, 240);
      return { ok: false, version: "", error: detail || `exited with code ${res.status}` };
    }
    const line = String(res.stdout || res.stderr || "").trim().split(/\r?\n/)[0] || "";
    return { ok: true, version: line.slice(0, 80), error: "" };
  } catch (err) {
    return { ok: false, version: "", error: err?.message || String(err) };
  }
}

/**
 * Inspect whether Codex or DSH CLI is genuinely installed on disk/PATH and usable.
 * Missing CLIs are reported calmly (`installed: false`, no error) so callers can
 * substitute Antigravity native models; present-but-broken CLIs surface `usable: false` + `error`.
 * Uses a short-TTL env-fingerprinted cache (validated by binary mtime) to avoid re-scanning PATH
 * or re-spawning `--version` on every tool call and polling cycle.
 */
export function detectCliStatus(engine, { checkHealth = true, force = false } = {}) {
  const eng = String(engine || "").trim().toLowerCase();
  if (eng !== "codex" && eng !== "dsh") {
    throw new Error(`Unsupported CLI engine '${engine}'`);
  }

  const now = Date.now();
  const cacheKey = `${eng}:${getCliEnvFingerprint(eng)}`;
  if (!force) {
    const cached = _cliStatusCache.get(cacheKey);
    if (cached && now - cached.at < cached.ttl && (!checkHealth || cached.checkedHealth)) {
      if (!cached.status.installed) {
        return { ...cached.status };
      }
      const curMtime = safeFileMtimeMs(cached.status.binPath);
      if (curMtime >= 0 && curMtime === cached.binMtimeMs) {
        return { ...cached.status };
      }
      _cliStatusCache.delete(cacheKey);
    }
  }

  let status;
  if (eng === "codex") {
    const nativeExe = resolveNativeCodexExe();
    const resolvedBin = nativeExe || resolveCodexBin();
    const installed = Boolean(
      (nativeExe && fs.existsSync(nativeExe)) ||
        (resolvedBin && path.isAbsolute(resolvedBin) && fs.existsSync(resolvedBin))
    );
    if (!installed) {
      status = {
        engine: "codex",
        installed: false,
        usable: false,
        binPath: "",
        version: "",
        error: "",
        fallback: "未检测到 Codex CLI，将使用 Antigravity 原生模型（Gemini / Claude）替代，无需报错。"
      };
    } else if (!checkHealth) {
      status = { engine: "codex", installed: true, usable: true, binPath: resolvedBin, version: "", error: "", fallback: "" };
    } else {
      const chk = runQuickVersionCheck(resolvedBin, ["--version"]);
      status = {
        engine: "codex",
        installed: true,
        usable: chk.ok,
        binPath: resolvedBin,
        version: chk.version,
        error: chk.ok ? "" : `检测到已安装 Codex CLI (${path.basename(resolvedBin)}) 但无法正常运行: ${chk.error}`,
        fallback: ""
      };
    }
  } else {
    const resolvedBin = resolveDshBin();
    const installed = Boolean(resolvedBin && path.isAbsolute(resolvedBin) && fs.existsSync(resolvedBin));
    if (!installed) {
      status = {
        engine: "dsh",
        installed: false,
        usable: false,
        binPath: "",
        version: "",
        error: "",
        fallback: "未检测到 DSH CLI，阶段 1 提示词润色将由 Antigravity 原生协调者/模型直接结构化替代。"
      };
    } else if (!checkHealth) {
      status = { engine: "dsh", installed: true, usable: true, binPath: resolvedBin, version: "", error: "", fallback: "" };
    } else {
      const directJs = resolveDshJsEntryFromShim(resolvedBin);
      const probeTarget = directJs || resolvedBin;
      const chk = runQuickVersionCheck(probeTarget, ["--version"]);
      status = {
        engine: "dsh",
        installed: true,
        usable: chk.ok,
        binPath: resolvedBin,
        version: chk.version,
        error: chk.ok ? "" : `检测到已安装 DSH CLI (${path.basename(resolvedBin)}) 但无法正常运行: ${chk.error}`,
        fallback: ""
      };
    }
  }

  // Keep cache bounded in long-lived processes with varying env vars
  if (_cliStatusCache.size > 32) {
    _cliStatusCache.clear();
  }
  const ttl = status.installed && status.usable ? CLI_STATUS_CACHE_TTL_MS : CLI_STATUS_NEGATIVE_TTL_MS;
  _cliStatusCache.set(cacheKey, {
    status,
    checkedHealth: Boolean(checkHealth),
    binMtimeMs: status.installed ? safeFileMtimeMs(status.binPath) : -1,
    at: now,
    ttl
  });
  return { ...status };
}

export function detectInstalledCliSummary(opts = {}) {
  return {
    codex: detectCliStatus("codex", opts),
    dsh: detectCliStatus("dsh", opts)
  };
}

function killChildProcess(child) {
  if (!child) return;
  if (process.platform === "win32" && Number.isInteger(child.pid) && child.pid > 0) {
    try {
      const res = spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
        timeout: 5000
      });
      if (!res.error && res.status === 0) return;
    } catch {}
  }
  try {
    child.kill("SIGTERM");
  } catch {}
}

function buildSpawnEnv() {
  const localConfig = readLocalPluginConfig();
  const curPath = process.env.Path || process.env.PATH || "";
  const existingEntries = curPath
    .split(path.delimiter)
    .map((p) => p.trim())
    .filter(Boolean);
  const seen = new Set(existingEntries.map((p) => (process.platform === "win32" ? p.toLowerCase() : p)));
  const extraPaths = [];

  const maybePrependDir = (dir) => {
    if (!dir) return;
    const clean = path.resolve(dir);
    const key = process.platform === "win32" ? clean.toLowerCase() : clean;
    if (seen.has(key)) return;
    if (!fs.existsSync(clean)) return;
    seen.add(key);
    extraPaths.push(clean);
  };

  maybePrependDir(getConfiguredCliPath("CODEX_INSTALL_DIR", localConfig));
  maybePrependDir(getConfiguredCliPath("DSH_INSTALL_DIR", localConfig));
  for (const resolvedBin of [resolveNativeCodexExe(), resolveCodexBin(), resolveDshBin()]) {
    if (resolvedBin && path.isAbsolute(resolvedBin) && fs.existsSync(resolvedBin)) {
      maybePrependDir(path.dirname(resolvedBin));
    }
  }

  const mergedPath = [...extraPaths, curPath].filter(Boolean).join(path.delimiter);
  const codexHome = getConfiguredCliPath("CODEX_HOME", localConfig);
  return {
    ...process.env,
    ...(codexHome ? { CODEX_HOME: codexHome } : {}),
    Path: mergedPath,
    PATH: mergedPath,
    FORCE_COLOR: "0",
    NO_COLOR: "1"
  };
}

export function composeIsolatedPrompt(
  brief,
  refMessages = [],
  {
    maxRefChars = 3600,
    role = "",
    name = "",
    sandbox = "",
    channel = "",
    taskTitle = "",
    isWarmResume = false,
    previousSandbox = "",
    previousRole = "",
    roleIdentity = undefined
  } = {}
) {
  const parts = [];
  const cleanBrief = String(brief || "").trim();

  // Inject compact Role Contract on cold spawn; on warm resume, preserve Prompt Cache (0 lines unless sandbox/role changed)
  const hasRoleContext = Boolean(role || name || sandbox || isWarmResume);
  const shouldApplyIdentity = roleIdentity === false ? false : roleIdentity === true || hasRoleContext;
  if (shouldApplyIdentity && !cleanBrief.startsWith("【角色身份契约")) {
    const identityBlock = buildRoleIdentityConstraint({
      role,
      name,
      sandbox,
      channel,
      taskTitle,
      isWarmResume: Boolean(isWarmResume),
      previousSandbox,
      previousRole
    });
    if (identityBlock) {
      parts.push(identityBlock);
    }
  }

  if (Array.isArray(refMessages) && refMessages.length > 0) {
    parts.push("【精准引用的看板前置信息（仅注入与你任务直接相关的条目，保持上下文精简）】");
    let used = 0;
    for (const msg of refMessages) {
      const header = `- #${msg.seq} [${msg.sender}${msg.sender_model ? ` · ${msg.sender_model}` : ""}] (${msg.channel}):`;
      let body = String(msg.content || "").trim();
      const budget = Math.max(300, maxRefChars - used);
      if (body.length > budget) {
        body = body.slice(0, budget - 20) + "\n...[已截断，完整版见看板]";
      }
      parts.push(`${header}\n${body}`);
      used += body.length;
      if (used >= maxRefChars) break;
    }
    parts.push("---\n【你的具体任务】");
  }
  if (cleanBrief) {
    parts.push(cleanBrief);
  }
  return parts.join("\n\n");
}

function extractUsageTokens(usage) {
  if (!usage || typeof usage !== "object") return 0;
  const direct = usage.total_tokens ?? usage.totalTokens;
  if (direct !== undefined && direct !== null && Number.isFinite(Number(direct))) {
    return Math.max(0, Math.round(Number(direct)));
  }
  const input = Number(usage.input_tokens ?? usage.inputTokens ?? 0);
  const output = Number(usage.output_tokens ?? usage.outputTokens ?? 0);
  if (Number.isFinite(input) || Number.isFinite(output)) {
    return Math.max(0, Math.round((Number.isFinite(input) ? input : 0) + (Number.isFinite(output) ? output : 0)));
  }
  return 0;
}

export function parseCodexJsonlOutput(stdout, stderr) {
  let sessionId = "";
  const agentMessages = [];
  let turnUsageSum = 0;
  let fallbackMaxTokens = 0;
  const rawLines = String(stdout || "").split(/\r?\n/);

  for (const line of rawLines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (!trimmed.startsWith("{")) continue;
    try {
      const ev = JSON.parse(trimmed);
      if (ev.type === "thread.started" && typeof ev.thread_id === "string") {
        sessionId = ev.thread_id;
      } else if (ev.session_id && !sessionId) {
        sessionId = String(ev.session_id);
      }

      // Accumulate token usage from Codex JSONL stream
      if (ev.type === "turn.completed" && ev.usage) {
        turnUsageSum += extractUsageTokens(ev.usage);
      } else if (ev.usage) {
        const t = extractUsageTokens(ev.usage);
        if (t > fallbackMaxTokens) fallbackMaxTokens = t;
      } else if (ev.payload?.type === "token_count" && ev.payload?.info?.total_token_usage) {
        const t = extractUsageTokens(ev.payload.info.total_token_usage);
        if (t > fallbackMaxTokens) fallbackMaxTokens = t;
      }

      // Capture completed agent messages from JSONL event stream
      if (ev.type === "item.completed" && ev.item) {
        if (ev.item.type === "agent_message" && typeof ev.item.text === "string") {
          agentMessages.push(ev.item.text);
        } else if (ev.item.type === "message" && Array.isArray(ev.item.content)) {
          const joined = ev.item.content
            .map((c) => (typeof c === "string" ? c : c?.text || ""))
            .filter(Boolean)
            .join("\n");
          if (joined) agentMessages.push(joined);
        }
      } else if (ev.type === "message" && typeof ev.text === "string") {
        agentMessages.push(ev.text);
      }
    } catch {
      // ignore non-JSON lines
    }
  }

  if (!sessionId && stderr) {
    const m = String(stderr).match(/session id:\s*([0-9a-f-]{16,})/i);
    if (m) sessionId = m[1];
  }

  const finalText =
    agentMessages.length > 0
      ? agentMessages[agentMessages.length - 1].trim()
      : String(stdout || "").trim() || String(stderr || "").trim();

  const totalTokens = turnUsageSum > 0 ? turnUsageSum : fallbackMaxTokens;
  return { sessionId, finalText, totalTokens };
}

export function parseDshJsonlOutput(stdout, stderr) {
  let sessionId = "";
  let finalText = "";
  let stepTokens = 0;
  let finalTokens = 0;
  let quotaExceeded = false;
  let errorMessage = "";
  const plainLines = [];

  const rawLines = String(stdout || "").split(/\r?\n/);
  for (const line of rawLines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (!trimmed.startsWith("{")) {
      plainLines.push(line);
      if (QUOTA_ERROR_PATTERN.test(trimmed)) quotaExceeded = true;
      continue;
    }
    try {
      const ev = JSON.parse(trimmed);
      if (!sessionId && (ev.sessionId || ev.session_id)) {
        sessionId = String(ev.sessionId || ev.session_id);
      }

      if (ev.type === "status" && ev.usage) {
        stepTokens += extractUsageTokens(ev.usage);
      } else if (ev.type === "final") {
        if (typeof ev.text === "string" && ev.text.trim()) {
          finalText = ev.text.trim();
        }
        if (ev.usage) {
          finalTokens = Math.max(finalTokens, extractUsageTokens(ev.usage));
        }
        if (ev.reason && QUOTA_ERROR_PATTERN.test(String(ev.reason))) {
          quotaExceeded = true;
        }
      } else if (ev.type === "error" || ev.error) {
        const msg =
          typeof ev.error === "string"
            ? ev.error
            : ev.error?.message || ev.message || JSON.stringify(ev.error || ev);
        errorMessage = String(msg || "");
        const codeStr = String(ev.code || ev.error?.code || "");
        if (QUOTA_ERROR_PATTERN.test(`${codeStr} ${errorMessage}`)) {
          quotaExceeded = true;
        }
      } else if (ev.usage) {
        finalTokens = Math.max(finalTokens, extractUsageTokens(ev.usage));
      }
    } catch {
      plainLines.push(line);
    }
  }

  const stderrText = String(stderr || "").trim();
  if (QUOTA_ERROR_PATTERN.test(stderrText)) {
    quotaExceeded = true;
    if (!errorMessage) errorMessage = stderrText.slice(0, 400);
  }

  if (!finalText) {
    finalText = plainLines.join("\n").trim() || stderrText;
  }

  const totalTokens = stepTokens > 0 ? stepTokens : finalTokens;
  return { sessionId, finalText, totalTokens, quotaExceeded, errorMessage };
}

function createBoundedStreamBuffer(maxChars, headReserveChars = STREAM_HEAD_RESERVE_CHARS) {
  const cap = Math.max(4096, Number(maxChars) || DEFAULT_MAX_STDOUT_CHARS);
  const headReserve = Math.min(headReserveChars, Math.floor(cap / 4));
  let headChunks = [];
  let headChars = 0;
  let headFrozen = "";
  let tailChunks = [];
  let tailChars = 0;
  let overflowed = false;

  return {
    push(chunk) {
      if (!chunk) return;
      const len = chunk.length;
      if (!overflowed) {
        if (headChars < headReserve) {
          headChunks.push(chunk);
          headChars += len;
        } else {
          tailChunks.push(chunk);
          tailChars += len;
        }
        if (headChars + tailChars > cap) {
          overflowed = true;
          const combined = headChunks.join("") + tailChunks.join("");
          headFrozen = combined.slice(0, headReserve);
          const tailKeep = cap - headReserve;
          const keptTail = combined.slice(-tailKeep);
          headChunks = [];
          tailChunks = keptTail ? [keptTail] : [];
          tailChars = keptTail.length;
        }
        return;
      }

      tailChunks.push(chunk);
      tailChars += len;
      const tailLimit = cap - headReserve;
      while (tailChars > tailLimit && tailChunks.length > 1) {
        const dropped = tailChunks.shift();
        tailChars -= dropped.length;
      }
      if (tailChars > tailLimit && tailChunks.length === 1) {
        tailChunks[0] = tailChunks[0].slice(-tailLimit);
        tailChars = tailChunks[0].length;
      }
    },
    toString() {
      if (!overflowed) {
        if (tailChunks.length === 0) return headChunks.join("");
        if (headChunks.length === 0) return tailChunks.join("");
        return headChunks.join("") + tailChunks.join("");
      }
      return `${headFrozen}\n${tailChunks.join("")}`;
    }
  };
}

export function spawnCliWithStdin(
  bin,
  args,
  {
    cwd,
    stdinText,
    timeoutMs = 300000,
    idleTimeoutMs = null,
    maxTimeoutMs = null,
    maxStdoutChars = DEFAULT_MAX_STDOUT_CHARS,
    maxStderrChars = DEFAULT_MAX_STDERR_CHARS,
    onChild = null,
    onActivity = null
  } = {}
) {
  return new Promise((resolve, reject) => {
    const isJsEntry = /\.(m?js|cjs)$/i.test(bin);
    const isWinCmd = !isJsEntry && process.platform === "win32" && /\.(cmd|bat)$/i.test(bin);
    const spawnCmd = isJsEntry ? process.execPath : isWinCmd ? "cmd.exe" : bin;
    const spawnArgs = isJsEntry ? [bin, ...args] : isWinCmd ? ["/d", "/s", "/c", bin, ...args] : args;

    const baseTimeoutMs = Math.max(100, Number(timeoutMs) || 300000);
    const effectiveIdleMs =
      idleTimeoutMs !== null && idleTimeoutMs !== undefined
        ? Math.max(100, Number(idleTimeoutMs))
        : baseTimeoutMs;
    const effectiveMaxMs =
      maxTimeoutMs !== null && maxTimeoutMs !== undefined
        ? Math.max(effectiveIdleMs, Number(maxTimeoutMs))
        : Math.max(baseTimeoutMs * 3, baseTimeoutMs >= 15000 ? 1800000 : baseTimeoutMs * 3);

    const child = spawn(spawnCmd, spawnArgs, {
      cwd: cwd && fs.existsSync(cwd) ? cwd : process.cwd(),
      env: buildSpawnEnv(),
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"]
    });

    if (typeof onChild === "function") onChild(child);

    const stdoutBuf = createBoundedStreamBuffer(maxStdoutChars);
    const stderrBuf = createBoundedStreamBuffer(maxStderrChars);
    let settled = false;
    let connected = false;
    let idleTimer = null;
    let hardTimer = null;

    function clearTimers() {
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      if (hardTimer) {
        clearTimeout(hardTimer);
        hardTimer = null;
      }
    }

    function cleanupStreams() {
      try {
        child.stdout?.removeAllListeners("data");
        child.stderr?.removeAllListeners("data");
      } catch {}
    }

    function armIdleTimer() {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        clearTimers();
        cleanupStreams();
        killChildProcess(child);
        const sec = Math.round(effectiveIdleMs / 1000);
        reject(
          new Error(
            connected
              ? `CLI idle timed out after ${sec}s without output`
              : `CLI timed out after ${sec}s (no output received)`
          )
        );
      }, effectiveIdleMs);
      idleTimer.unref?.();
    }

    armIdleTimer();
    hardTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      clearTimers();
      cleanupStreams();
      killChildProcess(child);
      reject(new Error(`CLI exceeded max active runtime (${Math.round(effectiveMaxMs / 1000)}s)`));
    }, effectiveMaxMs);
    hardTimer.unref?.();

    const handleStreamData = (streamName, chunk) => {
      if (settled) return;
      if (streamName === "stdout") stdoutBuf.push(chunk);
      else stderrBuf.push(chunk);
      if (chunk && chunk.length > 0) {
        connected = true;
        armIdleTimer();
        if (typeof onActivity === "function") {
          try {
            onActivity(chunk, streamName);
          } catch {}
        }
      }
    };

    child.stdin.on("error", () => {});
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => handleStreamData("stdout", chunk));
    child.stderr.on("data", (chunk) => handleStreamData("stderr", chunk));

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimers();
      cleanupStreams();
      reject(err);
    });

    child.on("close", (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimers();
      cleanupStreams();
      resolve({
        code: code ?? (signal ? 1 : 0),
        signal: signal || "",
        stdout: stdoutBuf.toString(),
        stderr: stderrBuf.toString()
      });
    });

    try {
      child.stdin.write(String(stdinText || ""), "utf8");
      child.stdin.end();
    } catch {
      // ignore if process exited early
    }
  });
}

export class ColonyRunner extends EventEmitter {
  constructor(store) {
    super();
    this.store = store;
    this.activeCodex = 0;
    this.codexQueue = []; // entries: { key, colonyId, name, runToken, resolve, cancelled }
    this.runningProcs = new Map(); // key `${colonyId}:${name}` -> { child, engine, runToken }
    this._runSeq = 0;
  }

  getMaxCodexConcurrency(colonyId) {
    const col = this.store.getColony(colonyId);
    const val = col?.max_codex_concurrency;
    const raw =
      val === undefined || val === null || val === ""
        ? DEFAULT_MAX_CODEX_CONCURRENCY
        : Number(val);
    const normalized = Number.isFinite(raw) ? Math.trunc(raw) : DEFAULT_MAX_CODEX_CONCURRENCY;
    return Math.max(1, Math.min(HARD_MAX_CODEX_CONCURRENCY, normalized));
  }

  getSlotStats(colonyId) {
    const activeQueued = this.codexQueue.filter((q) => !q.cancelled);
    return {
      activeCodex: this.activeCodex,
      queuedCodex: activeQueued.length,
      maxCodexConcurrency: this.getMaxCodexConcurrency(colonyId),
      runningAnts: Array.from(this.runningProcs.keys()),
      queuedAnts: activeQueued.map((q) => q.key)
    };
  }

  _clearRunningProc(key, runToken) {
    const current = this.runningProcs.get(key);
    if (current && current.runToken === runToken) {
      this.runningProcs.delete(key);
    }
  }

  _acquireCodexSlot(colonyId, name, runToken) {
    const maxSlots = this.getMaxCodexConcurrency(colonyId);
    if (this.activeCodex < maxSlots) {
      this.activeCodex += 1;
      return Promise.resolve({ acquired: true, cancelled: false });
    }
    const key = `${colonyId}:${name}`;
    return new Promise((resolve) => {
      this.codexQueue.push({
        key,
        colonyId,
        name,
        runToken,
        resolve,
        cancelled: false
      });
    });
  }

  _releaseCodexSlot() {
    while (this.codexQueue.length > 0) {
      const next = this.codexQueue.shift();
      if (!next || next.cancelled) continue;
      next.resolve({ acquired: true, cancelled: false });
      return;
    }
    this.activeCodex = Math.max(0, this.activeCodex - 1);
  }

  cancelAnt(colonyId, name) {
    const key = `${colonyId}:${name}`;
    let cancelled = false;

    // Dequeue any waiting Codex slot entries for this ant
    for (let i = this.codexQueue.length - 1; i >= 0; i--) {
      const entry = this.codexQueue[i];
      if (entry && entry.key === key) {
        this.codexQueue.splice(i, 1);
        entry.cancelled = true;
        entry.resolve({ acquired: false, cancelled: true });
        cancelled = true;
      }
    }

    // Terminate any active CLI process for this ant
    const procEntry = this.runningProcs.get(key);
    if (procEntry && procEntry.child) {
      this.runningProcs.delete(key);
      killChildProcess(procEntry.child);
      cancelled = true;
    }

    return cancelled;
  }

  shutdownAll() {
    let dequeuedWaiters = 0;
    while (this.codexQueue.length > 0) {
      const entry = this.codexQueue.shift();
      if (entry && !entry.cancelled) {
        entry.cancelled = true;
        entry.resolve({ acquired: false, cancelled: true });
        dequeuedWaiters += 1;
      }
    }

    let killedProcesses = 0;
    for (const [key, entry] of Array.from(this.runningProcs.entries())) {
      this.runningProcs.delete(key);
      if (entry?.child) {
        killChildProcess(entry.child);
        killedProcesses += 1;
      }
    }

    this.activeCodex = 0;
    return { killedProcesses, dequeuedWaiters };
  }

  async runAntTurn({
    colonyId,
    name,
    prompt,
    timeoutSec = 300,
    idleTimeoutMs = null,
    maxTimeoutMs = null,
    resume = false,
    recipient = "coordinator",
    kind = "reply",
    refs = [],
    taskId = ""
  }) {
    const ant = this.store.getAnt(colonyId, name);
    if (!ant) throw new Error(`Ant '${name}' not found in colony '${colonyId}'`);
    if (ant.state === "killed") throw new Error(`Ant '${name}' has been killed and cannot run`);
    if (ant.engine === "native") {
      throw new Error(`Ant '${name}' uses native Antigravity engine; coordinate it via native subagent / swarm and log summary with colony_post.`);
    }

    const key = `${colonyId}:${name}`;
    const runToken = ++this._runSeq;
    const startedAt = Date.now();
    let acquiredCodex = false;
    let liveSessionId = "";

    try {
      if (ant.engine === "codex") {
        this.store.updateAntState(colonyId, name, { state: "queued", lastError: "" });
        this.store.updateTaskForAssignee?.(colonyId, name, { status: "queued", taskId });
        const slotRes = await this._acquireCodexSlot(colonyId, name, runToken);
        if (!slotRes?.acquired || slotRes?.cancelled) {
          this.emit("ant-finished", { colonyId, name, ok: false, killed: true });
          return { ok: false, skipped: true, reason: "cancelled_while_queued" };
        }
        acquiredCodex = true;
      }

      // Check if killed while queued
      const fresh = this.store.getAnt(colonyId, name);
      if (!fresh || fresh.state === "killed") {
        this.emit("ant-finished", { colonyId, name, ok: false, killed: true });
        return { ok: false, skipped: true, reason: "killed_while_queued" };
      }

      this.store.updateAntState(colonyId, name, { state: "working", lastError: "" });
      this.store.updateTaskForAssignee?.(colonyId, name, { status: "working", taskId });
      const boundedSec = Math.max(15, Math.min(3600, Number(timeoutSec) || 300));
      const resolvedIdleMs =
        idleTimeoutMs !== null && idleTimeoutMs !== undefined
          ? Math.max(100, Number(idleTimeoutMs))
          : boundedSec * 1000;
      const resolvedMaxMs =
        maxTimeoutMs !== null && maxTimeoutMs !== undefined
          ? Math.max(resolvedIdleMs, Number(maxTimeoutMs))
          : Math.min(3600 * 1000, Math.max(resolvedIdleMs * 3, 1800 * 1000));

      let resultText = "";
      let nextSessionId = fresh.session_id || "";
      liveSessionId = nextSessionId;
      let totalTokens = 0;

      if (fresh.engine === "codex") {
        // Prefer native Rust codex.exe directly (windowsHide: true) to avoid codex.js console popup on Windows
        const bin = resolveNativeCodexExe() || resolveCodexBin();
        const isResume = Boolean(resume && fresh.session_id);
        const args = isResume ? ["exec", "resume"] : ["exec"];
        if (fresh.model) {
          args.push("-m", fresh.model);
        }
        if (fresh.effort) {
          const safeEffort = assertValidEffort(fresh.effort);
          args.push("-c", `model_reasoning_effort=${safeEffort}`);
        }
        if (isResume) {
          // Verified via `codex exec resume --help`: resume uses `-c sandbox_mode=<mode>` (does not accept `-s`/`--sandbox`)
          if (fresh.sandbox) {
            const safeSandbox = assertValidSandbox(fresh.sandbox);
            args.push("-c", `sandbox_mode=${safeSandbox}`);
          }
        } else {
          if (fresh.sandbox) args.push("-s", assertValidSandbox(fresh.sandbox));
          if (fresh.cwd) args.push("-C", fresh.cwd);
          if (fresh.worktree) args.push("--worktree");
        }
        args.push("--skip-git-repo-check", "--json");
        if (isResume) {
          args.push(fresh.session_id, "-");
        } else {
          args.push("-");
        }

        let jsonlCarry = "";
        const handleCodexActivity = (chunk, streamName) => {
          if (streamName !== "stdout" || liveSessionId) return;
          jsonlCarry += chunk;
          if (jsonlCarry.length > MAX_JSONL_CARRY_CHARS) {
            jsonlCarry = jsonlCarry.slice(-MAX_JSONL_CARRY_CHARS);
          }
          const lines = jsonlCarry.split(/\r?\n/);
          jsonlCarry = lines.pop() ?? "";
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed.startsWith("{")) continue;
            try {
              const ev = JSON.parse(trimmed);
              const found =
                ev.type === "thread.started" && typeof ev.thread_id === "string"
                  ? ev.thread_id
                  : ev.session_id
                    ? String(ev.session_id)
                    : "";
              if (found) {
                liveSessionId = found;
                nextSessionId = found;
                jsonlCarry = "";
                this.store.updateAntState(colonyId, name, { sessionId: found });
                break;
              }
            } catch {}
          }
        };

        const res = await spawnCliWithStdin(bin, args, {
          cwd: fresh.cwd || process.cwd(),
          stdinText: prompt,
          timeoutMs: resolvedIdleMs,
          idleTimeoutMs: resolvedIdleMs,
          maxTimeoutMs: resolvedMaxMs,
          onChild: (child) => this.runningProcs.set(key, { child, engine: "codex", runToken }),
          onActivity: handleCodexActivity
        });
        this._clearRunningProc(key, runToken);

        const afterCodex = this.store.getAnt(colonyId, name);
        if (!afterCodex || afterCodex.state === "killed") {
          this.emit("ant-finished", { colonyId, name, ok: false, killed: true });
          return { ok: false, skipped: true, reason: "killed" };
        }

        const parsed = parseCodexJsonlOutput(res.stdout, res.stderr);
        if (parsed.sessionId) nextSessionId = parsed.sessionId;
        totalTokens = parsed.totalTokens || 0;
        if (res.code !== 0 && !parsed.finalText) {
          throw new Error(`codex exec exited with code ${res.code}: ${res.stderr.slice(0, 500)}`);
        }
        resultText = parsed.finalText || `(codex exited with code ${res.code} and empty output)`;
      } else if (fresh.engine === "dsh") {
        // Strict Requirement: DSH is strictly locked to deepseek-flash read-only prompt refiner
        let bin = resolveDshBin();
        const directJs = resolveDshJsEntryFromShim(bin);
        if (directJs) bin = directJs;
        const promptArg = String(prompt || "").trim();
        const isJsEntry = /\.(m?js|cjs)$/i.test(bin);
        const isWinCmd = !isJsEntry && process.platform === "win32" && /\.(cmd|bat)$/i.test(bin);
        if (isWinCmd && promptArg.length > DSH_WIN_CMD_MAX_PROMPT_CHARS) {
          throw new Error(
            `DSH prompt length (${promptArg.length} chars) exceeds safe Windows .cmd limit (${DSH_WIN_CMD_MAX_PROMPT_CHARS} chars) and no direct JS entrypoint was found for '${bin}'. Set DSH_INSTALL_DIR to the @deepseek-ai/dsh install directory so Ant Colony runs 'node <dsh-js-entry>' directly, or shorten the prompt.`
          );
        }
        // Passing prompt as a positional arg avoids dsh `--json -` stdin hang while bypassing cmd.exe via process.execPath
        const args = [
          "--profile",
          "headless",
          "--permission-mode",
          "read-only",
          "--approval-policy",
          "never",
          "--json",
          promptArg
        ];
        const res = await spawnCliWithStdin(bin, args, {
          cwd: fresh.cwd || process.cwd(),
          stdinText: "",
          timeoutMs: resolvedIdleMs,
          idleTimeoutMs: resolvedIdleMs,
          maxTimeoutMs: resolvedMaxMs,
          onChild: (child) => this.runningProcs.set(key, { child, engine: "dsh", runToken })
        });
        this._clearRunningProc(key, runToken);

        const afterDsh = this.store.getAnt(colonyId, name);
        if (!afterDsh || afterDsh.state === "killed") {
          this.emit("ant-finished", { colonyId, name, ok: false, killed: true });
          return { ok: false, skipped: true, reason: "killed" };
        }

        const parsed = parseDshJsonlOutput(res.stdout, res.stderr);
        if (parsed.sessionId) nextSessionId = parsed.sessionId;
        totalTokens = parsed.totalTokens || 0;

        if (parsed.quotaExceeded) {
          this.store.setQuotaCache?.("dsh", {
            status: "quota_exceeded",
            lastError: parsed.errorMessage || res.stderr.slice(0, 400) || "ACCOUNT_QUOTA_EXCEEDED",
            updatedAt: Date.now()
          });
          if (res.code !== 0 || !parsed.finalText) {
            throw new Error(`dsh quota exceeded: ${parsed.errorMessage || res.stderr.slice(0, 400)}`);
          }
        } else if (res.code === 0) {
          this.store.setQuotaCache?.("dsh", {
            status: "ok",
            lastError: "",
            updatedAt: Date.now()
          });
        }

        if (res.code !== 0 && !parsed.finalText) {
          throw new Error(`dsh exited with code ${res.code}: ${(parsed.errorMessage || res.stderr).slice(0, 500)}`);
        }
        resultText = parsed.finalText || String(res.stderr || "").trim();
      } else {
        throw new Error(`Unsupported engine '${fresh.engine}'`);
      }

      const currentBeforeWrite = this.store.getAnt(colonyId, name);
      if (!currentBeforeWrite || currentBeforeWrite.state === "killed") {
        this.emit("ant-finished", { colonyId, name, ok: false, killed: true });
        return { ok: false, skipped: true, reason: "killed" };
      }

      const elapsed = Date.now() - startedAt;
      const msg = this.store.postMessage({
        colonyId,
        channel: fresh.channel || "main",
        sender: name,
        senderEngine: fresh.engine,
        senderModel: fresh.model + (fresh.effort ? ` (${fresh.effort})` : ""),
        recipient,
        kind,
        content: resultText,
        refs,
        durationMs: elapsed,
        totalTokens
      });

      // v1.1: Mark completed worker turn as 'done' (已完成子任务) instead of 'waiting'
      this.store.updateAntState(colonyId, name, {
        state: "done",
        sessionId: nextSessionId,
        incrementTurn: true,
        lastDurationMs: elapsed,
        lastError: "",
        addTokens: totalTokens
      });
      this.store.updateTaskForAssignee?.(colonyId, name, {
        status: "done",
        resultSeq: msg.seq,
        taskId
      });

      this.emit("ant-finished", { colonyId, name, seq: msg.seq, ok: true, totalTokens });
      return {
        ok: true,
        seq: msg.seq,
        sessionId: nextSessionId,
        durationMs: elapsed,
        totalTokens,
        content: resultText
      };
    } catch (err) {
      this._clearRunningProc(key, runToken);
      const currentOnErr = this.store.getAnt(colonyId, name);
      if (!currentOnErr || currentOnErr.state === "killed") {
        this.emit("ant-finished", { colonyId, name, ok: false, killed: true });
        return { ok: false, skipped: true, reason: "killed" };
      }
      const elapsed = Date.now() - startedAt;
      const errMsg = err?.message || String(err);
      this.store.updateAntState(colonyId, name, {
        state: "error",
        lastDurationMs: elapsed,
        lastError: errMsg,
        ...(liveSessionId && !currentOnErr.session_id ? { sessionId: liveSessionId } : {})
      });
      this.store.updateTaskForAssignee?.(colonyId, name, { status: "error", taskId });
      const msg = this.store.postMessage({
        colonyId,
        channel: ant.channel || "main",
        sender: name,
        senderEngine: ant.engine,
        senderModel: ant.model,
        recipient: "coordinator",
        kind: "error",
        content: `[error] ${errMsg}`,
        refs,
        durationMs: elapsed
      });
      this.emit("ant-finished", { colonyId, name, seq: msg.seq, ok: false, error: errMsg });
      return { ok: false, seq: msg.seq, durationMs: elapsed, error: errMsg };
    } finally {
      this._clearRunningProc(key, runToken);
      if (acquiredCodex) {
        this._releaseCodexSlot();
      }
    }
  }

  notifyAntFinished(colonyId, name, ok = true, extra = {}) {
    this.emit("ant-finished", {
      colonyId,
      name,
      ok: Boolean(ok),
      ...(extra && typeof extra === "object" ? extra : {})
    });
  }

  waitForCompletion(colonyId, { targetAnt = "", timeoutSec = 120 } = {}) {
    const isTargetDone = () => {
      const ants = this.store.listAnts(colonyId);
      if (targetAnt) {
        const a = ants.find((x) => x.name === targetAnt);
        return !a || (a.state !== "working" && a.state !== "queued");
      }
      // When targetAnt is omitted, ONLY wait for CLI ants (codex/dsh) so native ants never cause a timeout hang
      const busy = ants.filter(
        (x) => (x.engine === "codex" || x.engine === "dsh") && (x.state === "working" || x.state === "queued")
      );
      return busy.length === 0;
    };

    if (isTargetDone()) {
      return Promise.resolve({ timedOut: false, alreadyIdle: true });
    }

    return new Promise((resolve) => {
      const ms = Math.max(5, Math.min(600, Number(timeoutSec) || 120)) * 1000;
      const onFinish = (ev) => {
        if (ev.colonyId !== colonyId) return;
        if (targetAnt && ev.name !== targetAnt) return;
        clearTimeout(timer);
        this.off("ant-finished", onFinish);
        resolve({ timedOut: false, finishedAnt: ev.name, seq: ev.seq, ok: ev.ok });
      };
      const timer = setTimeout(() => {
        this.off("ant-finished", onFinish);
        resolve({ timedOut: true });
      }, ms);
      timer.unref?.();
      this.on("ant-finished", onFinish);
    });
  }
}
