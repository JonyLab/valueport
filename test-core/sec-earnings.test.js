import { describe, it, expect } from "vitest";
import {
  parseUsTicker,
  padCik,
  secCompanyUrl,
  secFilingUrl,
  extractRecentFilings,
  extractXbrlMetrics,
  computeDelta,
  pendulumZoneOf,
  evaluateEarningsCalibration,
  formatSecMoney,
  formatPeriodLabel,
  formatAnomalyText,
  formatCalibrationReason,
} from "../public/shared/sec-earnings.js";
import {
  isSafeSecUrl,
  validateSecAiReq,
  buildSecAiPrompt,
  parseSecAiSummary,
  collectAllowedCitations,
} from "../src/ai/sec-earnings.js";

const CIK = "0000320193";

function sampleSubmissions() {
  return {
    name: "Apple Inc.",
    sicDescription: "Electronic Computers",
    fiscalYearEnd: "0927",
    filings: {
      recent: {
        form: ["4", "8-K", "10-Q", "10-K", "8-K", "10-Q"],
        accessionNumber: [
          "0000320193-25-000110",
          "0000320193-25-000105",
          "0000320193-25-000080",
          "0000320193-25-000079",
          "0000320193-25-000050",
          "0000320193-25-000030",
        ],
        filingDate: ["2025-11-10", "2025-10-31", "2025-08-01", "2025-10-31", "2025-05-02", "2025-05-02"],
        reportDate: ["2025-11-08", "2025-10-30", "2025-06-28", "2025-09-27", "2025-05-01", "2025-03-29"],
        primaryDocument: ["xslF345X05/form4.xml", "aapl-20251030.htm", "aapl-20250628.htm", "aapl-20250927.htm", "aapl-20250501.htm", "aapl-20250329.htm"],
        primaryDocDescription: ["FORM 4", "8-K", "10-Q", "10-K", "8-K", "10-Q"],
        items: [[], ["2.02", "9.01"], [], [], ["5.07"], []],
      },
    },
  };
}

function sampleCompanyFacts() {
  return {
    cik: 320193,
    entityName: "Apple Inc.",
    facts: {
      "us-gaap": {
        RevenueFromContractWithCustomerExcludingAssessedTax: {
          units: {
            USD: [
              // Standalone quarters
              { start: "2024-03-31", end: "2024-06-29", val: 85777000000, fy: 2024, fp: "Q3", form: "10-Q", filed: "2024-08-02", accn: "0000320193-24-000081" },
              // Comparative restated/repeated in newer 10-Q -> should supersede older filed date
              { start: "2024-03-31", end: "2024-06-29", val: 85800000000, fy: 2025, fp: "Q3", form: "10-Q", filed: "2025-08-01", accn: "0000320193-25-000080" },
              { start: "2024-12-29", end: "2025-03-29", val: 95359000000, fy: 2025, fp: "Q2", form: "10-Q", filed: "2025-05-02", accn: "0000320193-25-000030" },
              { start: "2025-03-30", end: "2025-06-28", val: 94036000000, fy: 2025, fp: "Q3", form: "10-Q", filed: "2025-08-01", accn: "0000320193-25-000080" },
              // 9M YTD in same 10-Q (must not override standalone quarter for revenue)
              { start: "2024-09-29", end: "2025-06-28", val: 313695000000, fy: 2025, fp: "Q3", form: "10-Q", filed: "2025-08-01", accn: "0000320193-25-000080" },
            ],
          },
        },
        NetCashProvidedByUsedInOperatingActivities: {
          units: {
            USD: [
              // Cash flow reported on 9M YTD basis in Q3 10-Q
              { start: "2023-10-01", end: "2024-06-29", val: 91443000000, fy: 2024, fp: "Q3", form: "10-Q", filed: "2024-08-02", accn: "0000320193-24-000081" },
              { start: "2024-09-29", end: "2025-06-28", val: 81754000000, fy: 2025, fp: "Q3", form: "10-Q", filed: "2025-08-01", accn: "0000320193-25-000080" },
            ],
          },
        },
        PaymentsToAcquirePropertyPlantAndEquipment: {
          units: {
            USD: [
              { start: "2023-10-01", end: "2024-06-29", val: 6539000000, fy: 2024, fp: "Q3", form: "10-Q", filed: "2024-08-02", accn: "0000320193-24-000081" },
              { start: "2024-09-29", end: "2025-06-28", val: 9471000000, fy: 2025, fp: "Q3", form: "10-Q", filed: "2025-08-01", accn: "0000320193-25-000080" },
            ],
          },
        },
        NetIncomeLoss: {
          units: {
            USD: [
              { start: "2024-03-31", end: "2024-06-29", val: 21448000000, fy: 2024, fp: "Q3", form: "10-Q", filed: "2024-08-02", accn: "0000320193-24-000081" },
              { start: "2024-12-29", end: "2025-03-29", val: 24780000000, fy: 2025, fp: "Q2", form: "10-Q", filed: "2025-05-02", accn: "0000320193-25-000030" },
              { start: "2025-03-30", end: "2025-06-28", val: 23434000000, fy: 2025, fp: "Q3", form: "10-Q", filed: "2025-08-01", accn: "0000320193-25-000080" },
            ],
          },
        },
        EarningsPerShareDiluted: {
          units: {
            "USD/shares": [
              { start: "2024-03-31", end: "2024-06-29", val: 1.4, fy: 2024, fp: "Q3", form: "10-Q", filed: "2024-08-02", accn: "0000320193-24-000081" },
              { start: "2025-03-30", end: "2025-06-28", val: 1.57, fy: 2025, fp: "Q3", form: "10-Q", filed: "2025-08-01", accn: "0000320193-25-000080" },
            ],
          },
        },
        CashAndCashEquivalentsAtCarryingValue: {
          units: {
            USD: [
              { end: "2024-06-29", val: 25565000000, fy: 2024, fp: "Q3", form: "10-Q", filed: "2024-08-02", accn: "0000320193-24-000081" },
              { end: "2025-03-29", val: 28162000000, fy: 2025, fp: "Q2", form: "10-Q", filed: "2025-05-02", accn: "0000320193-25-000030" },
              { end: "2025-06-28", val: 36269000000, fy: 2025, fp: "Q3", form: "10-Q", filed: "2025-08-01", accn: "0000320193-25-000080" },
            ],
          },
        },
      },
    },
  };
}

describe("parseUsTicker & SEC URL builders", () => {
  it("parses US symbols and bare tickers, normalizing dots to SEC hyphens without truncating lowercase us* tickers", () => {
    expect(parseUsTicker("usAAPL")).toMatchObject({ isUs: true, market: "us", ticker: "AAPL", secTicker: "AAPL" });
    expect(parseUsTicker("usUSB")).toMatchObject({ isUs: true, market: "us", ticker: "USB", secTicker: "USB" });
    expect(parseUsTicker("usBRK.B")).toMatchObject({ isUs: true, ticker: "BRK.B", secTicker: "BRK-B", altTickers: ["BRK-B", "BRK.B"] });
    expect(parseUsTicker("msft")).toMatchObject({ isUs: true, ticker: "MSFT", secTicker: "MSFT" });
    expect(parseUsTicker("usb")).toMatchObject({ isUs: true, ticker: "USB", secTicker: "USB" });
    expect(parseUsTicker("usm")).toMatchObject({ isUs: true, ticker: "USM", secTicker: "USM" });
    expect(parseUsTicker("uso")).toMatchObject({ isUs: true, ticker: "USO", secTicker: "USO" });
    expect(parseUsTicker("usfd")).toMatchObject({ isUs: true, ticker: "USFD", secTicker: "USFD" });
  });

  it("identifies non-US symbols cleanly without throwing", () => {
    expect(parseUsTicker("hk00700")).toEqual({ isUs: false, market: "hk", ticker: "", secTicker: "", altTickers: [] });
    expect(parseUsTicker("sh600519")).toEqual({ isUs: false, market: "sh", ticker: "", secTicker: "", altTickers: [] });
    expect(parseUsTicker("sz000001")).toEqual({ isUs: false, market: "sz", ticker: "", secTicker: "", altTickers: [] });
    expect(parseUsTicker("bj430047")).toEqual({ isUs: false, market: "bj", ticker: "", secTicker: "", altTickers: [] });
    expect(parseUsTicker("600519")).toEqual({ isUs: false, market: "cn", ticker: "", secTicker: "", altTickers: [] });
    expect(parseUsTicker("")).toEqual({ isUs: false, market: "unknown", ticker: "", secTicker: "", altTickers: [] });
  });

  it("builds official SEC.gov filing URLs and rejects path traversal in primaryDocument", () => {
    expect(padCik(320193)).toBe("0000320193");
    expect(secCompanyUrl(320193)).toBe("https://www.sec.gov/edgar/browse/?CIK=CIK0000320193");
    const good = secFilingUrl("0000320193", "0000320193-25-000079", "aapl-20250927.htm");
    expect(good.filingUrl).toBe("https://www.sec.gov/Archives/edgar/data/320193/000032019325000079/aapl-20250927.htm");
    expect(good.indexUrl).toBe("https://www.sec.gov/Archives/edgar/data/320193/000032019325000079/0000320193-25-000079-index.htm");

    // Unsafe primaryDocument falls back to the official index URL
    const unsafe = secFilingUrl("0000320193", "0000320193-25-000079", "../../evil.htm");
    expect(unsafe.filingUrl).toBe(unsafe.indexUrl);
    expect(secFilingUrl("bad", "bad")).toEqual({ filingUrl: "", indexUrl: "" });
  });
});

describe("extractRecentFilings & extractXbrlMetrics", () => {
  it("filters 10-K/10-Q/8-K filings, detects 8-K Item 2.02 earnings releases, and preserves official SEC URLs", () => {
    const filings = extractRecentFilings(sampleSubmissions(), CIK);
    expect(filings.map((f) => f.form)).toEqual(["8-K", "10-K", "10-Q", "8-K", "10-Q"]);
    expect(filings[0].isEarningsRelease).toBe(true);
    expect(filings[0].items).toEqual(["2.02", "9.01"]);
    expect(filings[3].isEarningsRelease).toBe(false);
    expect(filings[1].filingUrl).toBe("https://www.sec.gov/Archives/edgar/data/320193/000032019325000079/aapl-20250927.htm");
  });

  it("extracts raw XBRL figures separated from derived FCF and YoY/QoQ deltas without mixing period types", () => {
    const filings = extractRecentFilings(sampleSubmissions(), CIK);
    const metrics = extractXbrlMetrics(sampleCompanyFacts(), CIK, filings);
    const byKey = Object.fromEntries(metrics.map((m) => [m.key, m]));

    // Revenue: standalone quarter matched against latest restated prior YoY & prior QoQ
    expect(byKey.revenue.isDerived).toBe(false);
    expect(byKey.revenue.periodType).toBe("quarter");
    expect(byKey.revenue.tag).toBe("RevenueFromContractWithCustomerExcludingAssessedTax");
    expect(byKey.revenue.current.value).toBe(94036000000);
    expect(byKey.revenue.priorYoY.value).toBe(85800000000); // superseded restated value
    expect(byKey.revenue.priorQoQ.value).toBe(95359000000);
    expect(byKey.revenue.derived.yoyPct).toBeCloseTo(9.6, 1);
    expect(byKey.revenue.derived.qoqPct).toBeCloseTo(-1.39, 1);
    expect(byKey.revenue.current.filingUrl).toBe("https://www.sec.gov/Archives/edgar/data/320193/000032019325000080/aapl-20250628.htm");

    // OCF & CapEx: matched on 9M YTD apples-to-apples
    expect(byKey.ocf.periodType).toBe("ytd_9m");
    expect(byKey.capex.periodType).toBe("ytd_9m");
    expect(byKey.capex.current.value).toBe(9471000000);
    expect(byKey.capex.derived.yoyPct).toBeCloseTo(44.84, 1);

    // Derived FCF = OCF - |CapEx| strictly marked isDerived: true
    expect(byKey.fcf.isDerived).toBe(true);
    expect(byKey.fcf.formula).toBe("OCF - |CapEx|");
    expect(byKey.fcf.periodType).toBe("ytd_9m");
    expect(byKey.fcf.current.value).toBe(81754000000 - 9471000000);
    expect(byKey.fcf.priorYoY.value).toBe(91443000000 - 6539000000);
    expect(byKey.fcf.current.components.ocf.value).toBe(81754000000);
    expect(byKey.fcf.current.components.capex.value).toBe(9471000000);

    // EPS & Cash instant metrics
    expect(byKey.eps.unit).toBe("USD/shares");
    expect(byKey.eps.current.value).toBe(1.57);
    expect(byKey.cash.periodType).toBe("instant");
    expect(byKey.cash.derived.yoyPct).toBeCloseTo(41.87, 1);
    expect(byKey.cash.derived.qoqPct).toBeCloseTo(28.79, 1);
  });

  it("handles negative-reported CapEx consistently across metric table YoY%, derived FCF, and capex_surge", () => {
    const facts = {
      facts: {
        "us-gaap": {
          NetCashProvidedByUsedInOperatingActivities: {
            units: {
              USD: [
                { start: "2024-01-01", end: "2024-12-31", val: 950, fy: 2024, fp: "FY", form: "10-K", filed: "2025-02-01", accn: "0000000001-25-000001" },
                { start: "2025-01-01", end: "2025-12-31", val: 1000, fy: 2025, fp: "FY", form: "10-K", filed: "2026-02-01", accn: "0000000001-26-000001" },
              ],
            },
          },
          PaymentsToAcquirePropertyPlantAndEquipment: {
            units: {
              USD: [
                { start: "2024-01-01", end: "2024-12-31", val: -200, fy: 2024, fp: "FY", form: "10-K", filed: "2025-02-01", accn: "0000000001-25-000001" },
                { start: "2025-01-01", end: "2025-12-31", val: -300, fy: 2025, fp: "FY", form: "10-K", filed: "2026-02-01", accn: "0000000001-26-000001" },
              ],
            },
          },
        },
      },
    };
    const metrics = extractXbrlMetrics(facts, "0000000001", []);
    const byKey = Object.fromEntries(metrics.map((m) => [m.key, m]));
    expect(byKey.capex.current.value).toBe(-300); // exact raw value preserved
    expect(byKey.capex.priorYoY.value).toBe(-200);
    expect(byKey.capex.derived.yoyPct).toBe(50); // +50% outflow growth
    expect(byKey.fcf.current.value).toBe(700); // OCF - |CapEx|
    const cal = evaluateEarningsCalibration(metrics, [], { fairLow: 10, fairHigh: 20, mos: 20, ext: 30, price: 15 });
    const surge = cal.anomalies.find((a) => a.code === "capex_surge");
    expect(surge).toBeTruthy();
    expect(surge.deltaPct).toBe(50);
  });

  it("isolates cross-tag comparatives so incompatible debt tags do not distort YoY%", () => {
    const facts = {
      facts: {
        "us-gaap": {
          LongTermDebt: {
            units: {
              USD: [
                { end: "2025-12-31", val: 50000000000, fy: 2025, fp: "FY", form: "10-K", filed: "2026-02-01", accn: "0000000001-26-000001" },
              ],
            },
          },
          ShortTermBorrowings: {
            units: {
              USD: [
                { end: "2024-12-31", val: 1000000000, fy: 2024, fp: "FY", form: "10-K", filed: "2025-02-01", accn: "0000000001-25-000001" },
              ],
            },
          },
        },
      },
    };
    const metrics = extractXbrlMetrics(facts, "0000000001", []);
    const debt = metrics.find((m) => m.key === "debt");
    expect(debt.tag).toBe("LongTermDebt");
    expect(debt.priorYoY).toBeNull();
    expect(debt.derived.yoyPct).toBeNull();
  });

  it("handles zero prior denominator safely in computeDelta", () => {
    expect(computeDelta(500, 0)).toEqual({ change: 500, pct: null, signFlip: null });
    expect(computeDelta(-100, 200)).toEqual({ change: -300, pct: -150, signFlip: "pos_to_neg" });
  });
});

describe("evaluateEarningsCalibration", () => {
  const baseFiling = {
    form: "10-Q",
    baseForm: "10-Q",
    filingDate: "2025-08-01",
    accessionNumber: "0000320193-25-000080",
    filingUrl: "https://www.sec.gov/Archives/edgar/data/320193/000032019325000080/aapl-20250628.htm",
    isEarningsRelease: false,
  };

  it("flags review_needed when FCF turns negative or OCF diverges from net income", () => {
    const metrics = [
      { key: "fcf", unit: "USD", periodType: "quarter", current: { value: -500e6, form: "10-Q", filed: "2025-08-01", accn: baseFiling.accessionNumber, filingUrl: baseFiling.filingUrl }, priorYoY: { value: 900e6 }, derived: { yoyPct: -155.56 } },
      { key: "ocf", unit: "USD", periodType: "quarter", current: { value: 100e6, form: "10-Q", filed: "2025-08-01", accn: baseFiling.accessionNumber, filingUrl: baseFiling.filingUrl }, priorYoY: { value: 1200e6 }, derived: { yoyPct: -91.67 } },
      { key: "netIncome", unit: "USD", periodType: "quarter", current: { value: 800e6, form: "10-Q", filed: "2025-08-01", accn: baseFiling.accessionNumber, filingUrl: baseFiling.filingUrl }, priorYoY: { value: 750e6 }, derived: { yoyPct: 6.67 } },
    ];
    const cal = evaluateEarningsCalibration(metrics, [baseFiling], { fairLow: 150, fairHigh: 200, mos: 20, ext: 30, price: 110, valuedAt: "2025-06-01" });
    expect(cal.status).toBe("review_needed");
    expect(cal.zone).toBe("deep");
    expect(cal.staleValuation).toBe(true);
    expect(cal.anomalies.map((a) => a.code)).toContain("fcf_turned_negative");
    expect(cal.anomalies.map((a) => a.code)).toContain("ocf_divergence");
    expect(cal.reasons.map((r) => r.code)).toContain("discount_zone_fundamental_risk");
  });

  it("flags watch when a new filing arrived after valuation update with no severe deterioration", () => {
    const metrics = [
      { key: "revenue", unit: "USD", periodType: "quarter", current: { value: 105e9, form: "10-Q", filed: "2025-08-01", accn: baseFiling.accessionNumber, filingUrl: baseFiling.filingUrl }, priorYoY: { value: 100e9 }, derived: { yoyPct: 5 } },
      { key: "fcf", unit: "USD", periodType: "quarter", current: { value: 22e9, form: "10-Q", filed: "2025-08-01", accn: baseFiling.accessionNumber, filingUrl: baseFiling.filingUrl }, priorYoY: { value: 20e9 }, derived: { yoyPct: 10 } },
    ];
    const cal = evaluateEarningsCalibration(metrics, [baseFiling], { fairLow: 180, fairHigh: 230, mos: 20, ext: 30, price: 205, valuedAt: "2025-05-15" });
    expect(cal.status).toBe("watch");
    expect(cal.staleValuation).toBe(true);
    expect(cal.anomalies.map((a) => a.code)).toContain("new_filing_after_valuation");
  });

  it("reports aligned when fundamentals are healthy and valuation is current", () => {
    const metrics = [
      { key: "revenue", unit: "USD", periodType: "quarter", current: { value: 125e9, form: "10-Q", filed: "2025-08-01", accn: baseFiling.accessionNumber, filingUrl: baseFiling.filingUrl }, priorYoY: { value: 100e9 }, derived: { yoyPct: 25 } },
      { key: "fcf", unit: "USD", periodType: "quarter", current: { value: 30e9, form: "10-Q", filed: "2025-08-01", accn: baseFiling.accessionNumber, filingUrl: baseFiling.filingUrl }, priorYoY: { value: 22e9 }, derived: { yoyPct: 36.36 } },
    ];
    const cal = evaluateEarningsCalibration(metrics, [baseFiling], { fairLow: 180, fairHigh: 230, mos: 20, ext: 30, price: 205, valuedAt: "2025-08-10" });
    expect(cal.status).toBe("aligned");
    expect(cal.staleValuation).toBe(false);
    expect(cal.anomalies.map((a) => a.code)).toContain("fcf_strong_expansion");
    expect(cal.anomalies.map((a) => a.code)).toContain("revenue_acceleration");
  });

  it("does not emit false ocf_divergence across mismatched periods (9M YTD OCF vs 3M Q3 Net Income), but does when periods align", () => {
    const mismatched = [
      { key: "ocf", unit: "USD", periodType: "ytd_9m", current: { value: 65e9, end: "2025-06-28", form: "10-Q", filed: "2025-08-01", accn: baseFiling.accessionNumber, filingUrl: baseFiling.filingUrl }, priorYoY: { value: 91e9 }, derived: { yoyPct: -28.57 } },
      { key: "netIncome", unit: "USD", periodType: "quarter", current: { value: 23e9, end: "2025-06-28", form: "10-Q", filed: "2025-08-01", accn: baseFiling.accessionNumber, filingUrl: baseFiling.filingUrl }, priorYoY: { value: 21e9 }, derived: { yoyPct: 9.52 } },
    ];
    const calMismatch = evaluateEarningsCalibration(mismatched, [baseFiling], { fairLow: 180, fairHigh: 230, mos: 20, ext: 30, price: 205, valuedAt: "2025-08-10" });
    expect(calMismatch.anomalies.map((a) => a.code)).not.toContain("ocf_divergence");
    expect(calMismatch.anomalies.map((a) => a.code)).toContain("ocf_sharp_drop");

    // When extractXbrlMetrics finds aligned 9M YTD Net Income alongside 3M Q3 Net Income, ocf_divergence triggers cleanly
    const alignedFacts = {
      facts: {
        "us-gaap": {
          NetCashProvidedByUsedInOperatingActivities: {
            units: {
              USD: [
                { start: "2023-10-01", end: "2024-06-29", val: 91e9, fy: 2024, fp: "Q3", form: "10-Q", filed: "2024-08-02", accn: "0000320193-24-000081" },
                { start: "2024-09-29", end: "2025-06-28", val: 65e9, fy: 2025, fp: "Q3", form: "10-Q", filed: "2025-08-01", accn: "0000320193-25-000080" },
              ],
            },
          },
          NetIncomeLoss: {
            units: {
              USD: [
                { start: "2024-03-31", end: "2024-06-29", val: 21e9, fy: 2024, fp: "Q3", form: "10-Q", filed: "2024-08-02", accn: "0000320193-24-000081" },
                { start: "2025-03-30", end: "2025-06-28", val: 23e9, fy: 2025, fp: "Q3", form: "10-Q", filed: "2025-08-01", accn: "0000320193-25-000080" },
                { start: "2023-10-01", end: "2024-06-29", val: 79e9, fy: 2024, fp: "Q3", form: "10-Q", filed: "2024-08-02", accn: "0000320193-24-000081" },
                { start: "2024-09-29", end: "2025-06-28", val: 84e9, fy: 2025, fp: "Q3", form: "10-Q", filed: "2025-08-01", accn: "0000320193-25-000080" },
              ],
            },
          },
        },
      },
    };
    const extracted = extractXbrlMetrics(alignedFacts, CIK, [baseFiling]);
    const calAligned = evaluateEarningsCalibration(extracted, [baseFiling], { fairLow: 180, fairHigh: 230, mos: 20, ext: 30, price: 205, valuedAt: "2025-08-10" });
    expect(calAligned.anomalies.map((a) => a.code)).toContain("ocf_divergence");
    expect(calAligned.status).toBe("review_needed");
  });

  it("aligns pendulumZoneOf boundary at price === fairHigh to fair and supports single-point valuations", () => {
    expect(pendulumZoneOf({ fairLow: 180, fairHigh: 230, mos: 20, ext: 30, price: 230 })).toBe("fair");
    expect(pendulumZoneOf({ fairLow: 180, fairHigh: 230, mos: 20, ext: 30, price: 180 })).toBe("fair");
    expect(pendulumZoneOf({ fairLow: 180, fairHigh: 230, mos: 20, ext: 30, price: 230.01 })).toBe("over");
    expect(pendulumZoneOf({ fairLow: 200, fairHigh: 200, mos: 20, ext: 30, price: 200, scenarioMode: "single" })).toBe("fair");
  });

  it("formats bilingual labels, money, anomalies, and calibration reasons", () => {
    expect(formatSecMoney(94036000000, "USD", "en")).toBe("$94.04B");
    expect(formatSecMoney(1.57, "USD/shares", "zh")).toBe("$1.57");
    expect(formatPeriodLabel({ fy: 2025, fp: "Q3", periodType: "ytd_9m", end: "2025-06-28" }, "en")).toBe("FY2025 Q3 (9M YTD)");
    expect(formatAnomalyText({ code: "fcf_turned_negative", currentValue: -1e9, priorValue: 2e9, unit: "USD" }, "zh")).toContain("由正转负");
    expect(formatCalibrationReason({ code: "high_severity_inflection", count: 2 }, "en")).toContain("2 high-severity");
  });
});

describe("SEC AI synthesis grounding & citation verification", () => {
  const validReq = {
    lang: "en",
    stock: { name: "Apple Inc.", ticker: "AAPL", symbol: "usAAPL", fairLow: 180, fairHigh: 230, price: 210, mos: 20, ext: 30, valuedAt: "2025-05-01" },
    entity: { cik10: "0000320193", title: "Apple Inc." },
    filings: extractRecentFilings(sampleSubmissions(), CIK),
    metrics: extractXbrlMetrics(sampleCompanyFacts(), CIK, extractRecentFilings(sampleSubmissions(), CIK)),
  };

  it("validates SEC URLs strictly and rejects external, traversal, query, fragment, or accession-mismatched links", () => {
    expect(validateSecAiReq(validReq)).toBeNull();
    const accn = "0000320193-25-000079";
    expect(isSafeSecUrl("https://www.sec.gov/Archives/edgar/data/320193/000032019325000079/aapl-20250927.htm", accn)).toBe(true);
    expect(isSafeSecUrl("https://evil.example/fake.htm", accn)).toBe(false);
    expect(isSafeSecUrl("https://www.sec.gov/Archives/edgar/data/320193/000032019325000079/../other.htm", accn)).toBe(false);
    expect(isSafeSecUrl("https://www.sec.gov/Archives/edgar/data/320193/000032019325000079/aapl.htm?x=1", accn)).toBe(false);
    expect(isSafeSecUrl("https://www.sec.gov/Archives/edgar/data/320193/000032019325000079/aapl.htm#top", accn)).toBe(false);
    expect(isSafeSecUrl("https://www.sec.gov/Archives/edgar/data/320193/999999999999999999/aapl.htm", accn)).toBe(false);

    const evil = {
      ...validReq,
      filings: [{ form: "10-K", filingDate: "2025-10-31", accessionNumber: accn, filingUrl: "https://evil.example/fake.htm" }],
      metrics: [],
    };
    expect(validateSecAiReq(evil)).toBe("valid SEC filings required");
  });

  it("builds a grounded prompt distinguishing raw XBRL facts from derived FCF", () => {
    const prompt = buildSecAiPrompt(validReq, "en");
    expect(prompt).toContain("[RAW SEC XBRL: us-gaap:RevenueFromContractWithCustomerExcludingAssessedTax]");
    expect(prompt).toContain("[DERIVED: OCF - |CapEx|]");
    expect(prompt).toContain("0000320193-25-000080");
  });

  it("attaches only server-verified SEC.gov links and drops fabricated accession numbers", () => {
    const citations = collectAllowedCitations(validReq);
    const aiText = '```json\n{"headline":"Revenue grew 9.6% while CapEx jumped 44.8%","verdict":"watch","highlights":[{"text":"Q3 revenue rose to $94.04B","accn":"0000320193-25-000080"}],"risks":[{"text":"Invented citation test","accn":"9999999999-99-999999"}],"valuationImpact":"Re-check FCF assumptions."}\n```';
    const parsed = parseSecAiSummary(aiText, citations);
    expect(parsed.verdict).toBe("watch");
    expect(parsed.highlights[0].citation.filingUrl).toBe("https://www.sec.gov/Archives/edgar/data/320193/000032019325000080/aapl-20250628.htm");
    expect(parsed.risks[0].citation).toBeUndefined(); // fabricated accession stripped!
  });
});
