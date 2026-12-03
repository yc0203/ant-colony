// Zero-dependency GitHub version checker & safe updater for Ant Colony
import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);

export const REPO = "yc0203/ant-colony";
export const REPO_URL = `https://github.com/${REPO}`;
export const RELEASES_URL = `${REPO_URL}/releases`;
export const LATEST_RELEASE_API = `https://api.github.com/repos/${REPO}/releases/latest`;
export const TAGS_API = `https://api.github.com/repos/${REPO}/tags?per_page=1`;
export const RAW_MANIFEST_URL = `https://raw.githubusercontent.com/${REPO}/main/plugin.json`;
export const LOCAL_CONFIG_FILES = Object.freeze(["mcp_config.json", "sidecars/colony-board/sidecar.json"]);

export function classifyReloadMode(changedFiles = []) {
  const files = changedFiles.map((file) => file.replace(/\\/g, "/"));
  if (files.some((file) => file === "server/mcp-server.mjs" || LOCAL_CONFIG_FILES.includes(file))) {
    return "reload_window";
  }
  if (files.some((file) => file === "sidecars/colony-board/server.mjs" || /^server\/[^/]+\.mjs$/.test(file))) {
    return "hot_sidecar";
  }
  return "hot_ui";
}

const DEFAULT_PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MANUAL_DEDUPE_MS = 5000;
const AUTO_CHECK_TTL_MS = 6 * 60 * 60_000;
const FAIL_TTL_MS = 30 * 60_000;

const ALLOWED_DOWNLOAD_HOSTS = new Set([
  "api.github.com",
  "github.com",
  "codeload.github.com",
  "raw.githubusercontent.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com"
]);

const digits = /^\d+$/;
const ord = (a, b) => (a === b ? 0 : a > b ? 1 : -1);
const numOrd = (a, b) => ord(a.length, b.length) || ord(a, b);

export function parseVersion(value) {
  if (typeof value !== "string") return null;
  const match =
    /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/.exec(
      value.trim()
    );
  if (!match) return null;
  const pre = match[4] ? match[4].split(".") : [];
  if (pre.some((id) => /^0\d+$/.test(id))) return null;
  return {
    core: match.slice(1, 4),
    pre,
    version: match[0].replace(/^v/, "")
  };
}

export function compareVersions(a, b) {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right) return null;
  for (let i = 0; i < 3; i++) {
    const cmp = numOrd(left.core[i], right.core[i]);
    if (cmp) return cmp;
  }
  if (!left.pre.length || !right.pre.length) {
    return ord(!left.pre.length, !right.pre.length);
  }
  for (let i = 0; i < Math.min(left.pre.length, right.pre.length); i++) {
    const x = left.pre[i];
    const y = right.pre[i];
    const xn = digits.test(x);
    const yn = digits.test(y);
    const cmp = xn && yn ? numOrd(x, y) : xn !== yn ? ord(yn, xn) : ord(x, y);
    if (cmp) return cmp;
  }
  return ord(left.pre.length, right.pre.length);
}

export function readLocalVersion(pluginRoot = DEFAULT_PLUGIN_ROOT) {
  try {
    const raw = fs.readFileSync(path.join(pluginRoot, "plugin.json"), "utf8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(raw);
    return parseVersion(parsed?.version)?.version || "";
  } catch {
    return "";
  }
}

export function hasGitRepo(pluginRoot = DEFAULT_PLUGIN_ROOT) {
  try {
    return fs.existsSync(path.join(pluginRoot, ".git"));
  } catch {
    return false;
  }
}

function getHeader(headers, name) {
  if (!headers) return "";
  if (typeof headers.get === "function") return headers.get(name) || "";
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return Array.isArray(v) ? v.join(", ") : String(v ?? "");
  }
  return "";
}

function getRetryAt(headers, currentNow) {
  const readDeadline = (name, offset = 0) => {
    const seconds = getHeader(headers, name);
    if (!seconds || !/^\d+$/.test(seconds.trim())) return 0;
    const deadline = offset + Number(seconds.trim()) * 1000;
    return deadline > currentNow && Number.isFinite(new Date(deadline).getTime()) ? deadline : 0;
  };
  return Math.max(readDeadline("retry-after", currentNow), getHeader(headers, "x-ratelimit-remaining") === "0" ? readDeadline("x-ratelimit-reset") : 0) || null;
}

export function createVersionChecker({
  pluginRoot = DEFAULT_PLUGIN_ROOT,
  getCurrentVersion = () => readLocalVersion(pluginRoot),
  fetchImpl = (...args) => fetch(...args),
  now = Date.now,
  successTtlMs = AUTO_CHECK_TTL_MS,
  failureTtlMs = FAIL_TTL_MS,
  timeoutMs = 5000
} = {}) {
  let cached = null;
  let nextAutoAt = 0;
  let manualReuseUntil = 0;
  let inFlight = null;

  async function load(currentVersion) {
    const signal = AbortSignal.timeout(timeoutMs);
    const makeRes = (status, extra = {}) => ({
      ok: status !== "error",
      status,
      currentVersion,
      checkedAt: now(),
      hasGit: hasGitRepo(pluginRoot),
      ...extra
    });
    const makeErr = (reason, extra = {}) => makeRes("error", { reason, ...extra });

    try {
      const res = await fetchImpl(LATEST_RELEASE_API, {
        headers: { Accept: "application/vnd.github+json", "User-Agent": "ant-colony" },
        redirect: "error",
        signal
      });

      if (res.status === 429 || (res.status === 403 && (getHeader(res.headers, "retry-after") || getHeader(res.headers, "x-ratelimit-remaining") === "0"))) {
        return makeErr("rateLimit", { retryAt: getRetryAt(res.headers, now()) });
      }

      if (res.ok) {
        const data = await res.json();
        const latest = parseVersion(data?.tag_name);
        if (latest && latest.pre.length === 0 && !data?.draft && !data?.prerelease) {
          const releaseTag = data.tag_name.trim();
          const releaseUrl = `${RELEASES_URL}/tag/${encodeURIComponent(releaseTag)}`;
          const cmp = compareVersions(latest.version, currentVersion);
          if (cmp > 0) {
            return makeRes("update", {
              latestVersion: latest.version,
              releaseTag,
              releaseUrl,
              tarballUrl: `https://api.github.com/repos/${REPO}/tarball/${encodeURIComponent(releaseTag)}`,
              publishedAt: typeof data?.published_at === "string" ? data.published_at : ""
            });
          }
          return makeRes("current", { latestVersion: latest.version, releaseTag, releaseUrl });
        }
      }

      // Fallback when GitHub Releases haven't been published yet: inspect main/plugin.json
      const rawRes = await fetchImpl(RAW_MANIFEST_URL, {
        headers: { Accept: "application/json", "User-Agent": "ant-colony" },
        redirect: "error",
        signal
      });
      if (rawRes.ok) {
        const manifest = await rawRes.json();
        const remoteVer = parseVersion(manifest?.version);
        if (remoteVer) {
          const cmp = compareVersions(remoteVer.version, currentVersion);
          if (cmp > 0) {
            return makeRes("update", {
              latestVersion: remoteVer.version,
              releaseTag: `v${remoteVer.version}`,
              releaseUrl: REPO_URL,
              tarballUrl: `https://codeload.github.com/${REPO}/tar.gz/refs/heads/main`
            });
          }
          // Check if local git is behind origin/main when versions match
          let commitsBehind = 0;
          if (hasGitRepo(pluginRoot)) {
            try {
              const rev = spawnSync("git", ["-C", pluginRoot, "rev-list", "--count", "HEAD..origin/main"], {
                encoding: "utf8",
                windowsHide: true,
                timeout: 1500
              });
              if (rev.status === 0) commitsBehind = Number(String(rev.stdout || "").trim()) || 0;
            } catch {}
          }
          if (commitsBehind > 0) {
            return makeRes("update", {
              latestVersion: remoteVer.version,
              releaseTag: "main",
              releaseUrl: REPO_URL,
              commitsBehind,
              tarballUrl: `https://codeload.github.com/${REPO}/tar.gz/refs/heads/main`
            });
          }
          return makeRes("current", {
            latestVersion: remoteVer.version,
            releaseTag: `v${remoteVer.version}`,
            releaseUrl: REPO_URL
          });
        }
      }

      if (res.status === 404) return makeErr("noRelease");
      return makeErr("http", { httpStatus: res.status || rawRes.status });
    } catch (err) {
      const reason =
        signal.aborted || err?.name === "TimeoutError" || err?.name === "AbortError"
          ? "timeout"
          : err instanceof SyntaxError
            ? "invalidRelease"
            : "network";
      return makeErr(reason);
    }
  }

  return async function check(mode = "manual", { fresh = false } = {}) {
    const currentVersion = String(getCurrentVersion?.() || "").trim();
    if (mode !== "manual" && mode !== "auto") {
      return { ok: false, status: "error", currentVersion, reason: "invalidMode" };
    }
    const automatic = mode === "auto";
    if (!parseVersion(currentVersion)) {
      return automatic
        ? { ok: true, status: "idle", currentVersion }
        : { ok: false, status: "error", currentVersion, reason: "localVersion" };
    }
    if (cached?.reason === "rateLimit" && now() < Number(cached.retryAt || 0)) {
      return automatic ? { ok: true, status: "idle", currentVersion } : cached;
    }
    const dedupeManual = !automatic && !fresh;
    if (dedupeManual && !inFlight && cached && cached.status !== "error" && cached.currentVersion === currentVersion && now() < manualReuseUntil) {
      return cached;
    }
    const shouldFetch = !inFlight && (!automatic || !cached || cached.currentVersion !== currentVersion || now() >= nextAutoAt);
    if (shouldFetch) {
      inFlight = load(currentVersion)
        .then((val) => {
          cached = val;
          nextAutoAt = val.retryAt ?? now() + (val.status === "error" ? failureTtlMs : successTtlMs);
          return val;
        })
        .finally(() => {
          inFlight = null;
        });
    }
    const result = await (inFlight || cached);
    if (dedupeManual && result.status !== "error") {
      manualReuseUntil = now() + MANUAL_DEDUPE_MS;
    }
    return result;
  };
}

function assertAllowedDownloadUrl(rawUrl) {
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    throw new Error("Invalid update download URL");
  }
  if (u.protocol !== "https:" || !ALLOWED_DOWNLOAD_HOSTS.has(u.hostname) || u.port || u.username || u.password) {
    throw new Error(`Blocked untrusted download host: ${u.hostname}`);
  }
  return u.href;
}

function splitGitPaths(value) {
  return value.split("\0").filter(Boolean);
}

async function inspectGitWorktree(git) {
  const entries = splitGitPaths(await git(["status", "--porcelain", "-uno", "-z"]));
  if (!entries.length) return { dirty: [], lineEndingsOnly: [] };

  const diffArgs = ["diff", "--ignore-submodules", "--no-renames", "--name-only", "-z"];
  const modified = new Set(splitGitPaths(await git([...diffArgs, "--ignore-cr-at-eol"])));
  const rawModified = new Set(splitGitPaths(await git(diffArgs)));

  const dirty = new Set();
  const normalize = [];
  for (let i = 0; i < entries.length; i++) {
    const status = entries[i].slice(0, 2);
    const file = entries[i].slice(3);
    if (status === "??") continue;
    if (/[RC]/.test(status)) dirty.add(entries[++i]);
    if (status !== " M" || modified.has(file)) {
      dirty.add(file);
    } else if (rawModified.has(file)) {
      normalize.push(file);
    }
  }
  return { dirty: [...dirty], lineEndingsOnly: normalize };
}

function gitErrorDetail(err) {
  return String(err?.stderr?.trim() || err?.message || "Git 命令失败")
    .replace(/(https?:\/\/)[^\s/]+@/gi, "$1[redacted]@");
}

async function updateGit(pluginRoot, currentVersion) {
  const git = async (args, timeout = 5000) => {
    const { stdout } = await execFileAsync("git", ["-C", pluginRoot, "-c", "core.filemode=false", ...args], {
      windowsHide: true,
      timeout
    });
    return stdout;
  };
  const getStashId = async () => {
    try {
      return (await git(["rev-parse", "--verify", "--quiet", "refs/stash"])).trim();
    } catch (err) {
      if (err?.code === 1) return "";
      throw err;
    }
  };
  let changedFiles = [];
  let preservedLocalConfigs = [];
  let retriedDirect = false;
  const fail = (reason, error) => ({
    ok: false, status: "error", reason, currentVersion, error, changedFiles, preservedLocalConfigs, retriedDirect
  });

  let oldHead;
  let localFiles;
  let stashId = "";
  try {
    oldHead = (await git(["rev-parse", "HEAD"])).trim();
    const { dirty, lineEndingsOnly } = await inspectGitWorktree(git);
    if (dirty.some((file) => !LOCAL_CONFIG_FILES.includes(file))) {
      const files = dirty.slice(0, 3).join("、");
      const more = dirty.length > 3 ? `，另有 ${dirty.length - 3} 个` : "";
      return fail("dirtyWorktree", `以下已追踪文件存在本地改动：${files}${more}。请提交或 stash 这些改动后重试。`);
    }
    localFiles = dirty;

    if (lineEndingsOnly.length) {
      await git(["--literal-pathspecs", "restore", "--worktree", "--", ...lineEndingsOnly]);
    }
    if (localFiles.length) {
      const previousStash = await getStashId();
      await git(["stash", "push", "-m", "ant-colony-auto-update-backup", "--", ...localFiles]);
      stashId = await getStashId();
      if (!stashId || stashId === previousStash) {
        return fail("gitStash", "本机配置已变动，未能创建更新备份，请检查工作区后重试。");
      }
    }
  } catch (err) {
    return fail(localFiles?.length ? "gitStash" : "gitPull", gitErrorDetail(err));
  }

  let pullError = null;
  try {
    const pull = ["pull", "--ff-only", "origin", "main"];
    try {
      await git(pull, 25_000);
    } catch (err) {
      if (!/Failed to connect to (?:127\.0\.0\.1|localhost)|proxy/i.test(`${err?.stderr || ""}\n${err?.message || ""}`)) {
        throw err;
      }
      retriedDirect = true;
      await git(["-c", "http.proxy=", "-c", "https.proxy=", ...pull], 25_000);
    }
    const newHead = (await git(["rev-parse", "HEAD"])).trim();
    changedFiles = splitGitPaths(await git(["diff", "--name-only", "--no-renames", "-z", oldHead, newHead]));
  } catch (err) {
    pullError = err;
  }

  if (stashId) {
    const backup = `本机配置备份保留在 stash ${stashId.slice(0, 12)}，请手动合并。`;
    try {
      const topStash = await getStashId();
      const localStatus = await git(["status", "--porcelain", "-uno", "-z", "--", ...localFiles]);
      if (topStash !== stashId || localStatus) {
        return fail("gitStashPop", `更新期间工作区或 stash 已变动。${backup}`);
      }
      try {
        await git(["stash", "pop", "--index", "stash@{0}"]);
        preservedLocalConfigs = localFiles;
      } catch {
        try {
          await git(["restore", "--source=HEAD", "--staged", "--worktree", "--", ...localFiles]);
        } catch (err) {
          return fail("gitStashPop", `本机配置还原冲突，清理冲突失败：${gitErrorDetail(err)}。${backup}`);
        }
        return fail("gitStashPop", `本机配置还原冲突，已清理冲突并恢复为更新后的版本。${backup}`);
      }
    } catch (err) {
      return fail("gitStashPop", `${gitErrorDetail(err)}。${backup}`);
    }
  }

  if (pullError) return fail("gitPull", gitErrorDetail(pullError));
  if (!changedFiles.length) {
    return { ok: true, status: "current", method: "git", currentVersion, version: currentVersion, preservedLocalConfigs, retriedDirect };
  }
  return {
    ok: true,
    status: "updated",
    method: "git",
    previousVersion: currentVersion,
    version: readLocalVersion(pluginRoot) || currentVersion,
    changedFiles,
    preservedLocalConfigs,
    retriedDirect
  };
}

function isRegularFile(file) {
  const info = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!info) return false;
  if (!info.isFile()) throw new Error(`更新目标不是普通文件：${path.basename(file)}`);
  return true;
}

function preserveArchiveConfigs(sourceDir, pluginRoot) {
  const preserved = [];
  const readConfig = (file) => JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  for (const relativePath of LOCAL_CONFIG_FILES) {
    const localFile = path.join(pluginRoot, relativePath);
    if (!isRegularFile(localFile)) continue;
    const incomingFile = path.join(sourceDir, relativePath);
    if (!isRegularFile(incomingFile)) continue;
    const local = readConfig(localFile);
    const incoming = readConfig(incomingFile);
    const isMcp = relativePath === "mcp_config.json";
    const localEntries = isMcp ? local.mcpServers : { sidecar: local };
    const incomingEntries = isMcp ? incoming.mcpServers : { sidecar: incoming };
    let keepConfig = false;
    for (const [name, entry] of Object.entries(localEntries || {})) {
      const customCommand = typeof entry?.command === "string" && entry.command.trim() && entry.command !== "node";
      const customEnv = entry?.env && typeof entry.env === "object" && !Array.isArray(entry.env) && Object.keys(entry.env).length > 0;
      if (!customCommand && !customEnv) continue;
      const target = Object.hasOwn(incomingEntries || {}, name) ? incomingEntries[name] : null;
      if (!target || typeof target !== "object" || Array.isArray(target)) {
        throw new Error(`更新包缺少与本机配置匹配的条目：${relativePath}`);
      }
      if (customCommand) target.command = entry.command;
      if (customEnv) target.env = { ...target.env, ...entry.env };
      keepConfig = true;
    }
    if (keepConfig) {
      if (JSON.stringify(incoming) === JSON.stringify(local)) {
        fs.copyFileSync(localFile, incomingFile);
      } else {
        fs.writeFileSync(incomingFile, `${JSON.stringify(incoming, null, 2)}\n`);
      }
      preserved.push(relativePath);
    }
  }
  return preserved;
}

function archiveFileDigest(file) {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function collectArchiveChanges(srcDir, dstDir, prefix = "") {
  const changes = [];
  for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (ent.name === ".git" || ent.name === "node_modules") continue;
    const srcPath = path.join(srcDir, ent.name);
    const dstPath = path.join(dstDir, ent.name);
    const relativePath = prefix + ent.name;
    if (ent.isDirectory()) {
      const current = fs.lstatSync(dstPath, { throwIfNoEntry: false });
      if (current && !current.isDirectory()) throw new Error(`更新目标不是普通目录：${relativePath}`);
      changes.push(...collectArchiveChanges(srcPath, dstPath, `${relativePath}/`));
    } else if (ent.isFile()) {
      const existed = isRegularFile(dstPath);
      if (!existed || archiveFileDigest(srcPath) !== archiveFileDigest(dstPath)) {
        changes.push({ srcPath, dstPath, relativePath, existed });
      }
    }
  }
  return changes;
}

function installArchiveChanges(changes, backupDir) {
  for (const [index, change] of changes.entries()) {
    if (change.existed) fs.copyFileSync(change.dstPath, path.join(backupDir, String(index)));
  }
  let lastAttempted = -1;
  try {
    for (const [index, change] of changes.entries()) {
      fs.mkdirSync(path.dirname(change.dstPath), { recursive: true });
      lastAttempted = index;
      fs.copyFileSync(change.srcPath, change.dstPath);
    }
  } catch (err) {
    const failures = [];
    for (let index = lastAttempted; index >= 0; index--) {
      const { dstPath, relativePath, existed } = changes[index];
      try {
        if (existed) fs.copyFileSync(path.join(backupDir, String(index)), dstPath);
        else fs.rmSync(dstPath, { force: true });
      } catch {
        failures.push(relativePath);
      }
    }
    if (failures.length) {
      const rollbackError = new Error(`安装失败，以下文件未能回滚：${failures.join("、")}。备份位于 ${backupDir}。`);
      rollbackError.keepBackup = true;
      throw rollbackError;
    }
    throw err;
  }
}

async function updateArchive(pluginRoot, currentVersion, checkVersion, fetchImpl) {
  const checker = checkVersion || createVersionChecker({ pluginRoot, fetchImpl });
  let tmpDir = "";
  let keepBackup = false;
  try {
    const check = await checker("manual", { fresh: true });
    if (check?.status !== "update") {
      if (check?.status === "current") {
        return { ok: true, status: "current", currentVersion, version: currentVersion };
      }
      return { ok: false, status: "error", reason: check?.reason || "checkFailed", currentVersion, error: "版本检查失败，无法安装更新" };
    }
    const targetUrl = assertAllowedDownloadUrl(check.tarballUrl || `https://codeload.github.com/${REPO}/tar.gz/refs/heads/main`);
    const signal = AbortSignal.timeout(30_000);
    let url = targetUrl;
    let resp = null;
    for (let i = 0; i < 4; i++) {
      resp = await fetchImpl(url, { redirect: "manual", signal, headers: { "User-Agent": "ant-colony" } });
      if ([301, 302, 303, 307, 308].includes(resp.status)) {
        url = assertAllowedDownloadUrl(new URL(getHeader(resp.headers, "location"), url).href);
        continue;
      }
      break;
    }
    if (!resp || !resp.ok) {
      throw new Error(`下载更新包失败 (HTTP ${resp?.status || 0})`);
    }
    const buf = Buffer.from(await resp.arrayBuffer());
    if (buf.length > 25 * 1024 * 1024) {
      throw new Error("更新包超过安全大小限制 (25 MB)");
    }

    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ant-colony-upd-"));
    const tgzPath = path.join(tmpDir, "release.tar.gz");
    const extractDir = path.join(tmpDir, "extract");
    fs.mkdirSync(extractDir, { recursive: true });
    fs.writeFileSync(tgzPath, buf);

    await execFileAsync("tar", ["-xzf", tgzPath, "-C", extractDir], { windowsHide: true, timeout: 15000 });
    const topEntries = fs.readdirSync(extractDir, { withFileTypes: true }).filter((d) => d.isDirectory());
    const sourceDir = topEntries.length === 1 && !fs.existsSync(path.join(extractDir, "plugin.json"))
      ? path.join(extractDir, topEntries[0].name)
      : extractDir;
    if (!fs.existsSync(path.join(sourceDir, "plugin.json"))) {
      throw new Error("更新包结构异常，缺少 plugin.json");
    }

    const preservedLocalConfigs = preserveArchiveConfigs(sourceDir, pluginRoot);
    const changes = collectArchiveChanges(sourceDir, pluginRoot);
    const changedFiles = changes.map(({ relativePath }) => relativePath).sort();
    if (!changedFiles.length) {
      return { ok: true, status: "current", method: "archive", currentVersion, version: currentVersion, preservedLocalConfigs };
    }
    const backupDir = path.join(tmpDir, "backup");
    fs.mkdirSync(backupDir);
    installArchiveChanges(changes, backupDir);
    const nextVer = readLocalVersion(pluginRoot) || check.latestVersion || currentVersion;
    return {
      ok: true,
      status: "updated",
      method: "archive",
      previousVersion: currentVersion,
      version: nextVer,
      changedFiles,
      preservedLocalConfigs
    };
  } catch (err) {
    keepBackup = Boolean(err?.keepBackup);
    return {
      ok: false,
      status: "error",
      reason: "install",
      currentVersion,
      error: err?.message || "安装更新失败"
    };
  } finally {
    if (tmpDir && !keepBackup) {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {}
    }
  }
}

const inFlightUpdates = new Map();

export async function applyPluginUpdate({
  pluginRoot = DEFAULT_PLUGIN_ROOT,
  checkVersion = null,
  fetchImpl = (...args) => fetch(...args)
} = {}) {
  const root = path.resolve(pluginRoot);
  let key = root;
  try {
    key = fs.realpathSync(root);
  } catch {}
  if (inFlightUpdates.has(key)) return inFlightUpdates.get(key);
  const update = (async () => {
    const currentVersion = readLocalVersion(root);
    let result;
    if (!currentVersion) {
      result = { ok: false, status: "error", reason: "localVersion", error: "无法读取本地 plugin.json 版本号" };
    } else if (hasGitRepo(root)) {
      result = await updateGit(root, currentVersion);
    } else {
      result = await updateArchive(root, currentVersion, checkVersion, fetchImpl);
    }
    return {
      changedFiles: [],
      preservedLocalConfigs: [],
      retriedDirect: false,
      ...result,
      reloadMode: classifyReloadMode(result.changedFiles)
    };
  })();
  inFlightUpdates.set(key, update);
  try {
    return await update;
  } finally {
    inFlightUpdates.delete(key);
  }
}
