// Pure isomorphic fundamental tracking, multi-source signal merger, and webhook digest builder (zero DOM).
// Unifies:
//   1. US SEC EDGAR filings + XBRL anomalies (from sec-earnings.js)
//   2. All-market financial report updates & inflections (HK / A-share / US fallback)
//   3. Source-grounded official IR/regulator documents & attributed earnings news (management-research.js)
import {
  evaluateEarningsCalibration,
  pendulumZoneOf,
  formatAnomalyText,
  formatCalibrationReason,
} from "./sec-earnings.js";

const MAX_ITEMS_IN_TEXT = 12;
const MAX_TEXT_CHARS = 1850;
const MAX_TEXT_BYTES = 1950;
const HIGH_SIGNAL_NEWS_KINDS = new Set([
  "official_guidance",
  "official_results",
  "official_management",
  "reported_guidance",
  "reported_management",
]);

const isFin = (n) => typeof n === "number" && Number.isFinite(n);
const clip = (s, max = 180) => (typeof s === "string" ? s.replace(/[\r\n\x00-\x1f]+/g, " ").trim().slice(0, max) : "");
const utf8Bytes = (s) => new TextEncoder().encode(String(s || "")).length;
const round1 = (n) => Math.round(n * 10) / 10;

function series(financials, kind, field) {
  return (financials?.[kind]?.find((a) => a.field === field)?.values || [])
    .filter((v) => isFin(v?.value) && Number.isInteger(v.year))
    .slice()
    .sort((a, b) => a.year - b.year);
}

function quarterSeries(financials, kind, field) {
  return (financials?.[kind]?.find((a) => a.field === field)?.values || [])
    .filter((v) => isFin(v?.value) && typeof v.period === "string" && /^\d{4}Q[1-4]$/.test(v.period))
    .slice()
    .sort((a, b) => a.period.localeCompare(b.period));
}

function quarterToApproxDate(period) {
  const m = /^(\d{4})Q([1-4])$/.exec(period || "");
  if (!m) return "";
  const endMonth = { 1: "03-31", 2: "06-30", 3: "09-30", 4: "12-31" }[m[2]];
  return `${m[1]}-${endMonth}`;
}

/**
 * Evaluate fundamental report updates & inflections from Longbridge / Eastmoney financial feeds
 * (works for HK, A-share, and US fallback when SEC XBRL is unavailable).
 */
export function evaluateFinancialsTracking({
  annualFinancials = null,
  quarterFinancials = null,
  financialsSource = "",
  valuationContext = {},
} = {}) {
  const revA = series(annualFinancials, "IS", "OperatingRevenue");
  const niA = series(annualFinancials, "IS", "NetProfit");
  const fcfA = series(annualFinancials, "CF", "NetFreeCashFlow");
  const oiA = series(annualFinancials, "IS", "OperatingIncome");
  const revQ = quarterSeries(quarterFinancials, "IS", "OperatingRevenue");
  const niQ = quarterSeries(quarterFinancials, "IS", "NetProfit");

  const latestAnnualYear = Math.max(revA.at(-1)?.year || 0, niA.at(-1)?.year || 0, fcfA.at(-1)?.year || 0);
  const latestQ = revQ.at(-1)?.period || niQ.at(-1)?.period || "";
  const latestAnnualDate = latestAnnualYear ? `${latestAnnualYear}-12-31` : "";
  const latestQuarterDate = quarterToApproxDate(latestQ);
  const latestDate = latestQuarterDate > latestAnnualDate ? latestQuarterDate : latestAnnualDate;
  const latestLabel = latestQuarterDate > latestAnnualDate ? latestQ : (latestAnnualYear ? `FY${latestAnnualYear}` : "");

  if (!latestDate) {
    return null;
  }

  const anomalies = [];
  const reasons = [];
  const valuedAt = typeof valuationContext.valuedAt === "string" ? valuationContext.valuedAt.slice(0, 10) : "";
  const hasNewReport = !!(valuedAt && latestDate > valuedAt);
  if (hasNewReport) {
    reasons.push({ code: "newer_financial_report", period: latestLabel, reportDate: latestDate, valuedAt });
  }

  // Annual YoY inflections
  const pct = (cur, prev) => (isFin(cur) && isFin(prev) && Math.abs(prev) > 0 ? round1(((cur - prev) / Math.abs(prev)) * 100) : null);
  const pushPair = (list, key, { dropHigh, surgePos, turnNegCode }) => {
    if (list.length < 2) return;
    const cur = list[list.length - 1], prev = list[list.length - 2];
    if (cur.year !== prev.year + 1) return;
    if (turnNegCode && prev.value > 0 && cur.value < 0) {
      anomalies.push({ code: turnNegCode, severity: "high", metric: key, period: `FY${cur.year}`, filingDate: `${cur.year}-12-31`, form: `FY${cur.year}` });
      return;
    }
    const yoy = pct(cur.value, prev.value);
    if (yoy === null) return;
    if (dropHigh !== undefined && yoy <= dropHigh) {
      anomalies.push({ code: `${key}_drop`, severity: "high", metric: key, pct: yoy, period: `FY${cur.year}`, filingDate: `${cur.year}-12-31`, form: `FY${cur.year}` });
    } else if (surgePos !== undefined && yoy >= surgePos) {
      anomalies.push({ code: `${key}_expansion`, severity: "positive", metric: key, pct: yoy, period: `FY${cur.year}`, filingDate: `${cur.year}-12-31`, form: `FY${cur.year}` });
    }
  };

  pushPair(revA, "revenue", { dropHigh: -10, surgePos: 25 });
  pushPair(niA, "netIncome", { dropHigh: -25, surgePos: 30, turnNegCode: "ni_turned_loss" });
  pushPair(fcfA, "fcf", { dropHigh: -35, surgePos: 35, turnNegCode: "fcf_turned_negative" });

  // Latest quarter YoY inflection (compare same quarter prior year)
  if (revQ.length >= 2) {
    const cur = revQ[revQ.length - 1];
    const priorPeriod = `${Number(cur.period.slice(0, 4)) - 1}${cur.period.slice(4)}`;
    const prev = revQ.find((x) => x.period === priorPeriod);
    if (prev && prev.value > 0) {
      const yoy = pct(cur.value, prev.value);
      if (yoy !== null && yoy <= -10) {
        anomalies.push({ code: "revenue_contraction", severity: "high", metric: "revenue", pct: yoy, period: cur.period, filingDate: quarterToApproxDate(cur.period), form: cur.period });
      }
    }
  }

  // Operating margin compression >= 4pp YoY
  if (oiA.length >= 2 && revA.length >= 2) {
    const oiCur = oiA.at(-1), oiPrev = oiA.at(-2);
    const rvCur = revA.find((x) => x.year === oiCur.year), rvPrev = revA.find((x) => x.year === oiPrev.year);
    if (oiCur.year === oiPrev.year + 1 && rvCur?.value > 0 && rvPrev?.value > 0) {
      const mCur = (oiCur.value / rvCur.value) * 100;
      const mPrev = (oiPrev.value / rvPrev.value) * 100;
      const diffPp = round1(mCur - mPrev);
      if (diffPp <= -4) {
        anomalies.push({ code: "margin_compression", severity: "medium", metric: "opMargin", pp: diffPp, period: `FY${oiCur.year}`, filingDate: `${oiCur.year}-12-31`, form: `FY${oiCur.year}` });
      }
    }
  }

  const highCount = anomalies.filter((a) => a.severity === "high").length;
  const medCount = anomalies.filter((a) => a.severity === "medium").length;
  const zone = pendulumZoneOf(valuationContext);
  if (highCount > 0 && (zone === "deep" || zone === "under")) {
    reasons.push({ code: "trap_warning", zone, count: highCount });
  }

  let status = "aligned";
  if (highCount > 0 || (hasNewReport && medCount > 0)) status = "review_needed";
  else if (hasNewReport || medCount > 0 || anomalies.some((a) => a.severity === "positive")) status = "watch";

  return {
    status,
    sourceKind: "financials",
    provider: financialsSource || "financials",
    signalKey: `fin:${latestLabel}:${status}`,
    latestLabel,
    latestDate,
    latestUrl: "",
    zone,
    valuedAt,
    anomalies: anomalies.slice(0, 6),
    reasons,
  };
}

/**
 * Extract source-grounded official filings & earnings news signals published after valuedAt
 * (or recent 60 days if unvalued). Strictly keeps original verified URLs and attribution.
 */
export function extractNewsSignals(managementResearch, { valuedAt = "", nowMs = Date.now() } = {}) {
  if (!managementResearch || managementResearch.status !== "ok" || !Array.isArray(managementResearch.sources)) {
    return [];
  }
  const cutoffMs = valuedAt && /^\d{4}-\d{2}-\d{2}/.test(valuedAt)
    ? Date.parse(`${valuedAt.slice(0, 10)}T00:00:00Z`)
    : nowMs - 60 * 86400000;

  const out = [];
  for (const src of managementResearch.sources.slice(0, 5)) {
    if (!src || typeof src.title !== "string") continue;
    const pubDate = typeof src.publishedAt === "string" ? src.publishedAt.slice(0, 10) : "";
    const pubMs = pubDate ? Date.parse(`${pubDate}T00:00:00Z`) : NaN;
    if (Number.isFinite(cutoffMs) && Number.isFinite(pubMs) && pubMs < cutoffMs) continue;
    const passages = Array.isArray(src.passages) ? src.passages : [];
    const primary = passages.find((p) => HIGH_SIGNAL_NEWS_KINDS.has(p?.kind)) || passages[0];
    if (!primary?.excerpt) continue;
    const url = typeof src.url === "string" && /^https:\/\//.test(src.url)
      ? src.url
      : (src.sourceType !== "official" && /^\d{1,20}$/.test(String(src.id || ""))
        ? `https://longbridge.com/news/${src.id}`
        : "");
    out.push({
      id: clip(String(src.id || ""), 80),
      title: clip(src.title, 140),
      url,
      sourceType: src.sourceType === "official" ? "official" : "news",
      publishedAt: pubDate,
      reportPeriod: clip(src.reportPeriod || "", 32),
      kind: primary.kind || "context",
      excerpt: clip(primary.excerpt, 200),
      highSignal: HIGH_SIGNAL_NEWS_KINDS.has(primary.kind),
    });
    if (out.length >= 3) break;
  }
  return out;
}

/**
 * Unified fundamental tracking state evaluation for a single watchlist item.
 * Merges SEC EDGAR (US), financial feeds (HK/A-shares/US fallback), and source-grounded official/news research.
 */
export function evaluateFundamentalState({
  item,
  secData = null,
  annualFinancials = null,
  quarterFinancials = null,
  financialsSource = "",
  managementResearch = null,
  price = null,
  valuedAt = "",
  prevState = null,
  nowMs = Date.now(),
} = {}) {
  const selectedCard = (item?.valuations || []).find((v) => v.id === item?.selectedValuationId);
  // Prefer the selected valuation card's own review/update timestamp (matching src/sec-edgar.js:valuationDateOf),
  // so non-valuation item edits (sort order, name, mos/ext, unselected cards) never mask new filings or news.
  const effectiveValuedAt = (selectedCard?.reviewedAt || selectedCard?.updatedAt || valuedAt || "").slice(0, 10);
  const valuationContext = {
    fairLow: item?.fairLow || 0,
    fairHigh: item?.fairHigh || 0,
    mos: item?.mos || 0,
    ext: item?.ext || 0,
    price: price || item?.price || 0,
    valuedAt: effectiveValuedAt,
    scenarioMode: selectedCard?.scenarioMode,
  };

  let primary = null;

  // 1. Prefer SEC EDGAR for US items when available
  if (secData && secData.status === "ok" && (secData.filings?.length || secData.metrics?.length)) {
    const cal = evaluateEarningsCalibration(secData.metrics, secData.filings, valuationContext);
    const latestAccn = secData.filings?.[0]?.accessionNumber || cal.latestFilingDate || "none";
    primary = {
      status: cal.status,
      sourceKind: "sec",
      provider: "sec-edgar",
      signalKey: `sec:${latestAccn}`,
      latestLabel: cal.latestFilingForm ? `${cal.latestFilingForm}` : "SEC",
      latestDate: cal.latestFilingDate || "",
      latestUrl: cal.latestFilingUrl || "",
      zone: cal.zone,
      valuedAt: effectiveValuedAt,
      anomalies: cal.anomalies || [],
      reasons: cal.reasons || [],
    };
  }

  // 2. Fallback or supplement with financial statement feeds (HK / A-share / US without SEC)
  if (!primary) {
    primary = evaluateFinancialsTracking({
      annualFinancials,
      quarterFinancials,
      financialsSource,
      valuationContext,
    });
  }

  // 3. Merge source-grounded official IR / earnings news signals
  const newsSignals = extractNewsSignals(managementResearch, { valuedAt: effectiveValuedAt, nowMs });

  if (!primary && !newsSignals.length) {
    return {
      itemId: item?.id,
      symbol: item?.symbol || "",
      status: "aligned",
      signalKey: prevState?.signalKey || "",
      sourceKind: "",
      latestLabel: "",
      latestDate: "",
      latestUrl: "",
      zone: pendulumZoneOf(valuationContext),
      valuedAt: effectiveValuedAt,
      anomalies: [],
      reasons: [],
      newsSignals: [],
      pendingReview: false,
      shouldNotify: false,
    };
  }

  const base = primary || {
    status: "aligned",
    sourceKind: newsSignals[0].sourceType,
    provider: newsSignals[0].sourceType === "official" ? "official-ir" : "longbridge-news",
    signalKey: `news:${newsSignals[0].id}:${newsSignals[0].publishedAt}`,
    latestLabel: newsSignals[0].reportPeriod || (newsSignals[0].sourceType === "official" ? "IR" : "NEWS"),
    latestDate: newsSignals[0].publishedAt,
    latestUrl: newsSignals[0].url,
    zone: pendulumZoneOf(valuationContext),
    valuedAt: effectiveValuedAt,
    anomalies: [],
    reasons: [],
  };

  let status = base.status;
  const reasons = [...base.reasons];
  const hasHighSignalNews = newsSignals.some((n) => n.highSignal);
  if (hasHighSignalNews) {
    reasons.push({ code: "new_attributed_news", count: newsSignals.length, latestDate: newsSignals[0].publishedAt });
    if (status === "aligned") status = "watch";
  }

  // Include newest news id in signalKey only if primary had no filing/report key
  const signalKey = base.signalKey || `news:${newsSignals[0]?.id || "none"}`;
  const acknowledged = !!(prevState?.acknowledgedKey && prevState.acknowledgedKey === signalKey);
  const pendingReview = status !== "aligned" && !acknowledged;

  // Notification deduplication: fire once per new signalKey, or on escalation watch -> review_needed
  const alreadyNotified = prevState?.lastNotifiedKey === signalKey;
  const escalated = alreadyNotified && prevState?.lastNotifiedStatus === "watch" && status === "review_needed";
  const shouldNotify = pendingReview && (!alreadyNotified || escalated);

  return {
    itemId: item?.id,
    symbol: item?.symbol || "",
    ticker: item?.ticker || "",
    name: item?.name || "",
    status,
    signalKey,
    sourceKind: base.sourceKind,
    latestLabel: base.latestLabel,
    latestDate: base.latestDate,
    latestUrl: base.latestUrl,
    zone: base.zone,
    valuedAt: effectiveValuedAt,
    anomalies: base.anomalies,
    reasons,
    newsSignals,
    pendingReview,
    shouldNotify,
  };
}

export function formatFundamentalReason(reason, lang = "zh") {
  const zh = lang !== "en";
  if (!reason || !reason.code) return "";
  if (reason.code === "newer_financial_report") {
    return zh
      ? `最新财报（${reason.period || reason.reportDate}）晚于上次估值日期（${reason.valuedAt}），建议核对基期与假设`
      : `Latest financial report (${reason.period || reason.reportDate}) is newer than your valuation (${reason.valuedAt})`;
  }
  if (reason.code === "new_attributed_news") {
    return zh
      ? `发现 ${reason.count || 1} 条估值后的可溯源官方披露/管理层新闻（最新 ${reason.latestDate || ""}）`
      : `${reason.count || 1} new source-grounded official/management update(s) since valuation (${reason.latestDate || ""})`;
  }
  return formatCalibrationReason(reason, lang);
}

export function formatFundamentalAnomaly(a, lang = "zh") {
  const zh = lang !== "en";
  if (!a || !a.code) return "";
  const p = a.period ? `${a.period} ` : "";
  if (a.code === "revenue_drop") {
    return zh ? `${p}营收同比下滑 ${a.pct}%` : `${p}revenue fell ${a.pct}% YoY`;
  }
  if (a.code === "revenue_expansion") {
    return zh ? `${p}营收同比加速增长 +${a.pct}%` : `${p}revenue accelerated +${a.pct}% YoY`;
  }
  if (a.code === "revenue_contraction" && !isFin(a.deltaPct) && isFin(a.pct)) {
    return zh ? `${p}营收同比萎缩 ${a.pct}%` : `${p}revenue contracted ${a.pct}% YoY`;
  }
  if (a.code === "netIncome_drop") {
    return zh ? `${p}净利润同比下滑 ${a.pct}%` : `${p}net income dropped ${a.pct}% YoY`;
  }
  if (a.code === "netIncome_expansion") {
    return zh ? `${p}净利润同比增长 +${a.pct}%` : `${p}net income rose +${a.pct}% YoY`;
  }
  if (a.code === "ni_turned_loss") {
    return zh ? `${p}净利润由盈转亏` : `${p}net income swung to a loss`;
  }
  if (a.code === "fcf_drop") {
    return zh ? `${p}自由现金流同比下滑 ${a.pct}%` : `${p}FCF fell ${a.pct}% YoY`;
  }
  if (a.code === "fcf_expansion") {
    return zh ? `${p}自由现金流同比大幅扩张 +${a.pct}%` : `${p}FCF expanded +${a.pct}% YoY`;
  }
  if (a.code === "fcf_turned_negative" && !isFin(a.currentValue)) {
    return zh ? `${p}自由现金流由正转负` : `${p}FCF turned negative`;
  }
  if (a.code === "margin_compression") {
    return zh ? `${p}营业利润率同比收窄 ${a.pp} 个百分点` : `${p}operating margin narrowed ${a.pp} pp YoY`;
  }
  return formatAnomalyText(a, lang);
}

// Build bilingual Webhook digest for fundamental tracking notifications (reuses deliverWebhook / formatWebhookPayload).
export function buildFundamentalAlertMessage(triggered, { board = null, lang = "zh", triggeredAt = new Date().toISOString() } = {}) {
  const zh = lang !== "en";
  const boardTitle = clip(board?.name || board?.slug || "", 60);
  const header = zh
    ? `[ValuePort] 基本面动态跟踪提醒（${triggered.length} 只标的）${boardTitle ? ` · ${boardTitle}` : ""}`
    : `[ValuePort] Fundamental tracking alert (${triggered.length} ${triggered.length === 1 ? "stock" : "stocks"})${boardTitle ? ` · ${boardTitle}` : ""}`;
  const footer = zh
    ? "提示：所有自动更新均已记入估值修订记录，可在看板查看明细或一键回滚。"
    : "Tip: All automatic updates are logged in valuation revision history with 1-click rollback on your board.";
  const overflowLine = (n) => (zh ? `…其余 ${n} 只标的请在看板查看` : `…and ${n} more — view on your board`);

  const formatLine = (it) => {
    const label = it.name ? `${clip(it.name, 36)} (${clip(it.ticker || it.symbol, 20)})` : clip(it.ticker || it.symbol, 24);
    const srcPart = [it.latestLabel, it.latestDate].filter(Boolean).join(" ");
    const ac = it.autoCalibration;
    if (ac && !ac.revertedAt) {
      const single = ac.scenarioMode === "single";
      const fmtR = (lo, hi) => (single ? String(lo) : `${lo}–${hi}`);
      const delta = typeof ac.deltaMidPct === "number" && Number.isFinite(ac.deltaMidPct)
        ? ` (${ac.deltaMidPct > 0 ? "+" : ""}${ac.deltaMidPct}%)`
        : "";
      const chSummary = Array.isArray(ac.changes) && ac.changes.length
        ? ac.changes.slice(0, 2).map((c) => `${c.label}: ${c.before}→${c.after}`).join(zh ? "；" : "; ")
        : "";
      const tag = zh ? "已自动校准" : "Auto-calibrated";
      const rangeText = `${fmtR(ac.low, ac.high)} → ${fmtR(ac.nextLow, ac.nextHigh)}${delta}`;
      return zh
        ? `• ${label} [${tag}]${srcPart ? ` · ${srcPart}` : ""}：${rangeText}${chSummary ? `（${chSummary}）` : ""}`
        : `• ${label} [${tag}]${srcPart ? ` · ${srcPart}` : ""}: ${rangeText}${chSummary ? ` (${chSummary})` : ""}`;
    }
    const tag = it.status === "review_needed" ? (zh ? "建议复核估值" : "Review needed") : (zh ? "基本面关注" : "Watch");
    const topSignal = it.anomalies?.[0]
      ? formatFundamentalAnomaly(it.anomalies[0], lang)
      : it.newsSignals?.[0]
        ? clip(it.newsSignals[0].title, 60)
        : it.reasons?.[0]
          ? formatFundamentalReason(it.reasons[0], lang)
          : "";
    return zh
      ? `• ${label} [${tag}]${srcPart ? ` · ${srcPart}` : ""}${topSignal ? `：${topSignal}` : ""}`
      : `• ${label} [${tag}]${srcPart ? ` · ${srcPart}` : ""}${topSignal ? `: ${topSignal}` : ""}`;
  };

  const itemLines = [];
  const cap = Math.min(triggered.length, MAX_ITEMS_IN_TEXT);
  for (let i = 0; i < cap; i++) {
    const line = formatLine(triggered[i]);
    const remainingAfter = triggered.length - (i + 1);
    const candidate = [header, ...itemLines, line, ...(remainingAfter > 0 ? [overflowLine(remainingAfter)] : []), footer].join("\n");
    if (itemLines.length > 0 && (candidate.length > MAX_TEXT_CHARS || utf8Bytes(candidate) > MAX_TEXT_BYTES)) {
      break;
    }
    itemLines.push(line);
  }
  const omitted = triggered.length - itemLines.length;
  const lines = [header, ...itemLines, ...(omitted > 0 ? [overflowLine(omitted)] : []), footer];

  return {
    event: "fundamental_tracking_alert",
    source: "valueport",
    board: board ? { slug: board.slug || "", name: board.name || "" } : null,
    triggeredAt,
    count: triggered.length,
    text: lines.join("\n"),
    items: triggered.map((it) => ({
      itemId: it.itemId,
      symbol: it.symbol,
      ticker: it.ticker,
      name: it.name,
      status: it.status,
      latestLabel: it.latestLabel,
      latestDate: it.latestDate,
      latestUrl: it.latestUrl,
    })),
  };
}
