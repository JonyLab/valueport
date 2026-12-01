import { describe, it, expect, beforeAll, vi } from "vitest";
import { env, SELF } from "cloudflare:test";
import { Hono } from "hono";
import { registerSecEdgar, fetchSecEarnings } from "../src/sec-edgar.js";
import { registerSecEarningsAi } from "../src/ai/sec-earnings.js";

beforeAll(async () => {
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL UNIQUE, pass_hash TEXT NOT NULL, pass_salt TEXT NOT NULL, board_slug TEXT NOT NULL UNIQUE, board_name TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL)`).run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS items (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, ticker TEXT NOT NULL, name TEXT NOT NULL DEFAULT '', symbol TEXT NOT NULL, fair_low REAL NOT NULL, fair_high REAL NOT NULL, mos REAL NOT NULL, ext REAL NOT NULL, sort_order INTEGER NOT NULL DEFAULT 0, valuations TEXT NOT NULL DEFAULT '[]', selected_valuation_id TEXT, updated_at TEXT NOT NULL)`).run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS settings (user_id INTEGER NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (user_id, key))`).run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS activation_codes (code TEXT PRIMARY KEY, used_by INTEGER, created_at TEXT NOT NULL, used_at TEXT)`).run();
});

async function ownerCookie() {
  const r = await SELF.fetch("https://x/api/owner/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test-pass" }) });
  return r.headers.get("set-cookie");
}
async function registerUser(username) {
  const codeRes = await SELF.fetch("https://x/api/owner/codes", { method: "POST", headers: { "content-type": "application/json", cookie: await ownerCookie() }, body: JSON.stringify({ count: 1 }) });
  const code = (await codeRes.json()).created[0];
  const r = await SELF.fetch("https://x/api/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username, password: "secret1", code }) });
  return { cookie: r.headers.get("set-cookie") };
}

const TICKERS_JSON = {
  "0": { cik_str: 320193, ticker: "AAPL", title: "Apple Inc." },
  "1": { cik_str: 1067983, ticker: "BRK-B", title: "BERKSHIRE HATHAWAY INC" },
};

const SUBMISSIONS_AAPL = {
  name: "Apple Inc.",
  sicDescription: "Electronic Computers",
  fiscalYearEnd: "0927",
  filings: {
    recent: {
      form: ["8-K", "10-Q", "10-K"],
      accessionNumber: ["0000320193-25-000105", "0000320193-25-000080", "0000320193-24-000123"],
      filingDate: ["2025-10-31", "2025-08-01", "2024-11-01"],
      reportDate: ["2025-10-30", "2025-06-28", "2024-09-28"],
      primaryDocument: ["aapl-20251030.htm", "aapl-20250628.htm", "aapl-20240928.htm"],
      primaryDocDescription: ["8-K", "10-Q", "10-K"],
      items: [["2.02", "9.01"], [], []],
    },
  },
};

const FACTS_AAPL = {
  cik: 320193,
  facts: {
    "us-gaap": {
      RevenueFromContractWithCustomerExcludingAssessedTax: {
        units: {
          USD: [
            { start: "2024-03-31", end: "2024-06-29", val: 85777000000, fy: 2024, fp: "Q3", form: "10-Q", filed: "2024-08-02", accn: "0000320193-24-000081" },
            { start: "2025-03-30", end: "2025-06-28", val: 94036000000, fy: 2025, fp: "Q3", form: "10-Q", filed: "2025-08-01", accn: "0000320193-25-000080" },
          ],
        },
      },
      NetCashProvidedByUsedInOperatingActivities: {
        units: {
          USD: [
            { start: "2023-10-01", end: "2024-06-29", val: 91443000000, fy: 2024, fp: "Q3", form: "10-Q", filed: "2024-08-02", accn: "0000320193-24-000081" },
            { start: "2024-09-29", end: "2025-06-28", val: 65000000000, fy: 2025, fp: "Q3", form: "10-Q", filed: "2025-08-01", accn: "0000320193-25-000080" },
          ],
        },
      },
      PaymentsToAcquirePropertyPlantAndEquipment: {
        units: {
          USD: [
            { start: "2023-10-01", end: "2024-06-29", val: 6500000000, fy: 2024, fp: "Q3", form: "10-Q", filed: "2024-08-02", accn: "0000320193-24-000081" },
            { start: "2024-09-29", end: "2025-06-28", val: 12000000000, fy: 2025, fp: "Q3", form: "10-Q", filed: "2025-08-01", accn: "0000320193-25-000080" },
          ],
        },
      },
      NetIncomeLoss: {
        units: {
          USD: [
            { start: "2024-03-31", end: "2024-06-29", val: 21448000000, fy: 2024, fp: "Q3", form: "10-Q", filed: "2024-08-02", accn: "0000320193-24-000081" },
            { start: "2025-03-30", end: "2025-06-28", val: 23434000000, fy: 2025, fp: "Q3", form: "10-Q", filed: "2025-08-01", accn: "0000320193-25-000080" },
          ],
        },
      },
    },
  },
};

function makeSecMockFetch({ factsStatus = 200, subStatus = 200, seenHeaders = [] } = {}) {
  return vi.fn(async (url, init) => {
    seenHeaders.push({ url, userAgent: init?.headers?.["User-Agent"] });
    if (url === "https://www.sec.gov/files/company_tickers.json") {
      return Response.json(TICKERS_JSON);
    }
    if (url.startsWith("https://data.sec.gov/submissions/CIK")) {
      if (subStatus !== 200) return new Response("err", { status: subStatus });
      return Response.json(SUBMISSIONS_AAPL);
    }
    if (url.startsWith("https://data.sec.gov/api/xbrl/companyfacts/CIK")) {
      if (factsStatus !== 200) return new Response("err", { status: factsStatus });
      return Response.json(FACTS_AAPL);
    }
    return new Response("unexpected", { status: 500 });
  });
}

function makeAuthedApp(uid, fetchImpl, chatRunner = null) {
  const app = new Hono();
  app.use("/api/my/*", async (c, next) => { c.set("uid", uid); await next(); });
  registerSecEdgar(app, {
    fetchEarnings: (sym, opts) => fetchSecEarnings(sym, { ...opts, fetchImpl, useEdgeCache: false }),
  });
  if (chatRunner) registerSecEarningsAi(app, chatRunner);
  return app;
}

describe("SEC EDGAR API authentication & isolation", () => {
  it("blocks unauthenticated access to all SEC earnings endpoints", async () => {
    expect((await SELF.fetch("https://x/api/my/items/1/sec-earnings")).status).toBe(401);
    expect((await SELF.fetch("https://x/api/my/sec-earnings/usAAPL")).status).toBe(401);
    expect((await SELF.fetch("https://x/api/my/ai/sec-earnings", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(401);
  });

  it("enforces strict per-user item ownership on /api/my/items/:id/sec-earnings", async () => {
    const a = await registerUser("sec_alice");
    const b = await registerUser("sec_bob");
    const created = await (await SELF.fetch("https://x/api/my/items", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: a.cookie },
      body: JSON.stringify({ ticker: "AAPL", name: "Apple", symbol: "usAAPL", fairLow: 180, fairHigh: 230, mos: 20, ext: 30 }),
    })).json();
    const res = await SELF.fetch(`https://x/api/my/items/${created.id}/sec-earnings`, { headers: { cookie: b.cookie } });
    expect(res.status).toBe(404);
  });
});

describe("SEC EDGAR client & routes with mocked SEC responses", () => {
  it("returns source-grounded filings, XBRL deltas, derived FCF, and calibration signal for a US watchlist item", async () => {
    const nowIso = "2025-05-01T00:00:00.000Z";
    const { meta } = await env.DB.prepare(
      "INSERT INTO items (user_id,ticker,name,symbol,fair_low,fair_high,mos,ext,sort_order,valuations,selected_valuation_id,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)"
    ).bind(777, "AAPL", "Apple", "usAAPL", 180, 230, 20, 30, 0, "[]", null, nowIso).run();

    const seenHeaders = [];
    const mockFetch = makeSecMockFetch({ seenHeaders });
    const app = makeAuthedApp(777, mockFetch);
    const res = await app.fetch(
      new Request(`https://x/api/my/items/${meta.last_row_id}/sec-earnings?price=195`),
      { ...env, SEC_USER_AGENT: "ValuePortTest/1.0 (ops@valueport.test)" },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const body = await res.json();

    expect(body.ok).toBe(true);
    expect(body.status).toBe("ok");
    expect(body.entity.cik10).toBe("0000320193");
    expect(body.filings).toHaveLength(3);
    expect(body.filings[0].isEarningsRelease).toBe(true);
    expect(body.filings[1].filingUrl).toBe("https://www.sec.gov/Archives/edgar/data/320193/000032019325000080/aapl-20250628.htm");

    const fcf = body.metrics.find((m) => m.key === "fcf");
    expect(fcf.isDerived).toBe(true);
    expect(fcf.current.value).toBe(65000000000 - 12000000000);
    // CapEx surged +84.6% & OCF diverged from growing net income -> review_needed!
    expect(body.calibration.status).toBe("review_needed");
    expect(body.calibration.anomalies.map((a) => a.code)).toContain("capex_surge");
    expect(body.calibration.anomalies.map((a) => a.code)).toContain("ocf_divergence");
    expect(seenHeaders.every((h) => h.userAgent === "ValuePortTest/1.0 (ops@valueport.test)")).toBe(true);
  });

  it("resolves dot-class US tickers like usBRK.B via SEC hyphenated BRK-B", async () => {
    const mockFetch = makeSecMockFetch();
    const app = makeAuthedApp(777, mockFetch);
    const res = await app.fetch(new Request("https://x/api/my/sec-earnings/usBRK.B"), env);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe("ok");
    expect(body.entity.cik10).toBe("0001067983");
  });

  it("handles non-US stocks (A-share / HK) gracefully with zero upstream SEC requests", async () => {
    const mockFetch = makeSecMockFetch();
    const app = makeAuthedApp(777, mockFetch);
    const cn = await (await app.fetch(new Request("https://x/api/my/sec-earnings/sh600519"), env)).json();
    const hk = await (await app.fetch(new Request("https://x/api/my/sec-earnings/hk00700"), env)).json();
    expect(cn).toMatchObject({ ok: true, status: "unsupported_market", market: "sh", filings: [], metrics: [] });
    expect(hk).toMatchObject({ ok: true, status: "unsupported_market", market: "hk", filings: [], metrics: [] });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("handles missing ticker and missing XBRL companyfacts gracefully", async () => {
    const missingTickerApp = makeAuthedApp(777, makeSecMockFetch());
    const notFound = await (await missingTickerApp.fetch(new Request("https://x/api/my/sec-earnings/usNOPE"), env)).json();
    expect(notFound).toMatchObject({ ok: true, status: "not_found", ticker: "NOPE" });

    const missingFactsApp = makeAuthedApp(777, makeSecMockFetch({ factsStatus: 404 }));
    const res = await missingFactsApp.fetch(new Request("https://x/api/my/sec-earnings/usAAPL"), env);
    expect(res.status).toBe(200);
    const partial = await res.json();
    expect(partial.status).toBe("ok");
    expect(partial.xbrlStatus).toBe("missing");
    expect(partial.filings).toHaveLength(3);
    expect(partial.metrics).toEqual([]);
  });

  it("maps SEC rate limits (429) and upstream outages (503) to clean error responses", async () => {
    const rateLimitedApp = makeAuthedApp(777, makeSecMockFetch({ subStatus: 429 }));
    const r429 = await rateLimitedApp.fetch(new Request("https://x/api/my/sec-earnings/usAAPL"), env);
    expect(r429.status).toBe(429);
    expect(await r429.json()).toMatchObject({ ok: false, status: "rate_limited", error: "sec_rate_limited" });

    const outageApp = makeAuthedApp(777, makeSecMockFetch({ subStatus: 503 }));
    const r502 = await outageApp.fetch(new Request("https://x/api/my/sec-earnings/usAAPL"), env);
    expect(r502.status).toBe(502);
    expect(await r502.json()).toMatchObject({ ok: false, status: "upstream_unavailable", error: "sec_unavailable" });
  });

  it("synthesizes a source-grounded AI brief with verified SEC links via POST /api/my/ai/sec-earnings", async () => {
    const runChat = vi.fn(async () => ({
      text: '```json\n{"headline":"CapEx rose 84.6% while OCF fell","verdict":"review_needed","highlights":[{"text":"Q3 revenue rose to $94.04B","accn":"0000320193-25-000080"}],"risks":[{"text":"CapEx jump pressured FCF","accn":"0000320193-25-000080"},{"text":"Bad accn dropped","accn":"0000000000-00-000000"}],"valuationImpact":"Re-underwrite FCF margin and capex intensity."}\n```',
    }));
    const app = makeAuthedApp(777, makeSecMockFetch(), runChat);
    const res = await app.fetch(new Request("https://x/api/my/ai/sec-earnings", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        lang: "en",
        stock: { name: "Apple Inc.", ticker: "AAPL", symbol: "usAAPL", fairLow: 180, fairHigh: 230, price: 195 },
        entity: { cik10: "0000320193", title: "Apple Inc." },
        filings: [{
          form: "10-Q",
          filingDate: "2025-08-01",
          accessionNumber: "0000320193-25-000080",
          filingUrl: "https://www.sec.gov/Archives/edgar/data/320193/000032019325000080/aapl-20250628.htm",
        }],
        metrics: [],
      }),
    }), env);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.summary.verdict).toBe("review_needed");
    expect(body.summary.highlights[0].citation.filingUrl).toBe("https://www.sec.gov/Archives/edgar/data/320193/000032019325000080/aapl-20250628.htm");
    expect(body.summary.risks[1].citation).toBeUndefined();
    expect(runChat).toHaveBeenCalledTimes(1);
  });
});
