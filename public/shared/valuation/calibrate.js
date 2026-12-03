// Pure isomorphic valuation calibration & revision history domain module (zero DOM).
// Shared by Worker (src/items.js) and browser UI (public/shared/valuation/save.js, board/calibration-ui.js).
import { MODELS, modeFields, runModel, runScenario } from "./index.js";

export const MAX_HISTORY_ENTRIES = 20;
const MAX_CHANGES_PER_REVISION = 12;
const MAX_SNAPSHOT_KEYS = 32;
const MONEY_METAS = new Set(["revenue", "netIncome", "netDebt", "ebitda", "fcf"]);
const REVISION_SOURCES = new Set(["calibration", "auto_calibration", "manual", "revert"]);
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const isFin = (n) => typeof n === "number" && Number.isFinite(n);
const clip = (s, max = 200) => (typeof s === "string" ? s.replace(/[\x00-\x1f]/g, " ").trim().slice(0, max) : "");
const round2 = (n) => Math.round(n * 100) / 100;
const round1 = (n) => Math.round(n * 10) / 10;

function makeRevisionId(at) {
  const rand = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID().slice(0, 8)
    : Math.random().toString(36).slice(2, 10);
  const stamp = String(at || "").replace(/[^0-9]/g, "").slice(0, 14) || String(Date.now());
  return `rev-${stamp}-${rand}`;
}

function cleanInputsSnapshot(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw)) {
    if (count >= MAX_SNAPSHOT_KEYS) break;
    if (!k || k.length > 60 || UNSAFE_KEYS.has(k)) continue;
    if (isFin(v)) {
      out[k] = v;
      count++;
    } else if (typeof v === "string") {
      out[k] = clip(v, 80);
      count++;
    } else if (typeof v === "boolean") {
      out[k] = v;
      count++;
    } else if (v && typeof v === "object" && !Array.isArray(v)) {
      const sub = {};
      if (isFin(v.c)) sub.c = v.c;
      if (isFin(v.o)) sub.o = v.o;
      if (Object.keys(sub).length) {
        out[k] = sub;
        count++;
      }
    }
  }
  return count > 0 ? out : null;
}

function formatCompactNum(v, { money = false, unit = "" } = {}) {
  if (!isFin(v)) return "—";
  if (money) {
    const abs = Math.abs(v);
    if (abs >= 1e12) return `${(v / 1e12).toFixed(2)}T`;
    if (abs >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
    if (abs >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
    return v.toFixed(0);
  }
  if (unit === "%") return `${round2(v)}%`;
  return String(round2(v));
}

function formatFieldVal(val, field, singleMode) {
  if (field.col === "dual") {
    const c = val && typeof val === "object" ? val.c : null;
    const o = val && typeof val === "object" ? val.o : null;
    if (singleMode) return formatCompactNum(c, field);
    return `${formatCompactNum(c, field)} / ${formatCompactNum(o, field)}`;
  }
  return formatCompactNum(val, field);
}

// Strict sanitizer for card.history stored inside items.valuations JSON.
export function cleanHistory(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw.slice(0, MAX_HISTORY_ENTRIES * 2)) {
    if (!item || typeof item !== "object") continue;
    const at = clip(item.at, 40);
    const low = Number(item.low), high = Number(item.high);
    const nextLow = Number(item.nextLow), nextHigh = Number(item.nextHigh);
    if (!at || !isFin(low) || !isFin(high) || !isFin(nextLow) || !isFin(nextHigh)) continue;
    const changes = (Array.isArray(item.changes) ? item.changes : [])
      .slice(0, MAX_CHANGES_PER_REVISION)
      .filter((ch) => ch && typeof ch.k === "string" && ch.k)
      .map((ch) => ({
        k: clip(ch.k, 60),
        label: clip(ch.label || ch.k, 80),
        before: clip(String(ch.before ?? ""), 80),
        after: clip(String(ch.after ?? ""), 80),
        ...(typeof ch.source === "string" && ch.source ? { source: clip(ch.source, 100) } : {}),
      }));
    const prevInputs = cleanInputsSnapshot(item.prevInputs);
    const revId = clip(item.id || "", 48);
    const revertedAt = clip(item.revertedAt || "", 40);
    const revertedFromId = clip(item.revertedFromId || "", 48);
    const signalKey = clip(item.signalKey || "", 120);
    const prevScenarioMode = item.prevScenarioMode === "single" || item.prevScenarioMode === "range" ? item.prevScenarioMode : "";
    out.push({
      ...(revId ? { id: revId } : {}),
      at,
      low: round2(low),
      high: round2(high),
      nextLow: round2(nextLow),
      nextHigh: round2(nextHigh),
      scenarioMode: item.scenarioMode === "single" ? "single" : "range",
      source: REVISION_SOURCES.has(item.source) ? item.source : "manual",
      reason: clip(item.reason || "", 200),
      changes,
      ...(prevInputs ? { prevInputs } : {}),
      ...(prevScenarioMode ? { prevScenarioMode } : {}),
      ...(signalKey ? { signalKey } : {}),
      ...(revertedAt ? { revertedAt } : {}),
      ...(revertedFromId ? { revertedFromId } : {}),
    });
    if (out.length >= MAX_HISTORY_ENTRIES) break;
  }
  return out;
}

// Compute concise field-level diffs between two input snapshots of the same model.
export function diffCardInputs(method, prevInputs, nextInputs, { scenarioMode = "range", lang = "zh" } = {}) {
  const model = MODELS.find((m) => m.key === method);
  if (!model || !prevInputs || !nextInputs) return [];
  const fields = modeFields(model, nextInputs._mode || prevInputs._mode, nextInputs);
  const singleMode = scenarioMode === "single";
  const diffs = [];
  for (const f of fields) {
    const money = !!f.money || MONEY_METAS.has(f.meta);
    const prev = prevInputs[f.k];
    const next = nextInputs[f.k];
    const changed = f.col === "dual"
      ? (singleMode
        ? prev?.c !== next?.c
        : (prev?.c !== next?.c || prev?.o !== next?.o))
      : prev !== next;
    if (!changed) continue;
    const label = (f.label && (f.label[lang] || f.label.zh || f.label.en)) || f.k;
    diffs.push({
      k: f.k,
      label: clip(label, 80),
      before: formatFieldVal(prev, { col: f.col, money, unit: f.unit || "" }, singleMode),
      after: formatFieldVal(next, { col: f.col, money, unit: f.unit || "" }, singleMode),
    });
    if (diffs.length >= MAX_CHANGES_PER_REVISION) break;
  }
  return diffs;
}

// Build a revision entry when an existing valuation card is modified. Returns null if unchanged.
export function buildRevisionEntry({ prevCard, nextValue, at = new Date().toISOString(), lang = "zh" } = {}) {
  if (!prevCard || !nextValue) return null;
  const oldLow = Number(prevCard.low), oldHigh = Number(prevCard.high);
  const nextLow = Number(nextValue.low), nextHigh = Number(nextValue.high);
  if (!isFin(oldLow) || !isFin(oldHigh) || !isFin(nextLow) || !isFin(nextHigh)) return null;
  const meta = nextValue.calibrationMeta && typeof nextValue.calibrationMeta === "object" ? nextValue.calibrationMeta : null;
  const scenarioMode = nextValue.scenarioMode === "single" ? "single" : "range";
  const changes = Array.isArray(meta?.changes) && meta.changes.length
    ? meta.changes
    : diffCardInputs(nextValue.method || prevCard.method, prevCard.inputs, nextValue.inputs, { scenarioMode, lang });
  const rangeChanged = Math.abs(oldLow - nextLow) > 0.005 || Math.abs(oldHigh - nextHigh) > 0.005;
  if (!rangeChanged && !changes.length && prevCard.method === nextValue.method) return null;
  const source = REVISION_SOURCES.has(meta?.source) ? meta.source : "manual";
  const saveSnapshot = source === "calibration" || source === "auto_calibration";
  return cleanHistory([{
    id: meta?.id || makeRevisionId(at),
    at,
    low: oldLow,
    high: oldHigh,
    nextLow,
    nextHigh,
    scenarioMode,
    source,
    reason: meta?.reason || nextValue.revisionReason || "",
    changes,
    ...(saveSnapshot && prevCard.inputs ? { prevInputs: prevCard.inputs } : {}),
    ...(saveSnapshot ? { prevScenarioMode: prevCard.scenarioMode === "single" ? "single" : "range" } : {}),
    ...(meta?.signalKey ? { signalKey: meta.signalKey } : {}),
  }])[0] || null;
}

// ── Grounded Parameter Calibration Engine ────────────────────────────────────

function normCur(cur) {
  const s = typeof cur === "string" ? cur.trim().toUpperCase() : "";
  return s === "RMB" ? "CNY" : s;
}

function currencyCompatible(acctCurrency, expectedCurrency) {
  const exp = normCur(expectedCurrency);
  const got = normCur(acctCurrency);
  if (!exp || !got) return true;
  return exp === got;
}

function annualSeries(financials, kind, field, expectedCurrency = "") {
  const acct = financials?.[kind]?.find((a) => a.field === field);
  if (!acct || !currencyCompatible(acct.currency, expectedCurrency)) return [];
  return (acct.values || [])
    .filter((v) => isFin(v?.value) && Number.isInteger(v.year))
    .slice()
    .sort((a, b) => a.year - b.year);
}

function latestAnnualValue(financials, kind, field, expectedCurrency = "") {
  const s = annualSeries(financials, kind, field, expectedCurrency);
  return s.length ? s[s.length - 1] : null;
}

function hasCurrencyMismatch(financials, kind, field, expectedCurrency) {
  const acct = financials?.[kind]?.find((a) => a.field === field);
  return Boolean(acct && acct.currency && expectedCurrency && !currencyCompatible(acct.currency, expectedCurrency));
}

function cagr3y(series) {
  if (!Array.isArray(series) || series.length < 2) return null;
  const end = series[series.length - 1];
  const start = series.find((v) => v.year === end.year - 3);
  if (!start || !(start.value > 0) || !(end.value > 0)) return null;
  return {
    value: round1((Math.pow(end.value / start.value, 1 / 3) - 1) * 100),
    period: `FY${start.year}–FY${end.year}`,
    year: end.year,
  };
}

function secAnnualMetric(secData, key, expectedCurrency) {
  if (!secData || secData.status !== "ok" || !Array.isArray(secData.metrics)) return null;
  const m = secData.metrics.find((x) => x && x.key === key);
  if (!m) return null;
  const expCur = normCur(expectedCurrency);
  const unit = m.unit || m.current?.unit || "";
  // Never mix SEC USD figures into a non-USD financial model (e.g. CNY/HKD ADR).
  if (expCur && unit && unit !== "USD/shares" && normCur(unit) !== expCur) return null;
  if (expCur && unit === "USD/shares" && expCur !== "USD") return null;

  // Prefer explicit latestAnnual (from 10-K/20-F even during Q1-Q3 10-Q seasons),
  // falling back to current when current itself is annual or instant (cash/debt).
  const curType = m.current?.periodType || m.periodType || "";
  const obs = (m.latestAnnual && isFin(m.latestAnnual.value))
    ? m.latestAnnual
    : (m.current && isFin(m.current.value) && (curType === "annual" || curType === "instant"))
      ? m.current
      : null;
  if (!obs) return null;
  const year = Number((obs.end || "").slice(0, 4)) || null;
  const yoyPct = obs === m.latestAnnual
    ? (isFin(obs.yoyPct) ? obs.yoyPct : (curType === "annual" && isFin(m.derived?.yoyPct) ? m.derived.yoyPct : null))
    : (isFin(m.derived?.yoyPct) ? m.derived.yoyPct : null);
  return {
    value: obs.value,
    year,
    period: `${obs.form || "SEC"} · ${obs.end || obs.filed || ""}`,
    source: `SEC ${obs.form || "EDGAR"}`,
    filingUrl: obs.filingUrl || "",
    filed: obs.filed || "",
    yoyPct,
  };
}

function pickBestBaseline(secCandidate, finEntry, finSourceLabel, lang) {
  const zh = lang !== "en";
  if (secCandidate && (!finEntry || (secCandidate.year && secCandidate.year >= finEntry.year))) {
    return secCandidate;
  }
  if (finEntry && isFin(finEntry.value)) {
    return {
      value: finEntry.value,
      year: finEntry.year,
      period: `FY${finEntry.year} · ${zh ? "年报" : "Annual"}`,
      source: finSourceLabel,
      filingUrl: "",
      filed: "",
    };
  }
  return null;
}

function relDiff(before, after) {
  if (!isFin(before) || !isFin(after)) return Infinity;
  const denom = Math.max(Math.abs(before), Math.abs(after), 1e-6);
  return Math.abs(after - before) / denom;
}

// Gently nudge a dual or single forward assumption toward realized performance (50% damped).
function dampedAssumption(currentVal, realizedVal, { min = -30, max = 80, singleMode = false } = {}) {
  const clamp = (x) => Math.max(min, Math.min(max, round1(x)));
  if (currentVal && typeof currentVal === "object") {
    const c = isFin(currentVal.c) ? currentVal.c : null;
    if (singleMode) {
      if (c === null) return null;
      return { c: clamp(c + (realizedVal - c) * 0.5), o: currentVal.o };
    }
    const o = isFin(currentVal.o) ? currentVal.o : null;
    if (c === null || o === null) return null;
    const mid = (c + o) / 2;
    const gap = realizedVal - mid;
    const step = gap * 0.5;
    const nextC = clamp(c + step);
    const nextO = clamp(o + step);
    return { c: Math.min(nextC, nextO), o: Math.max(nextC, nextO) };
  }
  if (!isFin(currentVal)) return null;
  return clamp(currentVal + (realizedVal - currentVal) * 0.5);
}

/**
 * Generate source-grounded parameter calibration proposals for a saved valuation card.
 * Works across ALL markets (US via SEC EDGAR + financials; HK/A-shares via annual/quarter financials + statics).
 */
export function proposeValuationCalibration({
  card,
  ctx = {},
  annualFinancials = null,
  secData = null,
  dividends = null,
  financialsSource = "",
  lang = "zh",
} = {}) {
  if (!card || !card.method || !card.inputs) {
    return { supported: false, reason: "no_card", proposals: [], model: null };
  }
  const model = MODELS.find((m) => m.key === card.method);
  if (!model || typeof model.run === "function") {
    return { supported: false, reason: "unsupported_model", proposals: [], model: model || null };
  }

  const zh = lang !== "en";
  const T = (a, b) => (zh ? a : b);
  const finSource = financialsSource === "longbridge"
    ? T("长桥财报", "Longbridge financials")
    : financialsSource === "eastmoney"
      ? T("东财财报", "Eastmoney financials")
      : T("财报数据", "Financial reports");
  const expectedCur = ctx.currency || (secData?.market === "us" ? "USD" : "");
  const fields = modeFields(model, card.inputs._mode || model.defaultMode, card.inputs);
  const singleMode = card.scenarioMode === "single";

  // Currency-matched series for monetary baselines; dimensionless series (growth/margins) are currency-invariant.
  const revSeriesBase = annualSeries(annualFinancials, "IS", "OperatingRevenue", expectedCur);
  const niSeriesBase = annualSeries(annualFinancials, "IS", "NetProfit", expectedCur);
  const fcfSeriesBase = annualSeries(annualFinancials, "CF", "NetFreeCashFlow", expectedCur);
  const revSeries = annualSeries(annualFinancials, "IS", "OperatingRevenue");
  const niSeries = annualSeries(annualFinancials, "IS", "NetProfit");
  const oiSeries = annualSeries(annualFinancials, "IS", "OperatingIncome");
  const fcfSeries = annualSeries(annualFinancials, "CF", "NetFreeCashFlow");
  const cashLatest = latestAnnualValue(annualFinancials, "BS", "CashAndCashEquivalents", expectedCur);
  const stDebt = latestAnnualValue(annualFinancials, "BS", "ShortTermBorrowings", expectedCur);
  const ltDebt = latestAnnualValue(annualFinancials, "BS", "LongTermBorrowings", expectedCur);
  const bsCurrencyMismatch = hasCurrencyMismatch(annualFinancials, "BS", "NetDebt", expectedCur)
    || hasCurrencyMismatch(annualFinancials, "BS", "CashAndCashEquivalents", expectedCur)
    || hasCurrencyMismatch(annualFinancials, "IS", "OperatingRevenue", expectedCur);
  const finNetDebt = cashLatest && (stDebt || ltDebt)
    ? {
      year: cashLatest.year,
      value: (stDebt?.year === cashLatest.year ? stDebt.value : 0)
        + (ltDebt?.year === cashLatest.year ? ltDebt.value : 0)
        - cashLatest.value,
    }
    : (!bsCurrencyMismatch && isFin(ctx.netDebt) ? { year: revSeriesBase.at(-1)?.year || new Date().getUTCFullYear(), value: ctx.netDebt } : null);

  const secCash = secAnnualMetric(secData, "cash", expectedCur);
  const secDebt = secAnnualMetric(secData, "debt", expectedCur);
  const secNetDebt = secCash && secDebt
    ? {
      value: secDebt.value - secCash.value,
      year: Math.max(secDebt.year || 0, secCash.year || 0) || null,
      period: secDebt.period,
      source: secDebt.source,
      filingUrl: secDebt.filingUrl || secCash.filingUrl,
      filed: secDebt.filed || secCash.filed,
    }
    : null;

  const divSeries = (dividends?.years || [])
    .filter((v) => isFin(v?.perShare) && Number.isInteger(v.year))
    .map((v) => ({ year: v.year, value: v.perShare }))
    .sort((a, b) => a.year - b.year);

  const proposals = [];

  for (const field of fields) {
    const money = !!field.money || MONEY_METAS.has(field.meta);
    const label = (field.label && (field.label[lang] || field.label.zh || field.label.en)) || field.k;
    const curVal = card.inputs[field.k];

    // 1. Single-column baseline financial actuals (checked by default when changed >= 2%)
    if (field.col === "single") {
      let cand = null;
      if (field.meta === "revenue") {
        cand = pickBestBaseline(secAnnualMetric(secData, "revenue", expectedCur), revSeriesBase.at(-1), finSource, lang);
      } else if (field.meta === "netIncome") {
        cand = pickBestBaseline(secAnnualMetric(secData, "netIncome", expectedCur), niSeriesBase.at(-1), finSource, lang);
      } else if (field.meta === "fcf") {
        cand = pickBestBaseline(secAnnualMetric(secData, "fcf", expectedCur), fcfSeriesBase.at(-1), finSource, lang);
      } else if (field.meta === "netDebt") {
        cand = pickBestBaseline(secNetDebt, finNetDebt, finSource, lang);
      } else if (field.meta === "eps") {
        const secEps = secAnnualMetric(secData, "eps", expectedCur);
        if (isFin(ctx.epsTtm) && ctx.epsTtm > 0) {
          cand = { value: round2(ctx.epsTtm), period: T("最新 TTM EPS", "Latest TTM EPS"), source: T("行情静态数据", "Market statics"), filingUrl: "" };
        } else if (secEps && secEps.value > 0) {
          cand = { ...secEps, value: round2(secEps.value) };
        }
      } else if (field.meta === "bps" && isFin(ctx.bps) && ctx.bps > 0) {
        cand = { value: round2(ctx.bps), period: T("最新每股净资产", "Latest book value/share"), source: T("行情静态数据", "Market statics"), filingUrl: "" };
      } else if (field.meta === "dps") {
        const latestDps = isFin(ctx.dpsTtm) && ctx.dpsTtm > 0 ? ctx.dpsTtm : divSeries.at(-1)?.value;
        if (isFin(latestDps) && latestDps > 0) {
          cand = { value: Math.round(latestDps * 1e4) / 1e4, period: T("近12个月/最新年度派息", "Latest annual/TTM DPS"), source: T("股息历史", "Dividend feed"), filingUrl: "" };
        }
      }

      if (cand && isFin(cand.value)) {
        // Avoid negative baseline proposals for models requiring positive base (except netDebt which can be negative net cash)
        if (field.meta !== "netDebt" && cand.value <= 0) continue;
        // Guard against extreme scale mismatch (>20x) that suggests unit discrepancy
        if (field.meta !== "netDebt" && isFin(curVal) && curVal > 0 && (cand.value / curVal > 20 || curVal / cand.value > 20)) continue;
        const threshold = field.meta === "netDebt" ? 0.08 : 0.02;
        if (isFin(curVal) && relDiff(curVal, cand.value) < threshold) continue;
        if (field.meta === "netDebt" && isFin(curVal) && Math.abs(cand.value - curVal) < 1e6) continue;
        const pctDiff = isFin(curVal) && Math.abs(curVal) > 1e-6 ? round1(((cand.value - curVal) / Math.abs(curVal)) * 100) : null;
        proposals.push({
          k: field.k,
          meta: field.meta || "",
          label,
          col: "single",
          unit: field.unit || "",
          money,
          kind: "baseline",
          checked: true,
          current: isFin(curVal) ? curVal : null,
          proposed: cand.value,
          source: cand.source,
          period: cand.period,
          filingUrl: cand.filingUrl || "",
          rationale: pctDiff !== null
            ? T(`最新财报基期较原估值变动 ${pctDiff > 0 ? "+" : ""}${pctDiff}%`, `Latest reported baseline shifted ${pctDiff > 0 ? "+" : ""}${pctDiff}% vs saved valuation`)
            : T("同步最新财报基期数据", "Sync latest reported baseline figure"),
        });
      }
      continue;
    }

    // 2. Forward growth / margin assumptions (optional, unchecked by default so user opts in deliberately)
    if (field.col === "dual" && curVal && typeof curVal === "object") {
      const midCur = singleMode
        ? (isFin(curVal.c) ? curVal.c : null)
        : (isFin(curVal.c) && isFin(curVal.o) ? (curVal.c + curVal.o) / 2 : null);
      if (midCur === null) continue;

      let realized = null;
      if (field.meta === "revGrowth") {
        const g = cagr3y(revSeries);
        const secRev = secAnnualMetric(secData, "revenue", expectedCur);
        if (secRev && isFin(secRev.yoyPct) && (!g || (secRev.year && secRev.year >= g.year))) {
          realized = { value: round1(secRev.yoyPct), period: `${secRev.period} YoY`, source: secRev.source, filingUrl: secRev.filingUrl };
        } else if (g) {
          realized = { value: g.value, period: `${g.period} 3Y CAGR`, source: finSource, filingUrl: "" };
        }
      } else if (field.meta === "niGrowth" || field.meta === "epsGrowth") {
        const g = cagr3y(niSeries);
        const secKey = field.meta === "epsGrowth" ? "eps" : "netIncome";
        const secM = secAnnualMetric(secData, secKey, expectedCur) || secAnnualMetric(secData, "netIncome", expectedCur);
        if (secM && isFin(secM.yoyPct) && (!g || (secM.year && secM.year >= g.year))) {
          realized = { value: round1(secM.yoyPct), period: `${secM.period} YoY`, source: secM.source, filingUrl: secM.filingUrl };
        } else if (g) {
          realized = { value: g.value, period: `${g.period} 3Y CAGR`, source: finSource, filingUrl: "" };
        }
      } else if (field.meta === "fcfGrowth") {
        const g = cagr3y(fcfSeries);
        const secFcf = secAnnualMetric(secData, "fcf", expectedCur);
        if (secFcf && isFin(secFcf.yoyPct) && (!g || (secFcf.year && secFcf.year >= g.year))) {
          realized = { value: round1(secFcf.yoyPct), period: `${secFcf.period} YoY`, source: secFcf.source, filingUrl: secFcf.filingUrl };
        } else if (g) {
          realized = { value: g.value, period: `${g.period} 3Y CAGR`, source: finSource, filingUrl: "" };
        }
      } else if (field.meta === "divGrowth") {
        const g = cagr3y(divSeries);
        if (g) realized = { value: g.value, period: `${g.period} 3Y CAGR`, source: T("股息历史", "Dividend feed"), filingUrl: "" };
      } else if (field.meta === "opMargin" || field.meta === "netMargin") {
        const num = (field.meta === "opMargin" ? oiSeries : niSeries).at(-1);
        const den = num && revSeries.find((r) => r.year === num.year);
        if (den && den.value > 0) {
          realized = {
            value: round1((num.value / den.value) * 100),
            period: `FY${num.year} ${T("实际利润率", "actual margin")}`,
            source: finSource,
            filingUrl: "",
          };
        }
      }

      if (!realized || !isFin(realized.value)) continue;
      const isMargin = field.meta === "opMargin" || field.meta === "netMargin";
      const minGap = isMargin ? 2 : 3;
      if (Math.abs(realized.value - midCur) < minGap) continue;
      const nudged = dampedAssumption(curVal, realized.value, { ...(isMargin ? { min: 1, max: 75 } : { min: -15, max: 50 }), singleMode });
      if (!nudged) continue;
      const proposed = nudged;
      proposals.push({
        k: field.k,
        meta: field.meta || "",
        label,
        col: "dual",
        unit: field.unit || "%",
        money: false,
        kind: "assumption",
        checked: false,
        current: { c: curVal.c, o: curVal.o },
        proposed,
        realized: realized.value,
        source: realized.source,
        period: realized.period,
        filingUrl: realized.filingUrl || "",
        rationale: T(
          `实际表现 ${realized.value}%（${realized.period}）与原假设中枢 ${round1(midCur)}% 存在偏离，建议向实际方向温和回调 50%`,
          `Realized ${realized.value}% (${realized.period}) diverges from assumed midpoint ${round1(midCur)}%; suggests a 50% damped recalibration`,
        ),
      });
    }
  }

  return {
    supported: true,
    model,
    proposals,
    hasBaselineUpdates: proposals.some((p) => p.kind === "baseline"),
    hasAssumptionUpdates: proposals.some((p) => p.kind === "assumption"),
  };
}

/**
 * Simulate applying selected proposals (and optional user overrides) to a saved valuation card.
 * Uses the canonical runModel / runScenario math so preview matches saved output 100%.
 */
export function simulateCalibration({
  card,
  ctx = {},
  proposals = [],
  selectedKeys = null,
  overrides = {},
  lang = "zh",
} = {}) {
  if (!card || !card.method || !card.inputs) return { valid: false, error: "no_card" };
  const model = MODELS.find((m) => m.key === card.method);
  if (!model) return { valid: false, error: "unknown_model" };

  const activeSet = selectedKeys instanceof Set
    ? selectedKeys
    : new Set(proposals.filter((p) => p.checked).map((p) => p.k));

  const nextInputs = structuredClone(card.inputs);
  const appliedChanges = [];
  const singleMode = card.scenarioMode === "single";

  for (const p of proposals) {
    if (!activeSet.has(p.k)) continue;
    const override = Object.hasOwn(overrides, p.k) ? overrides[p.k] : undefined;
    const targetVal = override !== undefined ? override : p.proposed;
    if (p.col === "dual") {
      if (!targetVal || typeof targetVal !== "object" || !isFin(targetVal.c) || (!singleMode && !isFin(targetVal.o))) {
        return { valid: false, error: `bad_input:${p.k}` };
      }
      nextInputs[p.k] = {
        ...(nextInputs[p.k] && typeof nextInputs[p.k] === "object" ? nextInputs[p.k] : {}),
        c: Number(targetVal.c),
        ...(singleMode ? {} : { o: Number(targetVal.o) }),
      };
    } else {
      if (!isFin(Number(targetVal))) return { valid: false, error: `bad_input:${p.k}` };
      nextInputs[p.k] = Number(targetVal);
    }
    appliedChanges.push({
      k: p.k,
      label: p.label,
      before: formatFieldVal(p.current, p, singleMode),
      after: formatFieldVal(nextInputs[p.k], p, singleMode),
      source: p.source || "",
    });
  }

  let afterLow = null, afterHigh = null;
  if (singleMode) {
    const val = runScenario(model, nextInputs, ctx, "c");
    afterLow = val;
    afterHigh = val;
  } else {
    const out = runModel(model, nextInputs, ctx);
    afterLow = out?.low ?? null;
    afterHigh = out?.high ?? null;
  }

  const beforeLow = Number(card.low), beforeHigh = Number(card.high);
  const beforeMid = (beforeLow + beforeHigh) / 2;
  const allowZero = !!model.allowZero;
  const rangeOk = isFin(afterLow) && isFin(afterHigh)
    && (allowZero ? afterLow >= 0 : afterLow > 0)
    && (singleMode ? afterHigh === afterLow : afterHigh > afterLow);

  if (!rangeOk) {
    return {
      valid: false,
      error: "invalid_result",
      before: { low: round2(beforeLow), high: round2(beforeHigh), mid: round2(beforeMid) },
      after: { low: afterLow, high: afterHigh, mid: null },
      nextInputs,
      changes: appliedChanges,
    };
  }

  const afterMid = (afterLow + afterHigh) / 2;
  const pct = (a, b) => (isFin(a) && a > 0 && isFin(b) ? round1(((b - a) / a) * 100) : null);

  return {
    valid: true,
    before: { low: round2(beforeLow), high: round2(beforeHigh), mid: round2(beforeMid) },
    after: { low: round2(afterLow), high: round2(afterHigh), mid: round2(afterMid) },
    deltaLowPct: pct(beforeLow, afterLow),
    deltaHighPct: pct(beforeHigh, afterHigh),
    deltaMidPct: pct(beforeMid, afterMid),
    nextInputs,
    changes: appliedChanges,
    lang,
  };
}

/**
 * Automatically calibrate an item's selected valuation card when fresh fundamentals arrive.
 * Applies baseline financial actuals + 50% damped forward assumptions (unless includeAssumptions=false),
 * writes an immutable revision record with pre-update input snapshot for 1-click rollback,
 * and deduplicates per signalKey so a rolled-back or already-applied report never re-applies.
 */
export function autoCalibrateItem({
  item,
  ctx = {},
  annualFinancials = null,
  secData = null,
  dividends = null,
  financialsSource = "",
  signalKey = "",
  latestLabel = "",
  latestDate = "",
  includeAssumptions = true,
  lang = "zh",
  at = new Date().toISOString(),
} = {}) {
  const cards = Array.isArray(item?.valuations) ? item.valuations : [];
  const card = item?.selectedValuationId
    ? cards.find((c) => c && c.id === item.selectedValuationId)
    : null;
  if (!card) return { updated: false, reason: "no_selected_card" };

  const prevHistory = cleanHistory(card.history);
  if (signalKey && prevHistory.some((h) => h.signalKey === signalKey)) {
    return { updated: false, reason: "already_calibrated_for_signal" };
  }

  const prop = proposeValuationCalibration({
    card,
    ctx,
    annualFinancials,
    secData,
    dividends,
    financialsSource,
    lang,
  });
  if (!prop.supported || !prop.proposals.length) {
    return { updated: false, reason: prop.reason || "no_proposals" };
  }

  const chosen = includeAssumptions
    ? prop.proposals
    : prop.proposals.filter((p) => p.kind === "baseline");
  if (!chosen.length) {
    return { updated: false, reason: "no_selected_proposals" };
  }

  const selectedKeys = new Set(chosen.map((p) => p.k));
  const sim = simulateCalibration({ card, ctx, proposals: prop.proposals, selectedKeys, lang });
  if (!sim.valid || !sim.changes.length) {
    return { updated: false, reason: sim.error || "invalid_simulation" };
  }

  const rangeChanged = Math.abs(sim.before.low - sim.after.low) > 0.005 || Math.abs(sim.before.high - sim.after.high) > 0.005;
  if (!rangeChanged && !sim.changes.length) {
    return { updated: false, reason: "unchanged" };
  }

  const zh = lang !== "en";
  const hasAssump = chosen.some((p) => p.kind === "assumption");
  const srcPrefix = [latestLabel, latestDate].filter(Boolean).join(" ").trim()
    || chosen[0]?.period
    || (zh ? "最新财报" : "Latest report");
  const scopeDesc = hasAssump
    ? (zh ? "基期事实 + 50% 阻尼假设" : "base facts + 50% damped assumptions")
    : (zh ? "基期事实" : "base facts");
  const reason = zh
    ? `${srcPrefix} 自动基本面校准（${scopeDesc}）`
    : `${srcPrefix} auto fundamental calibration (${scopeDesc})`;

  const revId = makeRevisionId(at);
  const revision = buildRevisionEntry({
    prevCard: card,
    nextValue: {
      method: card.method,
      inputs: sim.nextInputs,
      low: sim.after.low,
      high: sim.after.high,
      scenarioMode: card.scenarioMode,
      calibrationMeta: {
        id: revId,
        source: "auto_calibration",
        reason,
        changes: sim.changes,
        signalKey,
      },
    },
    at,
    lang,
  });
  if (!revision) return { updated: false, reason: "unchanged" };

  const history = [revision, ...prevHistory].slice(0, MAX_HISTORY_ENTRIES);
  const nextCard = {
    ...card,
    inputs: sim.nextInputs,
    low: sim.after.low,
    high: sim.after.high,
    updatedAt: at,
    history,
  };
  delete nextCard.review;
  delete nextCard.reviewedAt;

  const nextValuations = cards.map((c) => (c.id === card.id ? nextCard : c));
  return {
    updated: true,
    cardId: card.id,
    fairLow: sim.after.low,
    fairHigh: sim.after.high,
    deltaMidPct: sim.deltaMidPct,
    revision,
    nextValuations,
  };
}

/**
 * Losslessly revert a valuation card to the snapshot captured before a calibration revision,
 * and append an immutable "revert" entry to the card's revision history.
 */
export function revertValuationRevision({
  item,
  cardId = "",
  revisionId = "",
  at = new Date().toISOString(),
  lang = "zh",
} = {}) {
  const cards = Array.isArray(item?.valuations) ? item.valuations : [];
  const targetCardId = cardId || item?.selectedValuationId || "";
  const card = cards.find((c) => c && c.id === targetCardId);
  if (!card) return { ok: false, error: "card_not_found" };

  const history = cleanHistory(card.history);
  const targetIdx = revisionId
    ? history.findIndex((h) => h.id === revisionId)
    : history.findIndex((h) => h.prevInputs && !h.revertedAt);
  if (targetIdx < 0) return { ok: false, error: "revision_not_found" };

  const targetRev = history[targetIdx];
  if (targetRev.revertedAt) return { ok: false, error: "already_reverted" };
  if (!targetRev.prevInputs) return { ok: false, error: "snapshot_unavailable" };

  const zh = lang !== "en";
  const restoredInputs = structuredClone(targetRev.prevInputs);
  const restoredMode = targetRev.prevScenarioMode || (card.scenarioMode === "single" ? "single" : "range");
  const curLow = round2(Number(card.low));
  const curHigh = round2(Number(card.high));
  const restoredLow = round2(targetRev.low);
  const restoredHigh = round2(targetRev.high);
  if (!isFin(restoredLow) || !isFin(restoredHigh)) return { ok: false, error: "invalid_snapshot" };

  const reversedChanges = (targetRev.changes || []).map((ch) => ({
    k: ch.k,
    label: ch.label,
    before: ch.after,
    after: ch.before,
    ...(ch.source ? { source: ch.source } : {}),
  }));

  const revertRevision = cleanHistory([{
    id: makeRevisionId(at),
    at,
    low: isFin(curLow) ? curLow : targetRev.nextLow,
    high: isFin(curHigh) ? curHigh : targetRev.nextHigh,
    nextLow: restoredLow,
    nextHigh: restoredHigh,
    scenarioMode: restoredMode,
    source: "revert",
    reason: zh
      ? `回滚恢复至校准前估值${targetRev.reason ? `（原记录：${targetRev.reason.slice(0, 60)}）` : ""}`
      : `Reverted to pre-calibration valuation${targetRev.reason ? ` (from: ${targetRev.reason.slice(0, 60)})` : ""}`,
    changes: reversedChanges,
    ...(targetRev.id ? { revertedFromId: targetRev.id } : {}),
  }])[0];

  const markedHistory = history.map((h, i) => (i === targetIdx ? { ...h, revertedAt: at } : h));
  const nextHistory = [revertRevision, ...markedHistory].slice(0, MAX_HISTORY_ENTRIES);

  const nextCard = {
    ...card,
    inputs: restoredInputs,
    low: restoredLow,
    high: restoredHigh,
    scenarioMode: restoredMode,
    updatedAt: at,
    history: nextHistory,
  };
  delete nextCard.review;
  delete nextCard.reviewedAt;

  const nextValuations = cards.map((c) => (c.id === card.id ? nextCard : c));
  const isSelected = item?.selectedValuationId === card.id;
  return {
    ok: true,
    cardId: card.id,
    fairLow: isSelected ? restoredLow : item.fairLow,
    fairHigh: isSelected ? restoredHigh : item.fairHigh,
    nextValuations,
    revertRevision,
    revertedId: targetRev.id || "",
  };
}
