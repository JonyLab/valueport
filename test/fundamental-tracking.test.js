import { describe, it, expect, beforeAll, vi } from "vitest";
import { env, SELF } from "cloudflare:test";
import { Hono } from "hono";
import alertMigration from "../migrations/2026-12-01-valuation-alerts.sql?raw";
import fundMigration from "../migrations/2026-12-01-fundamental-tracking.sql?raw";
import { registerFundamentalTracking, upsertFundamentalState } from "../src/fundamental-tracking.js";
import { encryptJson } from "../src/crypto.js";
import { createResearchStore } from "../src/management-research-store.js";
import { FUNDAMENTAL_ALERTS_KEY } from "../src/alerts.js";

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

    const al0 = await (await call(cookie, "/api/my/alerts")).json();
    expect(al0.config.fundamentalAlerts).toBe(true);
    expect(al0.config.autoCalibrate).toBe(true);

    const putOff = await call(cookie, "/api/my/alerts", "PUT", {
      enabled: false,
      fundamentalAlerts: false,
      autoCalibrate: false,
      zones: ["deep", "xover"],
      cooldownHours: 24,
      lang: "zh",
    });
    expect(putOff.status).toBe(200);
    const putOffJson = await putOff.json();
    expect(putOffJson.config.fundamentalAlerts).toBe(false);
    expect(putOffJson.config.autoCalibrate).toBe(false);
  });
});

describe("fundamental tracking routes, webhook dedup, daily cron, security & preservation", () => {
  it("scans US (SEC) and HK (financials + attributed news), respects valuedAt priority, fundamentalAlerts opt-out, dedup, ack, tenant isolation, rate limit & cleanup", async () => {
    const u1 = await registerUser("ft_user_one");
    const u2 = await registerUser("ft_user_two");
    const u3 = await registerUser("ft_user_optout");

    const mkItem = (cookie, body) => call(cookie, "/api/my/items", "POST", body).then((r) => r.json());
    // u1's AAPL has a selected valuation card from 2025-06-01, while item row updated_at is TODAY (2026-12-01)!
    const aapl1 = await mkItem(u1.cookie, {
      ticker: "AAPL",
      name: "Apple",
      symbol: "usAAPL",
      fairLow: 180,
      fairHigh: 220,
      mos: 30,
      ext: 40,
      selectedValuationId: "v-old",
      valuations: [{
        id: "v-old",
        method: "pe",
        inputs: { _mode: "eps", eps: 6, n: 5, growth: { c: 8, o: 12 }, targetPE: { c: 20, o: 24 } },
        low: 180,
        high: 220,
        updatedAt: "2025-06-01T00:00:00.000Z",
      }],
    });
    const hk1 = await mkItem(u1.cookie, { ticker: "00700", name: "腾讯控股", symbol: "hk00700", fairLow: 400, fairHigh: 500, mos: 30, ext: 40 });
    await mkItem(u2.cookie, { ticker: "AAPL", name: "Apple", symbol: "usAAPL", fairLow: 180, fairHigh: 220, mos: 30, ext: 40 });
    await mkItem(u3.cookie, { ticker: "AAPL", name: "Apple", symbol: "usAAPL", fairLow: 180, fairHigh: 220, mos: 30, ext: 40 });

    // Only backdate hk1 / u2 / u3 (leave aapl1's items.updated_at as TODAY to verify selectedCard.updatedAt wins!)
    await env.DB.prepare("UPDATE items SET updated_at='2025-06-01T00:00:00.000Z' WHERE id=? OR user_id IN (?, ?)").bind(hk1.id, u2.uid, u3.uid).run();

    const nowIso = "2026-12-01T12:00:00.000Z";
    for (const [u, path] of [[u1, "/u1"], [u2, "/u2"], [u3, "/u3"]]) {
      const enc = await encryptJson(env.CREDENTIALS_KEY, { webhookUrl: `https://hooks.example.com${path}` }, `alerts:${u.uid}`);
      await env.DB.prepare(
        "INSERT INTO alert_configs (user_id, enabled, zones_json, cooldown_hours, webhook_enc, webhook_hint, lang, updated_at) VALUES (?, 1, '[\"deep\"]', 24, ?, 'hooks.example.com', 'zh', ?)"
      ).bind(u.uid, enc, nowIso).run();
    }
    // u3 explicitly disables fundamental alerts
    await env.DB.prepare("INSERT INTO settings (user_id, key, value) VALUES (?, ?, '0')").bind(u3.uid, FUNDAMENTAL_ALERTS_KEY).run();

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
        periodType: "quarter",
        current: { value: -5e8, periodType: "quarter", end: "2026-09-30", form: "10-Q", filed: "2026-11-01", filingUrl: "https://www.sec.gov/Archives/edgar/data/320193/000032019326000999/aapl-q3.htm" },
        priorYoY: { value: 20e9, periodType: "quarter", end: "2025-09-30" },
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
      loadStatics: async () => ({}),
      fetchResearch,
      fetchImpl: mockFetch,
      now: () => Date.parse(nowIso),
      checkDailyLimit: 2,
    });

    // 1. Daily scheduled run deduplicates usAAPL across u1 & u2 (called once!) and skips u3 (opt-out)
    const daily1 = await tracker.runDaily(env);
    expect(daily1.checkedUsers).toBe(2);
    expect(daily1.sentUsers).toBe(2);
    expect(fetchSec).toHaveBeenCalledTimes(1);
    expect(webhookCalls).toHaveLength(2);
    expect(webhookCalls.find((w) => w.url.endsWith("/u3"))).toBeUndefined();
    expect(webhookCalls.find((w) => w.url.endsWith("/u1")).body.count).toBe(2); // AAPL (selectedCard 2025-06-01) + 00700

    // 2. Second daily run sees same signalKey -> zero duplicate pushes!
    const daily2 = await tracker.runDaily(env);
    expect(daily2.sentUsers).toBe(0);
    expect(webhookCalls).toHaveLength(2);

    // 3. Manual /check for u3 (fundamentalAlerts=0) with notify:true does NOT send webhook
    const u3Check = await app.fetch(new Request("https://x/api/my/fundamentals/tracking/check", {
      method: "POST",
      headers: { ...J, "x-uid": String(u3.uid) },
      body: JSON.stringify({ notify: true, refresh: true }), // bulk refresh:true is also ignored!
    }), env);
    expect(u3Check.status).toBe(200);
    const u3Json = await u3Check.json();
    expect(u3Json.delivered).toBe(false);
    expect(webhookCalls).toHaveLength(2);
    expect(fetchSec.mock.calls.at(-1)[1].refresh).toBe(false); // bulk scan cannot force-refresh SEC cache

    // 4. Rate limit on /check (limit=2 for u3: 2nd succeeds, 3rd returns 429)
    expect((await app.fetch(new Request("https://x/api/my/fundamentals/tracking/check", {
      method: "POST", headers: { ...J, "x-uid": String(u3.uid) }, body: "{}",
    }), env)).status).toBe(200);
    expect((await app.fetch(new Request("https://x/api/my/fundamentals/tracking/check", {
      method: "POST", headers: { ...J, "x-uid": String(u3.uid) }, body: "{}",
    }), env)).status).toBe(429);

    // 5. Cross-user isolation: u2 cannot /check or /ack u1's itemId
    const crossCheck = await app.fetch(new Request("https://x/api/my/fundamentals/tracking/check", {
      method: "POST", headers: { ...J, "x-uid": String(u2.uid) }, body: JSON.stringify({ itemId: hk1.id }),
    }), env);
    expect(crossCheck.status).toBe(404);
    const crossAck = await app.fetch(new Request(`https://x/api/my/fundamentals/tracking/${hk1.id}/ack`, {
      method: "POST", headers: { ...J, "x-uid": String(u2.uid) }, body: "{}",
    }), env);
    expect((await crossAck.json()).acknowledged).toBe(false);

    // 6. SEC-only upsert with status:"aligned" & newsSignals:null preserves BOTH newsSignals AND "watch" status
    const hkState = (await (await app.fetch(new Request("https://x/api/my/fundamentals/tracking", { headers: { "x-uid": String(u1.uid) } }), env)).json()).states.find((s) => s.itemId === hk1.id);
    await upsertFundamentalState(env.DB, u1.uid, {
      itemId: hk1.id,
      symbol: "hk00700",
      status: "aligned",
      signalKey: hkState.signalKey,
      sourceKind: "sec",
      latestLabel: "10-Q",
      latestDate: "2026-11-01",
      latestUrl: "",
      valuedAt: "2025-06-01",
      anomalies: [],
      reasons: [],
      newsSignals: null,
    }, { nowIso });
    const afterPreserved = (await (await app.fetch(new Request("https://x/api/my/fundamentals/tracking", { headers: { "x-uid": String(u1.uid) } }), env)).json()).states.find((s) => s.itemId === hk1.id);
    expect(afterPreserved.newsSignals).toHaveLength(1);
    expect(afterPreserved.status).toBe("watch");

    // 7. Acknowledge AAPL -> pendingCount drops from 2 to 1
    const ackRes = await app.fetch(new Request(`https://x/api/my/fundamentals/tracking/${aapl1.id}/ack`, {
      method: "POST",
      headers: { ...J, "x-uid": String(u1.uid) },
      body: "{}",
    }), env);
    expect((await ackRes.json()).acknowledged).toBe(true);
    const afterAck = await (await app.fetch(new Request("https://x/api/my/fundamentals/tracking", { headers: { "x-uid": String(u1.uid) } }), env)).json();
    expect(afterAck.summary.pendingCount).toBe(1);

    // 8. Deleting item cleans up fundamental_item_states
    const delRes = await call(u1.cookie, `/api/my/items/${hk1.id}`, "DELETE");
    expect(delRes.status).toBe(200);
    const rem = await env.DB.prepare("SELECT COUNT(*) AS c FROM fundamental_item_states WHERE user_id=? AND item_id=?").bind(u1.uid, hk1.id).first();
    expect(rem.c).toBe(0);
  });

  it("preserves stored official IR documents via mergeResearchRefresh when live official fetch transiently fails", async () => {
    const u = await registerUser("ft_merge_user");
    const it = await call(u.cookie, "/api/my/items", "POST", { ticker: "MSFT", name: "Microsoft", symbol: "usMSFT", fairLow: 400, fairHigh: 500, mos: 30, ext: 40 }).then((r) => r.json());
    const store = createResearchStore(env.DB);
    const oldMs = Date.parse("2026-11-01T00:00:00Z");
    const nowMs = Date.parse("2026-12-01T12:00:00Z");

    // Seed stored official IR snapshot (now expired so tracker will refresh it)
    await store.save("usMSFT", {
      status: "ok",
      symbol: "usMSFT",
      officialStatus: "ok",
      officialSite: { symbol: "usMSFT", website: "https://microsoft.com/", irUrl: "https://microsoft.com/investor", origin: "longbridge_company_profile", name: "Microsoft", aliases: [], linkedHosts: [] },
      sources: [{
        id: "official-fy26-q1",
        sourceType: "official",
        title: "FY26 Q1 Press Release",
        url: "https://microsoft.com/investor/fy26-q1.html",
        publishedAt: "2026-10-28T20:00:00Z",
        reportPeriod: "FY2026 Q1",
        passages: [{ kind: "official_guidance", excerpt: "Azure growth guided at 34%." }],
      }],
    }, oldMs, false);

    // Refresh returns news-only (official IR transiently failed!)
    const fetchResearch = vi.fn(async (_env, _sym, _name, opts) => {
      expect(opts.documentStore).toBeTruthy();
      expect(opts.knownSite?.website).toBe("https://microsoft.com/");
      return {
        status: "ok",
        symbol: "usMSFT",
        officialStatus: "unavailable",
        sources: [{
          id: "555555",
          sourceType: "news",
          title: "Microsoft earnings recap",
          publishedAt: "2026-11-29T10:00:00Z",
          passages: [{ kind: "reported_management", excerpt: "CFO reiterated cloud demand." }],
        }],
      };
    });

    const app = new Hono();
    app.use("/api/my/*", async (c, next) => { c.set("uid", Number(c.req.header("x-uid"))); await next(); });
    registerFundamentalTracking(app, {
      fetchSec: async () => ({ status: "not_found", filings: [], metrics: [] }),
      loadFinancials: async () => ({ financials: null, financialsSource: "" }),
      loadStatics: async () => ({}),
      fetchResearch,
      now: () => nowMs,
    });

    const res = await app.fetch(new Request("https://x/api/my/fundamentals/tracking/check", {
      method: "POST",
      headers: { ...J, "x-uid": String(u.uid) },
      body: JSON.stringify({ itemId: it.id }),
    }), env);
    expect(res.status).toBe(200);

    // Stored D1 snapshot must STILL retain the original official IR document merged with the fresh news!
    const reloaded = await store.load("usMSFT", nowMs);
    expect(reloaded.research.sources.some((s) => s.sourceType === "official" && s.id === "official-fy26-q1")).toBe(true);
    expect(reloaded.research.sources.some((s) => s.id === "555555")).toBe(true);
  });

  it("auto-calibrates selected valuation cards by default, records history, supports 1-click rollback & cross-user isolation, and respects autoCalibrate=false", async () => {
    const u1 = await registerUser("ft_autocal_u1");
    const u2 = await registerUser("ft_autocal_u2");
    const item = await call(u1.cookie, "/api/my/items", "POST", {
      ticker: "600519",
      name: "贵州茅台",
      symbol: "sh600519",
      fairLow: 1500,
      fairHigh: 2100,
      mos: 25,
      ext: 40,
      selectedValuationId: "v-mt",
      valuations: [{
        id: "v-mt",
        method: "pe",
        inputs: { _mode: "eps", eps: 59.5, n: 5, growth: { c: 8, o: 12 }, targetPE: { c: 18, o: 24 } },
        low: 1500,
        high: 2100,
        updatedAt: "2024-06-01T00:00:00.000Z",
      }],
    }).then((r) => r.json());

    const nowMs = Date.parse("2026-12-02T04:00:00.000Z");
    const app = new Hono();
    app.use("/api/my/*", async (c, next) => { c.set("uid", Number(c.req.header("x-uid"))); await next(); });
    registerFundamentalTracking(app, {
      fetchSec: async () => null,
      loadFinancials: async (_env, sym, period) => {
        if (sym !== "sh600519" || period !== "annual") return { financials: null, financialsSource: "" };
        return {
          financialsSource: "eastmoney",
          financials: {
            IS: [
              { field: "OperatingRevenue", currency: "CNY", values: [{ year: 2022, value: 120e9 }, { year: 2025, value: 180e9 }] },
              { field: "NetProfit", currency: "CNY", values: [{ year: 2022, value: 60e9 }, { year: 2025, value: 96e9 }] },
            ],
            CF: [],
          },
        };
      },
      loadStatics: async () => ({ sh600519: { currency: "CNY", epsTtm: 68.5, totalShares: 1.256e9 } }),
      fetchResearch: async () => ({ status: "empty", sources: [] }),
      now: () => nowMs,
    });

    // 1. Scan triggers default-ON auto-calibration (base EPS + 50% damped growth) and records revision history
    const scanRes = await app.fetch(new Request("https://x/api/my/fundamentals/tracking/check", {
      method: "POST", headers: { ...J, "x-uid": String(u1.uid) }, body: "{}",
    }), env);
    expect(scanRes.status).toBe(200);
    const scanJson = await scanRes.json();
    expect(scanJson.autoUpdated).toHaveLength(1);
    expect(scanJson.autoUpdated[0].fairLow).toBeGreaterThan(1500);
    expect(scanJson.autoUpdated[0].revision.source).toBe("auto_calibration");
    expect(scanJson.autoUpdated[0].revision.changes.map((c) => c.k)).toContain("eps");
    expect(scanJson.autoUpdated[0].revision.changes.map((c) => c.k)).toContain("growth");

    // Verify D1 items table was directly updated with revision history
    const itemsAfter = (await (await call(u1.cookie, "/api/my/items")).json()).items;
    expect(itemsAfter[0].fairLow).toBe(scanJson.autoUpdated[0].fairLow);
    expect(itemsAfter[0].valuations[0].history).toHaveLength(1);
    expect(itemsAfter[0].valuations[0].history[0].source).toBe("auto_calibration");

    // 2. Cross-user rollback is rejected with 404
    const crossRev = await app.fetch(new Request(`https://x/api/my/fundamentals/tracking/${item.id}/revert`, {
      method: "POST", headers: { ...J, "x-uid": String(u2.uid) }, body: "{}",
    }), env);
    expect(crossRev.status).toBe(404);

    // 3. Owner 1-click rollback restores 1500–2100 and appends immutable "revert" revision
    const revRes = await app.fetch(new Request(`https://x/api/my/fundamentals/tracking/${item.id}/revert`, {
      method: "POST",
      headers: { ...J, "x-uid": String(u1.uid) },
      body: JSON.stringify({ cardId: "v-mt", revisionId: scanJson.autoUpdated[0].revision.id }),
    }), env);
    expect(revRes.status).toBe(200);
    const revJson = await revRes.json();
    expect(revJson.ok).toBe(true);
    expect(revJson.item.fairLow).toBe(1500);
    expect(revJson.item.fairHigh).toBe(2100);
    expect(revJson.item.valuations[0].inputs.eps).toBe(59.5);
    expect(revJson.item.valuations[0].history).toHaveLength(2);
    expect(revJson.item.valuations[0].history[0].source).toBe("revert");

    // 4. Subsequent scan on the same signalKey does NOT overwrite the user's rollback
    const scan2 = await (await app.fetch(new Request("https://x/api/my/fundamentals/tracking/check", {
      method: "POST", headers: { ...J, "x-uid": String(u1.uid) }, body: "{}",
    }), env)).json();
    expect(scan2.autoUpdated).toHaveLength(0);
  });
});
