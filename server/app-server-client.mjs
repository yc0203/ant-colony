// Opt-in persistent stdio JSON-RPC 2.0 transport for `codex app-server` (default stays `codex exec`)
import { execFile, spawn } from "node:child_process";
import { EventEmitter } from "node:events";

const MAX_LINE_CARRY_CHARS = 2 * 1024 * 1024;
const MAX_SINGLE_FRAME_CHARS = 8 * 1024 * 1024;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

export function isAppServerEnabled(env = process.env) {
  return String(env?.CODEX_TRANSPORT || "exec").trim().toLowerCase() === "app-server";
}

function defaultKillProc(child) {
  if (!child) return;
  const pid = Number(child.pid || 0);
  if (process.platform === "win32" && Number.isInteger(pid) && pid > 0) {
    try {
      const killer = execFile(
        "taskkill",
        ["/pid", String(pid), "/T", "/F"],
        { windowsHide: true, timeout: 4000 },
        (err) => {
          if (err) {
            try { child.kill("SIGTERM"); } catch {}
          }
        }
      );
      killer.unref?.();
      return;
    } catch {}
  }
  try { child.kill("SIGTERM"); } catch {}
}

function resolveSpawnInvocation(bin, args = ["app-server"]) {
  const isJs = /\.(m?js|cjs)$/i.test(bin);
  const isCmd = !isJs && process.platform === "win32" && /\.(cmd|bat)$/i.test(bin);
  return {
    cmd: isJs ? process.execPath : isCmd ? "cmd.exe" : bin,
    args: isJs ? [bin, ...args] : isCmd ? ["/d", "/s", "/c", bin, ...args] : args
  };
}

export class AppServerPool extends EventEmitter {
  constructor({
    binPath = "", resolveBin = null, getEnv = null, cwd = process.cwd(),
    spawnImpl = spawn, killImpl = defaultKillProc,
    requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS, clientVersion = "1.5.1", args = ["app-server"]
  } = {}) {
    super();
    this._binPath = binPath;
    this._resolveBin = resolveBin;
    this._getEnv = getEnv;
    this._cwd = cwd;
    this._spawnImpl = spawnImpl;
    this._killImpl = killImpl;
    this._requestTimeoutMs = Math.max(500, Number(requestTimeoutMs) || DEFAULT_REQUEST_TIMEOUT_MS);
    this._clientVersion = clientVersion;
    this._args = Array.isArray(args) && args.length > 0 ? args : ["app-server"];
    this._child = null;
    this._readyPromise = null;
    this._initialized = false;
    this._nextId = 1;
    this._pending = new Map();
    this._carry = "";
    this._droppingOversizedLine = false;
    this._closed = false;
  }

  isAlive() {
    return Boolean(this._child && !this._child.killed && this._child.exitCode === null);
  }

  _pickBin() {
    const explicit = typeof this._binPath === "string" ? this._binPath.trim() : "";
    if (explicit) return explicit;
    return typeof this._resolveBin === "function" ? String(this._resolveBin() || "").trim() : "";
  }

  _rejectAllPending(reason) {
    const err = reason instanceof Error ? reason : new Error(String(reason || "app-server closed"));
    for (const [id, entry] of this._pending.entries()) {
      clearTimeout(entry.timer);
      this._pending.delete(id);
      entry.reject(err);
    }
  }

  _cleanupChild(reason = "app-server exited", { kill = false } = {}) {
    const child = this._child;
    this._child = null;
    this._readyPromise = null;
    this._initialized = false;
    this._carry = "";
    this._droppingOversizedLine = false;
    if (kill && child) {
      try { child.stdin?.end?.(); } catch {}
      try { this._killImpl(child); } catch {}
    }
    this._rejectAllPending(reason);
  }

  _dispatchFrame(raw) {
    if (!raw || raw.length > MAX_SINGLE_FRAME_CHARS) return;
    const line = raw.trim();
    if (!line || !line.startsWith("{")) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg && msg.id !== undefined && msg.id !== null && this._pending.has(msg.id)) {
      const entry = this._pending.get(msg.id);
      this._pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        const e = new Error(msg.error.message || `RPC error ${msg.error.code ?? ""}`.trim());
        e.code = msg.error.code;
        e.data = msg.error.data;
        entry.reject(e);
      } else {
        entry.resolve(msg.result);
      }
    } else if (msg && msg.method) {
      this.emit("notification", msg);
    }
  }

  _onData(chunk) {
    let str = String(chunk || "");
    if (!str) return;

    if (this._droppingOversizedLine) {
      const nlIdx = str.indexOf("\n");
      if (nlIdx === -1) {
        this._carry = "";
        return;
      }
      this._droppingOversizedLine = false;
      this._carry = "";
      str = str.slice(nlIdx + 1);
      if (!str) return;
    }

    const firstNl = str.indexOf("\n");
    if (firstNl === -1) {
      if (this._carry.length + str.length > MAX_LINE_CARRY_CHARS) {
        this._carry = "";
        this._droppingOversizedLine = true;
      } else {
        this._carry += str;
      }
      return;
    }

    const parts = str.split("\n");
    const firstPrefix = parts[0];
    if (this._carry.length + firstPrefix.length <= MAX_SINGLE_FRAME_CHARS) {
      this._dispatchFrame(this._carry + firstPrefix);
    }
    this._carry = "";

    for (let i = 1; i < parts.length - 1; i++) {
      this._dispatchFrame(parts[i]);
    }

    const remainder = parts[parts.length - 1] ?? "";
    if (remainder.length > MAX_LINE_CARRY_CHARS) {
      this._carry = "";
      this._droppingOversizedLine = true;
    } else {
      this._carry = remainder;
    }
  }

  _handleStdoutChunk(chunk) {
    this._onData(chunk);
  }

  async ensureStarted({ timeoutMs } = {}) {
    if (this._initialized && this.isAlive()) return this;
    if (this._readyPromise) return this._readyPromise;
    this._closed = false;
    const bin = this._pickBin();
    if (!bin) throw new Error("codex app-server binary not found");
    const { cmd, args } = resolveSpawnInvocation(bin, this._args);
    const env = typeof this._getEnv === "function" ? this._getEnv() : { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1" };
    let child;
    try {
      child = this._spawnImpl(cmd, args, { cwd: this._cwd, env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    } catch (err) {
      throw new Error(`Failed to spawn codex app-server: ${err?.message || String(err)}`);
    }
    this._child = child;
    this._carry = "";
    this._droppingOversizedLine = false;
    child.stdout?.setEncoding?.("utf8");
    child.stdout?.on?.("data", (chunk) => { if (this._child === child) this._onData(chunk); });
    child.stderr?.on?.("data", () => {});
    child.stdin?.on?.("error", () => {});
    child.on?.("error", (err) => {
      if (this._child !== child) return;
      const msg = `codex app-server error: ${err?.message || String(err)}`;
      this._cleanupChild(msg);
      this.emit("crash", new Error(msg));
    });
    child.on?.("close", (code, signal) => {
      if (this._child !== child) return;
      const msg = `codex app-server closed (code=${code ?? "null"}, signal=${signal || "none"})`;
      this._cleanupChild(msg);
      if (!this._closed) this.emit("crash", new Error(msg));
    });
    const initTimeout = Math.max(500, Number(timeoutMs) || this._requestTimeoutMs);
    this._readyPromise = this._sendRequest(
      "initialize", { clientInfo: { name: "ant-colony", version: this._clientVersion } }, initTimeout
    ).then(() => {
      if (this._child !== child) throw new Error("codex app-server exited during initialize");
      this._initialized = true;
      this.notify("initialized", {});
      return this;
    }).catch((err) => {
      if (this._child === child) this._cleanupChild(err?.message || "initialize failed", { kill: true });
      throw err;
    });
    return this._readyPromise;
  }

  _sendRequest(method, params = {}, timeoutMs = this._requestTimeoutMs) {
    if (!this._child || !this._child.stdin) return Promise.reject(new Error("codex app-server process is not running"));
    const id = this._nextId++;
    const capMs = Math.max(200, Number(timeoutMs) || this._requestTimeoutMs);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(id);
        reject(new Error(`codex app-server request '${method}' timed out after ${capMs}ms`));
      }, capMs);
      timer.unref?.();
      this._pending.set(id, { resolve, reject, timer, method });
      try {
        this._child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n", "utf8");
      } catch (err) {
        clearTimeout(timer);
        this._pending.delete(id);
        reject(err);
      }
    });
  }

  async request(method, params = {}, { timeoutMs } = {}) {
    await this.ensureStarted({ timeoutMs });
    return this._sendRequest(method, params, timeoutMs ?? this._requestTimeoutMs);
  }

  notify(method, params = {}) {
    if (!this._child || !this._child.stdin) return false;
    try {
      this._child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n", "utf8");
      return true;
    } catch {
      return false;
    }
  }

  close() {
    this._closed = true;
    this._cleanupChild("codex app-server closed by caller", { kill: true });
  }
}
