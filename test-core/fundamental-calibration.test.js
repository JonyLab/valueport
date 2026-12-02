import { describe, it, expect } from "vitest";
import { extractXbrlMetrics } from "../public/shared/sec-earnings.js";
import {
  cleanHistory,
  buildRevisionEntry,
  proposeValuationCalibration,
  simulateCalibration,
  autoCalibrateItem,
  revertValuationRevision,
  MAX_HISTORY_ENTRIES,
} from "../public/shared/valuation/calibrate.js";
import { valuationChange } from "../public/shared/valuation/save.js";
import {
  evaluateFinancialsTracking,
  extractNewsSignals,
  evaluateFundamentalState,
  formatFundamentalAnomaly,
  buildFundamentalAlertMessage,
} from "../public/shared/fundamental-tracking.js";
import { unwrapManagementResearch, extractTtmDps } from "../public/shared/board/calibration-ui.js";

const SAMPLE_FCFF_CARD = {
  id: "card-1",
  method: "fcff",
  scenarioMode: "range",
  low: 140,
  high: 210,
  updatedAt: "2026-01-15T00:00:00.000Z",
  inputs: {
    revenue: 100e9,
    n: 10,
    growth: { c: 8, o: 12 },
    opMargin: { c: 20, o: 24 },
    taxRate: 20,
    salesToCap: { c: 2, o: 2.5 },
    wacc: { c: 9, o: 8.5 },
    termGrowth: { c: 2.5, o: 3 },
    netDebt: 10e9,
  },
};

const SAMPLE_CTX = { shares: 1e9, currency: "USD", epsTtm: 10, bps: 30 };

describe("valuation calibration & revision history", () => {
  it("integrates with REAL extractXbrlMetrics output (including Q3 10-Q + prior 10-K latestAnnual) and simulates Before -> After", () => {
    const filings = [
      { form: "10-Q", baseForm: "10-Q", filingDate: "2026-08-01", reportDate: "2026-06-30", accessionNumber: "0000320193-26-000080", primaryDocument: "aapl-q3.htm", filingUrl: "https://www.sec.gov/Archives/edgar/data/320193/000032019326000080/aapl-q3.htm" },
      { form: "10-K", baseForm: "10-K", filingDate: "2025-11-01", reportDate: "2025-09-30", accessionNumber: "0000320193-25-000106", primaryDocument: "aapl-10k.htm", filingUrl: "https://www.sec.gov/Archives/edgar/data/320193/000032019325000106/aapl-10k.htm" },
    ];
    const companyFacts = {
      facts: {
        "us-gaap": {
          RevenueFromContractWithCustomerExcludingAssessedTax: {
            units: {
              USD: [
                // Prior FY2024 annual
                { start: "2023-10-01", end: "2024-09-30", val: 100e9, form: "10-K", filed: "2024-11-01", accn: "0000320193-24-000106", fy: 2024, fp: "FY" },
                // Latest FY2025 annual (10-K)
                { start: "2024-10-01", end: "2025-09-30", val: 120e9, form: "10-K", filed: "2025-11-01", accn: "0000320193-25-000106", fy: 2025, fp: "FY" },
                // Newest Q3 10-Q standalone quarter (so metric.current is "quarter", while metric.latestAnnual is FY2025 10-K!)
                { start: "2026-04-01", end: "2026-06-30", val: 33e9, form: "10-Q", filed: "2026-08-01", accn: "0000320193-26-000080", fy: 2026, fp: "Q3" },
              ],
            },
          },
          CashAndCashEquivalentsAtCarryingValue: {
            units: {
              USD: [
                { end: "2026-06-30", val: 30e9, form: "10-Q", filed: "2026-08-01", accn: "0000320193-26-000080", fy: 2026, fp: "Q3" },
              ],
            },
          },
          LongTermDebt: {
            units: {
              USD: [
                { end: "2026-06-30", val: 35e9, form: "10-Q", filed: "2026-08-01", accn: "0000320193-26-000080", fy: 2026, fp: "Q3" },
              ],
            },
          },
        },
      },
    };

    const metrics = extractXbrlMetrics(companyFacts, "0000320193", filings);
    const revMetric = metrics.find((m) => m.key === "revenue");
    expect(revMetric.current.periodType).toBe("quarter");
    expect(revMetric.latestAnnual.periodType).toBe("annual");
    expect(revMetric.latestAnnual.value).toBe(120e9);
    expect(revMetric.latestAnnual.yoyPct).toBe(20);

    const secData = { status: "ok", market: "us", filings, metrics };
    const plan = proposeValuationCalibration({ card: SAMPLE_FCFF_CARD, ctx: SAMPLE_CTX, secData, lang: "zh" });
    expect(plan.supported).toBe(true);
    expect(plan.hasBaselineUpdates).toBe(true);
    expect(plan.hasAssumptionUpdates).toBe(true);

    const revProp = plan.proposals.find((p) => p.k === "revenue");
    const debtProp = plan.proposals.find((p) => p.k === "netDebt");
    const growProp = plan.proposals.find((p) => p.k === "growth");
    expect(revProp).toMatchObject({ kind: "baseline", checked: true, proposed: 120e9, source: "SEC 10-K" });
    expect(debtProp).toMatchObject({ kind: "baseline", checked: true, proposed: 5e9 });
    expect(growProp).toMatchObject({ kind: "assumption", checked: false });
    expect(growProp.proposed.c).toBeGreaterThan(8);

    const sim = simulateCalibration({ card: SAMPLE_FCFF_CARD, ctx: SAMPLE_CTX, proposals: plan.proposals, lang: "zh" });
    expect(sim.valid).toBe(true);
    expect(sim.after.low).toBeGreaterThan(sim.before.low);
    expect(sim.after.high).toBeGreaterThan(sim.before.high);
    expect(sim.deltaMidPct).toBeGreaterThan(0);
    expect(sim.changes.map((c) => c.k)).toEqual(["revenue", "netDebt"]);

    const simOverride = simulateCalibration({
      card: SAMPLE_FCFF_CARD,
      ctx: SAMPLE_CTX,
      proposals: plan.proposals,
      selectedKeys: new Set(["revenue"]),
      overrides: { revenue: 110e9 },
    });
    expect(simOverride.valid).toBe(true);
    expect(simOverride.after.low).toBeLessThan(sim.after.low);
  });

  it("rejects mismatched-currency Longbridge CNY financials for USD/HKD monetary baselines while preserving growth/margin ratios", () => {
    const longbridgeCny = {
      IS: [
        { field: "OperatingRevenue", currency: "CNY", values: [{ year: 2022, value: 600e9 }, { year: 2025, value: 900e9 }] },
        { field: "OperatingIncome", currency: "CNY", values: [{ year: 2025, value: 120e9 }] },
      ],
      BS: [
        { field: "CashAndCashEquivalents", currency: "CNY", values: [{ year: 2025, value: 200e9 }] },
        { field: "LongTermBorrowings", currency: "CNY", values: [{ year: 2025, value: 100e9 }] },
      ],
    };

    // USD ADR (e.g. usBABA): must NOT propose CNY 900B revenue or CNY netDebt into USD model!
    const usdPlan = proposeValuationCalibration({
      card: SAMPLE_FCFF_CARD,
      ctx: { shares: 1e9, currency: "USD", netDebt: -100e9 },
      annualFinancials: longbridgeCny,
      financialsSource: "longbridge",
      lang: "en",
    });
    expect(usdPlan.proposals.find((p) => p.k === "revenue")).toBeUndefined();
    expect(usdPlan.proposals.find((p) => p.k === "netDebt")).toBeUndefined();
    // Dimensionless operating margin (120/900 = 13.3% vs 22% assumed) IS currency-invariant and still offered
    expect(usdPlan.proposals.find((p) => p.k === "opMargin")).toBeTruthy();

    // HKD listing with CNY reporter (e.g. hk00700): also refuses CNY monetary baselines
    const hkdPlan = proposeValuationCalibration({
      card: SAMPLE_FCFF_CARD,
      ctx: { shares: 1e9, currency: "HKD" },
      annualFinancials: longbridgeCny,
      financialsSource: "longbridge",
      lang: "zh",
    });
    expect(hkdPlan.proposals.find((p) => p.k === "revenue")).toBeUndefined();

    // Same-currency Eastmoney CNY model accepts CNY baseline cleanly
    const cnyPlan = proposeValuationCalibration({
      card: SAMPLE_FCFF_CARD,
      ctx: { shares: 1e9, currency: "CNY" },
      annualFinancials: {
        IS: [{ field: "OperatingRevenue", currency: "CNY", values: [{ year: 2025, value: 115e9 }] }],
      },
      financialsSource: "eastmoney",
      lang: "en",
    });
    expect(cnyPlan.proposals.find((p) => p.k === "revenue")?.proposed).toBe(115e9);
  });

  it("handles scenarioMode === 'single' assumption calibration even when optimistic bound is missing or stale", () => {
    const singleCard = {
      ...SAMPLE_FCFF_CARD,
      scenarioMode: "single",
      low: 150,
      high: 150,
      inputs: {
        ...SAMPLE_FCFF_CARD.inputs,
        growth: { c: 8 }, // no o!
        opMargin: { c: 20, o: 45 }, // stale o from previous range mode
      },
    };
    const annualFinancials = {
      IS: [
        { field: "OperatingRevenue", currency: "USD", values: [{ year: 2022, value: 60e9 }, { year: 2025, value: 100e9 }] }, // ~18.6% 3Y CAGR
        { field: "OperatingIncome", currency: "USD", values: [{ year: 2025, value: 28e9 }] }, // 28% margin
      ],
    };
    const plan = proposeValuationCalibration({ card: singleCard, ctx: SAMPLE_CTX, annualFinancials, lang: "en" });
    const g = plan.proposals.find((p) => p.k === "growth");
    const m = plan.proposals.find((p) => p.k === "opMargin");
    expect(g).toBeTruthy();
    expect(g.proposed.c).toBeCloseTo(13.3, 1); // 8 + (18.6 - 8)*0.5
    expect(m).toBeTruthy();
    expect(m.proposed.c).toBeCloseTo(24, 1); // 20 + (28 - 20)*0.5 (not pulled down by stale o=45!)

    const sim = simulateCalibration({
      card: singleCard,
      ctx: SAMPLE_CTX,
      proposals: plan.proposals,
      selectedKeys: new Set(["growth", "opMargin"]),
    });
    expect(sim.valid).toBe(true);
    expect(sim.after.low).toBe(sim.after.high);
  });

  it("automatically records bounded revision history via valuationChange (respecting lang) and sanitizes with cleanHistory", () => {
    const cfg = {
      fairLow: 140,
      fairHigh: 210,
      selectedValuationId: "card-1",
      valuations: [{ ...SAMPLE_FCFF_CARD }],
    };
    const change = valuationChange(cfg, "card-1", {
      ...SAMPLE_FCFF_CARD,
      low: 165,
      high: 245,
      inputs: { ...SAMPLE_FCFF_CARD.inputs, revenue: 120e9 },
      calibrationMeta: {
        source: "calibration",
        reason: "10-K 2026-10-31 动态基本面校准",
        changes: [{ k: "revenue", label: "当前营收", before: "100.00B", after: "120.00B", source: "SEC 10-K" }],
      },
    }, "id", "2026-12-01T10:00:00.000Z");

    const updated = change.valuations[0];
    expect(updated.calibrationMeta).toBeUndefined();
    expect(updated.history).toHaveLength(1);
    expect(updated.history[0]).toMatchObject({
      at: "2026-12-01T10:00:00.000Z",
      low: 140,
      high: 210,
      nextLow: 165,
      nextHigh: 245,
      source: "calibration",
      reason: "10-K 2026-10-31 动态基本面校准",
    });

    // English manual edit uses English field labels
    const enManual = valuationChange(cfg, "card-1", {
      ...SAMPLE_FCFF_CARD,
      low: 150,
      high: 220,
      inputs: { ...SAMPLE_FCFF_CARD.inputs, revenue: 110e9 },
    }, "id", "2026-12-02T10:00:00.000Z", "en");
    expect(enManual.valuations[0].history[0].changes[0].label).toBe("Current revenue");

    const many = Array.from({ length: MAX_HISTORY_ENTRIES + 10 }, (_, i) => ({
      at: `2026-01-${String((i % 28) + 1).padStart(2, "0")}T00:00:00Z`,
      low: 100 + i,
      high: 150 + i,
      nextLow: 101 + i,
      nextHigh: 151 + i,
      source: "manual",
    }));
    expect(cleanHistory(many)).toHaveLength(MAX_HISTORY_ENTRIES);
    expect(buildRevisionEntry({ prevCard: SAMPLE_FCFF_CARD, nextValue: SAMPLE_FCFF_CARD })).toBeNull();
  });

  it("unwraps top-level /api/my/management-research responses and extracts dividends.ttm.perShare", () => {
    const topLevel = { status: "ok", symbol: "usAAPL", sources: [{ id: "1" }] };
    expect(unwrapManagementResearch(topLevel)).toBe(topLevel);
    expect(unwrapManagementResearch({ research: topLevel })).toBe(topLevel);
    expect(unwrapManagementResearch(null)).toBeNull();

    expect(extractTtmDps({ dividends: { ttm: { perShare: 1.04, currency: "USD" } } })).toBe(1.04);
    expect(extractTtmDps({ dividends: { ttm: 2.5 } })).toBe(2.5);
    expect(extractTtmDps({ dividends: null })).toBeUndefined();
  });
});

describe("fundamental tracking & multi-source signal merger", () => {
  it("detects HK/A-share annual/quarterly report updates and inflections with trap warning", () => {
    const annualFinancials = {
      IS: [
        { field: "OperatingRevenue", values: [{ year: 2024, value: 100e9 }, { year: 2025, value: 85e9 }] },
        { field: "NetProfit", values: [{ year: 2024, value: 20e9 }, { year: 2025, value: 12e9 }] },
        { field: "OperatingIncome", values: [{ year: 2024, value: 25e9 }, { year: 2025, value: 16e9 }] },
      ],
      CF: [
        { field: "NetFreeCashFlow", values: [{ year: 2024, value: 18e9 }, { year: 2025, value: -2e9 }] },
      ],
    };
    const res = evaluateFinancialsTracking({
      annualFinancials,
      financialsSource: "eastmoney",
      valuationContext: { fairLow: 100, fairHigh: 140, mos: 30, ext: 40, price: 65, valuedAt: "2025-06-01" },
    });
    expect(res.status).toBe("review_needed");
    expect(res.anomalies.some((a) => a.code === "fcf_turned_negative")).toBe(true);
    expect(res.anomalies.some((a) => a.code === "revenue_drop")).toBe(true);
    expect(res.reasons.some((r) => r.code === "newer_financial_report")).toBe(true);
    expect(res.reasons.some((r) => r.code === "trap_warning")).toBe(true);
  });

  it("prefers selectedCard updatedAt/reviewedAt over items.updated_at and deduplicates notifications", () => {
    const research = {
      status: "ok",
      symbol: "hk00700",
      sources: [
        {
          id: "official-q3-2026",
          sourceType: "official",
          title: "2026 Q3 Results Announcement",
          url: "https://www1.hkexnews.hk/listedco/listconews/sehk/2026/1115/2026111500001.pdf",
          publishedAt: "2026-11-15T08:00:00Z",
          reportPeriod: "2026 Q3",
          passages: [{ kind: "official_guidance", excerpt: "Management expects AI cloud capex to accelerate in 2027." }],
        },
        {
          id: "123456",
          sourceType: "news",
          title: "Old Pre-Valuation News",
          publishedAt: "2025-01-10T08:00:00Z",
          passages: [{ kind: "reported_guidance", excerpt: "Old excerpt" }],
        },
      ],
    };
    const signals = extractNewsSignals(research, { valuedAt: "2026-06-01" });
    expect(signals).toHaveLength(1);
    expect(signals[0]).toMatchObject({
      sourceType: "official",
      highSignal: true,
      url: "https://www1.hkexnews.hk/listedco/listconews/sehk/2026/1115/2026111500001.pdf",
    });

    // Item's row updated_at was touched today (e.g. sort_order changed), while selected valuation card is from 2026-06-01!
    const item = {
      id: 7,
      symbol: "hk00700",
      ticker: "00700",
      name: "腾讯控股",
      fairLow: 400,
      fairHigh: 520,
      mos: 30,
      ext: 40,
      selectedValuationId: "v1",
      valuations: [{ id: "v1", updatedAt: "2026-06-01T00:00:00.000Z" }],
    };
    const s1 = evaluateFundamentalState({ item, managementResearch: research, valuedAt: "2026-12-01T00:00:00.000Z" });
    expect(s1.valuedAt).toBe("2026-06-01");
    expect(s1.status).toBe("watch");
    expect(s1.pendingReview).toBe(true);
    expect(s1.shouldNotify).toBe(true);

    const s2 = evaluateFundamentalState({
      item,
      managementResearch: research,
      valuedAt: "2026-12-01T00:00:00.000Z",
      prevState: { lastNotifiedKey: s1.signalKey, lastNotifiedStatus: "watch" },
    });
    expect(s2.pendingReview).toBe(true);
    expect(s2.shouldNotify).toBe(false);

    const s3 = evaluateFundamentalState({
      item,
      managementResearch: research,
      valuedAt: "2026-12-01T00:00:00.000Z",
      prevState: { acknowledgedKey: s1.signalKey },
    });
    expect(s3.pendingReview).toBe(false);
    expect(s3.shouldNotify).toBe(false);
  });

  it("builds bounded bilingual Webhook digest messages under chat platform limits", () => {
    const items = Array.from({ length: 20 }, (_, i) => ({
      itemId: i + 1,
      symbol: `usSYM${i}`,
      ticker: `SYM${i}`,
      name: `Company Number ${i} With Descriptive Name`,
      status: i % 2 === 0 ? "review_needed" : "watch",
      latestLabel: "10-Q",
      latestDate: "2026-11-15",
      latestUrl: "https://www.sec.gov/Archives/edgar/data/1/000000000126000001/doc.htm",
      anomalies: [{ code: "fcf_turned_negative", severity: "high", period: "2026 Q3" }],
      reasons: [],
      newsSignals: [],
    }));
    const msg = buildFundamentalAlertMessage(items, { board: { slug: "demo", name: "Demo" }, lang: "zh" });
    expect(msg.event).toBe("fundamental_tracking_alert");
    expect(msg.count).toBe(20);
    expect(msg.text.length).toBeLessThanOrEqual(1900);
    expect(new TextEncoder().encode(msg.text).length).toBeLessThanOrEqual(2048);
    expect(msg.text).toContain("基本面动态跟踪提醒");
  });

  it("formats all financial-feed anomaly codes without raw keys or empty dashes", () => {
    const cases = [
      { code: "fcf_expansion", period: "FY2026", pct: 37.8 },
      { code: "fcf_drop", period: "FY2026", pct: -42.1 },
      { code: "ni_turned_loss", period: "FY2026" },
      { code: "fcf_turned_negative", period: "FY2026" },
      { code: "revenue_contraction", period: "2026Q3", pct: -14.2 },
    ];
    for (const a of cases) {
      const zh = formatFundamentalAnomaly(a, "zh");
      const en = formatFundamentalAnomaly(a, "en");
      expect(zh).not.toBe(a.code);
      expect(en).not.toBe(a.code);
      expect(zh).not.toContain("—");
      expect(en).not.toContain("—");
    }
    expect(formatFundamentalAnomaly({ code: "fcf_expansion", period: "FY2026", pct: 37.8 }, "zh")).toContain("+37.8%");
  });

  it("autoCalibrateItem applies base facts + 50% damped assumptions, records rollback snapshot, deduplicates by signalKey, and reverts cleanly", () => {
    const item = {
      id: 99,
      symbol: "usAAPL",
      ticker: "AAPL",
      name: "Apple",
      fairLow: 140,
      fairHigh: 210,
      selectedValuationId: "card-1",
      valuations: [structuredClone(SAMPLE_FCFF_CARD)],
    };
    const annualFinancials = {
      IS: [
        { field: "OperatingRevenue", currency: "USD", values: [{ year: 2023, value: 80e9 }, { year: 2024, value: 95e9 }, { year: 2025, value: 112e9 }, { year: 2026, value: 130e9 }] },
        { field: "OperatingIncome", currency: "USD", values: [{ year: 2026, value: 39e9 }] },
      ],
      BS: [],
      CF: [],
    };
    const res = autoCalibrateItem({
      item,
      ctx: { currency: "USD", shares: 1e9 },
      annualFinancials,
      financialsSource: "eastmoney",
      signalKey: "fin:FY2026:watch",
      latestLabel: "FY2026",
      latestDate: "2026-12-31",
      includeAssumptions: true,
      lang: "zh",
      at: "2026-12-02T00:00:00.000Z",
    });
    expect(res.updated).toBe(true);
    expect(res.revision.source).toBe("auto_calibration");
    expect(res.revision.signalKey).toBe("fin:FY2026:watch");
    expect(res.revision.prevInputs).toMatchObject({ revenue: 100e9, growth: { c: 8, o: 12 }, opMargin: { c: 20, o: 24 } });
    // Both baseline (revenue) AND 50%-damped forward assumptions (growth, opMargin) were applied
    const changedKeys = res.revision.changes.map((c) => c.k);
    expect(changedKeys).toContain("revenue");
    expect(changedKeys).toContain("growth");
    expect(changedKeys).toContain("opMargin");
    expect(res.fairLow).toBeGreaterThan(140);

    // Webhook digest formats auto-calibrated items clearly
    const digest = buildFundamentalAlertMessage([{
      itemId: 99, symbol: "usAAPL", ticker: "AAPL", name: "Apple",
      status: "watch", latestLabel: "FY2026", latestDate: "2026-12-31",
      autoCalibration: { ...res.revision, deltaMidPct: res.deltaMidPct },
    }], { lang: "zh" });
    expect(digest.text).toContain("已自动校准");
    expect(digest.text).toContain("140–210 →");

    // Re-running autoCalibrateItem with the same signalKey is a no-op (deduplicated)
    const updatedItem = { ...item, fairLow: res.fairLow, fairHigh: res.fairHigh, valuations: res.nextValuations };
    const dup = autoCalibrateItem({
      item: updatedItem,
      ctx: { currency: "USD", shares: 1e9 },
      annualFinancials,
      signalKey: "fin:FY2026:watch",
      lang: "zh",
    });
    expect(dup.updated).toBe(false);
    expect(dup.reason).toBe("already_calibrated_for_signal");

    // Lossless 1-click rollback restores exact prior inputs & range and logs immutable "revert" entry
    const rev = revertValuationRevision({
      item: updatedItem,
      cardId: "card-1",
      revisionId: res.revision.id,
      at: "2026-12-02T01:00:00.000Z",
      lang: "zh",
    });
    expect(rev.ok).toBe(true);
    expect(rev.fairLow).toBe(140);
    expect(rev.fairHigh).toBe(210);
    const cardAfterRevert = rev.nextValuations[0];
    expect(cardAfterRevert.inputs.revenue).toBe(100e9);
    expect(cardAfterRevert.inputs.growth).toEqual({ c: 8, o: 12 });
    expect(cardAfterRevert.history).toHaveLength(2);
    expect(cardAfterRevert.history[0].source).toBe("revert");
    expect(cardAfterRevert.history[1].revertedAt).toBe("2026-12-02T01:00:00.000Z");

    // Even after rollback, same signalKey will NOT overwrite user's rollback on the next scan
    const revertedItem = { ...updatedItem, fairLow: rev.fairLow, fairHigh: rev.fairHigh, valuations: rev.nextValuations };
    const afterRevert = autoCalibrateItem({
      item: revertedItem,
      ctx: { currency: "USD", shares: 1e9 },
      annualFinancials,
      signalKey: "fin:FY2026:watch",
      lang: "zh",
    });
    expect(afterRevert.updated).toBe(false);
    expect(afterRevert.reason).toBe("already_calibrated_for_signal");

    // Double-revert is rejected
    const rev2 = revertValuationRevision({ item: revertedItem, cardId: "card-1", revisionId: res.revision.id });
    expect(rev2.ok).toBe(false);
    expect(rev2.error).toBe("already_reverted");
  });
});
