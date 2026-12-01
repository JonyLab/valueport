import { describe, it, expect, beforeAll, vi } from "vitest";
import { env, SELF } from "cloudflare:test";
import { Hono } from "hono";
import alertMigration from "../migrations/2026-12-01-valuation-alerts.sql?raw";
import fundMigration from "../migrations/2026-12-01-fundamental-tracking.sql?raw";
import { registerFundamentalTracking, upsertFundamentalState } from "../src/fundamental-tracking.js";
import { encryptJson } from "../src/crypto.js";

async function applySql(sqlText) {
  for (const stmt of sqlText.replace(/--[^\n]*/g, "").split(";").filter((s) => s.trim())) {
    await env.DB.prepare(stmt).run();
  }
}

const J = { "content-type": "application/json" };

beforeAll(async () => {
  const ddl = [
    `CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL UNIQUE, pass_hash TEXT NOT NULL, pass_salt TEXT NOT NULL, board_slug TEXT NOT NULL UNIQUE, board_name TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS items (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, ticker TEXT NOT NULL, name TEXT NOT NULL DEFAULT '', symbol TEXT NOT NULL, fair_low REAL NOT NULL, fair_high REAL NOT NULL, mos REAL NOT NULL, ext REAL NOT NULL, sort_order INTEGER NOT NULL DEFAULT 0, valuations TEXT NOT NULL DEFAULT '[]', selected_valuation_id TEXT, updated_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS settings (user_id INTEGER NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (user_id, key))`,
    `CREATE TABLE IF NOT EXISTS activation_codes (code TEXT PRIMARY KEY, used_by INTEGER, created_at TEXT NOT NULL, used_at TEXT)`,
  ];
  for (const q of ddl) await env.DB.prepare(q).run();
  await applySql(alertMigration);
  await applySql(fundMigration);
});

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

describe("fundamental tracking migration, auth guard & valuation revision history", () => {
  it("applies migration idempotently and rejects unauthenticated requests", async () => {
    await expect(applySql(fundMigration)).resolves.toBeUndefined();
    expect((await SELF.fetch("https://x/api/my/fundamentals/tracking")).status).toBe(401);
    expect((await SELF.fetch("https://x/api/my/fundamentals/tracking/check", { method: "POST", headers: J, body: "{}" })).status).toBe(401);
    expect((await SELF.fetch("https://x/api/my/fundamentals/tracking/1/ack", { method: "POST", headers: J, body: "{}" })).status).toBe(401);
  });

  it("persists and sanitizes valuations[].history on items and fundamentalAlerts toggle on /api/my/alerts", async () => {
    const { cookie } = await registerUser("fund_hist_user");
    const createRes = await call(cookie, "/api/my/items", "POST", {
      ticker: "AAPL",
      name: "Apple",
      symbol: "usAAPL",
      fairLow: 210,
      fairHigh: 250,
      mos: 30,
      ext: 40,
      selectedValuationId: "v1",
      valuations: [{
        id: "v1",
        method: "pe",
        inputs: { _mode: "eps", eps: 7.5, n: 5, growth: { c: 8, o: 12 }, targetPE: { c: 20, o: 24 } },
        low: 210,
        high: 250,
        updatedAt: "2026-12-01T10:00:00.000Z",
        history: [{
          at: "2026-12-01T10:00:00.000Z",
          low: 190,
          high: 230,
          nextLow: 210,
          nextHigh: 250,
          scenarioMode: "range",
          source: "calibration",
          reason: "10-K 2026-10-31 动态基本面校准",
          changes: [{ k: "eps", label: "每股收益", before: "6.8", after: "7.5", source: "SEC 10-K" }],
        }],
      }],
    });
    expect(createRes.status).toBe(201);

    const listRes = await call(cookie, "/api/my/items");
    const listJson = await listRes.json();
    expect(listJson.items[0].valuations[0].history).toHaveLength(1);
    expect(listJson.items[0].valuations[0].history[0]).toMatchObject({
      source: "calibration",
      low: 190,
      nextLow: 210,
    });

    // fundamentalAlerts toggle defaults to true and persists false/true via PUT /api/my/alerts
    const al0 = await (await call(cookie, "/api/my/alerts")).json();
    expect(al0.config.fundamentalAlerts).toBe(true);

    const putOff = await call(cookie, "/api/my/alerts", "PUT", {
      enabled: false,
      fundamentalAlerts: false,
      zones: ["deep", "xover"],
      cooldownHours: 24,
      lang: "zh",
    });
    expect(putOff.status).toBe(200);
    expect((await putOff.json()).config.fundamentalAlerts).toBe(false);
  });
});

describe("fundamental tracking routes, webhook dedup, daily cron & cleanup", () => {
  it("scans US (SEC) and HK (financials + attributed news), deduplicates webhook pushes, supports ack & daily cron", async () => {
    const u1 = await registerUser("ft_user_one");
    const u2 = await registerUser("ft_user_two");

    // Both users watch usAAPL; u1 also watches hk00700
    const mkItem = (cookie, body) => call(cookie, "/api/my/items", "POST", body).then((r) => r.json());
    const aapl1 = await mkItem(u1.cookie, { ticker: "AAPL", name: "Apple", symbol: "usAAPL", fairLow: 180, fairHigh: 220, mos: 30, ext: 40 });
    const hk1 = await mkItem(u1.cookie, { ticker: "00700", name: "腾讯控股", symbol: "hk00700", fairLow: 400, fairHigh: 500, mos: 30, ext: 40 });
    await mkItem(u2.cookie, { ticker: "AAPL", name: "Apple", symbol: "usAAPL", fairLow: 180, fairHigh: 220, mos: 30, ext: 40 });

    // Backdate item updated_at so latest filings/reports are newer than valuation
    await env.DB.prepare("UPDATE items SET updated_at='2025-06-01T00:00:00.000Z' WHERE user_id IN (?, ?)").bind(u1.uid, u2.uid).run();

    // Configure encrypted webhooks for both users; u2 disables fundamental alerts
    const hook1Enc = await encryptJson(env.CREDENTIALS_KEY, { webhookUrl: "https://hooks.example.com/u1" }, `alerts:${u1.uid}`);
    const hook2Enc = await encryptJson(env.CREDENTIALS_KEY, { webhookUrl: "https://hooks.example.com/u2" }, `alerts:${u2.uid}`);
    const nowIso = "2026-12-01T12:00:00.000Z";
    await env.DB.prepare(
      "INSERT INTO alert_configs (user_id, enabled, zones_json, cooldown_hours, webhook_enc, webhook_hint, lang, updated_at) VALUES (?, 1, '[\"deep\"]', 24, ?, 'hooks.example.com', 'zh', ?)"
    ).bind(u1.uid, hook1Enc, nowIso).run();
    await env.DB.prepare(
      "INSERT INTO alert_configs (user_id, enabled, zones_json, cooldown_hours, webhook_enc, webhook_hint, lang, updated_at) VALUES (?, 1, '[\"deep\"]', 24, ?, 'hooks.example.com', 'zh', ?)"
    ).bind(u2.uid, hook2Enc, nowIso).run();

    const fetchSec = vi.fn(async () => ({
      status: "ok",
      market: "us",
      filings: [{
        form: "10-Q",
        baseForm: "10-Q",
        filingDate: "2026-11-01",
        reportDate: "2026-09-30",
        accessionNumber: "0000320193-26-000999",
        filingUrl: "https://www.sec.gov/Archives/edgar/data/320193/000032019326000999/aapl-q3.htm",
      }],
      metrics: [{
        key: "fcf",
        unit: "USD",
        current: { value: -5e8, periodKind: "quarter", end: "2026-09-30", form: "10-Q", filed: "2026-11-01", filingUrl: "https://www.sec.gov/Archives/edgar/data/320193/000032019326000999/aapl-q3.htm" },
        priorYoY: { value: 20e9, periodKind: "quarter", end: "2025-09-30" },
        derived: { yoyPct: -102.5 },
      }],
    }));

    const loadFinancials = vi.fn(async (_env, sym, period) => {
      if (sym !== "hk00700" || period !== "annual") return { financials: null, financialsSource: "" };
      return {
        financialsSource: "eastmoney",
        financials: {
          IS: [
            { field: "OperatingRevenue", values: [{ year: 2024, value: 600e9 }, { year: 2025, value: 520e9 }] },
            { field: "NetProfit", values: [{ year: 2024, value: 150e9 }, { year: 2025, value: 100e9 }] },
          ],
          CF: [],
        },
      };
    });

    const fetchResearch = vi.fn(async (_env, sym) => ({
      status: "ok",
      symbol: sym,
      sources: sym === "hk00700" ? [{
        id: "987654",
        sourceType: "news",
        title: "腾讯公布年度业绩及资本开支指引",
        publishedAt: "2026-11-20T09:00:00.000Z",
        reportPeriod: "FY2025",
        passages: [{ kind: "reported_guidance", excerpt: "管理层指引2026年资本开支大幅提升以投入AI算力。" }],
      }] : [],
    }));

    const webhookCalls = [];
    const mockFetch = vi.fn(async (url, init) => {
      webhookCalls.push({ url, body: JSON.parse(init.body) });
      return new Response("ok", { status: 200 });
    });

    const app = new Hono();
    app.use("/api/my/*", async (c, next) => {
      c.set("uid", Number(c.req.header("x-uid")));
      await next();
    });
    const tracker = registerFundamentalTracking(app, {
      fetchSec,
      loadFinancials,
      fetchResearch,
      fetchImpl: mockFetch,
      now: () => Date.parse(nowIso),
    });

    // 1. Daily scheduled run deduplicates usAAPL across u1 & u2 (called once!) and notifies both users
    const daily1 = await tracker.runDaily(env);
    expect(daily1.checkedUsers).toBe(2);
    expect(daily1.sentUsers).toBe(2);
    expect(fetchSec).toHaveBeenCalledTimes(1);
    expect(webhookCalls).toHaveLength(2);
    expect(webhookCalls.find((w) => w.url.endsWith("/u1")).body.event).toBe("fundamental_tracking_alert");
    expect(webhookCalls.find((w) => w.url.endsWith("/u1")).body.count).toBe(2); // AAPL + 00700

    // 2. Second daily run sees same signalKey -> zero duplicate webhook pushes!
    const daily2 = await tracker.runDaily(env);
    expect(daily2.sentUsers).toBe(0);
    expect(webhookCalls).toHaveLength(2);

    // 3. GET /api/my/fundamentals/tracking returns persisted states & summary for u1
    const getRes = await app.fetch(new Request("https://x/api/my/fundamentals/tracking", { headers: { "x-uid": String(u1.uid) } }), env);
    const getJson = await getRes.json();
    expect(getJson.summary.pendingCount).toBe(2);
    expect(getJson.summary.reviewNeeded).toBe(2);
    const hkState = getJson.states.find((s) => s.itemId === hk1.id);
    expect(hkState.newsSignals).toHaveLength(1);
    expect(hkState.newsSignals[0].url).toBe("https://longbridge.com/news/987654");

    // 4. Acknowledge AAPL -> pendingCount drops to 1
    const ackRes = await app.fetch(new Request(`https://x/api/my/fundamentals/tracking/${aapl1.id}/ack`, {
      method: "POST",
      headers: { ...J, "x-uid": String(u1.uid) },
      body: "{}",
    }), env);
    expect((await ackRes.json()).acknowledged).toBe(true);
    const afterAck = await (await app.fetch(new Request("https://x/api/my/fundamentals/tracking", { headers: { "x-uid": String(u1.uid) } }), env)).json();
    expect(afterAck.summary.pendingCount).toBe(1);

    // 4b. SEC-only upsert with newsSignals: null preserves existing attributed news signals
    await upsertFundamentalState(env.DB, u1.uid, {
      itemId: hk1.id,
      symbol: "hk00700",
      status: "review_needed",
      signalKey: hkState.signalKey,
      sourceKind: "financials",
      latestLabel: "FY2025",
      latestDate: "2025-12-31",
      latestUrl: "",
      valuedAt: "2025-06-01",
      anomalies: hkState.anomalies,
      reasons: hkState.reasons,
      newsSignals: null,
    }, { nowIso });
    const afterPreserved = await (await app.fetch(new Request("https://x/api/my/fundamentals/tracking", { headers: { "x-uid": String(u1.uid) } }), env)).json();
    expect(afterPreserved.states.find((s) => s.itemId === hk1.id).newsSignals).toHaveLength(1);

    // 5. Deleting item via real /api/my/items/:id cleans up fundamental_item_states
    const delRes = await call(u1.cookie, `/api/my/items/${hk1.id}`, "DELETE");
    expect(delRes.status).toBe(200);
    const rem = await env.DB.prepare("SELECT COUNT(*) AS c FROM fundamental_item_states WHERE user_id=? AND item_id=?").bind(u1.uid, hk1.id).first();
    expect(rem.c).toBe(0);
  });
});
