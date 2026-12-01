import { describe, it, expect, beforeAll, afterEach } from "vitest";
import { env, SELF, fetchMock } from "cloudflare:test";
import { Hono } from "hono";
import alertMigration from "../migrations/2026-12-01-valuation-alerts.sql?raw";
import { registerAlerts, deliverWebhook } from "../src/alerts.js";
import worker from "../src/index.js";

async function applySql(sqlText) {
  for (const stmt of sqlText.replace(/--[^\n]*/g, "").split(";").filter((s) => s.trim())) {
    await env.DB.prepare(stmt).run();
  }
}

beforeAll(async () => {
  const ddl = [
    `CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL UNIQUE, pass_hash TEXT NOT NULL, pass_salt TEXT NOT NULL, board_slug TEXT NOT NULL UNIQUE, board_name TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS items (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, ticker TEXT NOT NULL, name TEXT NOT NULL DEFAULT '', symbol TEXT NOT NULL, fair_low REAL NOT NULL, fair_high REAL NOT NULL, mos REAL NOT NULL, ext REAL NOT NULL, sort_order INTEGER NOT NULL DEFAULT 0, valuations TEXT NOT NULL DEFAULT '[]', selected_valuation_id TEXT, updated_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS settings (user_id INTEGER NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (user_id, key))`,
    `CREATE TABLE IF NOT EXISTS activation_codes (code TEXT PRIMARY KEY, used_by INTEGER, created_at TEXT NOT NULL, used_at TEXT)`,
  ];
  for (const q of ddl) await env.DB.prepare(q).run();
  await applySql(alertMigration);
  fetchMock.activate();
  fetchMock.disableNetConnect();
});

afterEach(() => {
  fetchMock.assertNoPendingInterceptors();
});

const J = { "content-type": "application/json" };

async function registerUser(username) {
  const own = await SELF.fetch("https://x/api/owner/login", { method: "POST", headers: J, body: JSON.stringify({ password: "test-pass" }) });
  const ock = own.headers.get("set-cookie");
  const code = (await (await SELF.fetch("https://x/api/owner/codes", { method: "POST", headers: { ...J, cookie: ock }, body: JSON.stringify({ count: 1 }) })).json()).created[0];
  const r = await SELF.fetch("https://x/api/register", { method: "POST", headers: J, body: JSON.stringify({ username, password: "secret1", code }) });
  const cookie = r.headers.get("set-cookie");
  const row = await env.DB.prepare("SELECT id FROM users WHERE username=?").bind(username).first();
  return { cookie, uid: row.id };
}

const call = (cookie, path, method = "GET", body) =>
  SELF.fetch("https://x" + path, { method, headers: { ...J, cookie }, body: body !== undefined ? JSON.stringify(body) : undefined });

function mockTencentQuote(symbol, price) {
  const fields = new Array(40).fill("");
  fields[1] = symbol;
  fields[3] = String(price);
  fields[4] = String(price);
  const body = `v_${symbol}="${fields.join("~")}";`;
  fetchMock.get("https://qt.gtimg.cn").intercept({ path: `/q=${symbol}` }).reply(200, body);
}

describe("valuation alerts migration & auth guard", () => {
  it("applies the alert migration idempotently", async () => {
    await expect(applySql(alertMigration)).resolves.toBeUndefined();
  });

  it("blocks unauthenticated requests to /api/my/alerts*", async () => {
    expect((await SELF.fetch("https://x/api/my/alerts")).status).toBe(401);
    expect((await SELF.fetch("https://x/api/my/alerts", { method: "PUT", headers: J, body: "{}" })).status).toBe(401);
    expect((await SELF.fetch("https://x/api/my/alerts/test", { method: "POST", headers: J, body: "{}" })).status).toBe(401);
    expect((await SELF.fetch("https://x/api/my/alerts/check", { method: "POST", headers: J, body: "{}" })).status).toBe(401);
  });
});

describe("alert config CRUD, encryption at rest & isolation", () => {
  it("encrypts webhook URLs with per-user AAD, never returns plaintext, and isolates users", async () => {
    const a = await registerUser("al_alice");
    const b = await registerUser("al_bob");

    // Default config
    const def = await (await call(a.cookie, "/api/my/alerts")).json();
    expect(def.config).toMatchObject({ enabled: false, zones: ["deep", "xover"], cooldownHours: 24, webhookConfigured: false, webhookHint: "" });
    expect(def.states).toEqual([]);

    // Rejects enabling without webhook and rejects SSRF URLs
    expect((await call(a.cookie, "/api/my/alerts", "PUT", { enabled: true })).status).toBe(400);
    expect((await call(a.cookie, "/api/my/alerts", "PUT", { enabled: true, webhookUrl: "http://hooks.slack.com/x" })).status).toBe(400);
    expect((await call(a.cookie, "/api/my/alerts", "PUT", { enabled: true, webhookUrl: "https://127.0.0.1/hook" })).status).toBe(400);

    // Save valid encrypted webhook
    const secretUrl = "https://hooks.slack.com/services/T111/B222/super-secret-token";
    const put = await call(a.cookie, "/api/my/alerts", "PUT", {
      enabled: true,
      zones: ["deep", "under", "xover"],
      cooldownHours: 12,
      lang: "en",
      webhookUrl: secretUrl,
    });
    expect(put.status).toBe(200);
    const putJson = await put.json();
    expect(putJson.config).toMatchObject({
      enabled: true,
      zones: ["deep", "under", "xover"],
      cooldownHours: 12,
      lang: "en",
      webhookConfigured: true,
      webhookHint: "https://hooks.slack.com/…",
    });
    expect(JSON.stringify(putJson)).not.toContain("super-secret-token");

    // Verify D1 row has no plaintext URL or token
    const rawRow = await env.DB.prepare("SELECT * FROM alert_configs WHERE user_id=?").bind(a.uid).first();
    expect(rawRow.webhook_enc).toBeTruthy();
    expect(JSON.stringify(rawRow)).not.toContain("super-secret-token");
    expect(rawRow.webhook_hint).toBe("https://hooks.slack.com/…");

    // Per-user isolation: Bob still sees empty defaults
    const bobCfg = await (await call(b.cookie, "/api/my/alerts")).json();
    expect(bobCfg.config.webhookConfigured).toBe(false);

    // Swapping ciphertext from Alice to Bob fails closed (503) due to per-user AAD context!
    await env.DB.prepare(
      "INSERT INTO alert_configs (user_id, enabled, zones_json, cooldown_hours, webhook_enc, webhook_hint, lang, updated_at) VALUES (?, 1, '[\"deep\"]', 24, ?, 'https://hooks.slack.com/…', 'en', '2026-12-01T00:00:00Z')"
    ).bind(b.uid, rawRow.webhook_enc).run();
    const swappedTest = await call(b.cookie, "/api/my/alerts/test", "POST", {});
    expect(swappedTest.status).toBe(503);
    expect((await swappedTest.json()).error).toBe("webhook_unreadable");

    // Updating cooldown keeps existing webhook intact
    const keep = await (await call(a.cookie, "/api/my/alerts", "PUT", { cooldownHours: 48 })).json();
    expect(keep.config).toMatchObject({ enabled: true, cooldownHours: 48, webhookConfigured: true });

    // Clearing webhook removes ciphertext and disables alerts
    const cleared = await (await call(a.cookie, "/api/my/alerts", "PUT", { clearWebhook: true })).json();
    expect(cleared.config).toMatchObject({ enabled: false, webhookConfigured: false, webhookHint: "" });
    const afterClear = await env.DB.prepare("SELECT webhook_enc FROM alert_configs WHERE user_id=?").bind(a.uid).first();
    expect(afterClear.webhook_enc).toBeNull();
  });

  it("fails closed with 503 when CREDENTIALS_KEY is missing", async () => {
    const app = new Hono();
    app.use("/api/my/*", async (c, next) => { c.set("uid", 999); await next(); });
    registerAlerts(app, { getQuotes: async () => ({ quotes: {} }) });

    const req = new Request("https://x/api/my/alerts", {
      method: "PUT",
      headers: J,
      body: JSON.stringify({ enabled: true, webhookUrl: "https://hooks.slack.com/services/a/b/c" }),
    });
    const res = await app.fetch(req, { ...env, CREDENTIALS_KEY: "" });
    expect(res.status).toBe(503);
    expect((await res.json()).error).toBe("alert_storage_unavailable");
  });
});

describe("webhook test & manual check delivery + deduplication", () => {
  it("delivers test webhooks, blocks redirects, and reports upstream errors cleanly", async () => {
    const { cookie } = await registerUser("al_tester");
    expect((await call(cookie, "/api/my/alerts/test", "POST", {})).status).toBe(400);

    // Unsaved Feishu webhook test (requires code === 0 / StatusCode === 0 on HTTP 200)
    let receivedBody = null;
    fetchMock.get("https://open.feishu.cn").intercept({ path: "/open-apis/bot/v2/hook/t1", method: "POST" }).reply((opts) => {
      receivedBody = JSON.parse(opts.body);
      return { statusCode: 200, data: JSON.stringify({ code: 0, msg: "success" }) };
    });
    const ok = await call(cookie, "/api/my/alerts/test", "POST", {
      webhookUrl: "https://open.feishu.cn/open-apis/bot/v2/hook/t1",
      lang: "zh",
    });
    expect(ok.status).toBe(200);
    expect((await ok.json()).ok).toBe(true);
    expect(receivedBody.msg_type).toBe("text");
    expect(receivedBody.content.text).toContain("测试提醒");

    // Feishu / DingTalk / WeCom HTTP 200 with non-zero business error code must fail as webhook_provider_rejected
    fetchMock.get("https://open.feishu.cn").intercept({ path: "/open-apis/bot/v2/hook/bad", method: "POST" }).reply(200, JSON.stringify({ code: 19024, msg: "Key Words Not Found" }));
    const feishuBad = await call(cookie, "/api/my/alerts/test", "POST", { webhookUrl: "https://open.feishu.cn/open-apis/bot/v2/hook/bad" });
    expect(feishuBad.status).toBe(502);
    const feishuBadJson = await feishuBad.json();
    expect(feishuBadJson.error).toBe("webhook_provider_rejected");
    expect(JSON.stringify(feishuBadJson)).not.toContain("Key Words");

    fetchMock.get("https://oapi.dingtalk.com").intercept({ path: "/robot/send?access_token=bad", method: "POST" }).reply(200, JSON.stringify({ errcode: 310000, errmsg: "keywords not in content" }));
    const dingBad = await call(cookie, "/api/my/alerts/test", "POST", { webhookUrl: "https://oapi.dingtalk.com/robot/send?access_token=bad" });
    expect(dingBad.status).toBe(502);
    expect((await dingBad.json()).error).toBe("webhook_provider_rejected");

    fetchMock.get("https://qyapi.weixin.qq.com").intercept({ path: "/cgi-bin/webhook/send?key=bad", method: "POST" }).reply(200, JSON.stringify({ errcode: 93000, errmsg: "invalid webhook url" }));
    const wecomBad = await call(cookie, "/api/my/alerts/test", "POST", { webhookUrl: "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=bad" });
    expect(wecomBad.status).toBe(502);
    expect((await wecomBad.json()).error).toBe("webhook_provider_rejected");

    // Non-string webhookUrl and self-origin host are rejected with 400
    const nonStr = await call(cookie, "/api/my/alerts/test", "POST", { webhookUrl: { url: "https://hooks.slack.com/x" } });
    expect(nonStr.status).toBe(400);
    expect((await nonStr.json()).error).toBe("invalid_webhook_url");

    const selfLoop = await SELF.fetch("https://app.valueport.io/api/my/alerts/test", {
      method: "POST",
      headers: { ...J, cookie },
      body: JSON.stringify({ webhookUrl: "https://app.valueport.io/api/my/alerts/check" }),
    });
    expect(selfLoop.status).toBe(400);
    expect((await selfLoop.json()).error).toBe("invalid_webhook_url");

    // 302 redirect is blocked (SSRF defense)
    fetchMock.get("https://hooks.example.org").intercept({ path: "/redir", method: "POST" }).reply(302, "", {
      headers: { location: "https://169.254.169.254/" },
    });
    const redir = await call(cookie, "/api/my/alerts/test", "POST", { webhookUrl: "https://hooks.example.org/redir" });
    expect(redir.status).toBe(502);
    expect((await redir.json()).error).toBe("webhook_redirect_blocked");

    // 500 error from webhook
    fetchMock.get("https://hooks.example.org").intercept({ path: "/fail", method: "POST" }).reply(500, "internal stack trace");
    const fail = await call(cookie, "/api/my/alerts/test", "POST", { webhookUrl: "https://hooks.example.org/fail" });
    expect(fail.status).toBe(502);
    const failJson = await fail.json();
    expect(failJson.error).toBe("webhook_http_500");
    expect(JSON.stringify(failJson)).not.toContain("stack trace");
  });

  it("evaluates dryRun, sends alerts once, suppresses repeats in cooldown, triggers on zone change, retries after failure, and cleans up on item delete", async () => {
    const { cookie, uid } = await registerUser("al_checker");
    const addRes = await call(cookie, "/api/my/items", "POST", {
      ticker: "AAPL", name: "Apple", symbol: "usAAPL", fairLow: 200, fairHigh: 250, mos: 20, ext: 20,
    });
    const itemId = (await addRes.json()).id;
    // anchors: t1 = 160, t2 = 200, t3 = 250, t4 = 300

    await call(cookie, "/api/my/alerts", "PUT", {
      enabled: true,
      zones: ["deep", "under", "xover"],
      cooldownHours: 24,
      lang: "en",
      webhookUrl: "https://alerts.example.org/hook",
    });

    // 1. dryRun does not send webhook or write states
    mockTencentQuote("usAAPL", 180); // "under"
    const dry = await (await call(cookie, "/api/my/alerts/check", "POST", { dryRun: true })).json();
    expect(dry).toMatchObject({ ok: true, dryRun: true, delivered: false, evaluated: 1 });
    expect(dry.triggered).toHaveLength(1);
    expect(dry.triggered[0].zone).toBe("under");
    expect((await env.DB.prepare("SELECT * FROM alert_item_states WHERE user_id=?").bind(uid).all()).results).toHaveLength(0);

    // 2. Failed delivery does not mark last_alert_at, records last_error
    mockTencentQuote("usAAPL", 180);
    fetchMock.get("https://alerts.example.org").intercept({ path: "/hook", method: "POST" }).reply(503, "busy");
    const failCheck = await call(cookie, "/api/my/alerts/check", "POST", {});
    expect(failCheck.status).toBe(502);
    const afterFail = await (await call(cookie, "/api/my/alerts")).json();
    expect(afterFail.config.lastError).toBe("webhook_http_503");
    expect(afterFail.states[0].lastAlertAt).toBeNull();

    // 3. Retry succeeds -> delivers webhook, clears last_error, records last_alert_zone = "under"
    let payload1 = null;
    mockTencentQuote("usAAPL", 180);
    fetchMock.get("https://alerts.example.org").intercept({ path: "/hook", method: "POST" }).reply((opts) => {
      payload1 = JSON.parse(opts.body);
      return { statusCode: 200, data: "ok" };
    });
    const okCheck = await (await call(cookie, "/api/my/alerts/check", "POST", {})).json();
    expect(okCheck).toMatchObject({ ok: true, delivered: true, evaluated: 1 });
    expect(payload1.event).toBe("valuation_zone_alert");
    expect(payload1.items[0]).toMatchObject({ symbol: "usAAPL", zone: "under", price: 180 });

    // 4. Repeat check in same zone ("under") -> suppressed by cooldown (no webhook call!)
    mockTencentQuote("usAAPL", 175);
    const repeatCheck = await (await call(cookie, "/api/my/alerts/check", "POST", {})).json();
    expect(repeatCheck).toMatchObject({ ok: true, delivered: false });
    expect(repeatCheck.triggered).toHaveLength(0);
    expect(repeatCheck.suppressed).toHaveLength(1);

    // 5. Price drops further into "deep" -> different target zone triggers immediately!
    let payload2 = null;
    mockTencentQuote("usAAPL", 150);
    fetchMock.get("https://alerts.example.org").intercept({ path: "/hook", method: "POST" }).reply((opts) => {
      payload2 = JSON.parse(opts.body);
      return { statusCode: 200, data: "ok" };
    });
    const deepCheck = await (await call(cookie, "/api/my/alerts/check", "POST", {})).json();
    expect(deepCheck).toMatchObject({ ok: true, delivered: true });
    expect(deepCheck.triggered[0]).toMatchObject({ zone: "deep", prevZone: "under", reason: "zone_changed" });
    expect(payload2.items[0].zone).toBe("deep");

    // 6. Deleting item cleans up alert_item_states
    const del = await call(cookie, `/api/my/items/${itemId}`, "DELETE");
    expect(del.status).toBe(200);
    const remStates = await env.DB.prepare("SELECT * FROM alert_item_states WHERE user_id=? AND item_id=?").bind(uid, itemId).all();
    expect(remStates.results).toHaveLength(0);
  });
});

describe("scheduled runner", () => {
  it("batches quotes across enabled users, skips disabled users, and isolates per-user failures", async () => {
    const uOk = await registerUser("al_sched_ok");
    const uFail = await registerUser("al_sched_fail");
    const uOff = await registerUser("al_sched_off");

    for (const u of [uOk, uFail, uOff]) {
      await call(u.cookie, "/api/my/items", "POST", {
        ticker: "MSFT", name: "Microsoft", symbol: "usMSFT", fairLow: 400, fairHigh: 500, mos: 25, ext: 25,
      });
    }
    // MSFT t1 = 300 (deep < 300)
    await call(uOk.cookie, "/api/my/alerts", "PUT", { enabled: true, zones: ["deep"], webhookUrl: "https://sched.example.org/ok" });
    await call(uFail.cookie, "/api/my/alerts", "PUT", { enabled: true, zones: ["deep"], webhookUrl: "https://sched.example.org/fail" });
    await call(uOff.cookie, "/api/my/alerts", "PUT", { enabled: false, zones: ["deep"], webhookUrl: "https://sched.example.org/off" });

    let quoteBatches = 0;
    const deliveredUrls = [];
    const app = new Hono();
    const { runScheduled } = registerAlerts(app, {
      getQuotes: async (_env, syms) => {
        quoteBatches++;
        const quotes = {};
        for (const s of syms) quotes[s] = 280; // deep zone for MSFT
        return { quotes };
      },
      fetchImpl: async (url) => {
        deliveredUrls.push(url);
        if (url.endsWith("/fail")) return new Response("down", { status: 500 });
        return new Response("ok", { status: 200 });
      },
    });

    const stats = await runScheduled(env, { nowMs: Date.UTC(2026, 11, 1, 12, 0, 0) });
    expect(quoteBatches).toBe(1);
    expect(deliveredUrls).toContain("https://sched.example.org/ok");
    expect(deliveredUrls).toContain("https://sched.example.org/fail");
    expect(deliveredUrls).not.toContain("https://sched.example.org/off");
    expect(stats.sentUsers).toBeGreaterThanOrEqual(1);
    expect(stats.failedUsers).toBeGreaterThanOrEqual(1);

    // Running again 1 hour later does not re-send to uOk (cooldown), but retries uFail!
    deliveredUrls.length = 0;
    await runScheduled(env, { nowMs: Date.UTC(2026, 11, 1, 13, 0, 0) });
    expect(deliveredUrls).not.toContain("https://sched.example.org/ok");
    expect(deliveredUrls).toContain("https://sched.example.org/fail");
  });

  it("gracefully skips when alert_configs table does not exist yet", async () => {
    const app = new Hono();
    const { runScheduled } = registerAlerts(app, { getQuotes: async () => ({ quotes: {} }) });
    const fakeEnv = {
      DB: {
        prepare: () => ({
          all: async () => { throw new Error("D1_ERROR: no such table: alert_configs"); },
        }),
      },
    };
    const stats = await runScheduled(fakeEnv);
    expect(stats).toEqual({ checkedUsers: 0, sentUsers: 0, failedUsers: 0, triggeredItems: 0, skipped: true });
  });

  it("handles hourly cron trigger via worker.scheduled without invoking daily portfolio sync", async () => {
    await env.DB.prepare("UPDATE alert_configs SET enabled=0").run();
    const promises = [];
    worker.scheduled({ cron: "0 * * * *" }, env, { waitUntil: (p) => promises.push(p) });
    expect(promises).toHaveLength(1);
    await expect(Promise.all(promises)).resolves.toBeDefined();
  });

  it("isolates daily 30 22 * * * cron so portfolio.runDaily failure does not reject alerts", async () => {
    // broker_accounts table is intentionally absent in this test suite, so portfolio.runDaily throws,
    // yet worker.scheduled must settle cleanly and still run valuation alerts.
    await env.DB.prepare("UPDATE alert_configs SET enabled=0").run();
    const promises = [];
    worker.scheduled({ cron: "30 22 * * *" }, env, { waitUntil: (p) => promises.push(p) });
    expect(promises).toHaveLength(1);
    const settled = await promises[0];
    expect(Array.isArray(settled)).toBe(true);
    expect(settled.every((r) => r.status === "fulfilled")).toBe(true);
  });
});

describe("hardening, rate limits, pre-migration fallback, and edge cases", () => {
  it("treats Feishu/DingTalk/WeCom HTTP 200 business error during check as failure and does NOT advance cooldown", async () => {
    const { cookie, uid } = await registerUser("al_provider_err");
    await call(cookie, "/api/my/items", "POST", {
      ticker: "AAPL", name: "Apple", symbol: "usAAPL", fairLow: 200, fairHigh: 250, mos: 20, ext: 20,
    });
    await call(cookie, "/api/my/alerts", "PUT", {
      enabled: true, zones: ["deep"], cooldownHours: 24, webhookUrl: "https://oapi.dingtalk.com/robot/send?access_token=abc",
    });

    mockTencentQuote("usAAPL", 150);
    fetchMock.get("https://oapi.dingtalk.com").intercept({ path: "/robot/send?access_token=abc", method: "POST" })
      .reply(200, JSON.stringify({ errcode: 310000, errmsg: "bad keyword" }));
    const res = await call(cookie, "/api/my/alerts/check", "POST", {});
    expect(res.status).toBe(502);
    expect((await res.json()).error).toBe("webhook_provider_rejected");

    const st = await env.DB.prepare("SELECT last_alert_at, last_alert_zone FROM alert_item_states WHERE user_id=?").bind(uid).first();
    expect(st.last_alert_at).toBeNull();
    expect(st.last_alert_zone).toBeNull();
  });

  it("enforces per-user rate limits (429) on /api/my/alerts/test and /api/my/alerts/check and rejects self-origin PUT", async () => {
    const { cookie, uid } = await registerUser("al_ratelimit");

    // Self-origin hostname rejected on PUT
    const selfPut = await SELF.fetch("https://board.valueport.io/api/my/alerts", {
      method: "PUT",
      headers: { ...J, cookie },
      body: JSON.stringify({ enabled: true, webhookUrl: "https://board.valueport.io/api/my/alerts/test" }),
    });
    expect(selfPut.status).toBe(400);
    expect((await selfPut.json()).error).toBe("invalid_webhook_url");

    const app = new Hono();
    app.use("/api/my/*", async (c, next) => { c.set("uid", uid); await next(); });
    registerAlerts(app, {
      getQuotes: async () => ({ quotes: {} }),
      fetchImpl: async () => new Response("ok", { status: 200 }),
      testDailyLimit: 2,
      checkDailyLimit: 2,
    });

    // Test endpoint hits 429 on 3rd call
    for (let i = 0; i < 2; i++) {
      const r = await app.fetch(new Request("https://x/api/my/alerts/test", {
        method: "POST", headers: J, body: JSON.stringify({ webhookUrl: "https://hooks.slack.com/services/a/b/c" }),
      }), env);
      expect(r.status).toBe(200);
    }
    const test429 = await app.fetch(new Request("https://x/api/my/alerts/test", {
      method: "POST", headers: J, body: JSON.stringify({ webhookUrl: "https://hooks.slack.com/services/a/b/c" }),
    }), env);
    expect(test429.status).toBe(429);
    expect((await test429.json()).error).toBe("rate_limit");

    // Check endpoint hits 429 on 3rd call
    for (let i = 0; i < 2; i++) {
      const r = await app.fetch(new Request("https://x/api/my/alerts/check", {
        method: "POST", headers: J, body: "{}",
      }), env);
      expect(r.status).toBe(200);
    }
    const check429 = await app.fetch(new Request("https://x/api/my/alerts/check", {
      method: "POST", headers: J, body: "{}",
    }), env);
    expect(check429.status).toBe(429);
    expect((await check429.json()).error).toBe("rate_limit");
  });

  it("degrades gracefully on missing tables (200 empty on GET, 503 on PUT/test/check)", async () => {
    const app = new Hono();
    app.use("/api/my/*", async (c, next) => { c.set("uid", 42); await next(); });
    registerAlerts(app, { getQuotes: async () => ({ quotes: {} }) });

    const missingDbEnv = {
      ...env,
      DB: {
        prepare: () => ({
          bind: () => ({
            first: async () => { throw new Error("D1_ERROR: no such table: alert_configs"); },
            all: async () => { throw new Error("D1_ERROR: no such table: alert_configs"); },
            run: async () => { throw new Error("D1_ERROR: no such table: alert_configs"); },
          }),
        }),
      },
    };

    const g = await app.fetch(new Request("https://x/api/my/alerts"), missingDbEnv);
    expect(g.status).toBe(200);
    expect(await g.json()).toMatchObject({ migrationPending: true, states: [], config: { enabled: false, webhookConfigured: false } });

    const p = await app.fetch(new Request("https://x/api/my/alerts", {
      method: "PUT", headers: J, body: JSON.stringify({ enabled: false }),
    }), missingDbEnv);
    expect(p.status).toBe(503);
    expect((await p.json()).error).toBe("alert_storage_unavailable");

    const t = await app.fetch(new Request("https://x/api/my/alerts/test", {
      method: "POST", headers: J, body: JSON.stringify({ webhookUrl: "https://hooks.slack.com/services/a/b/c" }),
    }), missingDbEnv);
    expect(t.status).toBe(503);
    expect((await t.json()).error).toBe("alert_storage_unavailable");

    const chk = await app.fetch(new Request("https://x/api/my/alerts/check", {
      method: "POST", headers: J, body: "{}",
    }), missingDbEnv);
    expect(chk.status).toBe(503);
    expect((await chk.json()).error).toBe("alert_storage_unavailable");
  });

  it("survives partial chunk failure in fetchQuotesChunked (>50 symbols)", async () => {
    const { cookie, uid } = await registerUser("al_chunks");
    // Insert 55 valued items so fetchQuotesChunked splits into 2 chunks (50 + 5)
    const now = new Date().toISOString();
    const stmts = Array.from({ length: 55 }, (_, i) =>
      env.DB.prepare(
        "INSERT INTO items (user_id,ticker,name,symbol,fair_low,fair_high,mos,ext,sort_order,valuations,updated_at) VALUES (?,?,?,?,200,250,20,20,?,'[]',?)"
      ).bind(uid, `T${i}`, `Stock ${i}`, `usT${i}`, i, now)
    );
    await env.DB.batch(stmts);
    await call(cookie, "/api/my/alerts", "PUT", {
      enabled: true, zones: ["deep"], webhookUrl: "https://chunks.example.org/hook",
    });

    let chunkCalls = 0;
    let deliveredPayload = null;
    const app = new Hono();
    app.use("/api/my/*", async (c, next) => { c.set("uid", uid); await next(); });
    registerAlerts(app, {
      getQuotes: async (_env, syms) => {
        chunkCalls++;
        if (chunkCalls === 1) throw new Error("chunk 1 upstream 502");
        const quotes = {};
        for (const s of syms) quotes[s] = 150; // deep zone for chunk 2 items
        return { quotes };
      },
      fetchImpl: async (_url, opts) => {
        deliveredPayload = JSON.parse(opts.body);
        return new Response("ok", { status: 200 });
      },
    });

    const res = await app.fetch(new Request("https://x/api/my/alerts/check", { method: "POST", headers: J, body: "{}" }), env);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(chunkCalls).toBe(2);
    expect(json.delivered).toBe(true);
    expect(json.evaluated).toBe(5);
    expect(deliveredPayload.count).toBe(5);
  });

  it("preserves existing last_error and returns quotes_unavailable when quotes are empty", async () => {
    const { cookie, uid } = await registerUser("al_empty_quotes");
    await call(cookie, "/api/my/items", "POST", {
      ticker: "AAPL", name: "Apple", symbol: "usAAPL", fairLow: 200, fairHigh: 250, mos: 20, ext: 20,
    });
    await call(cookie, "/api/my/alerts", "PUT", {
      enabled: true, zones: ["deep"], webhookUrl: "https://empty.example.org/hook",
    });
    await env.DB.prepare("UPDATE alert_configs SET last_error='webhook_http_503' WHERE user_id=?").bind(uid).run();

    const app = new Hono();
    app.use("/api/my/*", async (c, next) => { c.set("uid", uid); await next(); });
    registerAlerts(app, { getQuotes: async () => ({ quotes: {} }) });

    const res = await app.fetch(new Request("https://x/api/my/alerts/check", { method: "POST", headers: J, body: "{}" }), env);
    expect(res.status).toBe(502);
    const json = await res.json();
    expect(json).toMatchObject({ ok: false, error: "quotes_unavailable", quotesUnavailable: true, evaluated: 0 });

    const row = await env.DB.prepare("SELECT last_error, last_check_at FROM alert_configs WHERE user_id=?").bind(uid).first();
    expect(row.last_error).toBe("webhook_http_503");
    expect(row.last_check_at).toBeNull();
  });

  it("guards /api/my/alerts/check when enabled=0 unless force=true is passed", async () => {
    const { cookie, uid } = await registerUser("al_disabled_guard");
    await call(cookie, "/api/my/items", "POST", {
      ticker: "AAPL", name: "Apple", symbol: "usAAPL", fairLow: 200, fairHigh: 250, mos: 20, ext: 20,
    });
    await call(cookie, "/api/my/alerts", "PUT", {
      enabled: false, zones: ["deep"], webhookUrl: "https://disabled.example.org/hook",
    });

    let deliveries = 0;
    const app = new Hono();
    app.use("/api/my/*", async (c, next) => { c.set("uid", uid); await next(); });
    registerAlerts(app, {
      getQuotes: async () => ({ quotes: { usAAPL: 150 } }),
      fetchImpl: async () => { deliveries++; return new Response("ok", { status: 200 }); },
    });

    const skipped = await (await app.fetch(new Request("https://x/api/my/alerts/check", {
      method: "POST", headers: J, body: "{}",
    }), env)).json();
    expect(skipped).toMatchObject({ ok: true, delivered: false, reason: "alerts_disabled" });
    expect(deliveries).toBe(0);

    const forced = await (await app.fetch(new Request("https://x/api/my/alerts/check", {
      method: "POST", headers: J, body: JSON.stringify({ force: true }),
    }), env)).json();
    expect(forced).toMatchObject({ ok: true, delivered: true });
    expect(deliveries).toBe(1);
  });

  it("cleans up alert_item_states when PUT /api/my/items/:id changes symbol", async () => {
    const { cookie, uid } = await registerUser("al_sym_change");
    const { id: itemId } = await (await call(cookie, "/api/my/items", "POST", {
      ticker: "AAPL", name: "Apple", symbol: "usAAPL", fairLow: 200, fairHigh: 250, mos: 20, ext: 20,
    })).json();
    await env.DB.prepare(
      "INSERT INTO alert_item_states (user_id, item_id, symbol, last_zone, last_price, last_alert_zone, last_alert_at, updated_at) VALUES (?,?,?,'deep',150,'deep','2026-12-01T10:00:00Z','2026-12-01T10:00:00Z')"
    ).bind(uid, itemId, "usAAPL").run();

    // Updating fair range with same symbol keeps state
    await call(cookie, `/api/my/items/${itemId}`, "PUT", {
      ticker: "AAPL", name: "Apple", symbol: "usAAPL", fairLow: 210, fairHigh: 260, mos: 20, ext: 20,
    });
    expect(await env.DB.prepare("SELECT symbol FROM alert_item_states WHERE user_id=? AND item_id=?").bind(uid, itemId).first()).toEqual({ symbol: "usAAPL" });

    // Replacing symbol cleans up stale alert state
    const upd = await call(cookie, `/api/my/items/${itemId}`, "PUT", {
      ticker: "MSFT", name: "Microsoft", symbol: "usMSFT", fairLow: 380, fairHigh: 450, mos: 20, ext: 20,
    });
    expect(upd.status).toBe(200);
    expect(await env.DB.prepare("SELECT * FROM alert_item_states WHERE user_id=? AND item_id=?").bind(uid, itemId).first()).toBeNull();
  });

  it("handles deliverWebhook network/timeout errors cleanly", async () => {
    const netErr = await deliverWebhook(
      "https://hooks.slack.com/services/T/B/X",
      { text: "hello" },
      async () => { throw new Error("ETIMEDOUT"); },
      { timeoutMs: 50 }
    );
    expect(netErr).toMatchObject({ ok: false, status: 0, error: "webhook_network_error" });
  });
});
