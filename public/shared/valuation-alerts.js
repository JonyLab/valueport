// Pure, DOM-free valuation-zone alert domain logic shared between Worker (src/alerts.js)
// and frontend settings UI (public/shared/board/alert-settings.js).
import { ZONES, computeAnchors, structValid } from "./core.js";

export const ALERT_ZONE_KEYS = ZONES.map((z) => z.key);
export const DEFAULT_ALERT_ZONES = ["deep", "xover"];
export const DEFAULT_COOLDOWN_HOURS = 24;
export const MIN_COOLDOWN_HOURS = 1;
export const MAX_COOLDOWN_HOURS = 720;
export const MAX_ALERT_ITEMS_IN_TEXT = 15;
export const MAX_ALERT_TEXT_CHARS = 1800;
export const MAX_ALERT_TEXT_BYTES = 1900;

export const ZONE_META = {
  deep:  { zh: "击球区", en: "Strike zone" },
  under: { zh: "低估",   en: "Undervalued" },
  fair:  { zh: "合理",   en: "Fair value" },
  over:  { zh: "高估",   en: "Overvalued" },
  xover: { zh: "泡沫区", en: "Bubble" },
};

// Severity (distance from fair value) and side of fair value, used to prevent
// rapid oscillation spam across adjacent target zones (e.g. deep <-> under).
const ZONE_SEVERITY = { deep: 2, under: 1, fair: 0, over: 1, xover: 2 };
const ZONE_SIDE = { deep: -1, under: -1, fair: 0, over: 1, xover: 1 };

const ZONE_SET = new Set(ALERT_ZONE_KEYS);
const PRIVATE_HOST_RE = /(?:^|\.)(?:localhost|local|localhost\.localdomain|internal|intranet|corp|lan|home\.arpa|test|invalid|example)$/;
const METADATA_HOSTS = new Set(["metadata.google.internal", "metadata.goog", "instance-data"]);
const NUMERIC_IP_RE = /^(?:0x[0-9a-f]+|0[0-7]+|\d+)(?:\.(?:0x[0-9a-f]+|0[0-7]+|\d+))*$/i;
const UTF8 = new TextEncoder();

function round2(n) {
  return Math.round(n * 100) / 100;
}

function round1(n) {
  return Math.round(n * 10) / 10;
}

function fmtNum(n) {
  if (!Number.isFinite(n)) return "—";
  return Math.abs(n) >= 100 ? String(round2(n)) : String(Math.round(n * 1000) / 1000);
}

function utf8Bytes(str) {
  return UTF8.encode(str).byteLength;
}

function clipText(str, max) {
  const s = String(str || "").trim();
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
}

// Classify an item + live price into one of the five canonical valuation zones.
// Boundaries match board/page.js (extremeOf) and core.js (verdictOf):
//   deep  : price < t1 (strike line = fairLow * (1 - mos/100))
//   under : t1 <= price < fairLow
//   fair  : fairLow <= price <= fairHigh
//   over  : fairHigh < price < t4 (bubble line = fairHigh * (1 + ext/100))
//   xover : price >= t4
export function zoneOfPrice(item, price) {
  const p = Number(price);
  if (!item || !(p > 0) || !structValid({ ...item, price: p })) return null;
  const anchors = computeAnchors(item);
  const [, t1, t2, t3, t4] = anchors;
  let index;
  if (p < t1) index = 0;
  else if (p < t2) index = 1;
  else if (p <= t3) index = 2;
  else if (p < t4) index = 3;
  else index = 4;

  let marginPct = 0;
  if (p < t2) marginPct = round1(((t2 - p) / t2) * 100);
  else if (p > t3) marginPct = -round1(((p - t3) / t3) * 100);

  return {
    key: ALERT_ZONE_KEYS[index],
    index,
    anchors,
    strikePrice: round2(t1),
    bubblePrice: round2(t4),
    marginPct,
  };
}

// Deduplicate and preserve canonical zone order.
export function normalizeAlertZones(raw) {
  if (!Array.isArray(raw)) return [];
  const picked = new Set();
  for (const z of raw) {
    if (typeof z === "string" && ZONE_SET.has(z)) picked.add(z);
  }
  return ALERT_ZONE_KEYS.filter((k) => picked.has(k));
}

function isDisallowedHost(host, selfHost) {
  if (!host || !host.includes(".") || host.endsWith(".") || host.startsWith(".")) return true;
  if (host.includes(":") || host.startsWith("[") || host.includes("]")) return true;
  if (NUMERIC_IP_RE.test(host)) return true;
  if (PRIVATE_HOST_RE.test(host) || METADATA_HOSTS.has(host)) return true;
  if (selfHost && host === selfHost) return true;
  return false;
}

// Validate user-supplied Webhook URL with strict SSRF defenses:
// HTTPS only, public domain (no raw/octal/hex/IPv6/IPv4-mapped IP literals, no localhost/internal
// domains, no trailing-dot hostnames, no self-origin host, no credentials, no non-443 ports).
export function validateWebhookUrl(raw, { selfHost = "" } = {}) {
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  if (!s || s.length > 1000 || /[\s\x00-\x1f\x7f]/.test(s)) return null;
  const normSelf = typeof selfHost === "string" ? selfHost.trim().toLowerCase().replace(/\.$/, "") : "";

  // Inspect raw authority host before WHATWG URL normalization catches trailing dots or octal/hex IP forms.
  const authMatch = /^https:\/\/([^/?#]+)/i.exec(s);
  if (!authMatch) return null;
  const rawAuthority = authMatch[1];
  if (rawAuthority.includes("@") || rawAuthority.includes("[") || rawAuthority.includes("]")) return null;
  const rawHostPort = rawAuthority.split(":");
  if (rawHostPort.length > 2) return null;
  if (rawHostPort.length === 2 && rawHostPort[1] !== "443") return null;
  const rawHost = rawHostPort[0].toLowerCase();
  if (isDisallowedHost(rawHost, normSelf)) return null;

  let u;
  try { u = new URL(s); } catch { return null; }
  if (u.protocol !== "https:") return null;
  if (u.username || u.password) return null;
  if (u.port && u.port !== "443") return null;
  const host = u.hostname.toLowerCase();
  if (isDisallowedHost(host, normSelf)) return null;
  u.hash = "";
  return u.href;
}

// Safe non-secret hint for displaying configured webhook destination (origin host only; never exposes token path/query).
export function maskWebhookUrl(url) {
  try {
    const u = new URL(url);
    return `https://${u.hostname}/…`;
  } catch {
    return "";
  }
}

// Identify known webhook providers for payload formatting & HTTP-200 business error verification.
export function webhookProviderKind(webhookUrl) {
  let host = "";
  let pathname = "";
  try {
    const u = new URL(webhookUrl);
    host = u.hostname.toLowerCase();
    pathname = u.pathname;
  } catch {
    return "generic";
  }
  if (host === "open.feishu.cn" || host === "open.larksuite.com" || host.endsWith(".feishu.cn") || host.endsWith(".larksuite.com")) {
    return "feishu";
  }
  if (host === "oapi.dingtalk.com") return "dingtalk";
  if (host === "qyapi.weixin.qq.com") return "wecom";
  if ((host === "discord.com" || host === "discordapp.com") && pathname.startsWith("/api/webhooks/")) return "discord";
  if (host === "hooks.slack.com") return "slack";
  return "generic";
}

// Providers like Feishu/Lark, DingTalk, and WeCom return HTTP 200 even on business errors
// (e.g. invalid keyword/token). Require explicit zero error code in the parsed JSON body.
export function isProviderResponseOk(kind, rawText) {
  if (kind !== "feishu" && kind !== "dingtalk" && kind !== "wecom") return true;
  if (typeof rawText !== "string" || !rawText.trim()) return false;
  let data;
  try { data = JSON.parse(rawText); } catch { return false; }
  if (!data || typeof data !== "object" || Array.isArray(data)) return false;

  if (kind === "feishu") {
    const hasCode = Object.hasOwn(data, "code");
    const hasStatus = Object.hasOwn(data, "StatusCode");
    if (!hasCode && !hasStatus) return false;
    if (hasCode && data.code !== 0) return false;
    if (hasStatus && data.StatusCode !== 0) return false;
    return true;
  }
  // DingTalk and WeCom both require errcode === 0
  return data.errcode === 0;
}

// Validate PUT /api/my/alerts body against optional existing config state.
export function validateAlertConfigInput(body, existing = null, { selfHost = "" } = {}) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, error: "bad_body" };
  }

  let zones;
  if (body.zones !== undefined) {
    if (!Array.isArray(body.zones)) return { ok: false, error: "invalid_zones" };
    zones = normalizeAlertZones(body.zones);
    if (!zones.length) return { ok: false, error: "zones_required" };
  } else {
    zones = existing?.zones?.length ? normalizeAlertZones(existing.zones) : [...DEFAULT_ALERT_ZONES];
  }

  let cooldownHours;
  if (body.cooldownHours !== undefined) {
    const n = Number(body.cooldownHours);
    if (!Number.isInteger(n) || n < MIN_COOLDOWN_HOURS || n > MAX_COOLDOWN_HOURS) {
      return { ok: false, error: "invalid_cooldown" };
    }
    cooldownHours = n;
  } else {
    cooldownHours = existing?.cooldownHours ?? DEFAULT_COOLDOWN_HOURS;
  }

  let lang;
  if (body.lang !== undefined) {
    if (body.lang !== "zh" && body.lang !== "en") return { ok: false, error: "invalid_lang" };
    lang = body.lang;
  } else {
    lang = existing?.lang === "en" ? "en" : "zh";
  }

  let webhookAction = "keep";
  let webhookUrl = null;
  if (body.clearWebhook === true) {
    webhookAction = "clear";
  } else if (body.webhookUrl !== undefined && body.webhookUrl !== null) {
    if (typeof body.webhookUrl !== "string") {
      return { ok: false, error: "invalid_webhook_url" };
    }
    if (body.webhookUrl.trim() !== "") {
      const clean = validateWebhookUrl(body.webhookUrl, { selfHost });
      if (!clean) return { ok: false, error: "invalid_webhook_url" };
      webhookAction = "set";
      webhookUrl = clean;
    }
  }

  let enabled;
  if (typeof body.enabled === "boolean") {
    enabled = body.enabled;
  } else if (webhookAction === "clear") {
    enabled = false;
  } else {
    enabled = Boolean(existing?.enabled);
  }

  const willHaveWebhook = webhookAction === "set" || (webhookAction === "keep" && Boolean(existing?.webhookConfigured));
  if (enabled && !willHaveWebhook) {
    return { ok: false, error: "webhook_required" };
  }

  return {
    ok: true,
    value: { enabled, zones, cooldownHours, lang, webhookAction, ...(webhookUrl ? { webhookUrl } : {}) },
  };
}

// Within an active cooldown window, only bypass cooldown when:
//  1) crossing to the opposite side of fair value (e.g. deep/under <-> over/xover), or
//  2) escalating to a strictly more severe zone (e.g. under -> deep, over -> xover, fair -> mispriced).
// Staying in the same zone, or de-escalating/oscillating back across an adjacent boundary
// (e.g. deep -> under or xover -> over), remains suppressed until cooldownHours elapses.
function canBypassCooldown(prevAlertZone, currentZone) {
  if (!prevAlertZone || prevAlertZone === currentZone) return false;
  const prevSide = ZONE_SIDE[prevAlertZone] ?? 0;
  const curSide = ZONE_SIDE[currentZone] ?? 0;
  if (prevSide !== 0 && curSide !== 0 && prevSide !== curSide) return true;
  return (ZONE_SEVERITY[currentZone] ?? 0) > (ZONE_SEVERITY[prevAlertZone] ?? 0);
}

// Pure zone-crossing & cooldown evaluation across a user's watchlist items.
export function evaluateValuationAlerts({ items = [], quotes = {}, zones = DEFAULT_ALERT_ZONES, cooldownHours = DEFAULT_COOLDOWN_HOURS, states = [], now = Date.now() } = {}) {
  const nowMs = typeof now === "number" ? now : Date.parse(now);
  const safeNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  const targetSet = new Set(normalizeAlertZones(zones));
  const cooldownMs = Math.max(MIN_COOLDOWN_HOURS, Number(cooldownHours) || DEFAULT_COOLDOWN_HOURS) * 3600 * 1000;

  const stateMap = states instanceof Map
    ? states
    : new Map((Array.isArray(states) ? states : []).map((s) => [s.itemId, s]));

  let evaluated = 0;
  let skipped = 0;
  const inTarget = [];
  const triggered = [];
  const suppressed = [];
  const nextStates = [];

  for (const item of items) {
    const price = Number(quotes[item.symbol]);
    const z = zoneOfPrice(item, price);
    if (!z) {
      skipped++;
      continue;
    }
    evaluated++;
    const rawPrev = stateMap.get(item.id) || null;
    // Ignore stale state if the item's symbol was replaced in place.
    const prev = rawPrev && (!rawPrev.symbol || rawPrev.symbol === item.symbol) ? rawPrev : null;
    const prevZone = prev?.lastZone || null;
    const lastAlertZone = prev?.lastAlertZone || null;
    const lastAlertAt = prev?.lastAlertAt || null;

    const entry = {
      itemId: item.id,
      symbol: item.symbol,
      ticker: item.ticker,
      name: item.name || "",
      price: round2(price),
      zone: z.key,
      zoneLabelZh: ZONE_META[z.key].zh,
      zoneLabelEn: ZONE_META[z.key].en,
      prevZone,
      fairLow: item.fairLow,
      fairHigh: item.fairHigh,
      mos: item.mos,
      ext: item.ext,
      strikePrice: z.strikePrice,
      bubblePrice: z.bubblePrice,
      marginPct: z.marginPct,
    };

    const baseState = {
      itemId: item.id,
      symbol: item.symbol,
      lastZone: z.key,
      lastPrice: round2(price),
      lastAlertZone,
      lastAlertAt,
      triggered: false,
    };

    if (!targetSet.has(z.key)) {
      nextStates.push(baseState);
      continue;
    }

    inTarget.push(entry);

    const lastAlertMs = lastAlertAt ? Date.parse(lastAlertAt) : NaN;
    const withinCooldown = Number.isFinite(lastAlertMs) && (safeNowMs - lastAlertMs) < cooldownMs;

    if (lastAlertZone && withinCooldown && !canBypassCooldown(lastAlertZone, z.key)) {
      suppressed.push({
        ...entry,
        reason: "cooldown",
        lastAlertAt,
        cooldownRemainingMs: Math.max(0, cooldownMs - (safeNowMs - lastAlertMs)),
      });
      nextStates.push(baseState);
      continue;
    }

    let reason;
    if (lastAlertZone && lastAlertZone !== z.key) {
      reason = "zone_changed";
    } else if (lastAlertZone === z.key) {
      reason = prevZone && prevZone !== z.key ? "reentered_zone" : "cooldown_elapsed";
    } else if (prevZone && prevZone !== z.key) {
      reason = "entered_zone";
    } else {
      reason = "in_target_zone";
    }

    triggered.push({ ...entry, reason });
    nextStates.push({ ...baseState, triggered: true });
  }

  return { evaluated, skipped, inTarget, triggered, suppressed, nextStates };
}

// Finalize alert_item_states rows after webhook delivery attempt.
// Only records lastAlertZone / lastAlertAt when delivery succeeded, so transient failures retry safely.
export function commitAlertStates(nextStates, delivered, nowIso) {
  return nextStates.map((s) => ({
    itemId: s.itemId,
    symbol: s.symbol,
    lastZone: s.lastZone,
    lastPrice: s.lastPrice,
    lastAlertZone: delivered && s.triggered ? s.lastZone : s.lastAlertZone,
    lastAlertAt: delivered && s.triggered ? nowIso : s.lastAlertAt,
    updatedAt: nowIso,
  }));
}

function formatItemLine(item, lang) {
  const zh = lang !== "en";
  const safeName = clipText(item.name, 40);
  const safeTicker = clipText(item.ticker || item.symbol, 24);
  const label = safeName ? `${safeName} (${safeTicker})` : safeTicker;
  const zLabel = zh ? item.zoneLabelZh : item.zoneLabelEn;
  const px = fmtNum(item.price);
  const fair = `${fmtNum(item.fairLow)}–${fmtNum(item.fairHigh)}`;
  let detail;
  if (item.zone === "deep") {
    detail = zh
      ? `低于合理低点 ${Math.abs(item.marginPct)}%，击球线 ≤ ${fmtNum(item.strikePrice)}，合理区间 ${fair}`
      : `${Math.abs(item.marginPct)}% below fair low, strike ≤ ${fmtNum(item.strikePrice)}, fair ${fair}`;
  } else if (item.zone === "under") {
    detail = zh
      ? `安全边际 ${Math.abs(item.marginPct)}%，合理区间 ${fair}`
      : `${Math.abs(item.marginPct)}% below fair low, fair ${fair}`;
  } else if (item.zone === "over") {
    detail = zh
      ? `高估 ${Math.abs(item.marginPct)}%，合理区间 ${fair}`
      : `${Math.abs(item.marginPct)}% above fair high, fair ${fair}`;
  } else if (item.zone === "xover") {
    detail = zh
      ? `高于合理高点 ${Math.abs(item.marginPct)}%，泡沫线 ≥ ${fmtNum(item.bubblePrice)}，合理区间 ${fair}`
      : `${Math.abs(item.marginPct)}% above fair high, bubble ≥ ${fmtNum(item.bubblePrice)}, fair ${fair}`;
  } else {
    detail = zh ? `合理区间 ${fair}` : `fair ${fair}`;
  }
  return zh
    ? `• ${label} 现价 ${px} → ${zLabel}（${detail}）`
    : `• ${label} ${px} → ${zLabel} (${detail})`;
}

// Build structured alert event payload + human-readable bilingual text.
// Caps rendered lines to MAX_ALERT_ITEMS_IN_TEXT (15) and enforces a strict ceiling under
// Discord's 2000-char and WeCom's 2048-byte limits.
export function buildAlertMessage(triggered, { board = null, lang = "zh", triggeredAt = new Date().toISOString(), isTest = false } = {}) {
  const zh = lang !== "en";
  const boardTitle = clipText(board?.name || board?.slug || "", 60);
  if (isTest) {
    const text = zh
      ? `[ValuePort] 测试提醒${boardTitle ? ` · ${boardTitle}` : ""}：Webhook 连接正常。当自选标的落入目标估值区间时，提醒会推送到这里。`
      : `[ValuePort] Test alert${boardTitle ? ` · ${boardTitle}` : ""}: webhook connected. Alerts will be sent here when watchlist stocks enter your selected valuation zones.`;
    return {
      event: "valuation_zone_alert_test",
      source: "valueport",
      board: board ? { slug: board.slug || "", name: board.name || "" } : null,
      triggeredAt,
      count: 0,
      text,
      items: [],
    };
  }

  const header = zh
    ? `[ValuePort] 估值区间提醒（${triggered.length} 只标的）${boardTitle ? ` · ${boardTitle}` : ""}`
    : `[ValuePort] Valuation zone alert (${triggered.length} ${triggered.length === 1 ? "stock" : "stocks"})${boardTitle ? ` · ${boardTitle}` : ""}`;
  const footer = zh
    ? "提示：不是买卖信号，请先复核估值假设。"
    : "Note: Not a buy/sell signal — re-check your valuation assumptions first.";
  const overflowLine = (n) => (zh ? `…其余 ${n} 只标的请在看板查看` : `…and ${n} more — view on your board`);

  const itemLines = [];
  const cap = Math.min(triggered.length, MAX_ALERT_ITEMS_IN_TEXT);
  for (let i = 0; i < cap; i++) {
    const line = formatItemLine(triggered[i], lang);
    const remainingAfter = triggered.length - (i + 1);
    const candidate = [header, ...itemLines, line, ...(remainingAfter > 0 ? [overflowLine(remainingAfter)] : []), footer].join("\n");
    if (itemLines.length > 0 && (candidate.length > MAX_ALERT_TEXT_CHARS || utf8Bytes(candidate) > MAX_ALERT_TEXT_BYTES)) {
      break;
    }
    itemLines.push(line);
  }

  const omitted = triggered.length - itemLines.length;
  const lines = [header, ...itemLines, ...(omitted > 0 ? [overflowLine(omitted)] : []), footer];

  return {
    event: "valuation_zone_alert",
    source: "valueport",
    board: board ? { slug: board.slug || "", name: board.name || "" } : null,
    triggeredAt,
    count: triggered.length,
    text: lines.join("\n"),
    items: triggered,
  };
}

// Adapt JSON body for popular chat webhook hosts while preserving full structured JSON for generic webhooks.
export function formatWebhookPayload(webhookUrl, eventPayload) {
  const kind = webhookProviderKind(webhookUrl);
  if (kind === "feishu") {
    return { msg_type: "text", content: { text: eventPayload.text } };
  }
  if (kind === "dingtalk" || kind === "wecom") {
    return { msgtype: "text", text: { content: eventPayload.text } };
  }
  if (kind === "discord") {
    return { content: eventPayload.text };
  }
  if (kind === "slack") {
    return { text: eventPayload.text };
  }
  return eventPayload;
}
