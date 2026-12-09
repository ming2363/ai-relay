// agy 额度查询退避：登录失效时不能每条消息都去跑 agy（每跑一次就弹一个浏览器登录页）
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { refreshCache, shouldProbeAgy, isAgyAuthError } from "./quota.mjs";

function fakeAgy(dir, { auth }) {
  const bin = path.join(dir, "agy");
  const log = path.join(dir, "calls.log");
  const body = auth
    ? 'echo "Authentication required. Please visit the URL to log in:\\n  https://accounts.google.com/o/oauth2/auth?x=1" >&2; exit 1'
    : 'printf "Gemini Models\\tFive hour window\\t50%%\\t\\n"';
  fs.writeFileSync(bin, `#!/bin/sh\necho x >> "${log}"\n${body}\n`, { mode: 0o755 });
  return { bin, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean).length : 0) };
}

const opts = (stateDir, bin, now, force = false) => ({ stateDir, agyBin: bin, now, force, codexLive: false, codexHome: path.join(stateDir, "nocodex") });

test("登录失效后不再自动重查，只有 --force 才查", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-probe-"));
  const agy = fakeAgy(dir, { auth: true });
  const t0 = Date.now();
  const c1 = refreshCache(opts(dir, agy.bin, t0));
  // 第一次报未登录后复核一次，两次都失败才记失效
  assert.equal(agy.calls(), 2);
  assert.equal(c1.sources.agy.authRequired, true);
  // 之后每条消息、过了很久，都不再跑 agy
  refreshCache(opts(dir, agy.bin, t0 + 1000));
  refreshCache(opts(dir, agy.bin, t0 + 24 * 3600_000));
  assert.equal(agy.calls(), 2);
  // 用户重新登录后手动 --force
  refreshCache(opts(dir, agy.bin, t0 + 24 * 3600_000 + 60_000, true));
  assert.equal(agy.calls(), 4);
});

test("额度查询碰上钥匙串抖动（第一次报未登录、复核查得到）：照常记额度，不记失效", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-probe-"));
  const bin = path.join(dir, "agy");
  const log = path.join(dir, "calls.log");
  const envLog = path.join(dir, "env.log");
  // 第一次调用报未登录，之后正常返回额度；每次记下是否带了无头模式环境变量
  fs.writeFileSync(
    bin,
    `#!/bin/sh\necho "$AGY_CLI_NONINTERACTIVE_HEADLESS" >> "${envLog}"\necho x >> "${log}"\n` +
      `if [ "$(wc -l < "${log}")" -le 1 ]; then echo "Authentication required. https://accounts.google.com/o/oauth2/auth?x=1" >&2; exit 1; fi\n` +
      `printf "Gemini Models\\tFive hour window\\t50%%\\t\\n"\n`,
    { mode: 0o755 },
  );
  const c = refreshCache(opts(dir, bin, Date.now()));
  assert.equal(c.sources.agy.authRequired, undefined);
  assert.equal(c.sources.agy.error, null);
  assert.equal(c.sources.agy.rows.length, 1);
  // 两次都用无头模式，不会弹浏览器登录页
  assert.deepEqual(fs.readFileSync(envLog, "utf8").split("\n").filter(Boolean), ["1", "1"]);
});

test("额度查询失败但不是未登录（如网络错误）：不复核、不记失效", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-probe-"));
  const bin = path.join(dir, "agy");
  const log = path.join(dir, "calls.log");
  fs.writeFileSync(bin, `#!/bin/sh\necho x >> "${log}"\necho "network error" >&2; exit 1\n`, { mode: 0o755 });
  const c = refreshCache(opts(dir, bin, Date.now()));
  assert.equal(fs.readFileSync(log, "utf8").split("\n").filter(Boolean).length, 1);
  assert.equal(c.sources.agy.authRequired, false);
});

test("普通失败也按 5 分钟退避，不是下一条消息马上重查", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-probe-"));
  const bin = path.join(dir, "agy");
  const log = path.join(dir, "calls.log");
  fs.writeFileSync(bin, `#!/bin/sh\necho x >> "${log}"\necho "network error" >&2; exit 1\n`, { mode: 0o755 });
  const calls = () => fs.readFileSync(log, "utf8").split("\n").filter(Boolean).length;
  const t0 = Date.now();
  refreshCache(opts(dir, bin, t0));
  refreshCache(opts(dir, bin, t0 + 60_000));
  assert.equal(calls(), 1);
  refreshCache(opts(dir, bin, t0 + 5 * 60_000 + 1));
  assert.equal(calls(), 2);
});

test("成功后 5 分钟内不重查", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-probe-"));
  const agy = fakeAgy(dir, { auth: false });
  const t0 = Date.now();
  const c = refreshCache(opts(dir, agy.bin, t0));
  assert.equal(c.sources.agy.error, null);
  assert.equal(c.sources.agy.rows.length, 1);
  refreshCache(opts(dir, agy.bin, t0 + 60_000));
  assert.equal(agy.calls(), 1);
});

test("旧缓存里已有登录失效报错时直接不查", () => {
  const err = "Authentication required. Please visit the URL to log in:\n  https://accounts.google.com/o/oauth2/auth?access_type=offline";
  assert.equal(isAgyAuthError(err), true);
  assert.equal(shouldProbeAgy({ fetchedAt: 1, error: err }, Date.now(), false), false);
  assert.equal(shouldProbeAgy({ fetchedAt: 1, error: "timeout" }, Date.now(), false), true);
});

test("登录失效后选人跳过 agy、状态摘要提示登录，派单失败的输出会标记失效", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-login-"));
  process.env.AI_RELAY_HOME = dir;
  const q = await import(`./quota.mjs?login=${Date.now()}`);
  const lib = await import(`./lib.mjs?login=${Date.now()}`);
  const cfg = {
    providers: {
      claude: { self: true, label: "Claude", quota: { provider: "anthropic", pools: ["claude"] } },
      agy: { label: "Antigravity Pro", cli: { bin: "agy" }, quota: { provider: "antigravity", pools: ["gemini"] } },
    },
    routes: { read: ["agy:gemini:default"] },
  };
  // 正常时能选到 agy、没有提醒
  assert.equal(lib.pickRoute(cfg, [], "read").choice?.provider, "agy");
  assert.equal(lib.loginReminder(cfg), "");
  // 派单时 agy 报登录失效
  q.markAgyLoginRequired(dir, "Authentication required. Please visit the URL to log in:\n  https://accounts.google.com/o/oauth2/auth?x");
  assert.equal(lib.pickRoute(cfg, [], "read").choice, null);
  assert.match(lib.loginReminder(cfg), /Antigravity Pro.*登录已失效.*在终端运行 agy 重新登录/);
  assert.match(lib.compactStatus(cfg, []), /agy：登录已失效（不要派给它）/);
  // 额度查询也不再自动跑
  assert.equal(shouldProbeAgy(q.loadCache(dir).sources.agy, Date.now() + 86400_000, false), false);
  // 登录状态：失效时明确写出，主模型据此不派
  assert.equal(lib.loginState(cfg.providers.agy), "expired");
  delete process.env.AI_RELAY_HOME;
});

// 登录状态给主模型一个明确结论：已登录 / 失效 / 未查过；不靠登录态的厂商返回 null
test("登录状态：额度查到即已登录，摘要里明确写出可以派单", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-login-state-"));
  process.env.AI_RELAY_HOME = dir;
  const q = await import(`./quota.mjs?state=${Date.now()}`);
  const lib = await import(`./lib.mjs?state=${Date.now()}`);
  const cfg = {
    providers: {
      claude: { self: true, label: "Claude", quota: { provider: "anthropic", pools: ["claude"] } },
      agy: { label: "Antigravity Pro", cli: { bin: "agy" }, quota: { provider: "antigravity", pools: ["gemini"] } },
    },
    routes: { read: ["agy:gemini:default"] },
  };
  // 还没查过额度：待确认
  assert.equal(lib.loginState(cfg.providers.agy), "unknown");
  assert.equal(lib.loginState(cfg.providers.claude), null);
  assert.match(lib.compactStatus(cfg, []), /agy：登录状态待确认/);
  // 额度查询成功 → 已登录，摘要明确写可以派单
  const c = q.refreshCache({ stateDir: dir, agyBin: fakeAgy(dir, { auth: false }).bin, now: Date.now(), codexLive: false, codexHome: path.join(dir, "nocodex") });
  assert.equal(lib.loginState(cfg.providers.agy), "ok");
  assert.match(lib.compactStatus(cfg, c.sources.agy.rows), /agy：已登录，可以派单/);
  // 标记失效后 → 失效
  q.markAgyLoginRequired(dir, "Authentication required");
  assert.equal(lib.loginState(cfg.providers.agy), "expired");
  delete process.env.AI_RELAY_HOME;
});

test("派给 agy 的任务报登录失效：记为登录失效", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-run-"));
  const { executeJob } = await import("./relay.mjs");
  const q = await import("./quota.mjs");
  fs.mkdirSync(path.join(dir, "jobs"), { recursive: true });
  fs.mkdirSync(path.join(dir, "wt"), { recursive: true });
  // 复核用的 agy 也报登录失效，才会确认是真失效（不配 bin 会去跑本机真实的 agy）
  const fakeFail = path.join(dir, "agy");
  fs.writeFileSync(fakeFail, `#!/bin/sh\necho "Authentication required" >&2\nexit 1\n`, { mode: 0o755 });
  const cfg = { providers: { agy: { label: "Antigravity Pro", cli: { bin: fakeFail }, quota: { provider: "antigravity", pools: ["gemini"] } } } };
  const job = { id: "job-login", provider: "agy", cwd: path.join(dir, "wt"), task: "x", role: "read", write: false, startedAt: new Date().toISOString(), _jobsDir: path.join(dir, "jobs") };
  const res = await executeJob(job, {
    cfg,
    bin: process.execPath,
    args: ["-e", "process.stderr.write('Authentication required. Please visit the URL to log in:\\n  https://accounts.google.com/o/oauth2/auth?x'); process.exit(1)"],
    stateDir: dir,
    jobsDir: path.join(dir, "jobs"),
    agyDir: path.join(dir, "conv"),
    checkIntervalMs: 50,
  });
  assert.notEqual(res.status, "done");
  assert.equal(res.loginRequired, true);
  assert.deepEqual([...q.loginRequiredProviders(dir)], ["antigravity"]);
});

// 钥匙串抖动：agy 打印了登录 URL，但 /usage 复核能查到额度 → 不记失效
test("agy 报登录 URL 但复核能查到额度：判定为抖动，不记登录失效", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-jitter-"));
  const { executeJob } = await import("./relay.mjs");
  const q = await import("./quota.mjs");
  fs.mkdirSync(path.join(dir, "jobs"), { recursive: true });
  fs.mkdirSync(path.join(dir, "wt"), { recursive: true });
  // 假 agy：派单时报登录 URL，复核（-p /usage）时正常返回额度
  const fake = path.join(dir, "agy");
  fs.writeFileSync(fake, `#!/bin/sh
if [ "$1" = "-p" ] && [ "$2" = "/usage" ]; then
  printf "Gemini Models\\tFive hour window\\t50%%\\t\\n"; exit 0
fi
echo "Authentication required. Please visit the URL to log in:" >&2
echo "  https://accounts.google.com/o/oauth2/auth?x=1" >&2
exit 1
`, { mode: 0o755 });
  const cfg = { providers: { agy: { label: "Antigravity Pro", cli: { bin: fake }, quota: { provider: "antigravity", pools: ["gemini"] } } } };
  const job = { id: "job-jitter", provider: "agy", cwd: path.join(dir, "wt"), task: "x", role: "read", write: false, startedAt: new Date().toISOString(), _jobsDir: path.join(dir, "jobs") };
  const res = await executeJob(job, {
    cfg,
    bin: process.execPath,
    args: ["-e", "process.stderr.write('Authentication required. Please visit the URL to log in:\\n  https://accounts.google.com/o/oauth2/auth?x'); process.exit(1)"],
    stateDir: dir,
    jobsDir: path.join(dir, "jobs"),
    agyDir: path.join(dir, "conv"),
    checkIntervalMs: 50,
  });
  assert.notEqual(res.status, "done");
  assert.equal(res.loginJitter, true);
  assert.equal(res.loginRequired, undefined);
  assert.deepEqual([...q.loginRequiredProviders(dir)], []);
});

// 真失效：派单报登录 URL，复核也查不到额度 → 记失效
test("agy 报登录 URL 且复核也失败：记为登录失效", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-real-"));
  const { executeJob } = await import("./relay.mjs");
  const q = await import("./quota.mjs");
  fs.mkdirSync(path.join(dir, "jobs"), { recursive: true });
  fs.mkdirSync(path.join(dir, "wt"), { recursive: true });
  const fake = path.join(dir, "agy");
  fs.writeFileSync(fake, `#!/bin/sh
echo "Authentication required. Please visit the URL to log in:" >&2
exit 1
`, { mode: 0o755 });
  const cfg = { providers: { agy: { label: "Antigravity Pro", cli: { bin: fake }, quota: { provider: "antigravity", pools: ["gemini"] } } } };
  const job = { id: "job-real", provider: "agy", cwd: path.join(dir, "wt"), task: "x", role: "read", write: false, startedAt: new Date().toISOString(), _jobsDir: path.join(dir, "jobs") };
  const res = await executeJob(job, {
    cfg,
    bin: process.execPath,
    args: ["-e", "process.stderr.write('Authentication required. Please visit the URL to log in:\\n  https://accounts.google.com/o/oauth2/auth?x'); process.exit(1)"],
    stateDir: dir,
    jobsDir: path.join(dir, "jobs"),
    agyDir: path.join(dir, "conv"),
    checkIntervalMs: 50,
  });
  assert.equal(res.loginRequired, true);
  assert.deepEqual([...q.loginRequiredProviders(dir)], ["antigravity"]);
});

// 缓存里已有失效标记时派单前复核：是抖动就清标记、放行
test("缓存标记失效但复核通过：清除标记并放行，5 分钟内不重复复核", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-recheck-"));
  const q = await import("./quota.mjs");
  const fake = path.join(dir, "agy");
  const log = path.join(dir, "calls.log");
  fs.writeFileSync(fake, `#!/bin/sh\necho x >> "${log}"\nprintf "Gemini Models\\tFive hour window\\t50%%\\t\\n"\n`, { mode: 0o755 });
  q.markAgyLoginRequired(dir, "Authentication required. Please visit the URL to log in:\n  https://accounts.google.com/o/oauth2/auth?x");
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean).length : 0);
  const t0 = Date.now();
  assert.equal(q.recheckAgyLogin(dir, fake, t0, dir), false);
  assert.equal(calls(), 1);
  assert.deepEqual([...q.loginRequiredProviders(dir)], []);
  // 清掉标记后再调用：不再是失效状态，不跑 agy
  assert.equal(q.recheckAgyLogin(dir, fake, t0 + 1000, dir), false);
  assert.equal(calls(), 1);
  // 复核确认失效后，5 分钟内的再次派单直接按仍失效处理，不再跑 agy
  const fakeFail = path.join(dir, "agy-fail");
  fs.writeFileSync(fakeFail, `#!/bin/sh\necho "Authentication required" >&2\nexit 1\n`, { mode: 0o755 });
  q.markAgyLoginRequired(dir, "Authentication required");
  assert.equal(q.recheckAgyLogin(dir, fakeFail, t0 + 60_000, dir), true);
  assert.equal(q.loginRequiredProviders(dir).size, 1);
  // 5 分钟后才会再复核一次，这次 agy 恢复了 → 清标记
  assert.equal(q.recheckAgyLogin(dir, fake, t0 + 6 * 60_000, dir), false);
  assert.equal(q.loginRequiredProviders(dir).size, 0);
});

// 复核也失败：标记保留，继续拦截
test("缓存标记失效且复核失败：保留标记继续拦截", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-recheck-fail-"));
  const q = await import("./quota.mjs");
  const fake = path.join(dir, "agy");
  fs.writeFileSync(fake, `#!/bin/sh\necho "Authentication required" >&2\nexit 1\n`, { mode: 0o755 });
  q.markAgyLoginRequired(dir, "Authentication required");
  assert.equal(q.recheckAgyLogin(dir, fake, Date.now(), dir), true);
  assert.deepEqual([...q.loginRequiredProviders(dir)], ["antigravity"]);
});
