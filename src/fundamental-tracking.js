// Dynamic fundamental tracking engine:
// - Tracks financial report updates (SEC EDGAR for US; Longbridge/Eastmoney financials for HK/A-shares/US fallback)
//   and source-grounded official/management news (management_research_snapshots / live refresh).
// - Persists per-user/item tracking state in D1 (fundamental_item_states) for fast board badges.
// - Delivers deduplicated daily Webhook digests reusing canonical encrypted webhook config from src/alerts.js.
import { rowToItem } from "./items.js";
import { utcToday } from "./lib/runtime.js";
import { fetchSecEarnings } from "./sec-edgar.js";
import { loadFinancialsForSymbol, getStaticsForSymbols } from "./routes/market.js";
import { fetchManagementResearch } from "./management-research.js";
import { createResearchStore, mergeResearchRefresh } from "./management-research-store.js";
import {
  deliverWebhook,
  decryptWebhook,
  readFundamentalAlertsEnabled,
  readAutoCalibrateEnabled,
} from "./alerts.js";
import { parseUsTicker } from "../public/shared/sec-earnings.js";
import {
  evaluateFundamentalState,
  buildFundamentalAlertMessage,
} from "../public/shared/fundamental-tracking.js";
import {
  autoCalibrateItem,
  revertValuationRevision,
} from "../public/shared/valuation/calibrate.js";

export const FUNDAMENTAL_CHECK_DAILY_LIMIT = 15;
const CHECK_USAGE_KEY = "_fund_check_usage";
const SYMBOL_CONCURRENCY = 2;
const USER_CONCURRENCY = 4;
const SCHEDULED_WEBHOOK_TIMEOUT_MS = 7000;
const MANUAL_MAX_ITEMS = 30;

function isMissingTableError(e) {
  return /no such table/i.test(String((e && e.message) || e || ""));
}

function requestHost(c) {
  try { return new URL(c.req.url).hostname.toLowerCase(); } catch { return ""; }
}

async function runWithConcurrency(list, concurrency, fn) {
  if (!list.length) return;
  let idx = 0;
  const workers = Math.min(Math.max(1, concurrency), list.length);
  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (idx < list.length) {
        const cur = idx++;
        await fn(list[cur]);
      }
    })
  );
}

async function takeDailyQuota(env, uid, limit, nowMs) {
  const day = utcToday(nowMs);
  const row = await env.DB.prepare("SELECT value FROM settings WHERE user_id=? AND key=?").bind(uid, CHECK_USAGE_KEY).first();
  const [d, n] = row && typeof row.value === "string" ? row.value.split(":") : [];
  const used = d === day ? Number(n) || 0 : 0;
  if (used >= limit) return false;
  await env.DB.prepare(
    "INSERT INTO settings (user_id,key,value) VALUES (?,?,?) ON CONFLICT(user_id,key) DO UPDATE SET value=excluded.value"
  ).bind(uid, CHECK_USAGE_KEY, `${day}:${used + 1}`).run();
  return true;
}

function rowToTrackingState(row) {
  let summary = {};
  try { summary = row.summary_json ? JSON.parse(row.summary_json) : {}; } catch { summary = {}; }
  const status = row.status || "aligned";
  const signalKey = row.signal_key || "";
  const acknowledgedKey = row.acknowledged_key || "";
  const pendingReview = status !== "aligned" && (!acknowledgedKey || acknowledgedKey !== signalKey);
  const autoCalibration = summary.autoCalibration && typeof summary.autoCalibration === "object"
    ? summary.autoCalibration
    : null;
  return {
    itemId: row.item_id,
    symbol: row.symbol,
    ticker: row.ticker || "",
    name: row.name || "",
    status,
    signalKey,
    sourceKind: row.source_kind || "",
    latestLabel: row.latest_label || "",
    latestDate: row.latest_date || "",
    latestUrl: row.latest_url || "",
    valuedAt: row.valued_at || "",
    lastCheckedAt: row.last_checked_at || null,
    lastNotifiedKey: row.last_notified_key || "",
    lastNotifiedStatus: row.last_notified_status || "",
    lastNotifiedAt: row.last_notified_at || null,
    acknowledgedKey,
    pendingReview,
    anomalies: Array.isArray(summary.anomalies) ? summary.anomalies : [],
    reasons: Array.isArray(summary.reasons) ? summary.reasons : [],
    newsSignals: Array.isArray(summary.newsSignals) ? summary.newsSignals : [],
    autoCalibration,
  };
}

async function readUserTrackingStates(db, uid) {
  const { results } = await db.prepare(
    `SELECT f.*, i.ticker, i.name
     FROM fundamental_item_states f
     INNER JOIN items i ON i.id = f.item_id AND i.user_id = f.user_id
     WHERE f.user_id=?
     ORDER BY
       CASE WHEN f.status='review_needed' THEN 0 WHEN f.status='watch' THEN 1 ELSE 2 END ASC,
       f.latest_date DESC, f.item_id ASC`
  ).bind(uid).all();
  return (results || []).map(rowToTrackingState);
}

// Best-effort upsert of a single evaluated fundamental state (also called when owner views SEC tab).
export async function upsertFundamentalState(db, uid, state, { nowIso = new Date().toISOString(), notified = false, prevState = null } = {}) {
  if (!db || !uid || !state?.itemId) return;
  let newsSignals = Array.isArray(state.newsSignals) ? state.newsSignals.slice(0, 3) : null;
  let existingParsed = null;
  if (newsSignals === null || state.autoCalibration === undefined) {
    if (prevState && (newsSignals !== null || Array.isArray(prevState.newsSignals))) {
      if (newsSignals === null) newsSignals = prevState.newsSignals.slice(0, 3);
      if (state.autoCalibration === undefined) existingParsed = { autoCalibration: prevState.autoCalibration || null };
    } else {
      try {
        const existing = await db.prepare("SELECT summary_json FROM fundamental_item_states WHERE user_id=? AND item_id=?").bind(uid, state.itemId).first();
        existingParsed = existing?.summary_json ? JSON.parse(existing.summary_json) : null;
        if (newsSignals === null) {
          newsSignals = Array.isArray(existingParsed?.newsSignals) ? existingParsed.newsSignals.slice(0, 3) : [];
        }
      } catch {
        if (newsSignals === null) newsSignals = [];
      }
    }
  }
  const autoCalibration = state.autoCalibration !== undefined
    ? state.autoCalibration
    : (prevState?.autoCalibration ?? existingParsed?.autoCalibration ?? null);
  // Preserve news-driven "watch" status when a SEC-only sync reports "aligned" while retained news has high-signal items.
  let effectiveStatus = state.status || "aligned";
  if (effectiveStatus === "aligned" && newsSignals.some((n) => n?.highSignal)) {
    effectiveStatus = "watch";
  }
  const summaryJson = JSON.stringify({
    anomalies: (state.anomalies || []).slice(0, 6),
    reasons: (state.reasons || []).slice(0, 4),
    newsSignals,
    ...(autoCalibration ? { autoCalibration } : {}),
  });
  const lastNotifiedKey = notified ? state.signalKey : (prevState?.lastNotifiedKey || "");
  const lastNotifiedStatus = notified ? effectiveStatus : (prevState?.lastNotifiedStatus || "");
  const lastNotifiedAt = notified ? nowIso : (prevState?.lastNotifiedAt || null);
  const explicitAck = typeof state.acknowledgedKey === "string" && state.acknowledgedKey !== "";
  const acknowledgedKey = explicitAck ? state.acknowledgedKey : (prevState?.acknowledgedKey || "");
  try {
    await db.prepare(
      `INSERT INTO fundamental_item_states (
        user_id, item_id, symbol, status, signal_key, source_kind, latest_label, latest_date, latest_url,
        summary_json, valued_at, last_checked_at, last_notified_key, last_notified_status, last_notified_at, acknowledged_key
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id, item_id) DO UPDATE SET
        symbol=excluded.symbol,
        status=excluded.status,
        signal_key=excluded.signal_key,
        source_kind=excluded.source_kind,
        latest_label=excluded.latest_label,
        latest_date=excluded.latest_date,
        latest_url=excluded.latest_url,
        summary_json=excluded.summary_json,
        valued_at=excluded.valued_at,
        last_checked_at=excluded.last_checked_at,
        last_notified_key=CASE WHEN ? THEN excluded.last_notified_key ELSE fundamental_item_states.last_notified_key END,
        last_notified_status=CASE WHEN ? THEN excluded.last_notified_status ELSE fundamental_item_states.last_notified_status END,
        last_notified_at=CASE WHEN ? THEN excluded.last_notified_at ELSE fundamental_item_states.last_notified_at END,
        acknowledged_key=CASE WHEN ? THEN excluded.acknowledged_key ELSE fundamental_item_states.acknowledged_key END`
    ).bind(
      uid, state.itemId, state.symbol || "", effectiveStatus, state.signalKey || "",
      state.sourceKind || "", state.latestLabel || "", state.latestDate || "", state.latestUrl || "",
      summaryJson, state.valuedAt || "", nowIso,
      lastNotifiedKey, lastNotifiedStatus, lastNotifiedAt, acknowledgedKey,
      notified ? 1 : 0, notified ? 1 : 0, notified ? 1 : 0, explicitAck ? 1 : 0,
    ).run();
  } catch (e) {
    if (!isMissingTableError(e)) console.error("fundamental state upsert failed:", e && e.message);
  }
}

// Best-effort cleanup when a watchlist item is deleted or its symbol changes.
export async function cleanupItemFundamentalState(db, uid, itemId) {
  try {
    await db.prepare("DELETE FROM fundamental_item_states WHERE user_id=? AND item_id=?").bind(uid, itemId).run();
  } catch { /* ignore if migration not applied yet */ }
}

function buildAutoCalCtx(symbol, statics, bundle) {
  const s = statics || {};
  const isUs = parseUsTicker(symbol).isUs;
  const currency = s.currency || (isUs ? "USD" : /^hk/i.test(symbol || "") ? "HKD" : "CNY");
  const ttm = bundle?.dividends?.ttm;
  const dpsTtm = typeof ttm === "number" && Number.isFinite(ttm)
    ? ttm
    : (ttm && typeof ttm.perShare === "number" && Number.isFinite(ttm.perShare) ? ttm.perShare : undefined);
  const shares = Number(s.totalShares) || 0;
  const epsTtm = parseFloat(s.epsTtm);
  const bps = parseFloat(s.bps);
  return {
    currency,
    ...(shares > 0 ? { shares } : {}),
    ...(Number.isFinite(epsTtm) && epsTtm > 0 ? { epsTtm } : {}),
    ...(Number.isFinite(bps) && bps > 0 ? { bps } : {}),
    ...(dpsTtm !== undefined ? { dpsTtm } : {}),
    ...(Number.isFinite(bundle?.latest?.netDebt) ? { netDebt: bundle.latest.netDebt } : {}),
  };
}

export function registerFundamentalTracking(app, {
  fetchSec = fetchSecEarnings,
  loadFinancials = loadFinancialsForSymbol,
  loadStatics = getStaticsForSymbols,
  fetchResearch = fetchManagementResearch,
  fetchImpl = fetch,
  now = Date.now,
  checkDailyLimit = FUNDAMENTAL_CHECK_DAILY_LIMIT,
} = {}) {
  // Fetch symbol-level public fundamental sources once (shared across users in daily cron).
  async function fetchSymbolBundle(env, symbol, name, { nowMs, refresh = false, c = null } = {}) {
    const parsed = parseUsTicker(symbol);
    let secData = null;
    let annualRes = null;
    let quarterRes = null;
    let managementResearch = null;

    if (parsed.isUs) {
      try {
        secData = await fetchSec(symbol, { env, now: nowMs, c, refresh });
      } catch {
        secData = null;
      }
    }

    // Load annual financials across all markets (provides 3Y CAGR/margins/dividends for auto-calibration),
    // plus quarterly financials for non-US symbols or US symbols where SEC XBRL was unavailable.
    const needQuarter = !parsed.isUs || !secData || secData.status !== "ok" || !secData.metrics?.length;
    const [ann, qtr] = await Promise.all([
      loadFinancials(env, symbol, "annual").catch(() => null),
      needQuarter ? loadFinancials(env, symbol, "quarter").catch(() => null) : Promise.resolve(null),
    ]);
    annualRes = ann;
    quarterRes = qtr;

    // Source-grounded official IR / earnings news: prefer fresh D1 snapshot; merge refreshes to preserve official IR docs.
    const store = createResearchStore(env.DB);
    try {
      const stored = store ? await store.load(symbol, nowMs) : null;
      if (stored && !refresh && nowMs < stored.refreshAfter) {
        managementResearch = stored.research;
      } else {
        const live = await fetchResearch(env, symbol, name || "", {
          now: nowMs,
          knownSite: stored?.research?.officialSite,
          documentStore: store,
        }).catch(() => null);
        if (stored) {
          const merged = mergeResearchRefresh(stored.research, live);
          managementResearch = merged.research || stored.research;
          if (merged.research && (!merged.failed || live?.status === "ok")) {
            await store.save(symbol, merged.research, nowMs, merged.failed);
          } else {
            await store.failRefresh(symbol, nowMs);
          }
        } else if (live && live.status === "ok") {
          managementResearch = live;
          if (store) await store.save(symbol, live, nowMs, false);
        }
      }
    } catch {
      managementResearch = null;
    }

    return {
      secData,
      annualFinancials: annualRes?.financials || null,
      quarterFinancials: quarterRes?.financials || null,
      latest: annualRes?.latest || null,
      dividends: annualRes?.dividends || null,
      financialsSource: annualRes?.financialsSource || quarterRes?.financialsSource || "",
      managementResearch,
    };
  }

  async function evaluateAndPersistForUser(env, uid, {
    items,
    bundleBySymbol,
    staticsBySymbol = {},
    board = null,
    configRow = null,
    notify = false,
    force = false,
    nowMs = now(),
    selfHost = "",
    timeoutMs = SCHEDULED_WEBHOOK_TIMEOUT_MS,
  } = {}) {
    const nowIso = new Date(nowMs).toISOString();
    let prevRows = [];
    try {
      prevRows = await readUserTrackingStates(env.DB, uid);
    } catch (e) {
      if (isMissingTableError(e)) {
        return { ok: false, error: "fundamental_storage_unavailable", states: [], triggered: [], autoUpdated: [], delivered: false };
      }
      throw e;
    }
    const prevMap = new Map(prevRows.map((r) => [r.itemId, r]));
    const autoCalOn = await readAutoCalibrateEnabled(env.DB, uid);
    const lang = configRow?.lang === "en" ? "en" : "zh";

    const evaluated = [];
    const toNotify = [];
    const autoUpdated = [];
    for (const item of items) {
      if (!item?.symbol) continue;
      const bundle = bundleBySymbol.get(item.symbol);
      if (!bundle) continue;
      const prevState = prevMap.get(item.id) || null;
      const state = evaluateFundamentalState({
        item,
        secData: bundle.secData,
        annualFinancials: bundle.annualFinancials,
        quarterFinancials: bundle.quarterFinancials,
        financialsSource: bundle.financialsSource,
        managementResearch: bundle.managementResearch,
        valuedAt: item.updatedAt || "",
        prevState,
        nowMs,
      });

      // Automatically update selected valuation card (base facts + 50% damped assumptions) with immutable revision log
      if (autoCalOn && state.pendingReview && item.selectedValuationId) {
        const ctx = buildAutoCalCtx(item.symbol, staticsBySymbol[item.symbol], bundle);
        const cal = autoCalibrateItem({
          item,
          ctx,
          annualFinancials: bundle.annualFinancials,
          secData: bundle.secData,
          dividends: bundle.dividends,
          financialsSource: bundle.financialsSource,
          signalKey: state.signalKey,
          latestLabel: state.latestLabel,
          latestDate: state.latestDate,
          includeAssumptions: true,
          lang,
          at: nowIso,
        });
        if (cal.updated) {
          await env.DB.prepare(
            "UPDATE items SET fair_low=?, fair_high=?, valuations=?, updated_at=? WHERE id=? AND user_id=?"
          ).bind(cal.fairLow, cal.fairHigh, JSON.stringify(cal.nextValuations), nowIso, item.id, uid).run();

          const acRecord = {
            revisionId: cal.revision.id || "",
            cardId: cal.cardId,
            at: nowIso,
            low: cal.revision.low,
            high: cal.revision.high,
            nextLow: cal.revision.nextLow,
            nextHigh: cal.revision.nextHigh,
            deltaMidPct: cal.deltaMidPct,
            scenarioMode: cal.revision.scenarioMode,
            reason: cal.revision.reason,
            changes: cal.revision.changes,
            dismissed: false,
            revertedAt: null,
          };
          state.autoCalibration = acRecord;
          state.acknowledgedKey = state.signalKey;
          state.pendingReview = false;
          state.valuedAt = nowIso.slice(0, 10);
          autoUpdated.push({
            itemId: item.id,
            symbol: item.symbol,
            ticker: item.ticker,
            name: item.name,
            cardId: cal.cardId,
            fairLow: cal.fairLow,
            fairHigh: cal.fairHigh,
            valuations: cal.nextValuations,
            revision: cal.revision,
            deltaMidPct: cal.deltaMidPct,
          });
        }
      }

      evaluated.push({ state, prevState });
      if (state.shouldNotify) toNotify.push(state);
    }

    let delivered = false;
    let deliveryError = null;
    const fundAlertsOn = force || (await readFundamentalAlertsEnabled(env.DB, uid));
    if (notify && toNotify.length > 0 && configRow?.webhook_enc && fundAlertsOn && (Boolean(configRow.enabled) || force)) {
      let webhookUrl = null;
      try {
        webhookUrl = await decryptWebhook(env, uid, configRow, { selfHost });
      } catch {
        deliveryError = "webhook_unreadable";
      }
      if (webhookUrl) {
        const payload = buildFundamentalAlertMessage(toNotify, { board, lang, triggeredAt: nowIso });
        const res = await deliverWebhook(webhookUrl, payload, fetchImpl, { timeoutMs, selfHost });
        if (res.ok) delivered = true;
        else deliveryError = res.error;
      }
    }

    for (const { state, prevState } of evaluated) {
      const wasNotified = delivered && state.shouldNotify;
      await upsertFundamentalState(env.DB, uid, state, { nowIso, notified: wasNotified, prevState });
    }

    const freshStates = await readUserTrackingStates(env.DB, uid).catch(() => []);
    return {
      ok: !deliveryError,
      ...(deliveryError ? { error: deliveryError } : {}),
      checked: evaluated.length,
      triggered: toNotify,
      autoUpdated,
      delivered,
      checkedAt: nowIso,
      states: freshStates,
    };
  }

  // Fast read of persisted fundamental tracking states for owner's watchlist board badges & radar strip.
  app.get("/api/my/fundamentals/tracking", async (c) => {
    c.header("Cache-Control", "no-store");
    const uid = c.get("uid");
    try {
      const [states, autoCalibrate] = await Promise.all([
        readUserTrackingStates(c.env.DB, uid),
        readAutoCalibrateEnabled(c.env.DB, uid),
      ]);
      const pending = states.filter((s) => s.pendingReview);
      const recentAuto = states.filter((s) => s.autoCalibration && !s.autoCalibration.dismissed && !s.autoCalibration.revertedAt);
      const lastCheckedAt = states.reduce((latest, s) => (!latest || (s.lastCheckedAt && s.lastCheckedAt > latest) ? s.lastCheckedAt : latest), null);
      return c.json({
        states,
        autoCalibrate,
        summary: {
          total: states.length,
          reviewNeeded: pending.filter((s) => s.status === "review_needed").length,
          watch: pending.filter((s) => s.status === "watch").length,
          pendingCount: pending.length,
          autoUpdatedCount: recentAuto.length,
          lastCheckedAt,
        },
      });
    } catch (e) {
      if (isMissingTableError(e)) {
        return c.json({
          states: [],
          autoCalibrate: true,
          summary: { total: 0, reviewNeeded: 0, watch: 0, pendingCount: 0, autoUpdatedCount: 0, lastCheckedAt: null },
          migrationPending: true,
        });
      }
      throw e;
    }
  });

  // Manual watchlist fundamental & news scan (optional itemId, notify, refresh).
  app.post("/api/my/fundamentals/tracking/check", async (c) => {
    c.header("Cache-Control", "no-store");
    const uid = c.get("uid");
    const body = await c.req.json().catch(() => ({}));
    const nowMs = now();
    const itemId = Number.isInteger(Number(body?.itemId)) && Number(body.itemId) > 0 ? Number(body.itemId) : null;
    // Allow force-refresh only on single-item scans so bulk checks cannot bypass SEC edge-cache quotas.
    const refresh = body?.refresh === true && itemId !== null;
    const notify = body?.notify === true;
    const force = body?.force === true;

    if (!(await takeDailyQuota(c.env, uid, checkDailyLimit, nowMs))) {
      return c.json({ ok: false, error: "rate_limit", limit: checkDailyLimit }, 429);
    }

    const [userRow, itemRes, cfgRow] = await Promise.all([
      c.env.DB.prepare("SELECT board_slug, board_name FROM users WHERE id=?").bind(uid).first(),
      itemId
        ? c.env.DB.prepare("SELECT * FROM items WHERE user_id=? AND id=?").bind(uid, itemId).all()
        : c.env.DB.prepare("SELECT * FROM items WHERE user_id=? ORDER BY sort_order ASC, id ASC").bind(uid).all(),
      c.env.DB.prepare("SELECT * FROM alert_configs WHERE user_id=?").bind(uid).first().catch(() => null),
    ]);
    const items = (itemRes.results || []).map((r) => ({ ...rowToItem(r), updatedAt: r.updated_at || "" })).slice(0, MANUAL_MAX_ITEMS);
    if (itemId && !items.length) return c.json({ ok: false, error: "not found" }, 404);

    const uniqueSymbols = [...new Map(items.filter((i) => i.symbol).map((i) => [i.symbol, i.name || i.ticker])).entries()];
    const bundleBySymbol = new Map();
    const [staticsBySymbol] = await Promise.all([
      loadStatics(c.env, uniqueSymbols.map(([s]) => s)).catch(() => ({})),
      runWithConcurrency(uniqueSymbols, SYMBOL_CONCURRENCY, async ([symbol, name]) => {
        const bundle = await fetchSymbolBundle(c.env, symbol, name, { nowMs, refresh, c });
        bundleBySymbol.set(symbol, bundle);
      }),
    ]);

    const result = await evaluateAndPersistForUser(c.env, uid, {
      items,
      bundleBySymbol,
      staticsBySymbol: staticsBySymbol || {},
      board: userRow ? { slug: userRow.board_slug, name: userRow.board_name } : null,
      configRow: cfgRow,
      notify,
      force,
      nowMs,
      selfHost: requestHost(c),
    });

    if (result.error === "fundamental_storage_unavailable") {
      return c.json({ ok: false, error: result.error }, 503);
    }
    return c.json(result, result.ok ? 200 : 502);
  });

  // Acknowledge a tracked fundamental signal or dismiss an auto-update notice on the board.
  app.post("/api/my/fundamentals/tracking/:itemId/ack", async (c) => {
    c.header("Cache-Control", "no-store");
    const uid = c.get("uid");
    const itemId = Number(c.req.param("itemId"));
    if (!Number.isInteger(itemId) || itemId <= 0) return c.json({ ok: false, error: "bad item id" }, 400);
    const body = await c.req.json().catch(() => ({}));
    const explicitKey = typeof body?.signalKey === "string" ? body.signalKey.slice(0, 120) : "";
    const dismissAutoUpdate = body?.dismissAutoUpdate === true;
    try {
      const row = await c.env.DB.prepare(
        "SELECT signal_key, summary_json FROM fundamental_item_states WHERE user_id=? AND item_id=?"
      ).bind(uid, itemId).first();
      if (!row) return c.json({ ok: true, acknowledged: false });
      const ackKey = explicitKey || row.signal_key || "";
      if (dismissAutoUpdate) {
        let summary = {};
        try { summary = row.summary_json ? JSON.parse(row.summary_json) : {}; } catch { summary = {}; }
        if (summary.autoCalibration && typeof summary.autoCalibration === "object") {
          summary.autoCalibration = { ...summary.autoCalibration, dismissed: true };
        }
        await c.env.DB.prepare(
          "UPDATE fundamental_item_states SET acknowledged_key=?, summary_json=? WHERE user_id=? AND item_id=?"
        ).bind(ackKey, JSON.stringify(summary), uid, itemId).run();
      } else {
        await c.env.DB.prepare(
          "UPDATE fundamental_item_states SET acknowledged_key=? WHERE user_id=? AND item_id=?"
        ).bind(ackKey, uid, itemId).run();
      }
      return c.json({ ok: true, acknowledged: true, acknowledgedKey: ackKey, dismissed: dismissAutoUpdate });
    } catch (e) {
      if (isMissingTableError(e)) return c.json({ ok: true, acknowledged: false, migrationPending: true });
      throw e;
    }
  });

  // 1-click lossless rollback of a calibration revision, appending an immutable "revert" entry to history.
  app.post("/api/my/fundamentals/tracking/:itemId/revert", async (c) => {
    c.header("Cache-Control", "no-store");
    const uid = c.get("uid");
    const itemId = Number(c.req.param("itemId"));
    if (!Number.isInteger(itemId) || itemId <= 0) return c.json({ ok: false, error: "bad item id" }, 400);
    const body = await c.req.json().catch(() => ({}));
    const cardId = typeof body?.cardId === "string" ? body.cardId.slice(0, 80) : "";
    const revisionId = typeof body?.revisionId === "string" ? body.revisionId.slice(0, 80) : "";
    const lang = body?.lang === "en" ? "en" : "zh";

    const row = await c.env.DB.prepare("SELECT * FROM items WHERE id=? AND user_id=?").bind(itemId, uid).first();
    if (!row) return c.json({ ok: false, error: "not found" }, 404);
    const item = rowToItem(row);
    const nowIso = new Date(now()).toISOString();

    const rev = revertValuationRevision({ item, cardId, revisionId, at: nowIso, lang });
    if (!rev.ok) return c.json({ ok: false, error: rev.error }, 400);

    await c.env.DB.prepare(
      "UPDATE items SET fair_low=?, fair_high=?, valuations=?, updated_at=? WHERE id=? AND user_id=?"
    ).bind(rev.fairLow, rev.fairHigh, JSON.stringify(rev.nextValuations), nowIso, itemId, uid).run();

    // Update tracking state summary if this revision was the tracked auto-calibration
    try {
      const fRow = await c.env.DB.prepare(
        "SELECT signal_key, summary_json FROM fundamental_item_states WHERE user_id=? AND item_id=?"
      ).bind(uid, itemId).first();
      if (fRow) {
        let summary = {};
        try { summary = fRow.summary_json ? JSON.parse(fRow.summary_json) : {}; } catch { summary = {}; }
        if (summary.autoCalibration && (!rev.revertedId || !summary.autoCalibration.revisionId || summary.autoCalibration.revisionId === rev.revertedId)) {
          summary.autoCalibration = { ...summary.autoCalibration, revertedAt: nowIso, dismissed: true };
        }
        await c.env.DB.prepare(
          "UPDATE fundamental_item_states SET acknowledged_key=?, summary_json=? WHERE user_id=? AND item_id=?"
        ).bind(fRow.signal_key || "", JSON.stringify(summary), uid, itemId).run();
      }
    } catch { /* best effort if tracking table unavailable */ }

    const updatedItem = { ...item, fairLow: rev.fairLow, fairHigh: rev.fairHigh, valuations: rev.nextValuations };
    return c.json({ ok: true, item: updatedItem, revertRevision: rev.revertRevision });
  });

  // Daily background runner: scans watchlist fundamentals & source-grounded news across active alert & auto-calibrate users,
  // deduplicates symbol fetches across users, auto-calibrates eligible cards with revision logs, persists D1 states, and sends Webhook digests.
  async function runDaily(env, { nowMs = now(), concurrency = USER_CONCURRENCY } = {}) {
    // Fail fast before external SEC/financial/news fetches if the tracking migration has not been applied yet.
    try {
      await env.DB.prepare("SELECT 1 FROM fundamental_item_states LIMIT 1").first();
    } catch (e) {
      if (isMissingTableError(e)) {
        return { checkedUsers: 0, checkedSymbols: 0, sentUsers: 0, autoUpdatedItems: 0, failedUsers: 0, triggeredItems: 0, skipped: true };
      }
      throw e;
    }

    let configs = [];
    try {
      const res = await env.DB.prepare(
        "SELECT * FROM alert_configs WHERE enabled=1 AND webhook_enc IS NOT NULL"
      ).all();
      configs = res.results || [];
    } catch (e) {
      if (isMissingTableError(e)) {
        return { checkedUsers: 0, checkedSymbols: 0, sentUsers: 0, autoUpdatedItems: 0, failedUsers: 0, triggeredItems: 0, skipped: true };
      }
      throw e;
    }

    // Also include users who have selected valuation cards eligible for default-on auto-calibration (even without Webhook)
    const configByUid = new Map(configs.map((c) => [c.user_id, c]));
    let autoUserIds = [];
    try {
      const uRes = await env.DB.prepare(
        "SELECT DISTINCT user_id FROM items WHERE selected_valuation_id IS NOT NULL AND selected_valuation_id != ''"
      ).all();
      autoUserIds = (uRes.results || []).map((r) => r.user_id);
    } catch { /* ignore */ }

    const candidateUids = [...new Set([...configByUid.keys(), ...autoUserIds])];
    if (!candidateUids.length) {
      return { checkedUsers: 0, checkedSymbols: 0, sentUsers: 0, autoUpdatedItems: 0, failedUsers: 0, triggeredItems: 0 };
    }

    const userWork = [];
    const symbolMap = new Map();
    let failedUsers = 0;

    for (const uid of candidateUids) {
      const cfgRow = configByUid.get(uid) || null;
      try {
        const [alertsOn, autoOn] = await Promise.all([
          readFundamentalAlertsEnabled(env.DB, uid),
          readAutoCalibrateEnabled(env.DB, uid),
        ]);
        const wantsAlerts = Boolean(cfgRow) && alertsOn;
        const hasSelectedCard = autoUserIds.includes(uid);
        const wantsAuto = hasSelectedCard && autoOn;
        if (!wantsAlerts && !wantsAuto) continue;

        const [userRow, itemRes] = await Promise.all([
          env.DB.prepare("SELECT board_slug, board_name FROM users WHERE id=?").bind(uid).first(),
          env.DB.prepare("SELECT * FROM items WHERE user_id=? ORDER BY sort_order ASC, id ASC").bind(uid).all(),
        ]);
        const items = (itemRes.results || []).map((r) => ({ ...rowToItem(r), updatedAt: r.updated_at || "" }));
        for (const it of items) {
          if (it.symbol && !symbolMap.has(it.symbol)) symbolMap.set(it.symbol, it.name || it.ticker);
        }
        userWork.push({
          uid,
          configRow: cfgRow,
          board: userRow ? { slug: userRow.board_slug, name: userRow.board_name } : null,
          items,
        });
      } catch (e) {
        failedUsers++;
        console.error("scheduled fundamental preload failed for user", uid, e && e.message);
      }
    }

    const bundleBySymbol = new Map();
    const [staticsBySymbol] = await Promise.all([
      loadStatics(env, [...symbolMap.keys()]).catch(() => ({})),
      runWithConcurrency([...symbolMap.entries()], SYMBOL_CONCURRENCY, async ([symbol, name]) => {
        try {
          const bundle = await fetchSymbolBundle(env, symbol, name, { nowMs, refresh: false });
          bundleBySymbol.set(symbol, bundle);
        } catch (e) {
          console.error("scheduled fundamental symbol fetch failed:", symbol, e && e.message);
        }
      }),
    ]);

    let checkedUsers = 0, sentUsers = 0, triggeredItems = 0, autoUpdatedItems = 0;
    await runWithConcurrency(userWork, concurrency, async (u) => {
      checkedUsers++;
      try {
        const res = await evaluateAndPersistForUser(env, u.uid, {
          items: u.items,
          bundleBySymbol,
          staticsBySymbol: staticsBySymbol || {},
          board: u.board,
          configRow: u.configRow,
          notify: true,
          nowMs,
          timeoutMs: SCHEDULED_WEBHOOK_TIMEOUT_MS,
        });
        triggeredItems += res.triggered.length;
        autoUpdatedItems += (res.autoUpdated || []).length;
        if (res.delivered) sentUsers++;
        if (!res.ok) failedUsers++;
      } catch (e) {
        failedUsers++;
        console.error("scheduled fundamental check failed for user", u.uid, e && e.message);
      }
    });

    return {
      checkedUsers,
      checkedSymbols: bundleBySymbol.size,
      sentUsers,
      autoUpdatedItems,
      failedUsers,
      triggeredItems,
    };
  }

  return { runDaily };
}
