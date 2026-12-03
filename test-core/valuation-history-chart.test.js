import { describe, it, expect } from "vitest";
import {
  valuationHorizonOf,
  addYearsMonth,
  impliedCagrRange,
  buildValuationTimeline,
  computeChartBounds,
  findSnapEvent,
} from "../public/shared/valuation/history-chart.js";
import { valuationChange } from "../public/shared/valuation/save.js";
import {
  validateHistorySymbol,
  extractTencentUsKlineSymbol,
  parseTencentStockKline,
} from "../src/quotes.js";

describe("valuation horizon detection & CAGR math", () => {
  it("classifies PE/PS/EV-EBITDA with n>0 as forward_target and discounted/spot models as present_value", () => {
    expect(valuationHorizonOf({ method: "pe", inputs: { n: 5 } })).toEqual({ kind: "forward_target", years: 5 });
    expect(valuationHorizonOf({ method: "ps", inputs: { n: 3 } })).toEqual({ kind: "forward_target", years: 3 });
    expect(valuationHorizonOf({ method: "evebitda", inputs: { n: 4 } })).toEqual({ kind: "forward_target", years: 4 });
    expect(valuationHorizonOf({ method: "pe", inputs: { n: 0 } })).toEqual({ kind: "present_value", years: 0 });
    expect(valuationHorizonOf({ method: "fcff", inputs: { n: 10 } })).toEqual({ kind: "present_value", years: 0 });
    expect(valuationHorizonOf({ method: "pb", inputs: { bps: 20 } })).toEqual({ kind: "present_value", years: 0 });
  });

  it("computes target year-month and implied annualized CAGR cleanly", () => {
    expect(addYearsMonth("2026-12-02", 5)).toBe("2031-12");
    expect(addYearsMonth("2026-06-15", 2.5)).toBe("2028-12");
    const cagr = impliedCagrRange(100, 161.05, 248.83, 5);
    expect(cagr.lowPct).toBeCloseTo(10.0, 1);
    expect(cagr.highPct).toBeCloseTo(20.0, 1);
    expect(impliedCagrRange(0, 100, 200, 5)).toBeNull();
  });
});

describe("buildValuationTimeline", () => {
  const SAMPLE_PRICES = [
    ["2025-12-01", 190],
    ["2026-02-02", 210],
    ["2026-05-04", 240],
    ["2026-08-03", 280],
    ["2026-11-02", 320],
    ["2026-12-01", 348],
    ["2026-12-02", 351],
  ];

  it("reconstructs piecewise-constant step bands across multiple revisions, aligns weekend dates, groups same-day changes, and builds future projection", () => {
    const peCard = {
      id: "v-pe",
      method: "pe",
      scenarioMode: "range",
      low: 330,
      high: 470,
      inputs: { _mode: "eps", eps: 8.98, n: 5, growth: { c: 13, o: 16 }, targetPE: { c: 20, o: 25 } },
      updatedAt: "2026-12-02T04:00:00.000Z",
      // Stored newest first (as in items.valuations[].history)
      history: [
        {
          id: "rev-3",
          at: "2026-11-02T14:00:00.000Z",
          low: 250,
          high: 350,
          nextLow: 330,
          nextHigh: 470,
          scenarioMode: "range",
          source: "auto_calibration",
          reason: "10-K 2026-11-01 自动基本面校准",
          changes: [{ k: "eps", label: "每股收益", before: "7.5", after: "8.98" }],
        },
        {
          id: "rev-2",
          at: "2026-11-02T09:00:00.000Z",
          low: 210,
          high: 290,
          nextLow: 250,
          nextHigh: 350,
          scenarioMode: "range",
          source: "manual",
          reason: "Q3 业绩超预期上调增速",
          changes: [{ k: "growth", label: "EPS 增速", before: "8 / 10", after: "10 / 13" }],
        },
        {
          // Weekend date 2026-05-02 (Saturday) -> aligns to next trading date 2026-05-04
          id: "rev-1",
          at: "2026-05-02T10:00:00.000Z",
          low: 170,
          high: 230,
          nextLow: 210,
          nextHigh: 290,
          scenarioMode: "range",
          source: "calibration",
          reason: "Q2 动态校准",
          prevInputs: { _mode: "eps", eps: 6.13, n: 5 },
          changes: [{ k: "eps", label: "每股收益", before: "6.13", after: "7.5" }],
        },
      ],
    };

    const tl = buildValuationTimeline({
      card: peCard,
      pricePoints: SAMPLE_PRICES,
      livePrice: 351.19,
      mos: 25,
      range: "all",
      today: "2026-12-02",
    });

    expect(tl.empty).toBe(false);
    expect(tl.horizon).toEqual({ kind: "forward_target", years: 5 });
    expect(tl.hasPrices).toBe(true);
    expect(tl.hasRevisions).toBe(true);
    expect(tl.rows).toHaveLength(7);

    // Before first revision: original valuation 170–230
    expect(tl.rows[0]).toMatchObject({ date: "2025-12-01", low: 170, high: 230 });
    expect(tl.rows[1]).toMatchObject({ date: "2026-02-02", low: 170, high: 230 });
    // Weekend revision 2026-05-02 snapped to next trading day 2026-05-04 -> steps to 210–290
    expect(tl.rows[2]).toMatchObject({ date: "2026-05-04", low: 210, high: 290 });
    expect(tl.rows[2].events).toHaveLength(1);
    expect(tl.rows[2].events[0].reason).toBe("Q2 动态校准");
    // Same-day double revision on 2026-11-02 grouped into 1 node with 2 events & final range 330–470
    expect(tl.rows[4]).toMatchObject({ date: "2026-11-02", low: 330, high: 470 });
    expect(tl.rows[4].events).toHaveLength(2);
    expect(tl.rows[4].events[0].reason).toBe("Q3 业绩超预期上调增速");
    expect(tl.rows[4].events[1].reason).toBe("10-K 2026-11-01 自动基本面校准");
    expect(tl.events).toHaveLength(2);
    expect(tl.events[1].count).toBe(2);

    // Live price alignment & future projection cone
    expect(tl.rows[6].price).toBe(351.19);
    expect(tl.futureProjection).toMatchObject({
      startPrice: 351.19,
      low: 330,
      high: 470,
      years: 5,
      targetYm: "2031-12",
    });
    expect(tl.futureProjection.cagr.lowPct).toBeLessThan(0);
    expect(tl.futureProjection.cagr.highPct).toBeGreaterThan(5);
  });

  it("handles present-value models with strike line, 0-revision baseline marker, single-case mode, and pure-valuation fallback", () => {
    const dcfCard = {
      id: "v-dcf",
      method: "fcff",
      scenarioMode: "single",
      low: 200,
      high: 200,
      inputs: { n: 10 },
      updatedAt: "2026-08-03T00:00:00.000Z",
    };

    const withPx = buildValuationTimeline({
      card: dcfCard,
      pricePoints: SAMPLE_PRICES,
      livePrice: 351,
      mos: 30,
      range: "1y",
      today: "2026-12-02",
    });
    expect(withPx.horizon).toEqual({ kind: "present_value", years: 0 });
    expect(withPx.futureProjection).toBeNull();
    expect(withPx.hasRevisions).toBe(false);
    expect(withPx.rows[0].strikePrice).toBe(140); // 200 * (1 - 0.30)
    expect(withPx.events).toHaveLength(1);
    expect(withPx.events[0].primarySource).toBe("initial");

    // Pure valuation fallback when pricePoints is empty
    const noPx = buildValuationTimeline({
      card: dcfCard,
      pricePoints: [],
      livePrice: 0,
      mos: 30,
      range: "1y",
      today: "2026-12-02",
    });
    expect(noPx.empty).toBe(false);
    expect(noPx.hasPrices).toBe(false);
    expect(noPx.rows.length).toBeGreaterThanOrEqual(2);

    const bounds = computeChartBounds(withPx.rows, { showStrike: true });
    expect(bounds.lo).toBeLessThanOrEqual(140);
    expect(bounds.hi).toBeGreaterThanOrEqual(351);
  });

  it("snaps pointer to nearest revision marker within snapPx radius", () => {
    const events = [
      { index: 2, date: "2026-05-04" },
      { index: 8, date: "2026-11-02" },
    ];
    // totalPoints=11 -> index 2 is at x=200px, index 8 is at x=800px on a 1000px plot
    expect(findSnapEvent(events, 11, 208, 1000, 14)?.index).toBe(2);
    expect(findSnapEvent(events, 11, 790, 1000, 14)?.index).toBe(8);
    expect(findSnapEvent(events, 11, 500, 1000, 14)).toBeNull();
  });

  it("persists optional manual revisionReason into card.history without leaking top-level property", () => {
    const cfg = {
      selectedValuationId: "v1",
      fairLow: 170,
      fairHigh: 230,
      valuations: [{
        id: "v1",
        method: "pe",
        scenarioMode: "range",
        low: 170,
        high: 230,
        inputs: { _mode: "eps", eps: 6.13, n: 5, growth: { c: 7, o: 10 }, targetPE: { c: 20, o: 25 } },
        updatedAt: "2026-01-01T00:00:00.000Z",
      }],
    };
    const change = valuationChange(cfg, "v1", {
      method: "pe",
      scenarioMode: "range",
      low: 220,
      high: 300,
      inputs: { _mode: "eps", eps: 8.0, n: 5, growth: { c: 7, o: 10 }, targetPE: { c: 20, o: 25 } },
      revisionReason: "年报超预期，上调基期 EPS",
    }, "v1", "2026-12-02T00:00:00.000Z", "zh");
    const savedCard = change.valuations[0];
    expect(savedCard.revisionReason).toBeUndefined();
    expect(savedCard.history).toHaveLength(1);
    expect(savedCard.history[0].source).toBe("manual");
    expect(savedCard.history[0].reason).toBe("年报超预期，上调基期 EPS");
  });
});

describe("Tencent stock kline parsers", () => {
  it("validates history symbols, extracts US exchange suffix, and parses sorted closes", () => {
    expect(validateHistorySymbol("usAAPL")).toBe("usAAPL");
    expect(validateHistorySymbol("usBRK.B")).toBe("usBRK.B");
    expect(validateHistorySymbol("sh600519")).toBe("sh600519");
    expect(validateHistorySymbol("hk00700")).toBe("hk00700");
    expect(validateHistorySymbol("../bad")).toBe("");
    expect(validateHistorySymbol("xx1234")).toBe("");

    expect(extractTencentUsKlineSymbol({ data: { usAAPL: { qt: { usAAPL: ["real", "苹果", "AAPL.OQ"] } } } }, "usAAPL")).toBe("usAAPL.OQ");
    expect(extractTencentUsKlineSymbol({ data: { "usBRK.B": { qt: { "usBRK.B": ["real", "伯克希尔", "BRK.B.N"] } } } }, "usBRK.B")).toBe("usBRK.B.N");

    const parsed = parseTencentStockKline({
      data: {
        sh600519: {
          qfqday: [
            ["2026-12-02", "1470", "1481.78"],
            ["2026-12-01", "1458", "1474.84"],
            ["2026-12-02", "1470", "1486.07"],
            ["bad-date", "10", "10"],
          ],
        },
      },
    }, "sh600519");
    expect(parsed).toEqual([
      ["2026-12-01", 1474.84],
      ["2026-12-02", 1486.07],
    ]);
  });
});
