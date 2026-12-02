// Source-grounded SEC EDGAR client and authenticated earnings delta radar endpoints.
// Fetches official SEC company_tickers.json, submissions, and XBRL companyfacts with edge caching.
import {
  utcToday,
  readBoundedText,
  edgeCacheMatch,
  edgeCacheJsonResponse,
  scheduleEdgeCachePut,
} from "./lib/runtime.js";
import { rowToItem } from "./items.js";
import {
  parseUsTicker,
  padCik,
  secCompanyUrl,
  extractRecentFilings,
  extractXbrlMetrics,
  evaluateEarningsCalibration,
} from "../public/shared/sec-earnings.js";

// SEC Fair Access Policy requires an identifying User-Agent with contact information (avoid URLs/semicolons that trigger Akamai 403).
const DEFAULT_SEC_USER_AGENT = "ValuePort/1.0 (valueport@jonylab.dev)";
const SEC_HOSTS = new Set(["www.sec.gov", "data.sec.gov"]);
const TICKERS_URL = "https://www.sec.gov/files/company_tickers.json";
const TICKERS_CACHE_KEY = "https://sec-edgar.internal/tickers/v1";
const TICKERS_TTL_SEC = 7 * 86400;
const RADAR_TTL_SEC = 3600;
export const SEC_NEGATIVE_TTL_SEC = 600; // 10 min negative cache for not_found / missing XBRL
export const SEC_DAILY_LIMIT = 120;
export const SEC_REFRESH_DAILY_LIMIT = 20;
const SEC_USAGE_KEY = "_sec_usage";
const SEC_REFRESH_USAGE_KEY = "_sec_refresh_usage";
const MAX_TICKERS_BYTES = 4 * 1024 * 1024;
const MAX_SUBMISSIONS_BYTES = 4 * 1024 * 1024;
// Keep XBRL companyfacts bounded to 12 MiB so JSON.parse (~3-5x heap expansion) stays safely
// within Cloudflare Workers' 128 MB isolate memory limit.
const MAX_FACTS_BYTES = 12 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 18000;

// Per-isolate ticker map cache keyed by fetchImpl so test mocks remain isolated.
const tickerMemo = new WeakMap();

export function secUserAgent(env) {
  const custom = typeof env?.SEC_USER_AGENT === "string"
    ? env.SEC_USER_AGENT.replace(/[\r\n\x00-\x1f\x7f]+/g, " ").trim().slice(0, 200)
    : "";
  return custom || DEFAULT_SEC_USER_AGENT;
}

class SecUpstreamError extends Error {
  constructor(code, status = 502, detail = "") {
    super(detail || code);
    this.name = "SecUpstreamError";
    this.code = code;
    this.status = status;
  }
}

async function secFetchJson(url, maxBytes, { env, fetchImpl, signal }) {
  let u;
  try { u = new URL(url); } catch { throw new SecUpstreamError("sec_bad_url", 502); }
  if (u.protocol !== "https:" || !SEC_HOSTS.has(u.hostname)) {
    throw new SecUpstreamError("sec_host_rejected", 502);
  }
  let res;
  try {
    res = await fetchImpl(u.href, {
      method: "GET",
      signal,
      redirect: "manual",
      headers: {
        "User-Agent": secUserAgent(env),
        Accept: "application/json",
      },
    });
  } catch (err) {
    if (err?.name === "AbortError" || err?.name === "TimeoutError" || signal?.aborted) {
      throw new SecUpstreamError("sec_timeout", 504);
    }
    throw new SecUpstreamError("sec_unavailable", 502, String(err?.message || err));
  }
  if (res.status === 429) {
    await res.body?.cancel().catch(() => {});
    throw new SecUpstreamError("sec_rate_limited", 429);
  }
  if (res.status === 404) {
    await res.body?.cancel().catch(() => {});
    throw new SecUpstreamError("sec_not_found", 404);
  }
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel().catch(() => {});
    throw new SecUpstreamError("sec_redirect_rejected", 502);
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new SecUpstreamError(res.status === 403 ? "sec_blocked" : "sec_unavailable", 502, `SEC HTTP ${res.status}`);
  }
  let text;
  try {
    text = await readBoundedText(res, maxBytes, {
      signal,
      failedError: "sec_unavailable",
      tooLargeError: "sec_response_too_large",
      attachStatus: true,
    });
  } catch (err) {
    if (err?.name === "AbortError" || err?.name === "TimeoutError" || signal?.aborted) {
      throw new SecUpstreamError("sec_timeout", 504);
    }
    throw new SecUpstreamError(err?.message === "sec_response_too_large" ? "sec_response_too_large" : "sec_unavailable", 502);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new SecUpstreamError("sec_invalid_json", 502);
  }
}

export async function loadSecTickerMap({ env = {}, fetchImpl = fetch, signal, now = Date.now(), c = null, useEdgeCache = fetchImpl === fetch } = {}) {
  const memo = tickerMemo.get(fetchImpl);
  if (memo && now - memo.at < TICKERS_TTL_SEC * 1000) return memo.map;

  const cacheKey = new Request(TICKERS_CACHE_KEY);
  let map = null;
  if (useEdgeCache) {
    try {
      const hit = await edgeCacheMatch(cacheKey);
      if (hit) map = await hit.json();
    } catch { map = null; }
  }
  if (!map || typeof map !== "object") {
    const raw = await secFetchJson(TICKERS_URL, MAX_TICKERS_BYTES, { env, fetchImpl, signal });
    map = {};
    for (const entry of Object.values(raw || {}).slice(0, 40000)) {
      if (!entry || typeof entry.ticker !== "string") continue;
      const ticker = entry.ticker.trim().toUpperCase();
      const cikNum = Number(entry.cik_str);
      if (!/^[A-Z0-9.-]{1,16}$/.test(ticker) || !Number.isInteger(cikNum) || cikNum <= 0) continue;
      const title = typeof entry.title === "string" ? entry.title.trim().slice(0, 140) : "";
      map[ticker] = [cikNum, title];
    }
    if (useEdgeCache && c) {
      scheduleEdgeCachePut(c, cacheKey, edgeCacheJsonResponse(map, TICKERS_TTL_SEC));
    }
  }
  tickerMemo.set(fetchImpl, { at: now, map });
  return map;
}

export async function resolveSecTicker(symbolOrTicker, opts = {}) {
  const parsed = parseUsTicker(symbolOrTicker);
  if (!parsed.isUs) return null;
  const map = await loadSecTickerMap(opts);
  for (const candidate of parsed.altTickers) {
    const hit = map[candidate];
    if (Array.isArray(hit) && Number.isInteger(hit[0]) && hit[0] > 0) {
      const cik10 = padCik(hit[0]);
      return {
        cik: String(hit[0]),
        cik10,
        ticker: parsed.ticker,
        secTicker: candidate,
        title: hit[1] || "",
        companyUrl: secCompanyUrl(cik10),
      };
    }
  }
  return null;
}

export async function fetchSecEarnings(symbolOrTicker, {
  env = {},
  fetchImpl = fetch,
  now = Date.now(),
  c = null,
  refresh = false,
  timeoutMs = FETCH_TIMEOUT_MS,
  useEdgeCache = fetchImpl === fetch,
} = {}) {
  const parsed = parseUsTicker(symbolOrTicker);
  if (!parsed.isUs) {
    return {
      ok: true,
      status: "unsupported_market",
      market: parsed.market,
      symbol: String(symbolOrTicker || ""),
      entity: null,
      filings: [],
      metrics: [],
      xbrlStatus: "unsupported",
      fetchedAt: new Date(now).toISOString(),
      cached: false,
    };
  }

  const cacheKey = new Request(`https://sec-edgar.internal/radar/v1/${encodeURIComponent(parsed.secTicker)}`);
  if (useEdgeCache && !refresh) {
    try {
      const hit = await edgeCacheMatch(cacheKey);
      if (hit) {
        const cachedData = await hit.json();
        return { ...cachedData, cached: true };
      }
    } catch { /* Fall through to live fetch */ }
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const entity = await resolveSecTicker(symbolOrTicker, { env, fetchImpl, signal: controller.signal, now, c, useEdgeCache });
    if (!entity) {
      const notFoundPayload = {
        ok: true,
        status: "not_found",
        market: "us",
        ticker: parsed.ticker,
        symbol: String(symbolOrTicker || ""),
        entity: null,
        filings: [],
        metrics: [],
        xbrlStatus: "not_found",
        fetchedAt: new Date(now).toISOString(),
        cached: false,
      };
      if (useEdgeCache && c) {
        scheduleEdgeCachePut(c, cacheKey, edgeCacheJsonResponse(notFoundPayload, SEC_NEGATIVE_TTL_SEC));
      }
      return notFoundPayload;
    }

    const subUrl = `https://data.sec.gov/submissions/CIK${entity.cik10}.json`;
    const factsUrl = `https://data.sec.gov/api/xbrl/companyfacts/CIK${entity.cik10}.json`;
    const [subRes, factsRes] = await Promise.allSettled([
      secFetchJson(subUrl, MAX_SUBMISSIONS_BYTES, { env, fetchImpl, signal: controller.signal }),
      secFetchJson(factsUrl, MAX_FACTS_BYTES, { env, fetchImpl, signal: controller.signal }),
    ]);

    if (subRes.status === "rejected") {
      // Rate limit or submissions outage: bubble structured error cleanly.
      throw subRes.reason;
    }

    const submissions = subRes.value;
    const entityName = (typeof submissions?.name === "string" && submissions.name.trim()) ? submissions.name.trim().slice(0, 140) : entity.title;
    const sicDescription = typeof submissions?.sicDescription === "string" ? submissions.sicDescription.trim().slice(0, 120) : "";
    const fiscalYearEnd = typeof submissions?.fiscalYearEnd === "string" ? submissions.fiscalYearEnd.trim().slice(0, 8) : "";
    const filings = extractRecentFilings(submissions, entity.cik10, { limit: 15 });

    let metrics = [];
    let xbrlStatus = "ok";
    if (factsRes.status === "fulfilled") {
      metrics = extractXbrlMetrics(factsRes.value, entity.cik10, filings);
      if (!metrics.length) xbrlStatus = "empty";
    } else if (factsRes.reason?.code === "sec_rate_limited") {
      throw factsRes.reason;
    } else if (factsRes.reason?.code === "sec_not_found") {
      xbrlStatus = "missing";
    } else {
      xbrlStatus = "unavailable";
    }

    const payload = {
      ok: true,
      status: "ok",
      market: "us",
      ticker: parsed.ticker,
      symbol: String(symbolOrTicker || ""),
      entity: {
        ...entity,
        title: entityName,
        sicDescription,
        fiscalYearEnd,
      },
      filings,
      metrics,
      xbrlStatus,
      fetchedAt: new Date(now).toISOString(),
      cached: false,
    };

    if (useEdgeCache && c) {
      if (xbrlStatus === "ok") {
        scheduleEdgeCachePut(c, cacheKey, edgeCacheJsonResponse(payload, RADAR_TTL_SEC));
      } else if (xbrlStatus === "missing" || xbrlStatus === "empty") {
        scheduleEdgeCachePut(c, cacheKey, edgeCacheJsonResponse(payload, SEC_NEGATIVE_TTL_SEC));
      }
    }
    return payload;
  } finally {
    clearTimeout(timer);
  }
}

function valuationDateOf(item, rawRow) {
  const selected = (item.valuations || []).find((v) => v.id === item.selectedValuationId);
  const candidate = selected?.reviewedAt || selected?.updatedAt || rawRow?.updated_at || "";
  return typeof candidate === "string" ? candidate.slice(0, 10) : "";
}

function errorResponse(c, err) {
  if (err instanceof SecUpstreamError) {
    return c.json({ ok: false, status: err.code === "sec_rate_limited" ? "rate_limited" : "upstream_unavailable", error: err.code }, err.status);
  }
  return c.json({ ok: false, status: "upstream_unavailable", error: "sec_unavailable" }, 502);
}

const optNum = (raw) => {
  if (raw === undefined || raw === null || raw === "") return 0;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : 0;
};

async function takeSecQuota(env, uid, key, limit, nowMs) {
  if (!env?.DB || !uid) return true;
  const day = utcToday(nowMs);
  const row = await env.DB.prepare("SELECT value FROM settings WHERE user_id=? AND key=?").bind(uid, key).first();
  const [d, n] = row && typeof row.value === "string" ? row.value.split(":") : [];
  const used = d === day ? Number(n) || 0 : 0;
  if (used >= limit) return false;
  await env.DB.prepare(
    "INSERT INTO settings (user_id,key,value) VALUES (?,?,?) ON CONFLICT(user_id,key) DO UPDATE SET value=excluded.value"
  ).bind(uid, key, `${day}:${used + 1}`).run();
  return true;
}

async function checkSecRateLimit(c, { refresh, dailyLimit, refreshDailyLimit, nowMs }) {
  const uid = c.get("uid");
  if (refresh && !(await takeSecQuota(c.env, uid, SEC_REFRESH_USAGE_KEY, refreshDailyLimit, nowMs))) {
    return c.json({ ok: false, status: "rate_limited", error: "refresh_daily_limit", limit: refreshDailyLimit }, 429);
  }
  if (!(await takeSecQuota(c.env, uid, SEC_USAGE_KEY, dailyLimit, nowMs))) {
    return c.json({ ok: false, status: "rate_limited", error: "daily_limit", limit: dailyLimit }, 429);
  }
  return null;
}

async function lookupMatchedScenarioMode(db, uid, rawSymbolOrTicker) {
  if (!db || !uid) return undefined;
  const parsed = parseUsTicker(rawSymbolOrTicker);
  if (!parsed.isUs) return undefined;
  const candidates = [String(rawSymbolOrTicker || "").trim(), `us${parsed.ticker}`, parsed.ticker, parsed.secTicker];
  const row = await db.prepare(
    "SELECT valuations, selected_valuation_id FROM items WHERE user_id=? AND (LOWER(symbol)=LOWER(?) OR LOWER(symbol)=LOWER(?) OR UPPER(ticker)=UPPER(?) OR UPPER(ticker)=UPPER(?)) LIMIT 1"
  ).bind(uid, candidates[0], candidates[1], candidates[2], candidates[3]).first().catch(() => null);
  if (!row) return undefined;
  const item = rowToItem(row);
  return (item.valuations || []).find((v) => v.id === item.selectedValuationId)?.scenarioMode;
}

export function registerSecEdgar(app, {
  fetchEarnings = fetchSecEarnings,
  now = Date.now,
  dailyLimit = SEC_DAILY_LIMIT,
  refreshDailyLimit = SEC_REFRESH_DAILY_LIMIT,
  onEvaluated = null,
} = {}) {
  // Authenticated per-item SEC earnings radar + valuation assumption calibration
  app.get("/api/my/items/:id/sec-earnings", async (c) => {
    c.header("Cache-Control", "no-store");
    const id = Number(c.req.param("id"));
    if (!Number.isInteger(id) || id <= 0) return c.json({ ok: false, error: "bad item id" }, 400);
    const uid = c.get("uid");
    const row = await c.env.DB.prepare("SELECT * FROM items WHERE id=? AND user_id=?").bind(id, uid).first();
    if (!row) return c.json({ ok: false, error: "not found" }, 404);
    const item = rowToItem(row);
    const price = optNum(c.req.query("price"));
    const refresh = c.req.query("refresh") === "1";
    const nowMs = now();
    const limited = await checkSecRateLimit(c, { refresh, dailyLimit, refreshDailyLimit, nowMs });
    if (limited) return limited;
    const valuedAt = valuationDateOf(item, row);
    try {
      const data = await fetchEarnings(item.symbol || item.ticker, { env: c.env, c, now: nowMs, refresh });
      const selectedCard = (item.valuations || []).find((v) => v.id === item.selectedValuationId);
      const calibration = data.status === "ok"
        ? evaluateEarningsCalibration(data.metrics, data.filings, {
          fairLow: item.fairLow,
          fairHigh: item.fairHigh,
          mos: item.mos,
          ext: item.ext,
          price,
          valuedAt,
          scenarioMode: selectedCard?.scenarioMode,
        })
        : null;
      if (onEvaluated && data.status === "ok" && calibration) {
        const latestAccn = data.filings?.[0]?.accessionNumber || calibration.latestFilingDate || "none";
        await onEvaluated(c.env.DB, uid, {
          itemId: item.id,
          symbol: item.symbol || "",
          status: calibration.status,
          signalKey: `sec:${latestAccn}`,
          sourceKind: "sec",
          latestLabel: calibration.latestFilingForm || "SEC",
          latestDate: calibration.latestFilingDate || "",
          latestUrl: calibration.latestFilingUrl || "",
          valuedAt,
          anomalies: calibration.anomalies || [],
          reasons: calibration.reasons || [],
          newsSignals: null,
        }, { nowIso: new Date(nowMs).toISOString() }).catch(() => {});
      }
      return c.json({
        ...data,
        item: {
          id: item.id,
          ticker: item.ticker,
          name: item.name,
          symbol: item.symbol,
          fairLow: item.fairLow,
          fairHigh: item.fairHigh,
          mos: item.mos,
          ext: item.ext,
          valuedAt,
          price: price || null,
        },
        calibration,
      });
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  // Authenticated direct lookup by US ticker or ValuePort symbol
  app.get("/api/my/sec-earnings/:ticker", async (c) => {
    c.header("Cache-Control", "no-store");
    const raw = String(c.req.param("ticker") || "").trim();
    if (!raw || raw.length > 24 || !/^[A-Za-z0-9.-]+$/.test(raw)) {
      return c.json({ ok: false, error: "bad ticker" }, 400);
    }
    const refresh = c.req.query("refresh") === "1";
    const nowMs = now();
    const limited = await checkSecRateLimit(c, { refresh, dailyLimit, refreshDailyLimit, nowMs });
    if (limited) return limited;
    const rawMode = String(c.req.query("scenarioMode") || "").trim();
    const scenarioMode = (rawMode === "single" || rawMode === "range")
      ? rawMode
      : await lookupMatchedScenarioMode(c.env.DB, c.get("uid"), raw);
    const valuationCtx = {
      fairLow: optNum(c.req.query("fairLow")),
      fairHigh: optNum(c.req.query("fairHigh")),
      mos: optNum(c.req.query("mos")),
      ext: optNum(c.req.query("ext")),
      price: optNum(c.req.query("price")),
      valuedAt: String(c.req.query("valuedAt") || "").trim().slice(0, 10),
      scenarioMode,
    };
    try {
      const data = await fetchEarnings(raw, { env: c.env, c, now: nowMs, refresh });
      const calibration = data.status === "ok"
        ? evaluateEarningsCalibration(data.metrics, data.filings, valuationCtx)
        : null;
      return c.json({ ...data, calibration });
    } catch (err) {
      return errorResponse(c, err);
    }
  });
}
