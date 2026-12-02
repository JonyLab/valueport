// Pure isomorphic SEC EDGAR earnings extraction, delta calculation, and valuation calibration logic.
// Zero DOM / browser-only dependencies — shared across Worker (src/) and browser UI (public/shared/).
import { hasFairRange } from "./core.js";
import { zoneOfPrice } from "./valuation-alerts.js";

const DATE_RX = /^\d{4}-\d{2}-\d{2}$/;
const ACCN_RX = /^\d{10}-\d{2}-\d{6}$/;
const DOC_RX = /^[A-Za-z0-9._-]{1,180}$/;
const PERIODIC_FORMS = new Set(["10-K", "10-K/A", "10-Q", "10-Q/A", "20-F", "20-F/A"]);
const DEFAULT_FILING_FORMS = new Set(["10-K", "10-Q", "8-K", "20-F", "6-K"]);

export const SEC_METRIC_DEFS = [
  {
    key: "revenue",
    kind: "duration",
    unitPref: ["USD"],
    tags: [
      ["us-gaap", "RevenueFromContractWithCustomerExcludingAssessedTax"],
      ["us-gaap", "Revenues"],
      ["us-gaap", "SalesRevenueNet"],
      ["us-gaap", "RevenueFromContractWithCustomerIncludingAssessedTax"],
      ["us-gaap", "SalesRevenueGoodsNet"],
      ["us-gaap", "SalesRevenueServicesNet"],
      ["ifrs-full", "Revenue"],
      ["ifrs-full", "RevenueFromContractsWithCustomers"],
    ],
  },
  {
    key: "ocf",
    kind: "duration",
    unitPref: ["USD"],
    tags: [
      ["us-gaap", "NetCashProvidedByUsedInOperatingActivities"],
      ["us-gaap", "NetCashProvidedByUsedInOperatingActivitiesContinuingOperations"],
      ["ifrs-full", "CashFlowsFromUsedInOperatingActivities"],
    ],
  },
  {
    key: "capex",
    kind: "duration",
    unitPref: ["USD"],
    tags: [
      ["us-gaap", "PaymentsToAcquirePropertyPlantAndEquipment"],
      ["us-gaap", "PaymentsToAcquireProductiveAssets"],
      ["us-gaap", "CapitalExpendituresIncurredButNotYetPaid"],
      ["us-gaap", "PropertyPlantAndEquipmentAdditions"],
      ["ifrs-full", "PurchaseOfPropertyPlantAndEquipmentClassifiedAsInvestingActivities"],
    ],
  },
  {
    key: "netIncome",
    kind: "duration",
    unitPref: ["USD"],
    tags: [
      ["us-gaap", "NetIncomeLoss"],
      ["us-gaap", "ProfitLoss"],
      ["us-gaap", "NetIncomeLossAvailableToCommonStockholdersBasic"],
      ["ifrs-full", "ProfitLoss"],
      ["ifrs-full", "ProfitLossAttributableToOwnersOfParent"],
    ],
  },
  {
    key: "eps",
    kind: "duration",
    unitPref: ["USD/shares"],
    tags: [
      ["us-gaap", "EarningsPerShareDiluted"],
      ["us-gaap", "EarningsPerShareBasic"],
      ["ifrs-full", "DilutedEarningsLossPerShare"],
      ["ifrs-full", "BasicEarningsLossPerShare"],
    ],
  },
  {
    key: "cash",
    kind: "instant",
    unitPref: ["USD"],
    tags: [
      ["us-gaap", "CashAndCashEquivalentsAtCarryingValue"],
      ["us-gaap", "CashCashEquivalentsAndShortTermInvestments"],
      ["us-gaap", "CashCashEquivalentsRestrictedCashAndRestrictedCashEquivalents"],
      ["ifrs-full", "CashAndCashEquivalents"],
    ],
  },
  {
    key: "debt",
    kind: "instant",
    unitPref: ["USD"],
    tags: [
      ["us-gaap", "LongTermDebtAndCapitalLeaseObligations"],
      ["us-gaap", "LongTermDebt"],
      ["us-gaap", "LongTermDebtNoncurrent"],
      ["us-gaap", "DebtAndCapitalLeaseObligations"],
      ["us-gaap", "ShortTermBorrowings"],
      ["ifrs-full", "NoncurrentFinancialLiabilities"],
    ],
  },
];

// Parse ValuePort symbol (e.g. "usAAPL", "hk00700", "sh600519") or raw ticker ("AAPL", "BRK.B").
export function parseUsTicker(raw) {
  const s = String(raw || "").trim();
  if (!s || s.length > 24) return { isUs: false, market: "unknown", ticker: "", secTicker: "", altTickers: [] };
  const nonUs = /^(hk|sh|sz|bj)(\d{1,8})$/i.exec(s);
  if (nonUs) {
    return { isUs: false, market: nonUs[1].toLowerCase(), ticker: "", secTicker: "", altTickers: [] };
  }
  if (/^\d{5,6}$/.test(s)) {
    return { isUs: false, market: s.length === 5 ? "hk" : "cn", ticker: "", secTicker: "", altTickers: [] };
  }
  let ticker = "";
  // ValuePort internal US symbols always use lowercase "us" + uppercase ticker (e.g. "usAAPL", "usUSB").
  // Lowercase bare tickers like "usb", "usm", "uso", "usfd" must NOT be stripped of their "us" prefix.
  if (/^us[A-Z][A-Za-z0-9.-]{0,15}$/.test(s)) {
    ticker = s.slice(2).toUpperCase();
  } else if (/^[A-Za-z][A-Za-z0-9.-]{0,15}$/.test(s)) {
    ticker = s.toUpperCase();
  } else {
    return { isUs: false, market: "unknown", ticker: "", secTicker: "", altTickers: [] };
  }
  const secTicker = ticker.replace(/\./g, "-");
  const dotTicker = ticker.replace(/-/g, ".");
  const altTickers = [...new Set([secTicker, ticker, dotTicker])];
  return { isUs: true, market: "us", ticker, secTicker, altTickers };
}

export function padCik(cik) {
  const digits = String(cik ?? "").replace(/\D/g, "");
  if (!digits || Number(digits) <= 0) return "";
  return digits.padStart(10, "0");
}

export function secCompanyUrl(cik) {
  const cik10 = padCik(cik);
  return cik10 ? `https://www.sec.gov/edgar/browse/?CIK=CIK${cik10}` : "";
}

// Build strict official SEC.gov filing URLs (never accepts arbitrary external URLs).
export function secFilingUrl(cik, accessionNumber, primaryDocument = "") {
  const cik10 = padCik(cik);
  const accn = String(accessionNumber || "").trim();
  if (!cik10 || !ACCN_RX.test(accn)) return { filingUrl: "", indexUrl: "" };
  const cikNum = String(Number(cik10));
  const accNoDash = accn.replace(/-/g, "");
  const base = `https://www.sec.gov/Archives/edgar/data/${cikNum}/${accNoDash}/`;
  const indexUrl = `${base}${accn}-index.htm`;
  const doc = String(primaryDocument || "").trim();
  const safeDoc = doc && DOC_RX.test(doc) && !doc.includes("..") ? doc : "";
  return {
    filingUrl: safeDoc ? `${base}${safeDoc}` : indexUrl,
    indexUrl,
  };
}

function parseItemsField(raw) {
  if (Array.isArray(raw)) {
    return raw.map((x) => String(x || "").trim()).filter((x) => /^\d+\.\d+$/.test(x));
  }
  if (typeof raw === "string" && raw.trim()) {
    return raw.split(/[,\s]+/).map((x) => x.trim()).filter((x) => /^\d+\.\d+$/.test(x));
  }
  return [];
}

// Extract recent 10-K / 10-Q / 8-K (and 20-F / 6-K for US-listed ADRs) from SEC submissions JSON.
export function extractRecentFilings(submissions, cik, { limit = 15, forms = DEFAULT_FILING_FORMS } = {}) {
  const recent = submissions?.filings?.recent;
  if (!recent || !Array.isArray(recent.form)) return [];
  const formSet = forms instanceof Set ? forms : new Set(forms);
  const out = [];
  const count = Math.min(recent.form.length, 1500);
  for (let i = 0; i < count; i++) {
    const form = String(recent.form[i] || "").trim().toUpperCase();
    const baseForm = form.replace(/\/A$/, "");
    if (!formSet.has(baseForm)) continue;
    const accessionNumber = String(recent.accessionNumber?.[i] || "").trim();
    const filingDate = String(recent.filingDate?.[i] || "").trim();
    if (!ACCN_RX.test(accessionNumber) || !DATE_RX.test(filingDate)) continue;
    const reportDateRaw = String(recent.reportDate?.[i] || "").trim();
    const reportDate = DATE_RX.test(reportDateRaw) ? reportDateRaw : "";
    const primaryDocument = String(recent.primaryDocument?.[i] || "").trim();
    const primaryDocDescription = String(recent.primaryDocDescription?.[i] || "").trim().slice(0, 140);
    const items = parseItemsField(recent.items?.[i]);
    const urls = secFilingUrl(cik, accessionNumber, primaryDocument);
    if (!urls.indexUrl) continue;
    out.push({
      form,
      baseForm,
      accessionNumber,
      filingDate,
      reportDate,
      primaryDocument: DOC_RX.test(primaryDocument) && !primaryDocument.includes("..") ? primaryDocument : "",
      primaryDocDescription,
      items,
      isEarningsRelease: baseForm === "8-K" && items.includes("2.02"),
      filingUrl: urls.filingUrl,
      indexUrl: urls.indexUrl,
    });
  }
  out.sort((a, b) => b.filingDate.localeCompare(a.filingDate) || b.accessionNumber.localeCompare(a.accessionNumber));
  return out.slice(0, limit);
}

function daysBetween(start, end) {
  if (!DATE_RX.test(start || "") || !DATE_RX.test(end || "")) return NaN;
  return Math.round((Date.parse(end + "T00:00:00Z") - Date.parse(start + "T00:00:00Z")) / 86400000);
}

export function classifyDurationPeriod(start, end) {
  const days = daysBetween(start, end);
  if (!Number.isFinite(days)) return null;
  if (days >= 70 && days <= 115) return "quarter";
  if (days >= 160 && days <= 205) return "ytd_6m";
  if (days >= 250 && days <= 295) return "ytd_9m";
  if (days >= 330 && days <= 395) return "annual";
  return null;
}

function selectUnitEntries(unitsObj, unitPref) {
  if (!unitsObj || typeof unitsObj !== "object") return null;
  for (const u of unitPref) {
    if (Array.isArray(unitsObj[u]) && unitsObj[u].length) return { unit: u, list: unitsObj[u] };
  }
  // Fallback to first currency-like unit (e.g. EUR / CNY / RMB for foreign private issuers)
  for (const [u, list] of Object.entries(unitsObj)) {
    if (!Array.isArray(list) || !list.length) continue;
    if (unitPref[0] === "USD/shares" ? /\/shares$/i.test(u) : /^[A-Z]{3}$/.test(u)) {
      return { unit: u, list };
    }
  }
  return null;
}

function collectObservations(companyFacts, def, cik, filingsByAcc) {
  const factsRoot = companyFacts?.facts;
  if (!factsRoot || typeof factsRoot !== "object") return [];
  const byBucket = new Map();
  def.tags.forEach(([taxonomy, tag], priority) => {
    const tagObj = factsRoot[taxonomy]?.[tag];
    if (!tagObj || !tagObj.units) return;
    const picked = selectUnitEntries(tagObj.units, def.unitPref);
    if (!picked) return;
    for (const raw of picked.list) {
      if (!raw || typeof raw !== "object") continue;
      const form = String(raw.form || "").trim().toUpperCase();
      if (!PERIODIC_FORMS.has(form)) continue;
      const value = Number(raw.val);
      if (!Number.isFinite(value)) continue;
      const end = String(raw.end || "").trim();
      const filed = String(raw.filed || "").trim();
      const accn = String(raw.accn || "").trim();
      if (!DATE_RX.test(end) || !DATE_RX.test(filed) || !ACCN_RX.test(accn)) continue;
      let start = "";
      let periodType = "instant";
      if (def.kind === "duration") {
        start = String(raw.start || "").trim();
        periodType = classifyDurationPeriod(start, end);
        if (!periodType) continue;
      }
      const bucketKey = `${picked.unit}|${periodType}|${start}|${end}`;
      const existing = byBucket.get(bucketKey);
      // Prefer highest-priority XBRL tag; within same tag priority, prefer the latest filed date (restatements/amendments).
      const shouldReplace = !existing
        || priority < existing._priority
        || (priority === existing._priority && (filed > existing.filed || (filed === existing.filed && accn > existing.accn)));
      if (!shouldReplace) continue;
      const filingMeta = filingsByAcc[accn];
      const urls = secFilingUrl(cik, accn, filingMeta?.primaryDocument || "");
      byBucket.set(bucketKey, {
        value,
        start,
        end,
        periodType,
        unit: picked.unit,
        taxonomy,
        tag,
        fy: Number.isInteger(raw.fy) ? raw.fy : null,
        fp: typeof raw.fp === "string" ? raw.fp.trim().toUpperCase() : "",
        form,
        filed,
        accn,
        filingUrl: filingMeta?.filingUrl || urls.filingUrl,
        indexUrl: filingMeta?.indexUrl || urls.indexUrl,
        _priority: priority,
      });
    }
  });
  return [...byBucket.values()].map(({ _priority, ...obs }) => obs);
}

function cleanObs(obs) {
  if (!obs) return null;
  return {
    value: obs.value,
    start: obs.start,
    end: obs.end,
    periodType: obs.periodType,
    unit: obs.unit,
    taxonomy: obs.taxonomy,
    tag: obs.tag,
    fy: obs.fy,
    fp: obs.fp,
    form: obs.form,
    filed: obs.filed,
    accn: obs.accn,
    filingUrl: obs.filingUrl,
    indexUrl: obs.indexUrl,
  };
}

function periodRankForCurrent(periodType) {
  return { quarter: 4, annual: 3, ytd_9m: 2, ytd_6m: 1, instant: 4 }[periodType] || 0;
}

function findPriorByTargetDays(observations, current, minDays, maxDays, idealDays) {
  const candidates = observations.filter(
    (o) => o.taxonomy === current.taxonomy
      && o.tag === current.tag
      && o.unit === current.unit
      && o.periodType === current.periodType
      && o.end < current.end
  );
  const matches = candidates
    .map((o) => ({ o, gap: daysBetween(o.end, current.end) }))
    .filter(({ gap }) => gap >= minDays && gap <= maxDays)
    .sort((a, b) => Math.abs(a.gap - idealDays) - Math.abs(b.gap - idealDays));
  return matches[0]?.o || null;
}

function pickLatestAndComparatives(observations) {
  if (!observations.length) return null;
  // Choose primary currency/unit from the newest observation overall.
  const sorted = [...observations].sort((a, b) =>
    b.end.localeCompare(a.end)
    || periodRankForCurrent(b.periodType) - periodRankForCurrent(a.periodType)
    || b.filed.localeCompare(a.filed)
  );
  const current = sorted[0];
  const priorYoY = findPriorByTargetDays(observations, current, 330, 400, 365);
  const priorQoQ = (current.periodType === "quarter" || current.periodType === "instant")
    ? findPriorByTargetDays(observations, current, 70, 120, 91)
    : null;
  const latestAnnual = sorted.find((o) => o.periodType === "annual") || null;
  const priorAnnual = latestAnnual ? findPriorByTargetDays(observations, latestAnnual, 330, 400, 365) : null;
  return { current, priorYoY, priorQoQ, latestAnnual, priorAnnual };
}

export function computeDelta(currentVal, priorVal) {
  if (typeof currentVal !== "number" || !Number.isFinite(currentVal) || typeof priorVal !== "number" || !Number.isFinite(priorVal)) {
    return { change: null, pct: null, signFlip: null };
  }
  const change = currentVal - priorVal;
  const pct = Math.abs(priorVal) > 0 ? (change / Math.abs(priorVal)) * 100 : null;
  const signFlip = priorVal > 0 && currentVal < 0
    ? "pos_to_neg"
    : priorVal < 0 && currentVal > 0
      ? "neg_to_pos"
      : null;
  return {
    change,
    pct: pct !== null ? Math.round(pct * 100) / 100 : null,
    signFlip,
  };
}

function buildDerivedFcfMetric(ocfObsList, capexObsList) {
  if (!ocfObsList.length || !capexObsList.length) return null;
  const capexByKey = new Map();
  for (const c of capexObsList) {
    capexByKey.set(`${c.unit}|${c.periodType}|${c.start}|${c.end}`, c);
  }
  const paired = [];
  for (const ocf of ocfObsList) {
    const capex = capexByKey.get(`${ocf.unit}|${ocf.periodType}|${ocf.start}|${ocf.end}`);
    if (!capex) continue;
    const value = ocf.value - Math.abs(capex.value);
    paired.push({
      value,
      start: ocf.start,
      end: ocf.end,
      periodType: ocf.periodType,
      unit: ocf.unit,
      taxonomy: "derived",
      tag: `${ocf.tag} - |${capex.tag}|`,
      fy: ocf.fy ?? capex.fy,
      fp: ocf.fp || capex.fp,
      form: ocf.form,
      filed: ocf.filed >= capex.filed ? ocf.filed : capex.filed,
      accn: ocf.accn,
      filingUrl: ocf.filingUrl,
      indexUrl: ocf.indexUrl,
      components: {
        ocf: { value: ocf.value, tag: ocf.tag, accn: ocf.accn, filingUrl: ocf.filingUrl },
        capex: { value: capex.value, tag: capex.tag, accn: capex.accn, filingUrl: capex.filingUrl },
      },
    });
  }
  const picked = pickLatestAndComparatives(paired);
  if (!picked) return null;
  const yoy = computeDelta(picked.current.value, picked.priorYoY?.value);
  const qoq = computeDelta(picked.current.value, picked.priorQoQ?.value);
  const annualYoy = computeDelta(picked.latestAnnual?.value, picked.priorAnnual?.value);
  return {
    key: "fcf",
    isDerived: true,
    formula: "OCF - |CapEx|",
    taxonomy: "derived",
    tag: picked.current.tag,
    unit: picked.current.unit,
    periodType: picked.current.periodType,
    current: { ...cleanObs(picked.current), components: picked.current.components },
    priorYoY: picked.priorYoY ? { ...cleanObs(picked.priorYoY), components: picked.priorYoY.components } : null,
    priorQoQ: picked.priorQoQ ? { ...cleanObs(picked.priorQoQ), components: picked.priorQoQ.components } : null,
    ...(picked.latestAnnual ? { latestAnnual: { ...cleanObs(picked.latestAnnual), components: picked.latestAnnual.components, yoyPct: annualYoy.pct } } : {}),
    derived: {
      yoyChange: yoy.change,
      yoyPct: yoy.pct,
      yoySignFlip: yoy.signFlip,
      qoqChange: qoq.change,
      qoqPct: qoq.pct,
      qoqSignFlip: qoq.signFlip,
      formula: "OCF - |CapEx|",
    },
  };
}

// Extract structured source-grounded XBRL metrics (raw reported figures separated from derived deltas & FCF).
export function extractXbrlMetrics(companyFacts, cik, filings = []) {
  const filingsByAcc = {};
  for (const f of Array.isArray(filings) ? filings : []) {
    if (f?.accessionNumber) filingsByAcc[f.accessionNumber] = f;
  }
  const obsByKey = {};
  const metrics = [];
  for (const def of SEC_METRIC_DEFS) {
    const obsList = collectObservations(companyFacts, def, cik, filingsByAcc);
    obsByKey[def.key] = obsList;
    const picked = pickLatestAndComparatives(obsList);
    if (!picked) continue;
    // CapEx is occasionally reported as a negative cash outflow; compute YoY/QoQ growth on outflow
    // magnitude so table deltas agree with capex_surge rules while preserving raw reported values.
    const deltaVal = def.key === "capex"
      ? (obs) => (obs ? Math.abs(obs.value) : undefined)
      : (obs) => obs?.value;
    const yoy = computeDelta(deltaVal(picked.current), deltaVal(picked.priorYoY));
    const qoq = computeDelta(deltaVal(picked.current), deltaVal(picked.priorQoQ));
    const annualYoy = computeDelta(deltaVal(picked.latestAnnual), deltaVal(picked.priorAnnual));
    metrics.push({
      key: def.key,
      isDerived: false,
      taxonomy: picked.current.taxonomy,
      tag: picked.current.tag,
      unit: picked.current.unit,
      periodType: picked.current.periodType,
      current: cleanObs(picked.current),
      priorYoY: cleanObs(picked.priorYoY),
      priorQoQ: cleanObs(picked.priorQoQ),
      ...(picked.latestAnnual ? { latestAnnual: { ...cleanObs(picked.latestAnnual), yoyPct: annualYoy.pct } } : {}),
      derived: {
        yoyChange: yoy.change,
        yoyPct: yoy.pct,
        yoySignFlip: yoy.signFlip,
        qoqChange: qoq.change,
        qoqPct: qoq.pct,
        qoqSignFlip: qoq.signFlip,
      },
    });
  }
  // When OCF reports YTD (e.g. 9M YTD in Q3 10-Q) while Net Income picked standalone 3M Q3,
  // preserve an apples-to-apples Net Income observation matching OCF's exact periodType & end date.
  const ocfMetric = metrics.find((m) => m.key === "ocf");
  const niMetric = metrics.find((m) => m.key === "netIncome");
  if (ocfMetric?.current && niMetric?.current
    && (niMetric.periodType !== ocfMetric.periodType || niMetric.current.end !== ocfMetric.current.end)) {
    const niObsList = obsByKey.netIncome || [];
    const matched = niObsList.find(
      (o) => o.periodType === ocfMetric.periodType && o.end === ocfMetric.current.end && o.unit === ocfMetric.unit
    );
    if (matched) {
      const matchedPrior = findPriorByTargetDays(niObsList, matched, 330, 400, 365);
      const matchedYoy = computeDelta(matched.value, matchedPrior?.value);
      niMetric.alignedWithOcf = {
        periodType: matched.periodType,
        current: cleanObs(matched),
        priorYoY: cleanObs(matchedPrior),
        derived: {
          yoyChange: matchedYoy.change,
          yoyPct: matchedYoy.pct,
          yoySignFlip: matchedYoy.signFlip,
        },
      };
    }
  }
  const fcf = buildDerivedFcfMetric(obsByKey.ocf || [], obsByKey.capex || []);
  if (fcf) {
    // Insert derived FCF immediately after capex so cash-flow metrics stay grouped.
    const capexIdx = metrics.findIndex((m) => m.key === "capex");
    if (capexIdx >= 0) metrics.splice(capexIdx + 1, 0, fcf);
    else metrics.push(fcf);
  }
  return metrics;
}

export function pendulumZoneOf({ fairLow, fairHigh, mos, ext, price, scenarioMode } = {}) {
  const cfg = {
    fairLow: Number(fairLow) || 0,
    fairHigh: Number(fairHigh) || 0,
    mos: Number(mos) || 0,
    ext: Number(ext) || 0,
    scenarioMode,
  };
  if (!hasFairRange(cfg)) return "unvalued";
  const z = zoneOfPrice(cfg, price);
  return z ? z.key : "unknown";
}

function metricMap(metrics) {
  const out = {};
  for (const m of Array.isArray(metrics) ? metrics : []) {
    if (m?.key) out[m.key] = m;
  }
  return out;
}

function anomalyEvidence(metric) {
  if (!metric?.current) return {};
  return {
    metricKey: metric.key,
    periodType: metric.periodType,
    currentValue: metric.current.value,
    priorValue: metric.priorYoY?.value ?? null,
    unit: metric.unit,
    deltaPct: metric.derived?.yoyPct ?? null,
    start: metric.current.start || "",
    end: metric.current.end || "",
    form: metric.current.form || "",
    filingDate: metric.current.filed || "",
    accn: metric.current.accn || "",
    filingUrl: metric.current.filingUrl || "",
  };
}

// Rule-based inflection detector + ValuePort valuation assumption calibration evaluator.
export function evaluateEarningsCalibration(metrics, filings, valuationContext = {}) {
  const byKey = metricMap(metrics);
  const anomalies = [];

  // 1. Free Cash Flow inflections
  const fcf = byKey.fcf;
  if (fcf?.current) {
    const cur = fcf.current.value;
    const prev = fcf.priorYoY?.value;
    const pct = fcf.derived?.yoyPct;
    if (cur < 0 && typeof prev === "number" && prev > 0) {
      anomalies.push({ code: "fcf_turned_negative", severity: "high", ...anomalyEvidence(fcf) });
    } else if (cur < 0) {
      anomalies.push({ code: "fcf_remained_negative", severity: "medium", ...anomalyEvidence(fcf) });
    } else if (typeof pct === "number" && pct <= -40) {
      anomalies.push({ code: "fcf_sharp_drop", severity: "high", ...anomalyEvidence(fcf) });
    } else if (typeof pct === "number" && pct <= -25) {
      anomalies.push({ code: "fcf_sharp_drop", severity: "medium", ...anomalyEvidence(fcf) });
    } else if (cur > 0 && typeof pct === "number" && pct >= 25) {
      anomalies.push({ code: "fcf_strong_expansion", severity: "positive", ...anomalyEvidence(fcf) });
    }
  }

  // 2. CapEx surge (using absolute outflow magnitude for sign consistency)
  const capex = byKey.capex;
  const ocf = byKey.ocf;
  if (capex?.current && capex.priorYoY) {
    const curMag = Math.abs(capex.current.value);
    const prevMag = Math.abs(capex.priorYoY.value);
    const capexPct = prevMag > 0 ? Math.round(((curMag - prevMag) / prevMag) * 10000) / 100 : null;
    const exceedsOcf = ocf?.current && ocf.current.end === capex.current.end && ocf.current.periodType === capex.current.periodType && curMag > Math.max(0, ocf.current.value);
    if (typeof capexPct === "number" && capexPct >= 40) {
      anomalies.push({
        code: "capex_surge",
        severity: (capexPct >= 75 || exceedsOcf) ? "high" : "medium",
        ...anomalyEvidence(capex),
        deltaPct: capexPct,
        exceedsOcf: Boolean(exceedsOcf),
      });
    }
  }

  // 3. OCF vs Net Income quality divergence (strictly require aligned periodType and end date)
  const ni = byKey.netIncome;
  if (ocf?.current) {
    const ocfPct = ocf.derived?.yoyPct;
    const samePeriod = (candidate) => Boolean(
      candidate?.current
      && candidate.periodType === ocf.periodType
      && (!ocf.current.end || !candidate.current.end || candidate.current.end === ocf.current.end)
    );
    const alignedNi = samePeriod(ni)
      ? ni
      : (samePeriod(ni?.alignedWithOcf) ? ni.alignedWithOcf : null);
    const niPositiveOrGrowing = Boolean(
      alignedNi?.current
      && alignedNi.current.value > 0
      && (alignedNi.derived?.yoyPct == null || alignedNi.derived.yoyPct >= 0)
    );
    if (alignedNi && ocf.current.value < 0 && alignedNi.current.value > 0) {
      anomalies.push({ code: "ocf_divergence", severity: "high", ...anomalyEvidence(ocf) });
    } else if (alignedNi && niPositiveOrGrowing && typeof ocfPct === "number" && ocfPct <= -20) {
      anomalies.push({ code: "ocf_divergence", severity: "high", ...anomalyEvidence(ocf) });
    } else if (typeof ocfPct === "number" && ocfPct <= -25) {
      anomalies.push({ code: "ocf_sharp_drop", severity: "medium", ...anomalyEvidence(ocf) });
    }
  }

  // 4. Revenue contraction or acceleration
  const rev = byKey.revenue;
  if (rev?.current && typeof rev.derived?.yoyPct === "number") {
    const pct = rev.derived.yoyPct;
    if (pct <= -15) {
      anomalies.push({ code: "revenue_contraction", severity: "high", ...anomalyEvidence(rev) });
    } else if (pct <= -5) {
      anomalies.push({ code: "revenue_contraction", severity: "medium", ...anomalyEvidence(rev) });
    } else if (pct >= 20) {
      anomalies.push({ code: "revenue_acceleration", severity: "positive", ...anomalyEvidence(rev) });
    }
  }

  // 5. Net Income turn to loss or steep drop
  if (ni?.current) {
    const cur = ni.current.value;
    const prev = ni.priorYoY?.value;
    const pct = ni.derived?.yoyPct;
    if (cur < 0 && typeof prev === "number" && prev > 0) {
      anomalies.push({ code: "net_income_turn_loss", severity: "high", ...anomalyEvidence(ni) });
    } else if (typeof pct === "number" && pct <= -40) {
      anomalies.push({ code: "net_income_sharp_drop", severity: "high", ...anomalyEvidence(ni) });
    } else if (typeof pct === "number" && pct <= -25) {
      anomalies.push({ code: "net_income_sharp_drop", severity: "medium", ...anomalyEvidence(ni) });
    }
  }

  // 6. Valuation staleness check against latest substantive SEC filing (10-K / 10-Q / 20-F / 8-K Item 2.02)
  const substantiveFilings = (Array.isArray(filings) ? filings : []).filter(
    (f) => ["10-K", "10-Q", "20-F"].includes(f.baseForm) || f.isEarningsRelease
  );
  const latestFiling = substantiveFilings[0] || null;
  const valuedAtRaw = String(valuationContext.valuedAt || "").trim();
  const valuedDate = DATE_RX.test(valuedAtRaw.slice(0, 10)) ? valuedAtRaw.slice(0, 10) : "";
  const hasFair = hasFairRange({
    fairLow: Number(valuationContext.fairLow) || 0,
    fairHigh: Number(valuationContext.fairHigh) || 0,
    scenarioMode: valuationContext.scenarioMode,
  });
  const staleValuation = Boolean(hasFair && latestFiling && valuedDate && latestFiling.filingDate > valuedDate);
  if (staleValuation) {
    anomalies.push({
      code: "new_filing_after_valuation",
      severity: "medium",
      metricKey: "",
      form: latestFiling.form,
      filingDate: latestFiling.filingDate,
      valuedDate,
      accn: latestFiling.accessionNumber,
      filingUrl: latestFiling.filingUrl,
    });
  }

  const zone = pendulumZoneOf(valuationContext);
  const highCount = anomalies.filter((a) => a.severity === "high").length;
  const mediumNegativeCount = anomalies.filter((a) => a.severity === "medium" && a.code !== "new_filing_after_valuation").length;
  const positiveCount = anomalies.filter((a) => a.severity === "positive").length;
  const inDiscountZone = zone === "deep" || zone === "under";

  let status = "aligned";
  const reasons = [];

  if (highCount > 0 || mediumNegativeCount >= 2 || (inDiscountZone && mediumNegativeCount >= 1)) {
    status = "review_needed";
    if (highCount > 0) reasons.push({ code: "high_severity_inflection", count: highCount });
    if (mediumNegativeCount >= 2) reasons.push({ code: "multiple_deterioration_signals", count: mediumNegativeCount });
    if (inDiscountZone && (highCount > 0 || mediumNegativeCount >= 1)) {
      reasons.push({ code: "discount_zone_fundamental_risk", zone });
    }
  } else if (mediumNegativeCount > 0 || staleValuation || (!hasFair && (Array.isArray(metrics) && metrics.length > 0))) {
    status = "watch";
    if (mediumNegativeCount > 0) reasons.push({ code: "moderate_deterioration_signal", count: mediumNegativeCount });
    if (staleValuation) reasons.push({ code: "new_filing_since_valuation", form: latestFiling.form, filingDate: latestFiling.filingDate, valuedDate });
    if (!hasFair) reasons.push({ code: "no_fair_range_set" });
  } else {
    status = "aligned";
    if (positiveCount > 0) reasons.push({ code: "positive_inflection_detected", count: positiveCount });
    else reasons.push({ code: "no_material_deterioration" });
  }

  if (staleValuation && !reasons.some((r) => r.code === "new_filing_since_valuation")) {
    reasons.push({ code: "new_filing_since_valuation", form: latestFiling.form, filingDate: latestFiling.filingDate, valuedDate });
  }

  return {
    status,
    zone,
    hasFairRange: hasFair,
    staleValuation,
    latestFilingDate: latestFiling?.filingDate || "",
    latestFilingForm: latestFiling?.form || "",
    latestFilingAccn: latestFiling?.accessionNumber || "",
    latestFilingUrl: latestFiling?.filingUrl || "",
    valuedAt: valuedDate,
    anomalies,
    reasons,
  };
}

export function formatSecMoney(value, unit = "USD", lang = "zh") {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  if (unit === "USD/shares" || /\/shares$/i.test(unit || "")) {
    const sym = unit === "USD/shares" ? "$" : `${unit.replace(/\/shares$/i, "")} `;
    const sign = value < 0 ? "-" : "";
    return `${sign}${sym}${Math.abs(value).toFixed(2)}`;
  }
  const sym = unit === "USD" ? "$" : `${unit} `;
  const abs = Math.abs(value);
  const sign = value < 0 ? "-" : "";
  if (lang === "zh" && unit === "USD") {
    if (abs >= 1e9) return `${sign}$${(abs / 1e9).toFixed(2)}B`;
    if (abs >= 1e6) return `${sign}$${(abs / 1e6).toFixed(1)}M`;
    if (abs >= 1e3) return `${sign}$${(abs / 1e3).toFixed(1)}K`;
    return `${sign}$${abs.toFixed(0)}`;
  }
  if (abs >= 1e9) return `${sign}${sym}${(abs / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `${sign}${sym}${(abs / 1e6).toFixed(1)}M`;
  if (abs >= 1e3) return `${sign}${sym}${(abs / 1e3).toFixed(1)}K`;
  return `${sign}${sym}${abs.toFixed(0)}`;
}

export function formatDeltaPct(pct) {
  if (typeof pct !== "number" || !Number.isFinite(pct)) return "—";
  const sign = pct > 0 ? "+" : "";
  return `${sign}${pct.toFixed(1)}%`;
}

export function formatPeriodLabel(obs, lang = "zh") {
  if (!obs) return "—";
  const zh = lang !== "en";
  const fy = obs.fy ? `FY${obs.fy}` : (obs.end ? obs.end.slice(0, 4) : "");
  const fp = obs.fp || "";
  if (obs.periodType === "annual") return zh ? `${fy} 全年` : `${fy} Full Year`;
  if (obs.periodType === "quarter") return `${fy} ${fp || "Q"}`.trim();
  if (obs.periodType === "ytd_6m") return zh ? `${fy} ${fp || "Q2"} (6M 累计)` : `${fy} ${fp || "Q2"} (6M YTD)`;
  if (obs.periodType === "ytd_9m") return zh ? `${fy} ${fp || "Q3"} (9M 累计)` : `${fy} ${fp || "Q3"} (9M YTD)`;
  if (obs.periodType === "instant") return zh ? `截至 ${obs.end}` : `As of ${obs.end}`;
  return obs.end || "—";
}

export function metricLabel(key, lang = "zh") {
  const zh = lang !== "en";
  const map = {
    revenue: zh ? "营业收入" : "Revenue",
    ocf: zh ? "经营现金流 (OCF)" : "Operating Cash Flow",
    capex: zh ? "资本开支 (CapEx)" : "Capital Expenditures",
    fcf: zh ? "自由现金流 (FCF)" : "Free Cash Flow",
    netIncome: zh ? "净利润" : "Net Income",
    eps: zh ? "稀释每股收益 (EPS)" : "Diluted EPS",
    cash: zh ? "现金及等价物" : "Cash & Equivalents",
    debt: zh ? "长期 / 总债务" : "Long-Term / Total Debt",
  };
  return map[key] || key;
}

export function formatAnomalyText(a, lang = "zh") {
  const zh = lang !== "en";
  const pct = formatDeltaPct(a.deltaPct);
  const cur = formatSecMoney(a.currentValue, a.unit || "USD", lang);
  const prev = formatSecMoney(a.priorValue, a.unit || "USD", lang);
  switch (a.code) {
    case "fcf_turned_negative":
      return zh
        ? `自由现金流由正转负：本期 ${cur}（上年同期 ${prev}），需核对盈利质量或扩产节奏。`
        : `Free cash flow turned negative: ${cur} vs. ${prev} prior year; re-check cash conversion and capex.`;
    case "fcf_remained_negative":
      return zh
        ? `自由现金流持续为负（本期 ${cur}），注意烧钱速度与融资假设。`
        : `Free cash flow remained negative (${cur}); verify funding and cash burn assumptions.`;
    case "fcf_sharp_drop":
      return zh
        ? `自由现金流同比大幅下滑 ${pct}（${cur} vs ${prev}），建议复核现金流折现假设。`
        : `Free cash flow fell ${pct} YoY (${cur} vs. ${prev}); review DCF / FCF assumptions.`;
    case "fcf_strong_expansion":
      return zh
        ? `自由现金流同比强劲增长 ${pct}（${cur} vs ${prev}）。`
        : `Free cash flow expanded ${pct} YoY (${cur} vs. ${prev}).`;
    case "capex_surge":
      return zh
        ? `资本开支同比激增 ${pct}（${cur} vs ${prev}）${a.exceedsOcf ? "，且已超过同期经营现金流" : ""}，注意资本密度上升对估值的影响。`
        : `Capital expenditures surged ${pct} YoY (${cur} vs. ${prev})${a.exceedsOcf ? " and exceeded operating cash flow" : ""}; check capital intensity assumptions.`;
    case "ocf_divergence":
      return zh
        ? `经营现金流与利润背离：OCF 本期 ${cur}（同比 ${pct}），而账面利润仍为正或增长，需排查应收/存货占用。`
        : `Operating cash flow diverged from net income: OCF ${cur} (${pct} YoY) while net income stayed positive/growing.`;
    case "ocf_sharp_drop":
      return zh
        ? `经营现金流同比下滑 ${pct}（${cur} vs ${prev}）。`
        : `Operating cash flow dropped ${pct} YoY (${cur} vs. ${prev}).`;
    case "revenue_contraction":
      return zh
        ? `营业收入同比萎缩 ${pct}（${cur} vs ${prev}），需核对增长率假设是否失效。`
        : `Revenue contracted ${pct} YoY (${cur} vs. ${prev}); verify growth-rate assumptions.`;
    case "revenue_acceleration":
      return zh
        ? `营业收入同比高速增长 ${pct}（${cur} vs ${prev}）。`
        : `Revenue grew strongly at ${pct} YoY (${cur} vs. ${prev}).`;
    case "net_income_turn_loss":
      return zh
        ? `净利润由盈转亏：本期 ${cur}（上年同期 ${prev}），建议重估盈利预期。`
        : `Net income swung to a loss: ${cur} vs. ${prev} prior year; revisit earnings assumptions.`;
    case "net_income_sharp_drop":
      return zh
        ? `净利润同比下滑 ${pct}（${cur} vs ${prev}）。`
        : `Net income declined ${pct} YoY (${cur} vs. ${prev}).`;
    case "new_filing_after_valuation":
      return zh
        ? `估值更新（${a.valuedDate}）后已有新 SEC 披露（${a.form}，${a.filingDate}），建议结合最新数据校准合理区间。`
        : `A newer SEC filing (${a.form}, ${a.filingDate}) arrived after your valuation update (${a.valuedDate}).`;
    default:
      return a.code;
  }
}

export function formatCalibrationReason(reason, lang = "zh") {
  const zh = lang !== "en";
  switch (reason?.code) {
    case "high_severity_inflection":
      return zh
        ? `检测到 ${reason.count} 项高优先级基本面异动，建议重估合理价值区间（fair_low / fair_high）。`
        : `${reason.count} high-severity fundamental inflection(s) detected; recalibrating fair_low / fair_high is recommended.`;
    case "multiple_deterioration_signals":
      return zh
        ? `同时出现 ${reason.count} 项财务走弱信号，原估值假设可能偏乐观。`
        : `${reason.count} concurrent financial deterioration signals detected; existing assumptions may be too optimistic.`;
    case "discount_zone_fundamental_risk":
      return zh
        ? "当前股价处于低估 / 击球区，同时出现基本面走弱，需重点排查「价值陷阱」。"
        : "Price sits in an undervalued / strike zone alongside weakening fundamentals — screen carefully for a value trap.";
    case "moderate_deterioration_signal":
      return zh
        ? `出现 ${reason.count} 项需跟踪的财报异动，建议结合管理层指引持续观察。`
        : `${reason.count} moderate earnings signal(s) worth monitoring alongside management guidance.`;
    case "new_filing_since_valuation":
      return zh
        ? `自上次估值（${reason.valuedDate}）以来已披露新的 ${reason.form}（${reason.filingDate}）。`
        : `New ${reason.form} (${reason.filingDate}) filed since your last valuation (${reason.valuedDate}).`;
    case "no_fair_range_set":
      return zh
        ? "尚未为该标的设定合理价值区间，可参考最新 SEC 披露建立初始估值。"
        : "No fair-value range is set yet; use these SEC figures to build an initial valuation.";
    case "positive_inflection_detected":
      return zh
        ? `检测到 ${reason.count} 项正向改善信号，未见明显基本面恶化。`
        : `${reason.count} positive fundamental signal(s) detected with no material deterioration.`;
    case "no_material_deterioration":
      return zh
        ? "最新 SEC XBRL 披露未触发显著恶化预警，现有假设暂可维持。"
        : "Latest SEC XBRL disclosures show no material deterioration triggers; assumptions appear aligned.";
    default:
      return "";
  }
}
