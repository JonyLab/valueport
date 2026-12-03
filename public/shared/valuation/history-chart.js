// Pure isomorphic Valuation-vs-Price history chart model (zero DOM).
// Reconstructs piecewise-constant valuation step bands from valuations[].history,
// aligns daily front-adjusted stock prices, detects present-value vs N-year forward
// target-price horizons, and computes implied annualized returns (CAGR) & snap targets.
import { cleanHistory } from "./calibrate.js";

export const FORWARD_TARGET_METHODS = new Set(["pe", "ps", "evebitda"]);
export const CHART_RANGES = ["6m", "1y", "3y", "all"];

const RANGE_DAYS = { "6m": 183, "1y": 366, "3y": 1096 };
const isPos = (n) => typeof n === "number" && Number.isFinite(n) && n > 0;
const round1 = (n) => Math.round(n * 10) / 10;
const round2 = (n) => Math.round(n * 100) / 100;

export function valuationHorizonOf(card) {
  const n = Number(card?.inputs?.n);
  if (FORWARD_TARGET_METHODS.has(card?.method) && Number.isFinite(n) && n > 0) {
    return { kind: "forward_target", years: round1(n) };
  }
  return { kind: "present_value", years: 0 };
}

export function addYearsMonth(dateStr, years) {
  const m = /^(\d{4})-(\d{2})/.exec(String(dateStr || ""));
  if (!m || !(years > 0)) return "";
  const totalMonths = Number(m[1]) * 12 + (Number(m[2]) - 1) + Math.round(years * 12);
  const y = Math.floor(totalMonths / 12);
  const mo = (totalMonths % 12) + 1;
  return `${y}-${String(mo).padStart(2, "0")}`;
}

export function impliedCagrRange(price, low, high, years) {
  if (!isPos(price) || !isPos(low) || !isPos(high) || !(years > 0)) return null;
  const lo = Math.min(low, high);
  const hi = Math.max(low, high);
  const calc = (target) => round1((Math.pow(target / price, 1 / years) - 1) * 100);
  return { lowPct: calc(lo), highPct: calc(hi) };
}

function isoDateOffset(isoDate, deltaDays) {
  const ms = Date.parse(`${isoDate}T00:00:00Z`);
  if (!Number.isFinite(ms)) return isoDate;
  return new Date(ms + deltaDays * 86400000).toISOString().slice(0, 10);
}

function normalizePricePoints(points, livePrice, today) {
  const map = new Map();
  for (const pt of Array.isArray(points) ? points : []) {
    if (!Array.isArray(pt) || pt.length < 2) continue;
    const d = String(pt[0] || "").slice(0, 10);
    const v = Number(pt[1]);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || !isPos(v)) continue;
    map.set(d, round2(v));
  }
  const sorted = [...map.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  if (isPos(livePrice)) {
    if (!sorted.length) {
      sorted.push([today, round2(livePrice)]);
    } else if (sorted[sorted.length - 1][0] === today) {
      sorted[sorted.length - 1] = [today, round2(livePrice)];
    } else if (sorted[sorted.length - 1][0] < today) {
      sorted.push([today, round2(livePrice)]);
    }
  }
  return sorted;
}

function niceAxisStep(raw) {
  if (!(raw > 0)) return 1;
  const exp = Math.pow(10, Math.floor(Math.log10(raw)));
  const frac = raw / exp;
  const mult = frac <= 1 ? 1 : frac <= 2 ? 2 : frac <= 2.5 ? 2.5 : frac <= 5 ? 5 : 10;
  return mult * exp;
}

/**
 * Build full chart dataset combining historical stock prices, piecewise-constant valuation
 * ranges, chronological revision markers, and optional future target projection.
 */
export function buildValuationTimeline({
  card,
  pricePoints = [],
  livePrice = 0,
  mos = 0,
  range = "1y",
  today = new Date().toISOString().slice(0, 10),
} = {}) {
  if (!card || !isPos(Number(card.low)) || !isPos(Number(card.high))) {
    return { empty: true, rows: [], events: [], horizon: { kind: "present_value", years: 0 }, hasPrices: false };
  }

  const cleanRange = CHART_RANGES.includes(range) ? range : "1y";
  const horizon = valuationHorizonOf(card);
  const isForward = horizon.kind === "forward_target";
  const cardLo = round2(Math.min(Number(card.low), Number(card.high)));
  const cardHi = round2(Math.max(Number(card.low), Number(card.high)));
  const cardMode = card.scenarioMode === "single" ? "single" : "range";

  // Chronological revisions (oldest -> newest)
  const revsAsc = cleanHistory(card.history)
    .slice()
    .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));

  // Group revisions by calendar date while tracking resulting state per day
  const revGroups = [];
  const groupByDate = new Map();
  for (const rev of revsAsc) {
    const d = (rev.at || "").slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) continue;
    let grp = groupByDate.get(d);
    if (!grp) {
      grp = { date: d, events: [] };
      groupByDate.set(d, grp);
      revGroups.push(grp);
    }
    const oldMid = (rev.low + rev.high) / 2;
    const newMid = (rev.nextLow + rev.nextHigh) / 2;
    const deltaMidPct = oldMid > 0 ? round1(((newMid - oldMid) / oldMid) * 100) : null;
    grp.events.push({
      id: rev.id || "",
      at: rev.at,
      date: d,
      source: rev.source,
      low: round2(Math.min(rev.low, rev.high)),
      high: round2(Math.max(rev.low, rev.high)),
      nextLow: round2(Math.min(rev.nextLow, rev.nextHigh)),
      nextHigh: round2(Math.max(rev.nextLow, rev.nextHigh)),
      deltaMidPct,
      scenarioMode: rev.scenarioMode === "single" ? "single" : "range",
      reason: rev.reason || "",
      changes: rev.changes || [],
      revertedAt: rev.revertedAt || "",
    });
  }

  // Initial valuation state before the earliest recorded revision
  const firstRev = revsAsc[0] || null;
  const initHorizonYears = isForward
    ? (Number(firstRev?.prevInputs?.n) > 0 ? round1(Number(firstRev.prevInputs.n)) : horizon.years)
    : 0;
  const initialState = firstRev
    ? {
      low: round2(Math.min(firstRev.low, firstRev.high)),
      high: round2(Math.max(firstRev.low, firstRev.high)),
      scenarioMode: firstRev.prevScenarioMode || (firstRev.scenarioMode === "single" ? "single" : "range"),
      horizonYears: initHorizonYears,
    }
    : {
      low: cardLo,
      high: cardHi,
      scenarioMode: cardMode,
      horizonYears: horizon.years,
    };

  // Build ordered price axis (or synthetic valuation-only dates when price feed unavailable)
  const allPrices = normalizePricePoints(pricePoints, livePrice, today);
  const hasPrices = allPrices.length >= 2 || (allPrices.length === 1 && isPos(allPrices[0][1]));

  let baseDates; // array of [date, price|null]
  if (hasPrices) {
    const endDate = allPrices[allPrices.length - 1][0];
    const cutoff = RANGE_DAYS[cleanRange] ? isoDateOffset(endDate, -RANGE_DAYS[cleanRange]) : "";
    const sliced = cutoff ? allPrices.filter(([d]) => d >= cutoff) : allPrices.slice();
    baseDates = sliced.length >= 2 ? sliced : allPrices.slice(-Math.min(allPrices.length, 60));
  } else {
    // Pure valuation fallback axis when historical prices are unavailable
    const dateSet = new Set([today]);
    if (card.updatedAt && /^\d{4}-\d{2}-\d{2}/.test(card.updatedAt)) dateSet.add(card.updatedAt.slice(0, 10));
    for (const g of revGroups) {
      dateSet.add(isoDateOffset(g.date, -14));
      dateSet.add(g.date);
    }
    if (dateSet.size < 2) dateSet.add(isoDateOffset(today, -30));
    const sorted = [...dateSet].sort();
    const cutoff = RANGE_DAYS[cleanRange] ? isoDateOffset(sorted[sorted.length - 1], -RANGE_DAYS[cleanRange]) : "";
    const sliced = cutoff ? sorted.filter((d) => d >= cutoff) : sorted;
    const finalDates = sliced.length >= 2 ? sliced : sorted;
    baseDates = finalDates.map((d) => [d, d === today && isPos(livePrice) ? round2(livePrice) : null]);
  }

  // Ensure any revision date after the last price date is appended so it is never lost
  const lastBaseDate = baseDates[baseDates.length - 1][0];
  for (const g of revGroups) {
    if (g.date > lastBaseDate) {
      baseDates.push([g.date, isPos(livePrice) ? round2(livePrice) : baseDates[baseDates.length - 1][1]]);
    }
  }
  baseDates.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

  const startDate = baseDates[0][0];
  const endDate = baseDates[baseDates.length - 1][0];
  const mosFactor = Number.isFinite(Number(mos)) && Number(mos) > 0 && Number(mos) < 100
    ? 1 - Number(mos) / 100
    : 0;

  // Map each revision group onto the nearest trading date >= revDate (within chart window)
  const attachedByDate = new Map();
  let stateBeforeWindow = { ...initialState };
  for (const grp of revGroups) {
    const lastEv = grp.events[grp.events.length - 1];
    const nextState = {
      low: lastEv.nextLow,
      high: lastEv.nextHigh,
      scenarioMode: lastEv.scenarioMode,
      horizonYears: horizon.years,
    };
    if (grp.date < startDate) {
      stateBeforeWindow = nextState;
      continue;
    }
    // Find first axis date >= grp.date
    const slot = baseDates.find(([d]) => d >= grp.date);
    const targetDate = slot ? slot[0] : endDate;
    const existing = attachedByDate.get(targetDate) || { events: [], nextState };
    existing.events.push(...grp.events);
    existing.nextState = nextState;
    attachedByDate.set(targetDate, existing);
  }

  // If no revisions exist at all, place an informational "initial" marker on card.updatedAt when inside window
  const updatedDay = typeof card.updatedAt === "string" && /^\d{4}-\d{2}-\d{2}/.test(card.updatedAt)
    ? card.updatedAt.slice(0, 10)
    : "";
  if (!revGroups.length && updatedDay && updatedDay >= startDate && updatedDay <= endDate) {
    const slot = baseDates.find(([d]) => d >= updatedDay);
    const targetDate = slot ? slot[0] : endDate;
    attachedByDate.set(targetDate, {
      events: [{
        id: "initial",
        at: card.updatedAt,
        date: updatedDay,
        source: "initial",
        low: cardLo,
        high: cardHi,
        nextLow: cardLo,
        nextHigh: cardHi,
        deltaMidPct: null,
        scenarioMode: cardMode,
        reason: "",
        changes: [],
        revertedAt: "",
      }],
      nextState: { low: cardLo, high: cardHi, scenarioMode: cardMode, horizonYears: horizon.years },
    });
  }

  // Sweep axis dates to build rows & event marker index list
  const rows = [];
  const events = [];
  let active = { ...stateBeforeWindow };
  for (let i = 0; i < baseDates.length; i++) {
    const [date, price] = baseDates[i];
    const hit = attachedByDate.get(date) || null;
    if (hit) active = { ...hit.nextState };
    const lo = active.low;
    const hi = active.high;
    const mid = round2((lo + hi) / 2);
    const strikePrice = mosFactor > 0 ? round2(lo * mosFactor) : null;
    const hYears = active.horizonYears || 0;
    const targetYm = hYears > 0 ? addYearsMonth(date, hYears) : "";
    const cagr = hYears > 0 && isPos(price) ? impliedCagrRange(price, lo, hi, hYears) : null;
    const row = {
      index: i,
      date,
      price,
      low: lo,
      high: hi,
      mid,
      scenarioMode: active.scenarioMode,
      strikePrice,
      horizonYears: hYears,
      targetYm,
      cagr,
      events: hit ? hit.events : [],
    };
    rows.push(row);
    if (hit && hit.events.length) {
      const primary = hit.events[hit.events.length - 1];
      events.push({
        index: i,
        date,
        low: lo,
        high: hi,
        mid,
        primarySource: primary.source,
        count: hit.events.length,
        events: hit.events,
      });
    }
  }

  const lastRow = rows[rows.length - 1];
  const refPrice = isPos(livePrice) ? round2(livePrice) : (isPos(lastRow?.price) ? lastRow.price : null);
  const futureProjection = isForward
    ? {
      startDate: lastRow.date,
      startPrice: refPrice,
      low: cardLo,
      high: cardHi,
      mid: round2((cardLo + cardHi) / 2),
      scenarioMode: cardMode,
      years: horizon.years,
      targetYm: addYearsMonth(lastRow.date, horizon.years),
      cagr: isPos(refPrice) ? impliedCagrRange(refPrice, cardLo, cardHi, horizon.years) : null,
    }
    : null;

  return {
    empty: false,
    range: cleanRange,
    horizon,
    hasPrices,
    hasRevisions: revGroups.length > 0,
    totalRevisions: revsAsc.length,
    rows,
    events,
    futureProjection,
  };
}

/**
 * Compute Y-axis min/max bounds and clean tick values covering prices, valuation band,
 * optional strike line, and future target projection.
 */
export function computeChartBounds(rows, { showStrike = false, futureProjection = null } = {}) {
  const vals = [];
  for (const r of rows || []) {
    if (isPos(r.price)) vals.push(r.price);
    if (isPos(r.low)) vals.push(r.low);
    if (isPos(r.high)) vals.push(r.high);
    if (showStrike && isPos(r.strikePrice)) vals.push(r.strikePrice);
  }
  if (futureProjection) {
    if (isPos(futureProjection.low)) vals.push(futureProjection.low);
    if (isPos(futureProjection.high)) vals.push(futureProjection.high);
    if (isPos(futureProjection.startPrice)) vals.push(futureProjection.startPrice);
  }
  if (!vals.length) return { lo: 0, hi: 100, step: 25, ticks: [0, 25, 50, 75, 100] };

  const minV = Math.min(...vals);
  const maxV = Math.max(...vals);
  const span = maxV - minV || maxV * 0.2 || 10;
  const padLo = Math.max(0, minV - span * 0.1);
  const padHi = maxV + span * 0.12;
  const step = niceAxisStep((padHi - padLo) / 4);
  const lo = Math.max(0, Math.floor(padLo / step) * step);
  const hi = Math.ceil(padHi / step) * step;
  const ticks = [];
  for (let v = lo; v <= hi + step * 1e-6; v += step) {
    ticks.push(Math.round(v * 10000) / 10000);
    if (ticks.length > 10) break;
  }
  return { lo, hi: hi > lo ? hi : lo + step, step, ticks };
}

/**
 * Find the closest valuation-change marker within snapPx of mouseX inside the historical zone.
 */
export function findSnapEvent(events, totalPoints, mouseX, histWidth, snapPx = 14) {
  if (!Array.isArray(events) || !events.length || !(histWidth > 0) || totalPoints < 1) return null;
  const denom = Math.max(1, totalPoints - 1);
  let best = null;
  let bestDist = Infinity;
  for (const ev of events) {
    const x = (ev.index / denom) * histWidth;
    const d = Math.abs(mouseX - x);
    if (d <= snapPx && d < bestDist) {
      bestDist = d;
      best = ev;
    }
  }
  return best;
}
