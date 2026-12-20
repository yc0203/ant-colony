// Official CLI Runner Engine for Ant Colony v1.5.0 (Codex CLI + DSH CLI only — NEVER reverse proxy)
import { execFile, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import {
  DEFAULT_MAX_CODEX_CONCURRENCY,
  HARD_MAX_CODEX_CONCURRENCY,
  buildRoleIdentityConstraint,
  resolveExpertTitle
} from "./routing.mjs";
import { compactWithAnchors, isPidAlive } from "./store.mjs";
import { AppServerPool, isAppServerEnabled } from "./app-server-client.mjs";

export const EFFORT_PATTERN = /^[a-z0-9_-]+$/i;
export const VALID_SANDBOXES = Object.freeze(["read-only", "workspace-write"]);
export const CLI_STATUS_CACHE_TTL_MS = 15_000;
const CLI_STATUS_NEGATIVE_TTL_MS = 3_000;
const QUOTA_ERROR_PATTERN = /ACCOUNT_QUOTA_EXCEEDED|\b429\b|quota[_ ]?exceeded|rate[_ ]?limit/i;
const TRANSIENT_RESUME_ERROR_PATTERN =
  /timed?\s*out|idle timed out|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|network|\b502\b|\b503\b|\b504\b/i;
const BACKPRESSURE_ERROR_PATTERN = /ACCOUNT_QUOTA_EXCEEDED|\b429\b|quota[_ ]?exceeded|rate[_ ]?limit|timed?\s*out|idle timed out/i;
const BACKPRESSURE_WINDOW_MS = 120_000;
const BACKPRESSURE_DURATION_MS = 60_000;
const ACTIVITY_SQLITE_THROTTLE_MS = 2_500;
const ACTIVITY_TRAILING_FLUSH_MS = 1_500;
const DSH_WIN_CMD_MAX_PROMPT_CHARS = 6000;
const DEFAULT_MAX_STDOUT_CHARS = 4 * 1024 * 1024;
const DEFAULT_MAX_STDERR_CHARS = 1 * 1024 * 1024;
const STREAM_HEAD_RESERVE_CHARS = 16 * 1024;
const MAX_JSONL_CARRY_CHARS = 64 * 1024;
const LOCAL_PATH_KEYS = ["CODEX_INSTALL_DIR", "CODEX_HOME", "DSH_INSTALL_DIR"];

const SPAWN_ENV_CACHE_TTL_MS = 15_000;
const EFFORT_IDLE_TIMEOUT_SEC = Object.freeze({
  low: 180,
  medium: 300,
  high: 480,
  xhigh: 600,
  max: 720,
  ultra: 900,
  persistent: 900
});
const EFFORT_STEP_DOWN_MAP = Object.freeze({
  persistent: "ultra",
  ultra: "max",
  max: "xhigh",
  xhigh: "high",
  high: "medium",
  medium: "medium"
});

export function isCodexImageGenModel(engine, model) {
  return String(engine || "").trim().toLowerCase() === "codex" &&
    String(model || "").trim().toLowerCase() === "image_gen";
}

export function buildCodexImageGenPromptPrefix(now = Date.now()) {
  const ts = new Date(now).toISOString().replace(/[-:T.Z]/g, "").slice(0, 14);
  const rand = Math.random().toString(36).slice(2, 6);
  const suggestedName = `ant-colony-img-${ts}-${rand}.png`;
  return [
    "【内置 image_gen 工具强制约束】",
    `- 必须调用 Codex 内置 \`image_gen\` 工具完成生图/改图，严禁伪造图片或纯文本敷衍。`,
    `- 必须输出到唯一带时间戳文件名（建议 \`${suggestedName}\`），严禁覆盖工作区已有资产文件。`,
    "- 完成后在回复中明确给出图片实际落盘的绝对路径。"
  ].join("\n");
}

export function resolveEffortIdleTimeoutSec(effort, fallbackSec = 300) {
  const eff = String(effort || "").trim().toLowerCase();
  if (Object.prototype.hasOwnProperty.call(EFFORT_IDLE_TIMEOUT_SEC, eff)) {
    return EFFORT_IDLE_TIMEOUT_SEC[eff];
  }
  return Math.max(15, Math.min(3600, Number(fallbackSec) || 300));
}

export function computeKillRecommendation(idleSec, effortOrIdleSec = null) {
  const sec = Math.max(0, Number(idleSec) || 0);
  if (sec < 120) return "DO_NOT_KILL (active)";
  let staleSec = 240;
  if (typeof effortOrIdleSec === "number" && Number.isFinite(effortOrIdleSec) && effortOrIdleSec > 0) {
    staleSec = Math.max(240, effortOrIdleSec);
  } else if (typeof effortOrIdleSec === "string" && effortOrIdleSec.trim()) {
    staleSec = Math.max(240, resolveEffortIdleTimeoutSec(effortOrIdleSec, 240));
  }
  if (sec < staleSec) return "WARN_SLOW";
  return "STALE";
}

export function stepDownEffortOnTimeout(effort) {
  const eff = String(effort || "").trim().toLowerCase();
  if (Object.prototype.hasOwnProperty.call(EFFORT_STEP_DOWN_MAP, eff)) {
    return EFFORT_STEP_DOWN_MAP[eff];
  }
  return eff || "medium";
}

export function extractActivitySummaryFromJsonlEvent(ev, engine = "codex") {
  if (!ev || typeof ev !== "object") return "";
  const clip = (s, max = 72) => {
    const clean = String(s || "").replace(/\s+/g, " ").trim();
    if (!clean) return "";
    return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
  };
  const t = String(ev.type || "").toLowerCase();
  if (t === "thread.started") return "session started";
  if (t === "turn.started") return "turn started";
  if (t === "turn.completed") return "turn completed";
  if (t === "status" && engine === "dsh") return "refining prompt";
  if (t === "final" && engine === "dsh") return "finalizing output";

  const item = ev.item && typeof ev.item === "object" ? ev.item : null;
  if (item) {
    const it = String(item.type || "").toLowerCase();
    if (it === "command_execution" || it === "local_shell_call" || it === "shell_call") {
      const cmd = item.command || item.cmd || item.input?.command || "";
      return clip(cmd ? `running: ${cmd}` : "running command");
    }
    if (it === "file_change" || it === "patch_apply" || it === "apply_patch") {
      const targetFile =
        item.file ||
        item.path ||
        (Array.isArray(item.changes) && item.changes[0]?.path) ||
        (Array.isArray(item.files) && item.files[0]) ||
        "";
      return clip(targetFile ? `editing ${path.basename(String(targetFile))}` : "editing files");
    }
    if (it === "reasoning") {
      const txt = typeof item.text === "string" ? item.text.trim() : "";
      if (txt) return clip(`reasoning: ${txt.split("\n")[0]}`);
      return "reasoning";
    }
    if (it === "mcp_tool_call" || it === "function_call" || it === "tool_call") {
      const toolName = item.tool || item.name || item.function?.name || "";
      return clip(toolName ? `tool: ${toolName}` : "calling tool");
    }
    if (it === "agent_message" || it === "message") {
      return "drafting response";
    }
  }

  if (t.includes("reasoning")) return "reasoning";
  if (t.includes("command") || t.includes("exec")) return "running command";
  if (t.includes("file") || t.includes("patch")) return "editing files";
  if (t.includes("tool")) return "calling tool";
  if (t === "error" || ev.error) return "handling error";
  return "streaming output";
}

function readPostTurnGitDiffStat(cwd, { maxLines = 4, timeoutMs = 2000 } = {}) {
  if (!cwd || typeof cwd !== "string") return Promise.resolve("");
  try {
    if (!fs.existsSync(cwd)) return Promise.resolve("");
  } catch {
    return Promise.resolve("");
  }
  const boundedTimeout = Math.max(300, Math.min(5000, Number(timeoutMs) || 2000));
  return new Promise((resolve) => {
    try {
      const child = execFile(
        "git",
        ["--no-optional-locks", "diff", "--stat"],
        {
          cwd,
          encoding: "utf8",
          windowsHide: true,
          timeout: boundedTimeout,
          maxBuffer: 256 * 1024
        },
        (err, stdout) => {
          if (err) {
            resolve("");
            return;
          }
          const lines = String(stdout || "")
            .split(/\r?\n/)
            .map((l) => l.trimEnd())
            .filter(Boolean);
          if (lines.length === 0) {
            resolve("");
            return;
          }
          const cap = Math.max(1, Math.min(8, Number(maxLines) || 4));
          if (lines.length <= cap) {
            resolve(lines.join("\n"));
            return;
          }
          // Keep top (cap-1) files + final summary line ("N files changed, ...")
          resolve([...lines.slice(0, cap - 1), lines[lines.length - 1]].join("\n"));
        }
      );
      child.unref?.();
    } catch {
      resolve("");
    }
  });
}

const VALID_ARCHIVE_ACTIONS = new Set(["archive", "unarchive"]);
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9._:@-]{1,256}$/;

export function buildCodexArchiveArgs(sessionId, action = "archive") {
  const cleanAction = String(action || "archive").trim().toLowerCase();
  if (!VALID_ARCHIVE_ACTIONS.has(cleanAction)) {
    throw new Error(`Invalid Codex archive action '${action}'; expected 'archive' or 'unarchive'.`);
  }
  const cleanSession = typeof sessionId === "string" ? sessionId.trim() : "";
  if (!cleanSession || !SAFE_SESSION_ID_RE.test(cleanSession)) {
    throw new Error("Invalid Codex sessionId for archive/unarchive.");
  }
  return [cleanAction, cleanSession];
}

export function runCodexArchiveCmd(
  sessionId,
  action = "archive",
  { binPath = "", timeoutMs = 8000, unref = false, spawnImpl = spawn } = {}
) {
  let args;
  try {
    args = buildCodexArchiveArgs(sessionId, action);
  } catch (err) {
    return Promise.resolve({
      ok: false,
      action: String(action || "archive"),
      sessionId: String(sessionId || ""),
      error: err?.message || String(err)
    });
  }

  const bin = String(binPath || "").trim() || resolveNativeCodexExe() || resolveCodexBin();
  if (!bin) {
    return Promise.resolve({
      ok: false,
      action: args[0],
      sessionId: args[1],
      error: "Codex CLI binary not found"
    });
  }

  return new Promise((resolve) => {
    const isJsEntry = /\.(m?js|cjs)$/i.test(bin);
    const isWinCmd = !isJsEntry && process.platform === "win32" && /\.(cmd|bat)$/i.test(bin);
    const spawnCmd = isJsEntry ? process.execPath : isWinCmd ? "cmd.exe" : bin;
    const spawnArgs = isJsEntry ? [bin, ...args] : isWinCmd ? ["/d", "/s", "/c", bin, ...args] : args;

    let settled = false;
    let stderrText = "";
    let timer = null;
    let child = null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      resolve(result);
    };

    try {
      child = spawnImpl(spawnCmd, spawnArgs, {
        env: buildSpawnEnv(),
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"]
      });
    } catch (err) {
      finish({
        ok: false,
        action: args[0],
        sessionId: args[1],
        error: err?.message || String(err)
      });
      return;
    }

    const capMs = Math.max(500, Math.min(30_000, Number(timeoutMs) || 8000));
    timer = setTimeout(() => {
      if (settled) return;
      void killChildProcessAsync(child);
      finish({
        ok: false,
        action: args[0],
        sessionId: args[1],
        error: `codex ${args[0]} timed out after ${capMs}ms`
      });
    }, capMs);
    timer.unref?.();

    child?.stdout?.on?.("data", () => {});
    if (child?.stderr) {
      child.stderr.setEncoding?.("utf8");
      child.stderr.on?.("data", (chunk) => {
        if (stderrText.length < 512) {
          stderrText += String(chunk || "").slice(0, 512 - stderrText.length);
        }
      });
    }

    child?.on?.("error", (err) => {
      finish({
        ok: false,
        action: args[0],
        sessionId: args[1],
        error: err?.message || String(err)
      });
    });

    child?.on?.("close", (code) => {
      if (code === 0) {
        finish({ ok: true, action: args[0], sessionId: args[1] });
      } else {
        finish({
          ok: false,
          action: args[0],
          sessionId: args[1],
          code: code ?? 1,
          error: stderrText.trim() || `codex ${args[0]} exited with code ${code ?? 1}`
        });
      }
    });

    if (unref) {
      child?.unref?.();
    }
  });
}

const _cliStatusCache = new Map();
let _spawnEnvPathCache = null;

export function clearCliStatusCache() {
  _cliStatusCache.clear();
  _spawnEnvPathCache = null;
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

export function killChildProcessAsync(child) {
  if (!child) return Promise.resolve();
  const pid = Number(child.pid || 0);
  if (process.platform === "win32" && Number.isInteger(pid) && pid > 0) {
    return new Promise((resolve) => {
      try {
        const killer = execFile(
          "taskkill",
          ["/pid", String(pid), "/T", "/F"],
          { windowsHide: true, timeout: 5000 },
          (err) => {
            if (err) {
              try {
                child.kill("SIGTERM");
              } catch {}
            }
            resolve();
          }
        );
        killer.unref?.();
      } catch {
        try {
          child.kill("SIGTERM");
        } catch {}
        resolve();
      }
    });
  }
  try {
    child.kill("SIGTERM");
  } catch {}
  return Promise.resolve();
}

function getSpawnEnvFingerprint() {
  const configPath = resolveLocalConfigPath();
  return [
    process.env.CODEX_INSTALL_DIR || "",
    process.env.DSH_INSTALL_DIR || "",
    process.env.CODEX_HOME || "",
    process.env.Path || process.env.PATH || "",
    configPath,
    safeFileMtimeMs(configPath)
  ].join("\0");
}

function buildSpawnEnv() {
  const now = Date.now();
  const curPath = process.env.Path || process.env.PATH || "";
  const fingerprint = getSpawnEnvFingerprint();
  let extraPaths;
  let codexHome;

  if (
    _spawnEnvPathCache &&
    _spawnEnvPathCache.fingerprint === fingerprint &&
    now - _spawnEnvPathCache.at < SPAWN_ENV_CACHE_TTL_MS
  ) {
    extraPaths = _spawnEnvPathCache.extraPaths;
    codexHome = _spawnEnvPathCache.codexHome;
  } else {
    const localConfig = readLocalPluginConfig();
    const existingEntries = curPath
      .split(path.delimiter)
      .map((p) => p.trim())
      .filter(Boolean);
    const seen = new Set(existingEntries.map((p) => (process.platform === "win32" ? p.toLowerCase() : p)));
    extraPaths = [];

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
    codexHome = getConfiguredCliPath("CODEX_HOME", localConfig);
    _spawnEnvPathCache = { fingerprint, extraPaths, codexHome, at: now };
  }

  const mergedPath = [...extraPaths, curPath].filter(Boolean).join(path.delimiter);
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
    expertTitle = "",
    name = "",
    sandbox = "",
    channel = "",
    taskTitle = "",
    isWarmResume = false,
    previousSandbox = "",
    previousRole = "",
    roleIdentity = undefined,
    alreadyInjectedSeqs = [],
    failoverDelta = ""
  } = {}
) {
  const parts = [];
  const cleanBrief = String(brief || "").trim();

  // Inject compact Role Contract on cold spawn; on warm resume, preserve Prompt Cache (0 lines unless sandbox/role changed)
  const hasRoleContext = Boolean(role || expertTitle || name || sandbox || isWarmResume);
  const shouldApplyIdentity = roleIdentity === false ? false : roleIdentity === true || hasRoleContext;
  if (shouldApplyIdentity && !cleanBrief.startsWith("【角色身份契约")) {
    const identityBlock = buildRoleIdentityConstraint({
      role,
      expertTitle: resolveExpertTitle(role, expertTitle),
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

  const cleanFailover = String(failoverDelta || "").trim();
  if (cleanFailover) {
    parts.push(cleanFailover);
  }

  if (Array.isArray(refMessages) && refMessages.length > 0) {
    const seenSet = new Set(
      (Array.isArray(alreadyInjectedSeqs) ? alreadyInjectedSeqs : [])
        .map((n) => Math.trunc(Number(n)))
        .filter((n) => Number.isInteger(n) && n > 0)
    );
    const reusedSeqs = [];
    const freshRefs = [];
    if (isWarmResume && seenSet.size > 0) {
      for (const msg of refMessages) {
        const seqNum = Math.trunc(Number(msg?.seq));
        if (seqNum > 0 && seenSet.has(seqNum)) reusedSeqs.push(seqNum);
        else freshRefs.push(msg);
      }
    } else {
      freshRefs.push(...refMessages);
    }

    if (reusedSeqs.length > 0) {
      const reusedLabel = reusedSeqs.map((s) => `#${s}`).join(", ");
      const freshLabel = freshRefs.length > 0 ? `；本次仅追加：${freshRefs.map((m) => `#${m.seq}`).join(", ")}` : "（无新增前置引用）";
      parts.push(`已注入前置引用：${reusedLabel}（热缓存已保留）${freshLabel}`);
    }

    if (freshRefs.length > 0) {
      parts.push("【精准引用的看板前置信息（仅注入与你任务直接相关的条目，保持上下文精简）】");
      let used = 0;
      for (const msg of freshRefs) {
        const header = `- #${msg.seq} [${msg.sender}${msg.sender_model ? ` · ${msg.sender_model}` : ""}] (${msg.channel}):`;
        let body = String(msg.content || "").trim();
        const budget = Math.max(300, maxRefChars - used);
        if (body.length > budget) {
          body = `${compactWithAnchors(body, Math.max(120, budget - 24))}\n...[已锚点压缩，完整版见看板]`;
        }
        parts.push(`${header}\n${body}`);
        used += body.length;
        if (used >= maxRefChars) break;
      }
      parts.push("---\n【你的具体任务】");
    }
  }
  if (cleanBrief) {
    parts.push(cleanBrief);
  }
  return parts.join("\n\n");
}

function extractUsageBreakdown(usage) {
  if (!usage || typeof usage !== "object") {
    return { totalTokens: 0, inputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0 };
  }
  const toNonNegInt = (val) => {
    if (val === undefined || val === null || val === "") return 0;
    const num = Number(val);
    return Number.isFinite(num) && num > 0 ? Math.round(num) : 0;
  };
  const inputTokens = toNonNegInt(usage.input_tokens ?? usage.inputTokens);
  const outputTokens = toNonNegInt(usage.output_tokens ?? usage.outputTokens);
  const cachedInputTokens = toNonNegInt(
    usage.cached_input_tokens ??
      usage.cachedInputTokens ??
      usage.input_tokens_details?.cached_tokens ??
      usage.prompt_tokens_details?.cached_tokens
  );
  const reasoningTokens = toNonNegInt(
    usage.output_tokens_details?.reasoning_tokens ??
      usage.reasoning_tokens ??
      usage.reasoningTokens ??
      usage.completion_tokens_details?.reasoning_tokens
  );
  const direct = usage.total_tokens ?? usage.totalTokens;
  const totalTokens =
    direct !== undefined && direct !== null && Number.isFinite(Number(direct))
      ? Math.max(0, Math.round(Number(direct)))
      : inputTokens + outputTokens;
  return { totalTokens, inputTokens, cachedInputTokens, reasoningTokens };
}

function extractUsageTokens(usage) {
  return extractUsageBreakdown(usage).totalTokens;
}

export function parseCodexJsonlOutput(stdout, stderr) {
  let sessionId = "";
  const agentMessages = [];
  let turnUsageSum = 0;
  let turnInputSum = 0;
  let turnCachedSum = 0;
  let turnReasoningSum = 0;
  let fallbackMaxTokens = 0;
  let fallbackMaxInput = 0;
  let fallbackMaxCached = 0;
  let fallbackMaxReasoning = 0;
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

      // Accumulate token usage (total + input + cached + reasoning) from Codex JSONL stream
      if (ev.type === "turn.completed" && ev.usage) {
        const u = extractUsageBreakdown(ev.usage);
        turnUsageSum += u.totalTokens;
        turnInputSum += u.inputTokens;
        turnCachedSum += u.cachedInputTokens;
        turnReasoningSum += u.reasoningTokens;
      } else if (ev.usage) {
        const u = extractUsageBreakdown(ev.usage);
        if (u.totalTokens > fallbackMaxTokens) fallbackMaxTokens = u.totalTokens;
        if (u.inputTokens > fallbackMaxInput) fallbackMaxInput = u.inputTokens;
        if (u.cachedInputTokens > fallbackMaxCached) fallbackMaxCached = u.cachedInputTokens;
        if (u.reasoningTokens > fallbackMaxReasoning) fallbackMaxReasoning = u.reasoningTokens;
      } else if (ev.payload?.type === "token_count" && ev.payload?.info?.total_token_usage) {
        const u = extractUsageBreakdown(ev.payload.info.total_token_usage);
        if (u.totalTokens > fallbackMaxTokens) fallbackMaxTokens = u.totalTokens;
        if (u.inputTokens > fallbackMaxInput) fallbackMaxInput = u.inputTokens;
        if (u.cachedInputTokens > fallbackMaxCached) fallbackMaxCached = u.cachedInputTokens;
        if (u.reasoningTokens > fallbackMaxReasoning) fallbackMaxReasoning = u.reasoningTokens;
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
  const inputTokens = turnInputSum > 0 ? turnInputSum : fallbackMaxInput;
  const cachedInputTokens = turnCachedSum > 0 ? turnCachedSum : fallbackMaxCached;
  const reasoningTokens = turnReasoningSum > 0 ? turnReasoningSum : fallbackMaxReasoning;
  return { sessionId, finalText, totalTokens, inputTokens, cachedInputTokens, reasoningTokens };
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
        : baseTimeoutMs >= 15000
          ? Math.min(1800 * 1000, Math.max(effectiveIdleMs * 2, effectiveIdleMs + 300 * 1000))
          : effectiveIdleMs * 3;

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
        void killChildProcessAsync(child);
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
      void killChildProcessAsync(child);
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
    this.runningAppServerTurns = new Map(); // key `${colonyId}:${name}` -> { runToken, cancel }
    this.liveActivities = new Map(); // key `${colonyId}:${name}` -> live telemetry snapshot
    this._codexFailureTimestamps = [];
    this._codexBackpressureUntil = 0;
    this._backpressureTimer = null;
    this._runSeq = 0;
    this._appServerPool = null;
  }

  _getAppServerPool() {
    if (!this._appServerPool) {
      this._appServerPool = new AppServerPool({
        resolveBin: () => resolveNativeCodexExe() || resolveCodexBin(),
        getEnv: buildSpawnEnv,
        cwd: process.cwd()
      });
    }
    return this._appServerPool;
  }

  async _tryRunCodexViaAppServer({
    key,
    runToken,
    fresh,
    runPrompt,
    runEffort,
    runResume,
    runSessionId,
    isImageGen,
    isEphemeral,
    resolvedIdleMs,
    resolvedMaxMs,
    onEvent
  }) {
    const pool = this._getAppServerPool();
    const collected = [];
    let threadId = runResume ? runSessionId : "";
    let usage = { totalTokens: 0, inputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0 };
    let resolveTurn;
    let rejectTurn;
    let settled = false;
    let idleTimer = null;
    let hardTimer = null;

    const clearTimers = () => {
      if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
      if (hardTimer) { clearTimeout(hardTimer); hardTimer = null; }
    };
    const armIdle = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        clearTimers();
        rejectTurn(new Error(`app-server idle timed out after ${Math.round(resolvedIdleMs / 1000)}s`));
      }, resolvedIdleMs);
      idleTimer.unref?.();
    };
    const donePromise = new Promise((res, rej) => { resolveTurn = res; rejectTurn = rej; });
    donePromise.catch(() => {});

    let cancelledExternally = false;
    const cancelTurn = () => {
      cancelledExternally = true;
      if (settled) return;
      settled = true;
      clearTimers();
      if (threadId) {
        try { pool.notify?.("turn/interrupt", { threadId }); } catch {}
      }
      const abortErr = new Error("app-server turn cancelled");
      abortErr.cancelled = true;
      rejectTurn(abortErr);
    };
    if (key) {
      this.runningAppServerTurns.set(key, { runToken, cancel: cancelTurn });
    }

    const onNotif = (msg) => {
      if (settled || !msg || !msg.method) return;
      const p = msg.params || {};
      const m = String(msg.method);
      if (p.threadId && threadId && p.threadId !== threadId) return;
      armIdle();
      if (typeof onEvent === "function") onEvent({ type: m.replace(/\//g, "."), ...p });
      if (m === "item/completed" && p.item) {
        if (p.item.type === "agent_message" && typeof p.item.text === "string") {
          collected.push(p.item.text);
        } else if (p.item.type === "message" && Array.isArray(p.item.content)) {
          const joined = p.item.content.map((c) => (typeof c === "string" ? c : c?.text || "")).filter(Boolean).join("\n");
          if (joined) collected.push(joined);
        }
      } else if (m === "turn/completed") {
        if (p.usage) {
          const u = extractUsageBreakdown(p.usage);
          usage = {
            totalTokens: usage.totalTokens + u.totalTokens,
            inputTokens: usage.inputTokens + u.inputTokens,
            cachedInputTokens: usage.cachedInputTokens + u.cachedInputTokens,
            reasoningTokens: usage.reasoningTokens + u.reasoningTokens
          };
        }
        settled = true;
        clearTimers();
        resolveTurn();
      } else if (m === "error" || p.error) {
        settled = true;
        clearTimers();
        rejectTurn(new Error(p.error?.message || p.message || "app-server turn error"));
      }
    };
    const onCrash = (err) => {
      if (settled) return;
      settled = true;
      clearTimers();
      rejectTurn(err || new Error("app-server crashed"));
    };

    pool.on("notification", onNotif);
    pool.on?.("crash", onCrash);
    try {
      armIdle();
      hardTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        clearTimers();
        rejectTurn(new Error(`app-server exceeded max runtime (${Math.round(resolvedMaxMs / 1000)}s)`));
      }, resolvedMaxMs);
      hardTimer.unref?.();

      const startParams = {
        cwd: fresh.cwd || process.cwd(),
        ...(fresh.sandbox ? { sandbox: assertValidSandbox(fresh.sandbox) } : {}),
        ...(!isImageGen && fresh.model ? { model: fresh.model } : {}),
        ...(runEffort ? { reasoningEffort: assertValidEffort(runEffort) } : {}),
        ...(isEphemeral ? { ephemeral: true } : {})
      };
      const threadRes = runResume && runSessionId
        ? await pool.request("thread/resume", { threadId: runSessionId, ...startParams }, { timeoutMs: Math.min(30_000, resolvedIdleMs) })
        : await pool.request("thread/start", startParams, { timeoutMs: Math.min(30_000, resolvedIdleMs) });
      if (cancelledExternally) {
        const abortErr = new Error("app-server turn cancelled");
        abortErr.cancelled = true;
        throw abortErr;
      }
      threadId = String(threadRes?.thread?.id || threadRes?.threadId || threadId || "").trim();
      if (!threadId) throw new Error("app-server did not return a threadId");
      if (typeof onEvent === "function") onEvent({ type: "thread.started", thread_id: threadId });

      const turnRes = await pool.request(
        "turn/start",
        { threadId, input: [{ type: "text", text: runPrompt }] },
        { timeoutMs: Math.min(30_000, resolvedIdleMs) }
      );
      if (cancelledExternally) {
        const abortErr = new Error("app-server turn cancelled");
        abortErr.cancelled = true;
        throw abortErr;
      }
      if (turnRes?.turn?.status === "completed" || turnRes?.finalText) {
        if (typeof turnRes?.finalText === "string" && turnRes.finalText.trim()) collected.push(turnRes.finalText.trim());
        if (turnRes?.usage) usage = extractUsageBreakdown(turnRes.usage);
        settled = true;
        clearTimers();
        resolveTurn();
      }
      await donePromise;
      return {
        ok: true,
        sessionId: threadId,
        finalText: collected.length > 0 ? collected[collected.length - 1].trim() : "",
        ...usage
      };
    } finally {
      clearTimers();
      if (key) {
        const curTurn = this.runningAppServerTurns.get(key);
        if (curTurn && curTurn.runToken === runToken) {
          this.runningAppServerTurns.delete(key);
        }
      }
      if (typeof pool.off === "function") {
        pool.off("notification", onNotif);
        pool.off("crash", onCrash);
      } else if (typeof pool.removeListener === "function") {
        pool.removeListener("notification", onNotif);
        pool.removeListener("crash", onCrash);
      }
    }
  }

  isCodexBackpressureActive(now = Date.now()) {
    if (this._codexBackpressureUntil > now) return true;
    if (this._codexBackpressureUntil > 0 && this._codexBackpressureUntil <= now) {
      this._codexBackpressureUntil = 0;
      if (this._backpressureTimer) {
        clearTimeout(this._backpressureTimer);
        this._backpressureTimer = null;
      }
      try {
        this.store?.setSetting?.("codex_backpressure_until", "0");
      } catch {}
    }
    return false;
  }

  recordCodexFailure(errMsg = "", now = Date.now()) {
    if (!BACKPRESSURE_ERROR_PATTERN.test(String(errMsg || ""))) return false;
    this._codexFailureTimestamps = this._codexFailureTimestamps.filter((ts) => now - ts <= BACKPRESSURE_WINDOW_MS);
    this._codexFailureTimestamps.push(now);
    if (this._codexFailureTimestamps.length >= 2) {
      this._codexBackpressureUntil = Math.max(this._codexBackpressureUntil, now + BACKPRESSURE_DURATION_MS);
      if (this._backpressureTimer) {
        clearTimeout(this._backpressureTimer);
      }
      const delayMs = Math.max(50, this._codexBackpressureUntil - Date.now() + 20);
      this._backpressureTimer = setTimeout(() => {
        this._backpressureTimer = null;
        this.isCodexBackpressureActive();
        this._drainCodexQueue();
      }, delayMs);
      this._backpressureTimer.unref?.();
      try {
        this.store?.setSetting?.("codex_backpressure_until", String(this._codexBackpressureUntil));
      } catch {}
      return true;
    }
    return false;
  }

  clearCodexBackpressure() {
    this._codexFailureTimestamps = [];
    this._codexBackpressureUntil = 0;
    if (this._backpressureTimer) {
      clearTimeout(this._backpressureTimer);
      this._backpressureTimer = null;
    }
    try {
      this.store?.setSetting?.("codex_backpressure_until", "0");
    } catch {}
    this._drainCodexQueue();
  }

  getLiveActivities(colonyId = "") {
    const now = Date.now();
    const out = [];
    for (const [key, rec] of this.liveActivities.entries()) {
      if (colonyId && rec.colonyId !== colonyId) continue;
      const proc = this.runningProcs.get(key);
      const asTurn = this.runningAppServerTurns.get(key);
      const pidAlive = Boolean(
        rec.pidAlive === true ||
          (proc?.child && proc.child.exitCode === null && !proc.child.killed) ||
          asTurn
      );
      const startedAt = rec.startedAt || now;
      const lastAt = rec.lastEventAt || startedAt;
      const elapsedSec = Math.max(0, Math.round((now - startedAt) / 1000));
      const idleSec = Math.max(0, Math.round((now - lastAt) / 1000));
      const idleTimeoutSec = rec.idleTimeoutSec || resolveEffortIdleTimeoutSec(rec.effort, 300);
      out.push({
        colonyId: rec.colonyId,
        name: rec.name,
        engine: rec.engine,
        startedAt: rec.startedAt,
        lastEventAt: rec.lastEventAt,
        elapsedSec,
        idleSec,
        idleTimeoutSec,
        eventCount: rec.eventCount,
        lastEventType: rec.lastEventType,
        lastActivitySummary: rec.lastActivitySummary,
        bytesReceived: rec.bytesReceived,
        pidAlive,
        killRecommendation: computeKillRecommendation(idleSec, idleTimeoutSec)
      });
    }
    return out;
  }

  getConfiguredMaxCodexConcurrency(colonyId) {
    const col = this.store.getColony(colonyId);
    const val = col?.max_codex_concurrency;
    const raw =
      val === undefined || val === null || val === ""
        ? DEFAULT_MAX_CODEX_CONCURRENCY
        : Number(val);
    const normalized = Number.isFinite(raw) ? Math.trunc(raw) : DEFAULT_MAX_CODEX_CONCURRENCY;
    return Math.max(1, Math.min(HARD_MAX_CODEX_CONCURRENCY, normalized));
  }

  getMaxCodexConcurrency(colonyId) {
    const configured = this.getConfiguredMaxCodexConcurrency(colonyId);
    if (this.isCodexBackpressureActive()) {
      return 1;
    }
    return configured;
  }

  getSlotStats(colonyId) {
    const activeQueued = this.codexQueue.filter((q) => !q.cancelled);
    const backpressure = this.isCodexBackpressureActive();
    const runningSet = new Set([...this.runningProcs.keys(), ...this.runningAppServerTurns.keys()]);
    return {
      activeCodex: this.activeCodex,
      queuedCodex: activeQueued.length,
      maxCodexConcurrency: this.getMaxCodexConcurrency(colonyId),
      configuredMaxCodexConcurrency: this.getConfiguredMaxCodexConcurrency(colonyId),
      codexBackpressure: backpressure,
      ...(backpressure ? { backpressureUntil: this._codexBackpressureUntil } : {}),
      runningAnts: Array.from(runningSet),
      queuedAnts: activeQueued.map((q) => q.key)
    };
  }

  _clearRunningProc(key, runToken) {
    const current = this.runningProcs.get(key);
    if (current && current.runToken === runToken) {
      this.runningProcs.delete(key);
    }
  }

  _clearLiveActivity(key, runToken, colonyId, name, { syncStore = true } = {}) {
    const current = this.liveActivities.get(key);
    if (current && current.runToken === runToken) {
      if (current.flushTimer) {
        clearTimeout(current.flushTimer);
        current.flushTimer = null;
      }
      this.liveActivities.delete(key);
      if (syncStore) {
        try {
          this.store?.updateAntActivity?.(colonyId, name, { lastActivityAt: Date.now(), lastActivitySummary: "" });
        } catch {}
      }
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

  _drainCodexQueue() {
    while (this.codexQueue.length > 0) {
      const head = this.codexQueue[0];
      if (!head || head.cancelled) {
        this.codexQueue.shift();
        continue;
      }
      const maxSlots = Math.max(1, Number(this.getMaxCodexConcurrency(head.colonyId)) || 1);
      if (this.activeCodex > 0 && this.activeCodex >= maxSlots) {
        break;
      }
      this.codexQueue.shift();
      this.activeCodex += 1;
      head.resolve({ acquired: true, cancelled: false });
    }
  }

  _releaseCodexSlot() {
    this.activeCodex = Math.max(0, this.activeCodex - 1);
    this._drainCodexQueue();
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

    // Interrupt any active app-server turn for this ant
    const asEntry = this.runningAppServerTurns.get(key);
    if (asEntry) {
      this.runningAppServerTurns.delete(key);
      try {
        asEntry.cancel?.();
      } catch {}
      cancelled = true;
    }

    // Terminate any active CLI process for this ant asynchronously
    const procEntry = this.runningProcs.get(key);
    if (procEntry && procEntry.child) {
      this.runningProcs.delete(key);
      void killChildProcessAsync(procEntry.child);
      cancelled = true;
    }
    if (this.liveActivities.has(key)) {
      const act = this.liveActivities.get(key);
      if (act?.flushTimer) {
        clearTimeout(act.flushTimer);
        act.flushTimer = null;
      }
      this.liveActivities.delete(key);
      try {
        this.store?.updateAntActivity?.(colonyId, name, { lastActivityAt: Date.now(), lastActivitySummary: "" });
      } catch {}
    }

    return cancelled;
  }

  shutdownAll() {
    if (this._backpressureTimer) {
      clearTimeout(this._backpressureTimer);
      this._backpressureTimer = null;
    }
    let dequeuedWaiters = 0;
    while (this.codexQueue.length > 0) {
      const entry = this.codexQueue.shift();
      if (entry && !entry.cancelled) {
        entry.cancelled = true;
        entry.resolve({ acquired: false, cancelled: true });
        dequeuedWaiters += 1;
      }
    }

    for (const [key, asEntry] of Array.from(this.runningAppServerTurns.entries())) {
      this.runningAppServerTurns.delete(key);
      try {
        asEntry?.cancel?.();
      } catch {}
    }

    let killedProcesses = 0;
    for (const [key, entry] of Array.from(this.runningProcs.entries())) {
      this.runningProcs.delete(key);
      if (entry?.child) {
        killChildProcess(entry.child);
        killedProcesses += 1;
      }
    }
    for (const act of this.liveActivities.values()) {
      if (act?.flushTimer) {
        clearTimeout(act.flushTimer);
        act.flushTimer = null;
      }
    }
    this.liveActivities.clear();
    if (this._appServerPool) {
      try {
        this._appServerPool.close();
      } catch {}
      this._appServerPool = null;
    }

    this.activeCodex = 0;
    return { killedProcesses, dequeuedWaiters };
  }

  async runAntTurn({
    colonyId,
    name,
    prompt,
    timeoutSec = 300,
    explicitTimeout = false,
    idleTimeoutMs = null,
    maxTimeoutMs = null,
    allowAutoResume = undefined,
    resume = false,
    ephemeral = false,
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
    const isEphemeral = Boolean(ephemeral && !resume);
    let acquiredCodex = false;
    let liveSessionId = "";
    let pidsCleared = false;
    const runStoreTx = (fn) =>
      typeof this.store.withTransaction === "function" ? this.store.withTransaction(fn) : fn();

    const safeClearOwnedPids = () => {
      try {
        const procOwner = this.runningProcs.get(key);
        const asOwner = this.runningAppServerTurns.get(key);
        const actOwner = this.liveActivities.get(key);
        const ownedInMem =
          (procOwner && procOwner.runToken === runToken) ||
          (asOwner && asOwner.runToken === runToken) ||
          (actOwner && actOwner.runToken === runToken);
        const cur = this.store.getAnt(colonyId, name);
        if (!cur) return;
        const ownedInDb = Number(cur.owner_pid || 0) === process.pid;
        const hasNonZeroPids = Number(cur.owner_pid || 0) !== 0 || Number(cur.worker_pid || 0) !== 0;
        if ((ownedInMem || ownedInDb) && hasNonZeroPids) {
          this.store.updateAntState(colonyId, name, { ownerPid: 0, workerPid: 0 });
        }
        pidsCleared = true;
      } catch {}
    };

    try {
      if (ant.engine === "codex") {
        this.store.updateAntState(colonyId, name, {
          state: "queued",
          lastError: "",
          ownerPid: process.pid,
          workerPid: 0
        });
        this.store.updateTaskForAssignee?.(colonyId, name, { status: "queued", taskId });
        const slotRes = await this._acquireCodexSlot(colonyId, name, runToken);
        if (!slotRes?.acquired || slotRes?.cancelled) {
          safeClearOwnedPids();
          this.emit("ant-finished", { colonyId, name, ok: false, killed: true });
          return { ok: false, skipped: true, reason: "cancelled_while_queued" };
        }
        acquiredCodex = true;
      }

      // Check if killed while queued
      const fresh = this.store.getAnt(colonyId, name);
      if (!fresh || fresh.state === "killed") {
        safeClearOwnedPids();
        this.emit("ant-finished", { colonyId, name, ok: false, killed: true });
        return { ok: false, skipped: true, reason: "killed_while_queued" };
      }

      this.store.updateAntState(colonyId, name, {
        state: "working",
        lastError: "",
        ownerPid: process.pid
      });
      this.store.updateTaskForAssignee?.(colonyId, name, { status: "working", taskId });

      // Effort-aware idle timeout when caller omitted explicit timeoutSec (or left default 300)
      const callerPassedCustomTimeout =
        explicitTimeout === true ||
        (timeoutSec !== undefined && timeoutSec !== null && Number(timeoutSec) !== 300);
      const defaultEffortSec =
        fresh.engine === "codex" ? resolveEffortIdleTimeoutSec(fresh.effort, 300) : 300;
      const boundedSec = callerPassedCustomTimeout
        ? Math.max(15, Math.min(3600, Number(timeoutSec) || 300))
        : defaultEffortSec;
      const resolvedIdleMs =
        idleTimeoutMs !== null && idleTimeoutMs !== undefined
          ? Math.max(100, Number(idleTimeoutMs))
          : boundedSec * 1000;
      const resolvedMaxMs =
        maxTimeoutMs !== null && maxTimeoutMs !== undefined
          ? Math.max(resolvedIdleMs, Number(maxTimeoutMs))
          : Math.min(1800 * 1000, Math.max(resolvedIdleMs * 2, resolvedIdleMs + 300 * 1000));

      const activityRec = {
        colonyId,
        name,
        engine: fresh.engine,
        effort: fresh.effort || "",
        idleTimeoutSec: Math.round(resolvedIdleMs / 1000),
        runToken,
        startedAt,
        lastEventAt: startedAt,
        eventCount: 0,
        lastEventType: "started",
        lastActivitySummary: "starting worker",
        bytesReceived: 0,
        lastDbSyncAt: 0,
        flushTimer: null
      };
      const clearActivityFlushTimer = () => {
        if (activityRec.flushTimer) {
          clearTimeout(activityRec.flushTimer);
          activityRec.flushTimer = null;
        }
      };
      this.liveActivities.set(key, activityRec);
      try {
        this.store.updateAntActivity?.(colonyId, name, {
          lastActivityAt: startedAt,
          lastActivitySummary: activityRec.lastActivitySummary
        });
        activityRec.lastDbSyncAt = startedAt;
      } catch {}

      let resultText = "";
      let nextSessionId = fresh.session_id || "";
      liveSessionId = nextSessionId;
      let totalTokens = 0;
      let inputTokens = 0;
      let cachedInputTokens = 0;
      let reasoningTokens = 0;

      const syncActivityToStore = (force = false) => {
        const now = Date.now();
        if (!force && now - activityRec.lastDbSyncAt < ACTIVITY_SQLITE_THROTTLE_MS) {
          if (!activityRec.flushTimer) {
            const timer = setTimeout(() => {
              activityRec.flushTimer = null;
              const cur = this.liveActivities.get(key);
              if (!cur || cur.runToken !== runToken) return;
              activityRec.lastDbSyncAt = Date.now();
              try {
                this.store.updateAntActivity?.(colonyId, name, {
                  lastActivityAt: activityRec.lastEventAt,
                  lastActivitySummary: activityRec.lastActivitySummary
                });
              } catch {}
            }, ACTIVITY_TRAILING_FLUSH_MS);
            timer.unref?.();
            activityRec.flushTimer = timer;
          }
          return;
        }
        clearActivityFlushTimer();
        activityRec.lastDbSyncAt = now;
        try {
          this.store.updateAntActivity?.(colonyId, name, {
            lastActivityAt: activityRec.lastEventAt,
            lastActivitySummary: activityRec.lastActivitySummary
          });
        } catch {}
      };

      const makeStreamActivityHandler = (engineName) => {
        let jsonlCarry = "";
        return (chunk, streamName) => {
          const now = Date.now();
          activityRec.lastEventAt = now;
          activityRec.bytesReceived += chunk ? chunk.length : 0;
          if (streamName !== "stdout") {
            syncActivityToStore(false);
            return;
          }
          jsonlCarry += chunk;
          if (jsonlCarry.length > MAX_JSONL_CARRY_CHARS) {
            jsonlCarry = jsonlCarry.slice(-MAX_JSONL_CARRY_CHARS);
          }
          const lines = jsonlCarry.split(/\r?\n/);
          jsonlCarry = lines.pop() ?? "";
          let meaningfulUpdate = false;
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed.startsWith("{")) continue;
            try {
              const ev = JSON.parse(trimmed);
              activityRec.eventCount += 1;
              if (ev.type) activityRec.lastEventType = String(ev.type);
              if (!liveSessionId && !isEphemeral) {
                const found =
                  ev.type === "thread.started" && typeof ev.thread_id === "string"
                    ? ev.thread_id
                    : ev.session_id
                      ? String(ev.session_id)
                      : ev.sessionId
                        ? String(ev.sessionId)
                        : "";
                if (found) {
                  liveSessionId = found;
                  nextSessionId = found;
                  this.store.updateAntState(colonyId, name, { sessionId: found, codexArchived: 0 });
                }
              }
              const summary = extractActivitySummaryFromJsonlEvent(ev, engineName);
              if (summary) {
                activityRec.lastActivitySummary = summary;
                meaningfulUpdate = true;
              }
            } catch {}
          }
          syncActivityToStore(meaningfulUpdate && activityRec.eventCount <= 2);
        };
      };

      if (fresh.engine === "codex") {
        const isImageGen = isCodexImageGenModel(fresh.engine, fresh.model);
        if (isImageGen && fresh.sandbox !== "workspace-write") {
          throw new Error(
            "codex:image_gen requires sandbox: 'workspace-write' so the generated image can be saved to disk with a unique filename."
          );
        }
        const isPersistentEffort = String(fresh.effort || "").trim().toLowerCase() === "persistent";
        // Prefer native Rust codex.exe directly (windowsHide: true) to avoid codex.js console popup on Windows
        const bin = resolveNativeCodexExe() || resolveCodexBin();
        let autoResumeAttempted = false;
        let runEffort = fresh.effort || "";
        let runResume = Boolean(resume && fresh.session_id);
        let runSessionId = fresh.session_id || "";
        let runPrompt =
          isImageGen && !String(prompt || "").includes("【内置 image_gen 工具强制约束】")
            ? `${buildCodexImageGenPromptPrefix()}\n\n${String(prompt || "").trim()}`
            : prompt;
        let res = null;
        let appServerResult = null;

        if (isAppServerEnabled() && !fresh.worktree) {
          try {
            appServerResult = await this._tryRunCodexViaAppServer({
              key,
              runToken,
              fresh,
              runPrompt,
              runEffort,
              runResume,
              runSessionId,
              isImageGen,
              isEphemeral,
              resolvedIdleMs,
              resolvedMaxMs,
              onEvent: (ev) => {
                activityRec.lastEventAt = Date.now();
                activityRec.eventCount += 1;
                if (ev?.type) activityRec.lastEventType = String(ev.type);
                if (!liveSessionId && !isEphemeral && ev?.type === "thread.started" && typeof ev.thread_id === "string") {
                  liveSessionId = ev.thread_id;
                  nextSessionId = ev.thread_id;
                  this.store.updateAntState(colonyId, name, { sessionId: ev.thread_id, codexArchived: 0 });
                }
                const summary = extractActivitySummaryFromJsonlEvent(ev, "codex");
                if (summary) activityRec.lastActivitySummary = summary;
                syncActivityToStore(activityRec.eventCount <= 2);
              }
            });
          } catch (asErr) {
            if (asErr?.cancelled) {
              clearActivityFlushTimer();
              this.emit("ant-finished", { colonyId, name, ok: false, killed: true });
              return { ok: false, skipped: true, reason: "killed" };
            }
            // Safe zero-risk fallback to stable `codex exec` transport
            appServerResult = null;
          }
          const afterAppServer = this.store.getAnt(colonyId, name);
          if (!afterAppServer || afterAppServer.state === "killed") {
            clearActivityFlushTimer();
            this.emit("ant-finished", { colonyId, name, ok: false, killed: true });
            return { ok: false, skipped: true, reason: "killed" };
          }
        }

        if (appServerResult && appServerResult.ok) {
          if (appServerResult.sessionId && !isEphemeral) nextSessionId = appServerResult.sessionId;
          totalTokens = appServerResult.totalTokens || 0;
          inputTokens = appServerResult.inputTokens || 0;
          cachedInputTokens = appServerResult.cachedInputTokens || 0;
          reasoningTokens = appServerResult.reasoningTokens || 0;
          resultText = appServerResult.finalText || "(codex app-server completed with empty output)";
        } else {
          while (true) {
            const args = runResume ? ["exec", "resume"] : ["exec"];
            // CRITICAL: codex:image_gen is NOT a model slug in models_cache.json; omit -m image_gen
            if (fresh.model && !isImageGen) {
              args.push("-m", fresh.model);
            }
            if (runEffort) {
              const safeEffort = assertValidEffort(runEffort);
              args.push("-c", `model_reasoning_effort=${safeEffort}`);
            }
            if (runResume) {
              // Verified via `codex exec resume --help`: resume uses `-c sandbox_mode=<mode>` (does not accept `-s`/`--sandbox`)
              if (fresh.sandbox) {
                const safeSandbox = assertValidSandbox(fresh.sandbox);
                args.push("-c", `sandbox_mode=${safeSandbox}`);
              }
            } else {
              if (fresh.sandbox) args.push("-s", assertValidSandbox(fresh.sandbox));
              if (fresh.cwd) args.push("-C", fresh.cwd);
              if (fresh.worktree) args.push("--worktree");
              if (isEphemeral) args.push("--ephemeral");
            }
            args.push("--skip-git-repo-check", "--json");
            if (runResume) {
              args.push(runSessionId, "-");
            } else {
              args.push("-");
            }

            try {
              res = await spawnCliWithStdin(bin, args, {
                cwd: fresh.cwd || process.cwd(),
                stdinText: runPrompt,
                timeoutMs: resolvedIdleMs,
                idleTimeoutMs: resolvedIdleMs,
                maxTimeoutMs: resolvedMaxMs,
                onChild: (child) => {
                  this.runningProcs.set(key, { child, engine: "codex", runToken });
                  try {
                    this.store.updateAntState(colonyId, name, {
                      ownerPid: process.pid,
                      workerPid: Number(child?.pid || 0)
                    });
                  } catch {}
                },
                onActivity: makeStreamActivityHandler("codex")
              });
              this._clearRunningProc(key, runToken);
              break;
            } catch (attemptErr) {
              this._clearRunningProc(key, runToken);
              const errMsg = attemptErr?.message || String(attemptErr);
              const afterAttempt = this.store.getAnt(colonyId, name);
              const isKilled = !afterAttempt || afterAttempt.state === "killed";
              const canAutoResume =
                !isPersistentEffort &&
                !autoResumeAttempted &&
                !isKilled &&
                Boolean(liveSessionId) &&
                TRANSIENT_RESUME_ERROR_PATTERN.test(errMsg) &&
                (allowAutoResume === true || (allowAutoResume !== false && resolvedIdleMs >= 5000));

              if (!canAutoResume) {
                throw attemptErr;
              }

              autoResumeAttempted = true;
              const isTimeoutErr = /timed?\s*out|idle timed out/i.test(errMsg);
              const nextEffort = isTimeoutErr ? stepDownEffortOnTimeout(runEffort) : runEffort;
              const reasonLabel = isTimeoutErr ? "idle timeout" : "transient connection error";
              runResume = true;
              runSessionId = liveSessionId;
              runEffort = nextEffort;
              runPrompt = "Continue from your last state and finish the current task.";
              activityRec.lastEventAt = Date.now();
              activityRec.lastEventType = "auto_resume";
              activityRec.lastActivitySummary = `auto-resuming warm session (${nextEffort || "default"})`;
              syncActivityToStore(true);
              try {
                this.store.recordIncident?.({
                  colonyId,
                  severity: "info",
                  kind: "auto_resume",
                  failedAnt: name,
                  replacementAnt: name,
                  taskId,
                  message: `[auto_resume] @${name} hit ${reasonLabel} with warm session; auto-resumed session ${liveSessionId.slice(0, 12)} (${nextEffort || "default"}) to preserve Prompt Cache.`,
                  resolved: true
                });
              } catch {}
            }
          }

          const afterCodex = this.store.getAnt(colonyId, name);
          if (!afterCodex || afterCodex.state === "killed") {
            this.emit("ant-finished", { colonyId, name, ok: false, killed: true });
            return { ok: false, skipped: true, reason: "killed" };
          }

          const parsed = parseCodexJsonlOutput(res.stdout, res.stderr);
          if (parsed.sessionId && !isEphemeral) nextSessionId = parsed.sessionId;
          if (isEphemeral) nextSessionId = fresh.session_id || "";
          totalTokens = parsed.totalTokens || 0;
          inputTokens = parsed.inputTokens || 0;
          cachedInputTokens = parsed.cachedInputTokens || 0;
          reasoningTokens = parsed.reasoningTokens || 0;
          if (res.code !== 0 && !parsed.finalText) {
            throw new Error(`codex exec exited with code ${res.code}: ${res.stderr.slice(0, 500)}`);
          }
          resultText = parsed.finalText || `(codex exited with code ${res.code} and empty output)`;
        }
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
          onChild: (child) => {
            this.runningProcs.set(key, { child, engine: "dsh", runToken });
            try {
              this.store.updateAntState(colonyId, name, {
                ownerPid: process.pid,
                workerPid: Number(child?.pid || 0)
              });
            } catch {}
          },
          onActivity: makeStreamActivityHandler("dsh")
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

      // P1-3: Lightweight non-blocking post-turn git diff --stat manifest for workspace-write CLI turns
      if (fresh.sandbox === "workspace-write" && fresh.cwd) {
        const diffStat = await readPostTurnGitDiffStat(fresh.cwd, { maxLines: 4, timeoutMs: 2000 });
        if (diffStat && !resultText.includes("[git diff --stat]")) {
          resultText = `${resultText}\n\n[git diff --stat]\n${diffStat}`;
        }
      }

      const afterDiffCheck = this.store.getAnt(colonyId, name);
      if (!afterDiffCheck || afterDiffCheck.state === "killed") {
        clearActivityFlushTimer();
        this.emit("ant-finished", { colonyId, name, ok: false, killed: true });
        return { ok: false, skipped: true, reason: "killed" };
      }

      clearActivityFlushTimer();
      const elapsed = Date.now() - startedAt;
      const msg = runStoreTx(() => {
        const posted = this.store.postMessage({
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
          totalTokens,
          inputTokens,
          cachedInputTokens,
          reasoningTokens
        });

        this.store.updateAntState(colonyId, name, {
          state: "done",
          sessionId: nextSessionId,
          incrementTurn: true,
          lastDurationMs: elapsed,
          lastError: "",
          lastActivityAt: Date.now(),
          lastActivitySummary: "",
          ownerPid: 0,
          workerPid: 0,
          ...(fresh.engine === "codex" && nextSessionId && !isEphemeral ? { codexArchived: 0 } : {}),
          addTokens: totalTokens,
          addInputTokens: inputTokens,
          addCachedInputTokens: cachedInputTokens,
          addReasoningTokens: reasoningTokens
        });
        const updatedTask = this.store.updateTaskForAssignee?.(colonyId, name, {
          status: "done",
          resultSeq: posted.seq,
          taskId
        });
        if (!updatedTask) {
          this.store.finalizeIncidentsForReplacement?.(colonyId, name, { taskId });
        }
        return posted;
      });
      pidsCleared = true;
      this._clearLiveActivity(key, runToken, colonyId, name, { syncStore: false });

      this.emit("ant-finished", {
        colonyId,
        name,
        seq: msg.seq,
        ok: true,
        totalTokens,
        inputTokens,
        cachedInputTokens,
        reasoningTokens
      });
      return {
        ok: true,
        seq: msg.seq,
        sessionId: nextSessionId,
        durationMs: elapsed,
        totalTokens,
        inputTokens,
        cachedInputTokens,
        reasoningTokens,
        content: resultText
      };
    } catch (err) {
      this._clearRunningProc(key, runToken);
      const currentOnErr = this.store.getAnt(colonyId, name);
      if (!currentOnErr || currentOnErr.state === "killed") {
        this._clearLiveActivity(key, runToken, colonyId, name, { syncStore: true });
        safeClearOwnedPids();
        this.emit("ant-finished", { colonyId, name, ok: false, killed: true });
        return { ok: false, skipped: true, reason: "killed" };
      }
      const elapsed = Date.now() - startedAt;
      const errMsg = err?.message || String(err);
      if (ant.engine === "codex") {
        this.recordCodexFailure(errMsg);
      }
      const msg = runStoreTx(() => {
        this.store.updateAntState(colonyId, name, {
          state: "error",
          lastDurationMs: elapsed,
          lastError: errMsg,
          lastActivityAt: Date.now(),
          lastActivitySummary: "",
          ownerPid: 0,
          workerPid: 0,
          ...(!isEphemeral && liveSessionId && !currentOnErr.session_id ? { sessionId: liveSessionId } : {})
        });
        this.store.updateTaskForAssignee?.(colonyId, name, { status: "error", taskId });
        return this.store.postMessage({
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
      });
      pidsCleared = true;
      this._clearLiveActivity(key, runToken, colonyId, name, { syncStore: false });
      this.emit("ant-finished", { colonyId, name, seq: msg.seq, ok: false, error: errMsg });
      return { ok: false, seq: msg.seq, durationMs: elapsed, error: errMsg };
    } finally {
      this._clearRunningProc(key, runToken);
      this._clearLiveActivity(key, runToken, colonyId, name, { syncStore: !pidsCleared });
      if (!pidsCleared) {
        safeClearOwnedPids();
      }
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

  _isQueuedInMemory(colonyId, antName = "") {
    if (antName) {
      const k = `${colonyId}:${antName}`;
      return this.codexQueue.some((q) => q && !q.cancelled && q.key === k);
    }
    const prefix = `${colonyId}:`;
    return this.codexQueue.some((q) => q && !q.cancelled && String(q.key || "").startsWith(prefix));
  }

  _hasLiveInMemoryHandle(colonyId, antName = "") {
    const isLiveProc = (entry) => Boolean(entry?.child && !entry.child.killed && entry.child.exitCode === null);
    if (antName) {
      const k = `${colonyId}:${antName}`;
      const proc = this.runningProcs.get(k);
      if (isLiveProc(proc)) return true;
      if (this.runningAppServerTurns.has(k)) return true;
      const act = this.liveActivities.get(k);
      if (act && (act.pidAlive === true || isLiveProc(proc) || this.runningAppServerTurns.has(k))) return true;
      return false;
    }

    const prefix = `${colonyId}:`;
    for (const [k, entry] of this.runningProcs.entries()) {
      if (!k.startsWith(prefix)) continue;
      if (entry?.engine === "native") continue;
      if (isLiveProc(entry)) return true;
    }
    for (const k of this.runningAppServerTurns.keys()) {
      if (k.startsWith(prefix)) return true;
    }
    for (const [k, act] of this.liveActivities.entries()) {
      if (!k.startsWith(prefix)) continue;
      if (act?.engine === "native") continue;
      if (act?.pidAlive === true || isLiveProc(this.runningProcs.get(k)) || this.runningAppServerTurns.has(k)) return true;
    }
    return false;
  }

  waitForCompletion(colonyId, { targetAnt = "", timeoutSec = 120 } = {}) {
    const isCliAntActuallyLive = (a) => {
      if (!a || a.engine === "native") return false;
      const k = `${colonyId}:${a.name}`;
      if (this._hasLiveInMemoryHandle(colonyId, a.name)) return true;
      if (this.liveActivities.has(k)) return true;
      if (this._isQueuedInMemory(colonyId, a.name)) return true;
      if (isPidAlive(a.owner_pid) || isPidAlive(a.worker_pid)) return true;
      return false;
    };

    const evaluateWaitState = () => {
      if (this._hasLiveInMemoryHandle(colonyId, targetAnt) || this._isQueuedInMemory(colonyId, targetAnt)) {
        return { done: false, nativeTarget: false };
      }
      const ants = this.store.listAnts(colonyId);
      if (targetAnt) {
        const a = ants.find((x) => x.name === targetAnt);
        if (!a) return { done: true, nativeTarget: false };
        if (a.state !== "working" && a.state !== "queued") {
          return { done: true, nativeTarget: false };
        }
        if (a.engine === "native") {
          return { done: false, nativeTarget: false };
        }
        return { done: !isCliAntActuallyLive(a), nativeTarget: false };
      }
      // When targetAnt is omitted, ONLY wait for live CLI ants (codex/dsh) so native or dead-PID ants never cause a timeout hang
      const busy = ants.filter(
        (x) =>
          (x.engine === "codex" || x.engine === "dsh") &&
          (x.state === "working" || x.state === "queued") &&
          isCliAntActuallyLive(x)
      );
      return { done: busy.length === 0, nativeTarget: false };
    };

    const initial = evaluateWaitState();
    if (initial.done) {
      return Promise.resolve({
        timedOut: false,
        alreadyIdle: true,
        ...(initial.nativeTarget ? { nativeTarget: true } : {})
      });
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
