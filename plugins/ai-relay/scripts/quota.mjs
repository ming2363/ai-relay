// ai-relay 自带的额度获取：不依赖 AIQuota5h，各家用各自官方工具或本地记录
//   Claude：由状态插件把当前会话的 rateLimits 传进来（插件接口 $.session.usage）
//   Codex ：优先问本机 codex app-server 的 account/rateLimits/read（和官方同一份额度）；
//           问不到时，再读 ~/.codex/sessions 里时间最新的一条 rate_limits
//   agy   ：运行 `agy -p /usage`（斜杠命令，不消耗模型额度，约 3 秒）
//   Grok  ：官方 CLI 没有查额度的命令，直接查 grok.com 计费接口（用 CLI 登录令牌）；失败时沿用 AIQuota5h
// 结果写入 ~/.claude/ai-relay/quota-cache.json，钩子只读缓存，不在每条消息时现查
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { withFileLock, writeFileAtomic } from "./lib.mjs";

const CODEX_TAIL_BYTES = 256 * 1024;
const AGY_MIN_INTERVAL_MS = 5 * 60_000;
// agy 登录失效时，每跑一次 /usage 它都会在浏览器里弹一个 Google 登录页。
// 所以登录失效后不再自动重查，只有 `relay quota --force`（用户重新登录 agy 之后）才会再查
const AGY_AUTH_RE = /authentication required|not signed in|accounts\.google\.com\/o\/oauth2/i;

export function isAgyAuthError(msg) {
  return AGY_AUTH_RE.test(String(msg || ""));
}

// 是否该现在去查 agy：距上次尝试（成功或失败都算）不足 5 分钟不查；登录失效后只认 --force
export function shouldProbeAgy(src, now, force) {
  if (force) return true;
  if (src?.authRequired || (src?.error && isAgyAuthError(src.error))) return false;
  const last = Math.max(src?.attemptAt || 0, src?.fetchedAt || 0);
  return now - last >= AGY_MIN_INTERVAL_MS;
}
const AGY_GROUPS = { "Gemini Models": "gemini", "Claude and GPT models": "claude-gpt", "Gemini 4 Argon": "gemini-argon" };

export function cachePath(stateDir) {
  return path.join(stateDir, "quota-cache.json");
}

export function loadCache(stateDir) {
  try {
    return JSON.parse(fs.readFileSync(cachePath(stateDir), "utf8"));
  } catch {
    return { sources: {} };
  }
}

const row = (provider, pool, key, remaining, resetAt, updatedAt) => ({
  provider,
  pool_id: pool,
  window_key: key,
  remaining_fraction: remaining,
  reset_at: resetAt,
  allowance: remaining !== null && remaining <= 0 ? "exhausted" : "available",
  updated_at: updatedAt,
});

// Claude：插件传入的 [{ kind: five_hour|seven_day, percentUsed, resetsAt }]
export function claudeRows(limits, now) {
  const keyOf = { five_hour: "5h", seven_day: "weekly" };
  return (limits || [])
    .filter((l) => keyOf[l.kind] && typeof l.percentUsed === "number")
    .map((l) => row("claude", "claude-subscription", keyOf[l.kind], Math.max(0, 100 - l.percentUsed) / 100, l.resetsAt ? Date.parse(l.resetsAt) : null, now));
}

// 一条 Codex 额度快照（会话日志是 snake_case，app-server 是 camelCase）转成额度行。
// primary / secondary 谁是 5 小时、谁是每周，只看窗口长度，不看字段顺序。
export function rowsFromCodexSnapshot(rl, at = Date.now()) {
  if (!rl || typeof rl !== "object") return [];
  const limitId = rl.limit_id ?? rl.limitId ?? null;
  if (limitId && limitId !== "codex") return [];
  const out = [];
  for (const w of [rl.primary, rl.secondary]) {
    if (!w || typeof w !== "object") continue;
    const used = typeof w.used_percent === "number" ? w.used_percent : w.usedPercent;
    if (typeof used !== "number" || !Number.isFinite(used)) continue;
    const minutes = typeof w.window_minutes === "number" ? w.window_minutes : w.windowDurationMins;
    const key = typeof minutes === "number" && minutes <= 300 ? "5h" : "weekly";
    const resets = typeof w.resets_at === "number" ? w.resets_at : typeof w.resetsAt === "number" ? w.resetsAt : null;
    out.push(row("codex", "codex", key, Math.max(0, 100 - used) / 100, resets ? resets * 1000 : null, at));
  }
  return out;
}

function readTail(filePath) {
  const size = fs.statSync(filePath).size;
  const fd = fs.openSync(filePath, "r");
  try {
    const len = Math.min(size, CODEX_TAIL_BYTES);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, Math.max(0, size - len));
    return buf.toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

// 一个会话文件尾部里，时间最新、且属于 codex 额度桶的那条快照
function newestSnapshotInText(text) {
  let best = null;
  for (const line of text.split("\n")) {
    if (!line.includes('"rate_limits"')) continue;
    let d;
    try {
      d = JSON.parse(line);
    } catch {
      continue;
    }
    const rl = d?.payload?.rate_limits;
    if (!rl) continue;
    const at = Date.parse(d.timestamp);
    if (!Number.isFinite(at)) continue;
    const out = rowsFromCodexSnapshot(rl, at);
    if (!out.length) continue;
    if (!best || at >= best.at) best = { at, out };
  }
  return best;
}

// 会话日志：按额度记录自己的时间取最新一条，不按文件修改时间。
// 文件被续写后修改时间会变新，但尾部最后一条 rate_limits 可能仍是上一个窗口的旧读数。
export function codexRows(home = os.homedir()) {
  const root = path.join(home, ".codex", "sessions");
  const files = [];
  const walk = (dir, depth) => {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory() && depth < 3) walk(p, depth + 1);
      else if (e.isFile() && e.name.endsWith(".jsonl")) files.push({ p, m: fs.statSync(p).mtimeMs });
    }
  };
  walk(root, 0);
  files.sort((a, b) => b.m - a.m);
  let best = null;
  for (const { p, m } of files) {
    // 修改时间不会早于文件里的记录。已经找到更新的额度后，更旧的文件可以停。
    if (best && m + 5_000 < best.at) break;
    let snap = null;
    try {
      snap = newestSnapshotInText(readTail(p));
    } catch {
      continue;
    }
    if (snap && (!best || snap.at > best.at)) best = snap;
  }
  return best ? best.out : [];
}

function resolveCodexBin() {
  const dirs = [
    ...(process.env.PATH || "").split(":"),
    path.join(os.homedir(), ".local", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ];
  for (const dir of dirs) {
    if (!dir) continue;
    const p = path.join(dir, "codex");
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return p;
    } catch {
      // 继续找下一个目录
    }
  }
  return null;
}

// 问本机 app-server。子进程只把窗口数字打出来，账号标识不带出这个函数。
function codexLiveRows(now) {
  const bin = resolveCodexBin();
  if (!bin) return [];
  const res = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "--codex-live", bin], {
    encoding: "utf8",
    timeout: 18_000,
    env: process.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (res.error || res.status !== 0) return [];
  const line = (res.stdout || "").trim().split("\n").pop();
  let payload;
  try {
    payload = JSON.parse(line);
  } catch {
    return [];
  }
  if (!payload?.ok || !payload.snapshot) return [];
  return rowsFromCodexSnapshot(payload.snapshot, now);
}

// 供 `node quota.mjs --codex-live <codex 可执行文件>` 使用，刷新额度时拉起，不给别人当命令
async function readCodexLiveSnapshot(bin) {
  // 关掉插件：避免 app-server 启动时对 git 插件市场做 ls-remote，被提前结束后在 ~/.codex/.tmp 遗留 git-* 临时目录
  const child = spawn(bin, ["app-server", "-c", "features.plugins=false"], { stdio: ["pipe", "pipe", "ignore"], detached: true });
  const stop = () => {
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      try {
        child.kill("SIGTERM");
      } catch {
        // 进程已经退出
      }
    }
  };
  let buf = "";
  const messages = [];
  child.stdout.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let idx;
    while ((idx = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line || line.toLowerCase().startsWith("content-length")) continue;
      try {
        messages.push(JSON.parse(line));
      } catch {
        // 这一行不是完整 JSON，丢掉。还没换行的半截仍留在 buf 里
      }
    }
  });
  const send = (obj) => child.stdin.write(JSON.stringify(obj) + "\n");
  // 父进程超时只会杀掉这个脚本；app-server 在独立进程组里，要一起停掉
  process.once("SIGTERM", () => {
    stop();
    process.exit(1);
  });
  const waitId = async (id, ms) => {
    const start = Date.now();
    while (Date.now() - start < ms) {
      const i = messages.findIndex((m) => m.id === id);
      if (i >= 0) return messages.splice(i, 1)[0];
      if (child.exitCode !== null) throw new Error("codex app-server 已退出");
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    throw new Error("codex app-server 查询额度超时");
  };
  try {
    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { clientInfo: { name: "ai-relay", version: "0.0.0" }, capabilities: {} },
    });
    const init = await waitId(1, 8_000);
    if (init.error) throw new Error("codex app-server 初始化失败");
    send({ jsonrpc: "2.0", method: "initialized" });
    send({
      jsonrpc: "2.0",
      id: 2,
      method: "account/rateLimits/read",
      params: { excludeResetCreditDetails: true },
    });
    const resp = await waitId(2, 8_000);
    if (resp.error || !resp.result) throw new Error("codex app-server 没有返回额度");
    const result = resp.result;
    const by = result.rateLimitsByLimitId || {};
    let rl = by.codex || null;
    if (!rl && result.rateLimits && (!result.rateLimits.limitId || result.rateLimits.limitId === "codex")) rl = result.rateLimits;
    if (!rl?.primary && !rl?.secondary) throw new Error("codex app-server 没有返回额度");
    const win = (w) => (w ? { usedPercent: w.usedPercent, windowDurationMins: w.windowDurationMins ?? null, resetsAt: w.resetsAt ?? null } : null);
    return { limitId: "codex", primary: win(rl.primary), secondary: win(rl.secondary) };
  } finally {
    stop();
  }
}

if (path.basename(process.argv[1] || "") === "quota.mjs" && process.argv[2] === "--codex-live") {
  readCodexLiveSnapshot(process.argv[3])
    .then((snapshot) => {
      process.stdout.write(JSON.stringify({ ok: true, snapshot }));
      process.exit(0);
    })
    .catch(() => {
      process.exit(1);
    });
}

// agy：`agy -p /usage` 输出每行「分组\t窗口说明\t剩余%\t重置时间」
export function parseAgyUsage(text, now) {
  const out = [];
  for (const line of text.split("\n")) {
    const parts = line.split("\t").map((s) => s.trim());
    if (parts.length < 3) continue;
    const pool = AGY_GROUPS[parts[0]];
    const pct = parts[2].match(/^(\d+(?:\.\d+)?)%$/);
    if (!pool || !pct) continue;
    const key = /five hour/i.test(parts[1]) ? "5h" : /week/i.test(parts[1]) ? "weekly" : null;
    if (!key) continue;
    out.push(row("antigravity", pool, key, Number(pct[1]) / 100, parts[3] ? Date.parse(parts[3]) || null : null, now));
  }
  return out;
}

export function agyRows(bin, cwd, now, { headless = false } = {}) {
  // 无头模式下 agy 鉴权失败只报错退出，不会拉起浏览器登录页（额度查询和登录复核都用它）
  const env = headless ? { ...process.env, AGY_CLI_NONINTERACTIVE_HEADLESS: "1" } : process.env;
  const res = spawnSync(bin, ["-p", "/usage", "--output-format", "text", "--print-timeout", "20s", "--sandbox", "--mode", "plan"], {
    cwd,
    encoding: "utf8",
    timeout: 30_000,
    stdio: ["ignore", "pipe", "pipe"],
    env,
  });
  if (res.status !== 0) throw new Error((res.stderr || res.stdout || `退出码 ${res.status}`).trim().slice(0, 200));
  const rows = parseAgyUsage(res.stdout || "", now);
  if (!rows.length) throw new Error("agy /usage 没有返回可识别的额度");
  return rows;
}

// 刷新缓存：每个来源单独成败，失败时保留上次的数据并记下原因
export function refreshCache({ stateDir, claudeLimits, agyBin, force = false, now = Date.now(), codexHome, codexLive = true }) {
  const initial = loadCache(stateDir);
  const updates = {};
  if (claudeLimits) {
    try {
      const rows = claudeRows(claudeLimits, now);
      if (rows !== null) updates.claude = { ok: true, rows };
    } catch (e) {
      updates.claude = { ok: false, error: String(e.message || e).slice(0, 200) };
    }
  }
  try {
    // 实时接口和官方界面同一份额度。接口不可用时才退回本机会话日志，日志按记录时间取最新一条且保留原快照的 updated_at
    const liveRows = codexLive !== false && !codexHome ? codexLiveRows(now) : [];
    const fallback = liveRows.length ? liveRows : codexRows(codexHome);
    if (!fallback.length) throw new Error("本机没有找到 Codex 的会话记录（用过一次 Codex 后才有）");
    updates.codex = { ok: true, rows: liveRows.length ? liveRows.map((r) => ({ ...r, updated_at: now })) : fallback };
  } catch (e) {
    updates.codex = { ok: false, error: String(e.message || e).slice(0, 200) };
  }
  fs.mkdirSync(stateDir, { recursive: true });
  if (agyBin && shouldProbeAgy(initial.sources?.agy, now, force) && claimAgyProbe(stateDir, now, force)) {
    const probeDir = path.join(stateDir, "probe");
    fs.mkdirSync(probeDir, { recursive: true });
    // 用无头模式查：真登录失效时只报错退出，不会在浏览器里弹登录页
    const probe = () => ({ ok: true, rows: agyRows(agyBin, probeDir, now, { headless: true }) });
    const failed = (e) => ({ ok: false, error: String(e.message || e).slice(0, 200) });
    try {
      updates.agy = probe();
    } catch (e) {
      updates.agy = failed(e);
      // 报"未登录"先复核一次：读 macOS 钥匙串偶尔超时，令牌还有效 agy 却按未登录处理。
      // 第二次查得到额度就是抖动，照常记额度；两次都报未登录才记失效（之后不再自动查，只认 --force）
      if (isAgyAuthError(updates.agy.error)) {
        try {
          updates.agy = probe();
        } catch (e2) {
          updates.agy = failed(e2);
          updates.agy.authRequired = isAgyAuthError(updates.agy.error);
        }
      }
    }
  }
  const file = cachePath(stateDir);
  return withFileLock(file, () => {
    const cache = loadCache(stateDir);
    if (!cache.sources || typeof cache.sources !== "object") cache.sources = {};
    for (const [name, u] of Object.entries(updates)) {
      const prev = cache.sources[name] || {};
      if (u.ok) {
        let rows = u.rows;
        if (name === "claude") {
          // 5h 窗口重置后、新窗口第一次请求前，Claude Code 不报这个窗口：沿用上次的读数，
          // 状态计算时已过重置点的窗口按 100% 处理，面板显示"已重置"
          const got = new Set(rows.map((r) => r.window_key));
          const kept = (prev.rows || []).filter((r) => !got.has(r.window_key));
          rows = [...rows, ...kept];
        }
        cache.sources[name] = { rows, fetchedAt: now, error: null, ...(name === "agy" ? { attemptAt: now } : {}) };
      } else {
        cache.sources[name] = { rows: prev.rows || [], fetchedAt: prev.fetchedAt || null, error: u.error };
        if (name === "agy") Object.assign(cache.sources[name], { attemptAt: now, authRequired: !!u.authRequired });
      }
    }
    writeFileAtomic(file, JSON.stringify(cache, null, 2));
    return cache;
  });
}

// 多个会话同一时刻刷新时，只让一个去跑 agy：在锁里复核并写下本次尝试时间，抢到才查
function claimAgyProbe(stateDir, now, force) {
  const file = cachePath(stateDir);
  try {
    return withFileLock(file, () => {
      const cache = loadCache(stateDir);
      if (!cache.sources || typeof cache.sources !== "object") cache.sources = {};
      const src = cache.sources.agy || { rows: [], fetchedAt: null, error: null };
      if (!shouldProbeAgy(src, now, force)) return false;
      // --force 也要防同一秒内多个会话一起查
      if (force && src.attemptAt && now - src.attemptAt < 10_000) return false;
      cache.sources.agy = { ...src, attemptAt: now };
      writeFileAtomic(file, JSON.stringify(cache, null, 2));
      return true;
    });
  } catch {
    return false;
  }
}

// 登录失效的额度来源（目前只有 agy）：返回对应的额度厂商 id，选人和派单据此跳过
export function loginRequiredProviders(stateDir) {
  const src = loadCache(stateDir).sources?.agy;
  const out = new Set();
  if (src && (src.authRequired || (src.error && isAgyAuthError(src.error)))) out.add("antigravity");
  return out;
}

// agy 报"登录失效"时先复核一次：读 macOS 钥匙串偶尔超时，令牌本身还有效，agy 却按未登录走登录流程并打印登录 URL，
// 光看输出分不清真假。这里用不耗额度、不弹登录页的 /usage 再查一次：查得到额度就是抖动，不记失效。
// 返回 true 表示确认登录失效（探测也失败或没报出额度），false 表示只是抖动。
export function confirmAgyLoginLost(bin, cwd, now = Date.now()) {
  if (!bin) return true;
  try {
    agyRows(bin, cwd, now, { headless: true });
    return false;
  } catch {
    return true;
  }
}

// 缓存里已有"登录失效"标记时，派单前先复核：是钥匙串抖动就清掉标记放行，确认失效才继续拦截。
// 复核要跑一次 agy（约 3 秒），5 分钟内只做一次；复核本身失败（网络等）按仍失效处理，不动标记。
// 返回 true 表示仍应拦截。
export function recheckAgyLogin(stateDir, bin, now = Date.now(), cwd) {
  const src = loadCache(stateDir).sources?.agy;
  if (!src?.authRequired) return false;
  if (src.recheckAt && now - src.recheckAt < AGY_MIN_INTERVAL_MS) return true;
  const file = cachePath(stateDir);
  withFileLock(file, () => {
    const cache = loadCache(stateDir);
    const cur = cache.sources?.agy;
    if (cur) cache.sources.agy = { ...cur, recheckAt: now };
    writeFileAtomic(file, JSON.stringify(cache, null, 2));
  });
  if (!confirmAgyLoginLost(bin, cwd, now)) {
    withFileLock(file, () => {
      const cache = loadCache(stateDir);
      const cur = cache.sources?.agy || {};
      const { authRequired: _a, recheckAt: _r, error: _e, ...rest } = cur;
      cache.sources.agy = { ...rest, error: null, attemptAt: now };
      writeFileAtomic(file, JSON.stringify(cache, null, 2));
    });
    return false;
  }
  return true;
}

// 派单时 agy 报登录失效：记下来，之后不再派给它，也不再自动查额度（每碰一次 agy 都会弹浏览器登录页）
export function markAgyLoginRequired(stateDir, error, now = Date.now()) {
  fs.mkdirSync(stateDir, { recursive: true });
  const file = cachePath(stateDir);
  withFileLock(file, () => {
    const cache = loadCache(stateDir);
    if (!cache.sources || typeof cache.sources !== "object") cache.sources = {};
    const prev = cache.sources.agy || { rows: [], fetchedAt: null };
    cache.sources.agy = { ...prev, error: String(error || "").slice(0, 200), authRequired: true, attemptAt: now };
    writeFileAtomic(file, JSON.stringify(cache, null, 2));
  });
}

// 缓存中的所有额度行
export function cachedRows(stateDir) {
  const cache = loadCache(stateDir);
  return Object.values(cache.sources).flatMap((s) => s.rows || []);
}

// 识别命令行输出中的额度耗尽提示
const EXHAUSTED_PATTERNS = [
  /reached your .{0,40}(usage )?limit/i,
  /usage limit/i,
  /rate limit exceeded/i,
  /quota exceeded/i,
  /exceeded your current quota/i,
  /insufficient_quota/i,
  /resource_exhausted/i,
  /individual quota reached/i,
  /quota reached/i,
  /额度已用完/i,
  /额度不足/i,
];

export function detectQuotaExhausted(text) {
  if (!text || typeof text !== "string") return false;
  return EXHAUSTED_PATTERNS.some((re) => re.test(text));
}

// 从「Resets in 3h52m10s」这类报错文本解析出重置时刻（毫秒时间戳），解析不到返回 null
export function parseResetMs(text, now = Date.now()) {
  if (!text || typeof text !== "string") return null;
  const m = text.match(/resets?\s+in\s+(?=\d+\s*[dhms])(?:(\d+)\s*d\s*)?(?:(\d+)\s*h\s*)?(?:(\d+)\s*m\s*)?(?:(\d+)\s*s)?/i);
  if (!m) return null;
  const days = Number(m[1] || 0);
  const hours = Number(m[2] || 0);
  const mins = Number(m[3] || 0);
  const secs = Number(m[4] || 0);
  const deltaMs = (((days * 24 + hours) * 60 + mins) * 60 + secs) * 1000;
  return deltaMs > 0 ? now + deltaMs : null;
}

// 员工命令行报额度耗尽时，把对应额度池在缓存中记为用完（给了 resetAt 就用它作为封禁到期，否则沿用 hours 默认 24 小时）
export function markPoolExhausted(stateDir, provider, pool, now = Date.now(), hours = 24, resetAt = null) {
  fs.mkdirSync(stateDir, { recursive: true });
  const file = cachePath(stateDir);
  const expireAt = typeof resetAt === "number" && Number.isFinite(resetAt) ? resetAt : now + hours * 3600000;
  withFileLock(file, () => {
    const cache = loadCache(stateDir);
    if (!cache.sources || typeof cache.sources !== "object") {
      cache.sources = {};
    }
    cache.sources["cli-limit:" + provider + ":" + pool] = {
      at: now,
      rows: [row(provider, pool, "cli-limit", 0, expireAt, now)],
    };
    writeFileAtomic(file, JSON.stringify(cache, null, 2));
  });
}

// ---------- Grok：直接查 grok.com 的计费接口（官方 CLI 没有给程序用的额度命令） ----------
// 用 Grok CLI 登录后存在 ~/.grok/auth.json 的令牌鉴权；令牌只在内存里使用，不写日志、不进命令行参数、不进报错信息。
// 令牌过期时不自己刷新（避免和 grok CLI、用户的刷新脚本抢写 auth.json），直接报错，额度沿用旧缓存或 AIQuota5h。
const GROK_BILLING_URL = "https://grok.com/grok_api_v2.GrokBuildBilling/GetGrokCreditsConfig";
const GROK_MIN_INTERVAL_MS = 5 * 60_000;

function grokToken(home = os.homedir(), now = Date.now()) {
  let root;
  try {
    root = JSON.parse(fs.readFileSync(path.join(home, ".grok", "auth.json"), "utf8"));
  } catch {
    throw new Error("没有找到 Grok 登录信息（~/.grok/auth.json），先在终端运行 grok 登录");
  }
  const entry = Object.entries(root).find(([scope, v]) => scope.startsWith("https://auth.x.ai::") && v?.key);
  if (!entry) throw new Error("Grok 登录信息里没有令牌，先在终端运行 grok 重新登录");
  const info = entry[1];
  const exp = Date.parse(info.expires_at || "");
  if (exp && exp <= now) throw new Error("Grok 登录令牌已过期，等 grok CLI 或刷新脚本更新后再查");
  return String(info.key).trim();
}

// protobuf 解码：只支持本接口用到的几种编码
function readVarint(buf, start) {
  let value = 0n, shift = 0n, offset = start;
  while (offset < buf.length && shift <= 63n) {
    const b = buf[offset++];
    value |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) return { value: Number(value), offset };
    shift += 7n;
  }
  throw new Error("Grok 额度响应格式异常（整数不完整）");
}

function protoFields(buf) {
  const fields = new Map();
  let offset = 0;
  while (offset < buf.length) {
    const key = readVarint(buf, offset);
    offset = key.offset;
    const field = Math.floor(key.value / 8), wire = key.value % 8;
    let value;
    if (wire === 0) ({ value, offset } = readVarint(buf, offset));
    else if (wire === 1) { value = buf.readDoubleLE(offset); offset += 8; }
    else if (wire === 5) { value = buf.readFloatLE(offset); offset += 4; }
    else if (wire === 2) {
      const len = readVarint(buf, offset);
      offset = len.offset;
      if (offset + len.value > buf.length) throw new Error("Grok 额度响应格式异常（消息被截断）");
      value = buf.subarray(offset, offset + len.value);
      offset += len.value;
    } else throw new Error("Grok 额度响应格式异常（不支持的编码）");
    if (!fields.has(field)) fields.set(field, []);
    fields.get(field).push({ wire, value });
  }
  return fields;
}

const one = (fields, n, wire) => {
  const list = fields.get(n);
  if (!list) return undefined;
  if (list.length !== 1 || list[0].wire !== wire) throw new Error("Grok 额度接口的字段类型变了，需要更新解析");
  return list[0].value;
};

// gRPC-web 帧：取第一个数据帧，检查尾帧里的 grpc-status
function grpcPayload(buf) {
  let offset = 0, payload = null;
  while (offset + 5 <= buf.length) {
    const flags = buf[offset], len = buf.readUInt32BE(offset + 1);
    const body = buf.subarray(offset + 5, offset + 5 + len);
    if (flags === 0x80) {
      const status = body.toString("utf8").match(/grpc-status:\s*(\d+)/i)?.[1];
      if (status && status !== "0") throw new Error(`Grok 额度接口返回错误（grpc-status ${status}）`);
    } else if (flags === 0 && !payload) payload = body;
    offset += 5 + len;
  }
  if (!payload) throw new Error("Grok 额度响应里没有数据");
  return payload;
}

// 解析周额度：config(1) → 当前周期(8){类型(1)=2 表示按周, 开始(2), 结束(3)}；已用百分比在 config 的 5 号字段（float）
export function parseGrokCredits(buf) {
  const config = one(protoFields(grpcPayload(buf)), 1, 2);
  if (!config) throw new Error("Grok 额度响应缺少配置");
  const fields = protoFields(config);
  const current = one(fields, 8, 2);
  if (!current) throw new Error("Grok 额度响应缺少当前周期");
  const period = protoFields(current);
  if (one(period, 1, 0) !== 2) throw new Error("Grok 返回的不是按周计算的额度");
  const ts = (n) => {
    const m = one(period, n, 2);
    if (!m) throw new Error("Grok 周期时间缺失");
    const t = protoFields(m);
    return (one(t, 1, 0) || 0) * 1000 + Math.floor((one(t, 2, 0) || 0) / 1e6);
  };
  const periodStart = ts(2), periodEnd = ts(3);
  if (!(periodEnd > periodStart)) throw new Error("Grok 周期时间无效");
  // 统一周额度账户（11 号字段为 1）里，百分比字段省略就是 0；其他账户缺省时视为未知
  const unified = one(fields, 11, 0) === 1;
  const raw = one(fields, 1, 5);
  const used = raw ?? (unified ? 0 : null);
  const usedPercent = used !== null && Number.isFinite(used) && used >= 0 && used <= 100 ? used : null;
  return { usedPercent, periodStart, periodEnd };
}

export async function grokRows(now = Date.now(), fetchImpl = fetch) {
  const token = grokToken(os.homedir(), now);
  const res = await fetchImpl(GROK_BILLING_URL, {
    method: "POST",
    signal: AbortSignal.timeout(15_000),
    headers: {
      Authorization: `Bearer ${token}`,
      "X-XAI-Token-Auth": "xai-grok-cli",
      Accept: "*/*",
      "Content-Type": "application/grpc-web+proto",
      Origin: "https://grok.com",
      Referer: "https://grok.com/?_s=usage",
      "x-grpc-web": "1",
      "x-user-agent": "connect-es/2.1.1",
    },
    body: Buffer.from([0, 0, 0, 0, 0]),
  });
  if (!res.ok) throw new Error(res.status === 401 || res.status === 403 ? `Grok 登录失效（HTTP ${res.status}），在终端运行 grok 重新登录` : `Grok 额度接口 HTTP ${res.status}`);
  const status = res.headers.get("grpc-status");
  if (status && status !== "0") throw new Error(`Grok 额度接口返回错误（grpc-status ${status}）`);
  const { usedPercent, periodEnd } = parseGrokCredits(Buffer.from(await res.arrayBuffer()));
  const remaining = usedPercent === null ? null : Math.max(0, 100 - usedPercent) / 100;
  return [row("grok", "supergrok-weekly", "weekly", remaining, periodEnd, now)];
}

// 异步刷新 Grok（其他来源是同步的，Grok 要联网，单独一个函数）；5 分钟内不重复查
export async function refreshGrok({ stateDir, force = false, now = Date.now() }) {
  const initial = loadCache(stateDir);
  const initialPrev = initial.sources?.grok || {};
  if (!force && !initialPrev.error && initialPrev.fetchedAt && now - initialPrev.fetchedAt < GROK_MIN_INTERVAL_MS) return initial;
  let rows = null;
  let errMsg = null;
  try {
    rows = await grokRows(now);
  } catch (e) {
    // 报错信息由本模块生成，不含令牌
    errMsg = String(e.message || e).slice(0, 200);
  }
  fs.mkdirSync(stateDir, { recursive: true });
  const file = cachePath(stateDir);
  return withFileLock(file, () => {
    const cache = loadCache(stateDir);
    if (!cache.sources || typeof cache.sources !== "object") cache.sources = {};
    const prev = cache.sources.grok || {};
    if (errMsg === null) {
      cache.sources.grok = { rows, fetchedAt: now, error: null };
    } else {
      cache.sources.grok = { rows: prev.rows || [], fetchedAt: prev.fetchedAt || null, error: errMsg };
    }
    writeFileAtomic(file, JSON.stringify(cache, null, 2));
    return cache;
  });
}
