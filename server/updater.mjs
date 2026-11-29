// Zero-dependency GitHub version checker & safe updater for Ant Colony
import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs";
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

function copyTreeFiltered(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  const entries = fs.readdirSync(srcDir, { withFileTypes: true });
  for (const ent of entries) {
    if (ent.name === ".git" || ent.name === "node_modules") continue;
    const srcPath = path.join(srcDir, ent.name);
    const dstPath = path.join(dstDir, ent.name);
    if (ent.isDirectory()) {
      copyTreeFiltered(srcPath, dstPath);
    } else if (ent.isFile()) {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

export async function applyPluginUpdate({
  pluginRoot = DEFAULT_PLUGIN_ROOT,
  checkVersion = null,
  fetchImpl = (...args) => fetch(...args)
} = {}) {
  const currentVersion = readLocalVersion(pluginRoot);
  if (!currentVersion) {
    return { ok: false, status: "error", reason: "localVersion", error: "无法读取本地 plugin.json 版本号" };
  }

  // Path 1: Git-backed install (safe fast-forward pull if clean)
  if (hasGitRepo(pluginRoot)) {
    const st = await execFileAsync("git", ["-C", pluginRoot, "status", "--porcelain"], {
      windowsHide: true,
      timeout: 5000
    });
    if (String(st.stdout || "").trim()) {
      return {
        ok: false,
        status: "error",
        reason: "dirtyWorktree",
        currentVersion,
        error: "检测到本地仓库存在未提交改动，已跳过自动覆盖以保护你的修改。"
      };
    }
    try {
      await execFileAsync("git", ["-C", pluginRoot, "pull", "--ff-only", "origin", "main"], {
        windowsHide: true,
        timeout: 25000
      });
      const nextVer = readLocalVersion(pluginRoot) || currentVersion;
      return {
        ok: true,
        status: "updated",
        method: "git",
        previousVersion: currentVersion,
        version: nextVer
      };
    } catch (err) {
      return {
        ok: false,
        status: "error",
        reason: "gitPull",
        currentVersion,
        error: err?.message || "git pull --ff-only 失败"
      };
    }
  }

  // Path 2: Non-git archive install via strict HTTPS allowlist
  const checker = checkVersion || createVersionChecker({ pluginRoot, fetchImpl });
  const check = await checker("manual", { fresh: true });
  if (check.status !== "update") {
    if (check.status === "current") {
      return { ok: true, status: "current", currentVersion, version: currentVersion };
    }
    return { ok: false, status: "error", reason: check.reason || "checkFailed", currentVersion, error: "版本检查失败，无法安装更新" };
  }

  const targetUrl = assertAllowedDownloadUrl(check.tarballUrl || `https://codeload.github.com/${REPO}/tar.gz/refs/heads/main`);
  let tmpDir = "";
  try {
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

    tmpDir = fs.mkdtempSync(path.join(path.dirname(pluginRoot), ".ant-colony-upd-"));
    const tgzPath = path.join(tmpDir, "release.tar.gz");
    const extractDir = path.join(tmpDir, "extract");
    fs.mkdirSync(extractDir, { recursive: true });
    fs.writeFileSync(tgzPath, buf);

    await execFileAsync("tar", ["-xzf", tgzPath, "-C", extractDir], { windowsHide: true, timeout: 15000 });
    const topEntries = fs.readdirSync(extractDir, { withFileTypes: true }).filter((d) => d.isDirectory());
    const sourceDir = topEntries.length === 1 ? path.join(extractDir, topEntries[0].name) : extractDir;
    if (!fs.existsSync(path.join(sourceDir, "plugin.json"))) {
      throw new Error("更新包结构异常，缺少 plugin.json");
    }

    copyTreeFiltered(sourceDir, pluginRoot);
    const nextVer = readLocalVersion(pluginRoot) || check.latestVersion || currentVersion;
    return {
      ok: true,
      status: "updated",
      method: "archive",
      previousVersion: currentVersion,
      version: nextVer
    };
  } catch (err) {
    return {
      ok: false,
      status: "error",
      reason: "install",
      currentVersion,
      error: err?.message || "安装更新失败"
    };
  } finally {
    if (tmpDir) {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {}
    }
  }
}
