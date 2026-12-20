// Ant Colony Floating HUD Launcher & Localhost HTTP Bridge (Zero-dependency ESM)
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __selfPath = path.resolve(fileURLToPath(import.meta.url));
const __dirname = path.dirname(__selfPath);

export const DEFAULT_HUD_BRIDGE_PORT = 39421;
export const HUD_HOST_SCRIPT = path.join(__dirname, "hud-host.ps1");
export const HUD_MAC_HOST_SCRIPT = path.join(__dirname, "hud-host-mac.js");

export const HUD_SKINS = Object.freeze([
  "frosted",
  "lumina",
  "aegis",
  "mochi",
  "tactile",
  "cyber",
  "tokusatsu",
  "meadow",
  "avengers"
]);
const VALID_HUD_THEMES = new Set(["auto", "light", "dark"]);
const VALID_HUD_SKINS = new Set(HUD_SKINS);
const SAFE_COLONY_ID_RE = /^[a-zA-Z0-9._:-]{1,128}$/;

let _bridgeState = null; // { server, port, apiBase }
let _bridgeStarting = null;
const _activeHudProcesses = new Set();
const _activeHudMeta = new WeakMap();

export function normalizeHudTheme(theme) {
  const clean = typeof theme === "string" ? theme.trim().toLowerCase() : "";
  return VALID_HUD_THEMES.has(clean) ? clean : "auto";
}

export function normalizeHudSkin(skin) {
  const clean = typeof skin === "string" ? skin.trim().toLowerCase() : "";
  return VALID_HUD_SKINS.has(clean) ? clean : "frosted";
}

export function resolveWindowsPowerShellExecutable({ fsImpl = fs, env = process.env } = {}) {
  const rawRoot = String(env?.SystemRoot || env?.SYSTEMROOT || "C:\\Windows").trim() || "C:\\Windows";
  const normalizedRoot = rawRoot.replace(/[\\/]+$/, "");
  const absCandidate = `${normalizedRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
  try {
    if (typeof fsImpl?.existsSync === "function" && fsImpl.existsSync(absCandidate)) {
      return absCandidate;
    }
  } catch {}
  return "powershell.exe";
}

export function isHudSpawnSuppressedInTests({ env = process.env, spawnImpl = spawn } = {}) {
  if (spawnImpl !== spawn) return false;
  if (String(env?.ANT_COLONY_ALLOW_TEST_HUD_SPAWN || "").trim() === "1") return false;
  return Boolean(env?.NODE_TEST_CONTEXT);
}

function trackActiveHudProcess(child, meta = {}) {
  if (!child || typeof child !== "object") return;
  _activeHudProcesses.add(child);
  _activeHudMeta.set(child, meta);
  const untrack = () => {
    _activeHudProcesses.delete(child);
  };
  if (typeof child.once === "function") {
    child.once("exit", untrack);
    child.once("close", untrack);
  } else if (typeof child.on === "function") {
    child.on("exit", untrack);
    child.on("close", untrack);
  }
}

function isHudChildAlive(child) {
  return Boolean(child && child.exitCode === null && !child.killed);
}

export function getActiveHudProcess() {
  for (const child of _activeHudProcesses) {
    if (isHudChildAlive(child) || child.exitCode === undefined) {
      return child;
    }
    _activeHudProcesses.delete(child);
  }
  return null;
}

export function closeActiveHudProcess({ platform = "" } = {}) {
  let closed = 0;
  for (const child of Array.from(_activeHudProcesses)) {
    const meta = _activeHudMeta.get(child);
    if (platform && meta?.platform !== platform) continue;
    _activeHudProcesses.delete(child);
    try {
      if (typeof child.kill === "function" && (child.exitCode === null || child.exitCode === undefined) && !child.killed) {
        child.kill();
        closed += 1;
      }
    } catch {}
  }
  return closed;
}

export function sanitizeHudColonyId(colonyId) {
  if (typeof colonyId !== "string") return "";
  const clean = colonyId.trim();
  return SAFE_COLONY_ID_RE.test(clean) ? clean : "";
}

export function normalizeLoopbackApiBase(rawBase) {
  if (typeof rawBase !== "string" || !rawBase.trim()) return "";
  try {
    const u = new URL(rawBase.trim());
    if (u.protocol !== "http:") return "";
    const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") return "";
    const portNum = Number(u.port || 80);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return "";
    const normalizedHost = host === "::1" ? "[::1]" : host;
    return `http://${normalizedHost}:${portNum}`;
  } catch {
    return "";
  }
}

export function buildHudUrl(apiBase, { colonyId = "", theme = "auto", skin = "frosted" } = {}) {
  const cleanBase = normalizeLoopbackApiBase(apiBase);
  if (!cleanBase) return "";
  const params = new URLSearchParams();
  const cleanColony = sanitizeHudColonyId(colonyId);
  const cleanTheme = normalizeHudTheme(theme);
  const cleanSkin = normalizeHudSkin(skin);
  if (cleanColony) params.set("colonyId", cleanColony);
  if (cleanTheme && cleanTheme !== "auto") params.set("theme", cleanTheme);
  if (cleanSkin && cleanSkin !== "frosted") params.set("skin", cleanSkin);
  const qs = params.toString();
  return qs ? `${cleanBase}/hud?${qs}` : `${cleanBase}/hud`;
}

export function buildWindowsHudSpawnArgs({
  scriptPath = HUD_HOST_SCRIPT,
  apiBase,
  colonyId = "",
  theme = "auto",
  skin = "frosted"
} = {}) {
  const cleanBase = normalizeLoopbackApiBase(apiBase);
  if (!cleanBase) {
    throw new Error("Invalid loopback apiBase for Floating HUD");
  }
  const cleanColony = sanitizeHudColonyId(colonyId);
  const cleanTheme = normalizeHudTheme(theme);
  const cleanSkin = normalizeHudSkin(skin);
  const args = [
    "-NoProfile",
    "-ExecutionPolicy",
    "Bypass",
    "-WindowStyle",
    "Hidden",
    "-STA",
    "-File",
    scriptPath,
    "-ApiBase",
    cleanBase
  ];
  if (cleanColony) {
    args.push("-ColonyId", cleanColony);
  }
  if (cleanTheme) {
    args.push("-Theme", cleanTheme);
  }
  if (cleanSkin && cleanSkin !== "frosted") {
    args.push("-Skin", cleanSkin);
  }
  return args;
}

function listenOnLoopback(server, port) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.off("error", onError);
      const addr = server.address();
      const boundPort = typeof addr === "object" && addr ? addr.port : port;
      resolve(boundPort);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, "127.0.0.1");
  });
}

export async function ensureHudHttpBridge({
  createServer,
  preferredPort = DEFAULT_HUD_BRIDGE_PORT
} = {}) {
  if (_bridgeState && _bridgeState.server?.listening) {
    return _bridgeState;
  }
  if (_bridgeStarting) {
    return await _bridgeStarting;
  }
  if (typeof createServer !== "function") {
    throw new Error("ensureHudHttpBridge requires a createServer factory");
  }

  const startPromise = (async () => {
    const tryStart = async (port) => {
      const srv = createServer();
      try {
        const boundPort = await listenOnLoopback(srv, port);
        return {
          server: srv,
          port: boundPort,
          apiBase: `http://127.0.0.1:${boundPort}`
        };
      } catch (err) {
        try {
          srv.close();
        } catch {}
        throw err;
      }
    };

    let started;
    const pref = Number.isInteger(Number(preferredPort)) && Number(preferredPort) >= 0 ? Number(preferredPort) : DEFAULT_HUD_BRIDGE_PORT;
    if (pref > 0) {
      try {
        started = await tryStart(pref);
      } catch (err) {
        if (err && (err.code === "EADDRINUSE" || err.code === "EACCES")) {
          started = await tryStart(0);
        } else {
          throw err;
        }
      }
    } else {
      started = await tryStart(0);
    }

    started.server.on("close", () => {
      if (_bridgeState && _bridgeState.server === started.server) {
        _bridgeState = null;
      }
    });
    _bridgeState = started;
    return started;
  })();

  _bridgeStarting = startPromise;
  try {
    return await startPromise;
  } finally {
    if (_bridgeStarting === startPromise) {
      _bridgeStarting = null;
    }
  }
}

export function getActiveHudHttpBridge() {
  return _bridgeState && _bridgeState.server?.listening ? _bridgeState : null;
}

export function closeHudHttpBridge() {
  const current = _bridgeState;
  _bridgeState = null;
  if (!current || !current.server) return Promise.resolve();
  return new Promise((resolve) => {
    try {
      if (!current.server.listening) {
        resolve();
        return;
      }
      current.server.close(() => resolve());
    } catch {
      resolve();
    }
  });
}

export function launchFloatingHud({
  apiBase,
  colonyId = "",
  theme = "auto",
  skin = "frosted",
  preferBrowser = false,
  platform = process.platform,
  scriptPath = HUD_HOST_SCRIPT,
  macScriptPath = HUD_MAC_HOST_SCRIPT,
  spawnImpl = spawn,
  fsImpl = fs,
  env = process.env,
  parentPid = process.pid
} = {}) {
  const cleanBase = normalizeLoopbackApiBase(apiBase);
  if (!cleanBase) {
    return {
      ok: false,
      error: "Invalid loopback apiBase for Floating HUD"
    };
  }
  const cleanColony = sanitizeHudColonyId(colonyId);
  const cleanTheme = normalizeHudTheme(theme);
  const cleanSkin = normalizeHudSkin(skin);
  const hudUrl = buildHudUrl(cleanBase, { colonyId: cleanColony, theme: cleanTheme, skin: cleanSkin });

  if (!preferBrowser && isHudSpawnSuppressedInTests({ env, spawnImpl })) {
    return {
      ok: true,
      mode: "browser_fallback",
      hudUrl,
      apiBase: cleanBase,
      reason: "test_context_suppressed"
    };
  }

  const baseEnv = env && typeof env === "object" ? env : {};
  const parentPidStr = String(parentPid || process.pid);

  if (!preferBrowser && platform === "win32" && typeof fsImpl?.existsSync === "function" && fsImpl.existsSync(scriptPath)) {
    const psExe = resolveWindowsPowerShellExecutable({ fsImpl, env: baseEnv });
    const args = buildWindowsHudSpawnArgs({
      scriptPath,
      apiBase: cleanBase,
      colonyId: cleanColony,
      theme: cleanTheme,
      skin: cleanSkin
    });
    try {
      // IMPORTANT (Windows): Do NOT pass `detached: true` when spawning powershell.exe.
      // libuv's `detached: true` sets DETACHED_PROCESS, causing Windows PowerShell 5.1
      // to exit immediately (~100ms, exit code 0) before executing `-File`.
      // `detached: false` + `windowsHide: true` + `shell: false` + `stdio: "ignore"` + `unref()`
      // emits CREATE_NO_WINDOW, keeping the console hidden while WPF renders visibly.
      const child = spawnImpl(psExe, args, {
        windowsHide: true,
        detached: false,
        shell: false,
        stdio: "ignore",
        env: {
          ...baseEnv,
          ANT_COLONY_HUD_PARENT_PID: parentPidStr
        }
      });
      trackActiveHudProcess(child, { platform: "win32", mode: "windows_native" });
      child?.on?.("error", () => {});
      child?.unref?.();
      return {
        ok: true,
        mode: "windows_native",
        hudUrl,
        apiBase: cleanBase,
        ...(Number.isInteger(child?.pid) ? { pid: child.pid } : {})
      };
    } catch {
      return {
        ok: true,
        mode: "browser_fallback",
        hudUrl,
        apiBase: cleanBase,
        reason: "native_spawn_failed"
      };
    }
  }

  if (!preferBrowser && platform === "darwin" && typeof fsImpl?.existsSync === "function" && fsImpl.existsSync(macScriptPath)) {
    try {
      // Single-instance replacement on macOS (osascript JXA has no Named Pipe IPC)
      closeActiveHudProcess({ platform: "darwin" });
      const child = spawnImpl("osascript", ["-l", "JavaScript", macScriptPath], {
        windowsHide: true,
        detached: false,
        shell: false,
        stdio: "ignore",
        env: {
          ...baseEnv,
          ANT_COLONY_HUD_URL: hudUrl,
          ANT_COLONY_HUD_PARENT_PID: parentPidStr,
          ANT_COLONY_HUD_PIN: "1"
        }
      });
      trackActiveHudProcess(child, { platform: "darwin", mode: "macos_native" });
      child?.on?.("error", () => {});
      child?.unref?.();
      return {
        ok: true,
        mode: "macos_native",
        hudUrl,
        apiBase: cleanBase,
        ...(Number.isInteger(child?.pid) ? { pid: child.pid } : {})
      };
    } catch {
      return {
        ok: true,
        mode: "browser_fallback",
        hudUrl,
        apiBase: cleanBase,
        reason: "native_spawn_failed"
      };
    }
  }

  return {
    ok: true,
    mode: "browser_fallback",
    hudUrl,
    apiBase: cleanBase,
    reason: preferBrowser
      ? "browser_requested"
      : platform === "win32"
        ? "hud_host_script_missing"
        : platform === "darwin"
          ? "hud_host_mac_script_missing"
          : "unsupported_platform"
  };
}
