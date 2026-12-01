import { describe, it, expect } from "vitest";
import {
  cleanHistory,
  buildRevisionEntry,
  proposeValuationCalibration,
  simulateCalibration,
  MAX_HISTORY_ENTRIES,
} from "../public/shared/valuation/calibrate.js";
import { valuationChange } from "../public/shared/valuation/save.js";
import {
  evaluateFinancialsTracking,
  extractNewsSignals,
  evaluateFundamentalState,
  buildFundamentalAlertMessage,
} from "../public/shared/fundamental-tracking.js";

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
  it("proposes baseline updates from SEC XBRL and optional damped assumption nudges, then simulates exact Before -> After", () => {
    const secData = {
      status: "ok",
      market: "us",
      filings: [{ form: "10-K", filingDate: "2026-10-31", accessionNumber: "0000320193-26-000106" }],
      metrics: [
        {
          key: "revenue",
          unit: "USD",
          current: { value: 120e9, periodKind: "annual", end: "2026-09-30", form: "10-K", filed: "2026-10-31", filingUrl: "https://www.sec.gov/Archives/edgar/data/320193/000032019326000106/aapl.htm" },
          derived: { yoyPct: 20 },
        },
        {
          key: "cash",
          unit: "USD",
          current: { value: 30e9, periodKind: "instant", end: "2026-09-30", form: "10-K", filed: "2026-10-31", filingUrl: "https://www.sec.gov/Archives/edgar/data/320193/000032019326000106/aapl.htm" },
        },
        {
          key: "debt",
          unit: "USD",
          current: { value: 35e9, periodKind: "instant", end: "2026-09-30", form: "10-K", filed: "2026-10-31", filingUrl: "https://www.sec.gov/Archives/edgar/data/320193/000032019326000106/aapl.htm" },
        },
      ],
    };

    const plan = proposeValuationCalibration({ card: SAMPLE_FCFF_CARD, ctx: SAMPLE_CTX, secData, lang: "zh" });
    expect(plan.supported).toBe(true);
    expect(plan.hasBaselineUpdates).toBe(true);
    expect(plan.hasAssumptionUpdates).toBe(true);

    const revProp = plan.proposals.find((p) => p.k === "revenue");
    const debtProp = plan.proposals.find((p) => p.k === "netDebt");
    const growProp = plan.proposals.find((p) => p.k === "growth");
    expect(revProp).toMatchObject({ kind: "baseline", checked: true, proposed: 120e9 });
    expect(debtProp).toMatchObject({ kind: "baseline", checked: true, proposed: 5e9 });
    expect(growProp).toMatchObject({ kind: "assumption", checked: false });
    expect(growProp.proposed.c).toBeGreaterThan(8);

    // Default simulation applies only checked baselines (revenue + netDebt)
    const sim = simulateCalibration({ card: SAMPLE_FCFF_CARD, ctx: SAMPLE_CTX, proposals: plan.proposals, lang: "zh" });
    expect(sim.valid).toBe(true);
    expect(sim.after.low).toBeGreaterThan(sim.before.low);
    expect(sim.after.high).toBeGreaterThan(sim.before.high);
    expect(sim.deltaMidPct).toBeGreaterThan(0);
    expect(sim.changes.map((c) => c.k)).toEqual(["revenue", "netDebt"]);

    // User inline override on revenue takes effect cleanly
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

  it("never mixes SEC USD figures into a non-USD financial card and falls back to annualFinancials", () => {
    const secData = {
      status: "ok",
      market: "us",
      metrics: [{ key: "revenue", unit: "USD", current: { value: 15e9, periodKind: "annual", end: "2026-12-31", form: "20-F", filed: "2027-03-01" } }],
    };
    const annualFinancials = {
      IS: [{ field: "OperatingRevenue", values: [{ year: 2025, value: 100e9 }, { year: 2026, value: 115e9 }] }],
    };
    const plan = proposeValuationCalibration({
      card: SAMPLE_FCFF_CARD,
      ctx: { shares: 1e9, currency: "CNY" },
      secData,
      annualFinancials,
      financialsSource: "eastmoney",
      lang: "en",
    });
    const rev = plan.proposals.find((p) => p.k === "revenue");
    expect(rev).toBeTruthy();
    expect(rev.proposed).toBe(115e9);
    expect(rev.source).toContain("Eastmoney");
  });

  it("automatically records bounded revision history via valuationChange and sanitizes with cleanHistory", () => {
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
    expect(change.fairLow).toBe(165);
    expect(change.fairHigh).toBe(245);

    // Enforces MAX_HISTORY_ENTRIES cap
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

  it("extracts only post-valuation source-grounded official/news signals and deduplicates notifications", () => {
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

    const item = { id: 7, symbol: "hk00700", ticker: "00700", name: "腾讯控股", fairLow: 400, fairHigh: 520, mos: 30, ext: 40, valuations: [] };
    const s1 = evaluateFundamentalState({ item, managementResearch: research, valuedAt: "2026-06-01" });
    expect(s1.status).toBe("watch");
    expect(s1.pendingReview).toBe(true);
    expect(s1.shouldNotify).toBe(true);

    // Already notified for the same signalKey -> do not spam
    const s2 = evaluateFundamentalState({
      item,
      managementResearch: research,
      valuedAt: "2026-06-01",
      prevState: { lastNotifiedKey: s1.signalKey, lastNotifiedStatus: "watch" },
    });
    expect(s2.pendingReview).toBe(true);
    expect(s2.shouldNotify).toBe(false);

    // Acknowledged -> neither pending nor notify
    const s3 = evaluateFundamentalState({
      item,
      managementResearch: research,
      valuedAt: "2026-06-01",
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
});
