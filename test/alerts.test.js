import { describe, it, expect, beforeAll, afterEach } from "vitest";
import { env, SELF, fetchMock } from "cloudflare:test";
import { Hono } from "hono";
import alertMigration from "../migrations/2026-12-01-valuation-alerts.sql?raw";
import { registerAlerts } from "../src/alerts.js";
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

    // Unsaved Feishu webhook test
    let receivedBody = null;
    fetchMock.get("https://open.feishu.cn").intercept({ path: "/open-apis/bot/v2/hook/t1", method: "POST" }).reply((opts) => {
      receivedBody = JSON.parse(opts.body);
      return { statusCode: 200, data: JSON.stringify({ ok: true }) };
    });
    const ok = await call(cookie, "/api/my/alerts/test", "POST", {
      webhookUrl: "https://open.feishu.cn/open-apis/bot/v2/hook/t1",
      lang: "zh",
    });
    expect(ok.status).toBe(200);
    expect((await ok.json()).ok).toBe(true);
    expect(receivedBody.msg_type).toBe("text");
    expect(receivedBody.content.text).toContain("测试提醒");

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
});
