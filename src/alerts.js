// Valuation-zone active alerts: per-user encrypted webhook config, manual & scheduled evaluation,
// cooldown deduplication state, and SSRF-safe webhook delivery.
import { encryptJson, decryptJson } from "./crypto.js";
import { rowToItem } from "./items.js";
import {
  DEFAULT_ALERT_ZONES,
  DEFAULT_COOLDOWN_HOURS,
  normalizeAlertZones,
  validateWebhookUrl,
  maskWebhookUrl,
  validateAlertConfigInput,
  evaluateValuationAlerts,
  commitAlertStates,
  buildAlertMessage,
  formatWebhookPayload,
} from "../public/shared/valuation-alerts.js";

const QUOTE_CHUNK_SIZE = 50;
const WEBHOOK_TIMEOUT_MS = 10000;
const alertContext = (uid) => `alerts:${uid}`;

function parseZones(raw) {
  try {
    const parsed = JSON.parse(raw || "[]");
    const clean = normalizeAlertZones(parsed);
    return clean.length ? clean : [...DEFAULT_ALERT_ZONES];
  } catch {
    return [...DEFAULT_ALERT_ZONES];
  }
}

function rowToConfig(row) {
  if (!row) {
    return {
      enabled: false,
      zones: [...DEFAULT_ALERT_ZONES],
      cooldownHours: DEFAULT_COOLDOWN_HOURS,
      lang: "zh",
      webhookConfigured: false,
      webhookHint: "",
      lastCheckAt: null,
      lastSentAt: null,
      lastError: null,
      updatedAt: null,
    };
  }
  return {
    enabled: Boolean(row.enabled),
    zones: parseZones(row.zones_json),
    cooldownHours: Number(row.cooldown_hours) || DEFAULT_COOLDOWN_HOURS,
    lang: row.lang === "en" ? "en" : "zh",
    webhookConfigured: Boolean(row.webhook_enc),
    webhookHint: row.webhook_hint || "",
    lastCheckAt: row.last_check_at || null,
    lastSentAt: row.last_sent_at || null,
    lastError: row.last_error || null,
    updatedAt: row.updated_at || null,
  };
}

function rowToState(row) {
  return {
    itemId: row.item_id,
    symbol: row.symbol,
    ticker: row.ticker || "",
    name: row.name || "",
    lastZone: row.last_zone || null,
    lastPrice: row.last_price ?? null,
    lastAlertZone: row.last_alert_zone || null,
    lastAlertAt: row.last_alert_at || null,
    updatedAt: row.updated_at || null,
  };
}

async function readConfigRow(db, uid) {
  return db.prepare("SELECT * FROM alert_configs WHERE user_id=?").bind(uid).first();
}

async function readStates(db, uid) {
  const { results } = await db.prepare(
    `SELECT s.item_id, s.symbol, i.ticker, i.name, s.last_zone, s.last_price, s.last_alert_zone, s.last_alert_at, s.updated_at
     FROM alert_item_states s
     LEFT JOIN items i ON i.id = s.item_id AND i.user_id = s.user_id
     WHERE s.user_id=?
     ORDER BY s.updated_at DESC, s.item_id ASC`
  ).bind(uid).all();
  return (results || []).map(rowToState);
}

async function decryptWebhook(env, uid, row) {
  if (!row || !row.webhook_enc) return null;
  const obj = await decryptJson(env.CREDENTIALS_KEY, row.webhook_enc, alertContext(uid));
  const clean = validateWebhookUrl(obj?.webhookUrl);
  if (!clean) throw new Error("invalid_stored_webhook");
  return clean;
}

async function persistStates(db, uid, states) {
  if (!states.length) return;
  const stmts = states.map((s) =>
    db.prepare(
      `INSERT INTO alert_item_states (user_id, item_id, symbol, last_zone, last_price, last_alert_zone, last_alert_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id, item_id) DO UPDATE SET
         symbol=excluded.symbol,
         last_zone=excluded.last_zone,
         last_price=excluded.last_price,
         last_alert_zone=excluded.last_alert_zone,
         last_alert_at=excluded.last_alert_at,
         updated_at=excluded.updated_at`
    ).bind(uid, s.itemId, s.symbol, s.lastZone, s.lastPrice, s.lastAlertZone, s.lastAlertAt, s.updatedAt)
  );
  await db.batch(stmts);
}

// Deliver a single webhook notification safely (HTTPS public host, no redirects, bounded timeout).
export async function deliverWebhook(webhookUrl, eventPayload, fetchImpl = fetch) {
  const cleanUrl = validateWebhookUrl(webhookUrl);
  if (!cleanUrl) return { ok: false, status: 0, error: "invalid_webhook_url", ms: 0 };
  const body = JSON.stringify(formatWebhookPayload(cleanUrl, eventPayload));
  const started = Date.now();
  let res;
  try {
    res = await fetchImpl(cleanUrl, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
      headers: {
        "content-type": "application/json",
        "user-agent": "ValuePort-Alerts/1.0",
      },
      body,
    });
  } catch {
    return { ok: false, status: 0, error: "webhook_network_error", ms: Date.now() - started };
  }
  const ms = Date.now() - started;
  await res.body?.cancel().catch(() => {});
  if (res.status >= 300 && res.status < 400) {
    return { ok: false, status: res.status, error: "webhook_redirect_blocked", ms };
  }
  if (res.status < 200 || res.status >= 300) {
    return { ok: false, status: res.status, error: `webhook_http_${res.status}`, ms };
  }
  return { ok: true, status: res.status, ms };
}

async function fetchQuotesChunked(env, getQuotes, symbols) {
  const quotes = {};
  for (let i = 0; i < symbols.length; i += QUOTE_CHUNK_SIZE) {
    const chunk = symbols.slice(i, i + QUOTE_CHUNK_SIZE);
    const res = await getQuotes(env, chunk);
    Object.assign(quotes, res?.quotes || {});
  }
  return quotes;
}

// Best-effort cleanup when a watchlist item is deleted.
export async function cleanupItemAlertState(db, uid, itemId) {
  try {
    await db.prepare("DELETE FROM alert_item_states WHERE user_id=? AND item_id=?").bind(uid, itemId).run();
  } catch { /* ignore if alerts migration has not been applied yet */ }
}

export function registerAlerts(app, { getQuotes, fetchImpl = fetch } = {}) {
  async function evaluateForUser(env, uid, { configRow, board, items, quotes, dryRun = false, nowMs = Date.now() } = {}) {
    const cfg = rowToConfig(configRow);
    const states = await readStates(env.DB, uid);
    const evalResult = evaluateValuationAlerts({
      items,
      quotes,
      zones: cfg.zones,
      cooldownHours: cfg.cooldownHours,
      states,
      now: nowMs,
    });
    const nowIso = new Date(nowMs).toISOString();

    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        delivered: false,
        evaluated: evalResult.evaluated,
        skipped: evalResult.skipped,
        inTarget: evalResult.inTarget,
        triggered: evalResult.triggered,
        suppressed: evalResult.suppressed,
      };
    }

    let delivered = false;
    let deliveryError = null;
    let deliveryStatus = null;
    let deliveryReason = null;

    if (evalResult.triggered.length > 0) {
      if (!configRow || !configRow.webhook_enc) {
        deliveryReason = "webhook_not_configured";
      } else {
        let webhookUrl;
        try {
          webhookUrl = await decryptWebhook(env, uid, configRow);
        } catch {
          deliveryError = "webhook_unreadable";
        }
        if (webhookUrl) {
          const eventPayload = buildAlertMessage(evalResult.triggered, {
            board,
            lang: cfg.lang,
            triggeredAt: nowIso,
          });
          const res = await deliverWebhook(webhookUrl, eventPayload, fetchImpl);
          deliveryStatus = res.status;
          if (res.ok) {
            delivered = true;
          } else {
            deliveryError = res.error;
          }
        }
      }
    }

    const committed = commitAlertStates(evalResult.nextStates, delivered, nowIso);
    await persistStates(env.DB, uid, committed);

    if (configRow) {
      await env.DB.prepare(
        `UPDATE alert_configs
         SET last_check_at=?, last_sent_at=CASE WHEN ? THEN ? ELSE last_sent_at END, last_error=?, updated_at=?
         WHERE user_id=?`
      ).bind(nowIso, delivered ? 1 : 0, nowIso, deliveryError, nowIso, uid).run();
    }

    return {
      ok: !deliveryError,
      dryRun: false,
      delivered,
      ...(deliveryReason ? { reason: deliveryReason } : {}),
      ...(deliveryError ? { error: deliveryError } : {}),
      ...(deliveryStatus !== null ? { status: deliveryStatus } : {}),
      evaluated: evalResult.evaluated,
      skipped: evalResult.skipped,
      inTarget: evalResult.inTarget,
      triggered: evalResult.triggered,
      suppressed: evalResult.suppressed,
      checkedAt: nowIso,
    };
  }

  app.get("/api/my/alerts", async (c) => {
    c.header("Cache-Control", "no-store");
    const uid = c.get("uid");
    const [row, states] = await Promise.all([
      readConfigRow(c.env.DB, uid),
      readStates(c.env.DB, uid),
    ]);
    return c.json({ config: rowToConfig(row), states });
  });

  app.put("/api/my/alerts", async (c) => {
    c.header("Cache-Control", "no-store");
    const uid = c.get("uid");
    const body = await c.req.json().catch(() => null);
    const existingRow = await readConfigRow(c.env.DB, uid);
    const existingCfg = rowToConfig(existingRow);
    const v = validateAlertConfigInput(body, existingCfg);
    if (!v.ok) return c.json({ ok: false, error: v.error }, 400);

    const { enabled, zones, cooldownHours, lang, webhookAction, webhookUrl } = v.value;
    let webhookEnc = existingRow ? existingRow.webhook_enc : null;
    let webhookHint = existingRow ? (existingRow.webhook_hint || "") : "";

    if (webhookAction === "clear") {
      webhookEnc = null;
      webhookHint = "";
    } else if (webhookAction === "set") {
      try {
        webhookEnc = await encryptJson(c.env.CREDENTIALS_KEY, { webhookUrl }, alertContext(uid));
      } catch {
        return c.json({ ok: false, error: "alert_storage_unavailable" }, 503);
      }
      webhookHint = maskWebhookUrl(webhookUrl);
    }

    const nowIso = new Date().toISOString();
    await c.env.DB.prepare(
      `INSERT INTO alert_configs (user_id, enabled, zones_json, cooldown_hours, webhook_enc, webhook_hint, lang, last_error, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         enabled=excluded.enabled,
         zones_json=excluded.zones_json,
         cooldown_hours=excluded.cooldown_hours,
         webhook_enc=excluded.webhook_enc,
         webhook_hint=excluded.webhook_hint,
         lang=excluded.lang,
         last_error=NULL,
         updated_at=excluded.updated_at`
    ).bind(uid, enabled ? 1 : 0, JSON.stringify(zones), cooldownHours, webhookEnc, webhookHint, lang, nowIso).run();

    const updated = await readConfigRow(c.env.DB, uid);
    return c.json({ ok: true, config: rowToConfig(updated) });
  });

  app.post("/api/my/alerts/test", async (c) => {
    c.header("Cache-Control", "no-store");
    const uid = c.get("uid");
    const body = await c.req.json().catch(() => ({}));
    const existingRow = await readConfigRow(c.env.DB, uid);
    const existingCfg = rowToConfig(existingRow);

    let webhookUrl = null;
    if (typeof body?.webhookUrl === "string" && body.webhookUrl.trim() !== "") {
      webhookUrl = validateWebhookUrl(body.webhookUrl);
      if (!webhookUrl) return c.json({ ok: false, error: "invalid_webhook_url" }, 400);
    } else if (existingRow?.webhook_enc) {
      try {
        webhookUrl = await decryptWebhook(c.env, uid, existingRow);
      } catch {
        return c.json({ ok: false, error: "webhook_unreadable" }, 503);
      }
    } else {
      return c.json({ ok: false, error: "webhook_not_configured" }, 400);
    }

    const user = await c.env.DB.prepare("SELECT board_slug, board_name FROM users WHERE id=?").bind(uid).first();
    const lang = body?.lang === "en" || body?.lang === "zh" ? body.lang : existingCfg.lang;
    const payload = buildAlertMessage([], {
      board: user ? { slug: user.board_slug, name: user.board_name } : null,
      lang,
      isTest: true,
    });
    const res = await deliverWebhook(webhookUrl, payload, fetchImpl);
    if (!res.ok) return c.json({ ok: false, error: res.error, status: res.status }, 502);
    return c.json({ ok: true, status: res.status, ms: res.ms });
  });

  app.post("/api/my/alerts/check", async (c) => {
    c.header("Cache-Control", "no-store");
    const uid = c.get("uid");
    const body = await c.req.json().catch(() => ({}));
    const dryRun = body?.dryRun === true;

    const [configRow, userRow, itemRows] = await Promise.all([
      readConfigRow(c.env.DB, uid),
      c.env.DB.prepare("SELECT board_slug, board_name FROM users WHERE id=?").bind(uid).first(),
      c.env.DB.prepare("SELECT * FROM items WHERE user_id=? ORDER BY sort_order ASC, id ASC").bind(uid).all(),
    ]);
    const items = (itemRows.results || []).map(rowToItem);
    const symbols = [...new Set(items.map((i) => i.symbol).filter(Boolean))];
    const quotes = symbols.length ? await fetchQuotesChunked(c.env, getQuotes, symbols) : {};

    const result = await evaluateForUser(c.env, uid, {
      configRow,
      board: userRow ? { slug: userRow.board_slug, name: userRow.board_name } : null,
      items,
      quotes,
      dryRun,
    });
    if (!result.ok) {
      const code = result.error === "webhook_unreadable" ? 503 : 502;
      return c.json(result, code);
    }
    return c.json(result);
  });

  // Scheduled background runner: evaluates all users with active alert configs in one batched quote fetch.
  async function runScheduled(env, { nowMs = Date.now() } = {}) {
    let configs;
    try {
      const res = await env.DB.prepare(
        "SELECT * FROM alert_configs WHERE enabled=1 AND webhook_enc IS NOT NULL"
      ).all();
      configs = res.results || [];
    } catch (e) {
      if (/no such table/i.test(String(e && e.message || e))) {
        return { checkedUsers: 0, sentUsers: 0, failedUsers: 0, triggeredItems: 0, skipped: true };
      }
      throw e;
    }

    if (!configs.length) {
      return { checkedUsers: 0, sentUsers: 0, failedUsers: 0, triggeredItems: 0 };
    }

    const userData = [];
    const allSymbols = new Set();
    for (const cfgRow of configs) {
      const uid = cfgRow.user_id;
      const [userRow, itemRes] = await Promise.all([
        env.DB.prepare("SELECT board_slug, board_name FROM users WHERE id=?").bind(uid).first(),
        env.DB.prepare("SELECT * FROM items WHERE user_id=? ORDER BY sort_order ASC, id ASC").bind(uid).all(),
      ]);
      const items = (itemRes.results || []).map(rowToItem);
      for (const it of items) if (it.symbol) allSymbols.add(it.symbol);
      userData.push({
        uid,
        configRow: cfgRow,
        board: userRow ? { slug: userRow.board_slug, name: userRow.board_name } : null,
        items,
      });
    }

    const quotes = allSymbols.size ? await fetchQuotesChunked(env, getQuotes, [...allSymbols]) : {};

    let checkedUsers = 0;
    let sentUsers = 0;
    let failedUsers = 0;
    let triggeredItems = 0;

    for (const u of userData) {
      checkedUsers++;
      try {
        const res = await evaluateForUser(env, u.uid, {
          configRow: u.configRow,
          board: u.board,
          items: u.items,
          quotes,
          dryRun: false,
          nowMs,
        });
        triggeredItems += res.triggered.length;
        if (res.delivered) sentUsers++;
        if (!res.ok) failedUsers++;
      } catch (e) {
        failedUsers++;
        console.error("scheduled valuation alert failed for user", u.uid, e && e.message);
      }
    }

    return { checkedUsers, sentUsers, failedUsers, triggeredItems };
  }

  return { runScheduled };
}
