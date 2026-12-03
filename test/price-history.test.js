import { describe, it, expect, beforeAll, afterEach } from "vitest";
import { SELF, fetchMock } from "cloudflare:test";

beforeAll(() => {
  fetchMock.activate();
  fetchMock.disableNetConnect();
});

afterEach(() => {
  fetchMock.assertNoPendingInterceptors();
});

describe("GET /api/price-history", () => {
  it("rejects invalid symbols with 400", async () => {
    const r1 = await SELF.fetch("https://x/api/price-history?symbol=");
    expect(r1.status).toBe(400);
    const r2 = await SELF.fetch("https://x/api/price-history?symbol=bad$sym");
    expect(r2.status).toBe(400);
  });

  it("fetches A-share qfqday history directly and returns sorted points", async () => {
    fetchMock.get("https://web.ifzq.gtimg.cn")
      .intercept({ path: "/appstock/app/fqkline/get?param=sh600519,day,,,200,qfq", method: "GET" })
      .reply(200, JSON.stringify({
        code: 0,
        data: {
          sh600519: {
            qfqday: [
              ["2026-11-30", "1465", "1465.50"],
              ["2026-12-01", "1468", "1480.25"],
            ],
          },
        },
      }), { headers: { "content-type": "application/json" } });

    const r = await SELF.fetch("https://x/api/price-history?symbol=sh600519&days=200");
    expect(r.status).toBe(200);
    const j = await r.json();
    expect(j).toMatchObject({
      ok: true,
      symbol: "sh600519",
      source: "tencent",
      points: [
        ["2026-11-30", 1465.5],
        ["2026-12-01", 1480.25],
      ],
    });
  });

  it("resolves US exchange suffix via probe qt field (including dotted tickers like usBRK.B)", async () => {
    fetchMock.get("https://web.ifzq.gtimg.cn")
      .intercept({ path: "/appstock/app/fqkline/get?param=usBRK.B,day,,,5,qfq", method: "GET" })
      .reply(200, JSON.stringify({
        code: 0,
        data: {
          "usBRK.B": {
            day: [["2026-12-02", "569", "571.66"]],
            qt: { "usBRK.B": ["real", "伯克希尔B", "BRK.B.N", "571.66"] },
          },
        },
      }), { headers: { "content-type": "application/json" } });

    fetchMock.get("https://web.ifzq.gtimg.cn")
      .intercept({ path: "/appstock/app/fqkline/get?param=usBRK.B.N,day,,,750,qfq", method: "GET" })
      .reply(200, JSON.stringify({
        code: 0,
        data: {
          "usBRK.B.N": {
            day: [
              ["2026-11-28", "560", "565.10"],
              ["2026-12-01", "566", "570.40"],
              ["2026-12-02", "569", "571.66"],
            ],
          },
        },
      }), { headers: { "content-type": "application/json" } });

    const r = await SELF.fetch("https://x/api/price-history?symbol=usBRK.B");
    expect(r.status).toBe(200);
    const j = await r.json();
    expect(j.ok).toBe(true);
    expect(j.resolvedSymbol).toBe("usBRK.B.N");
    expect(j.points).toHaveLength(3);
    expect(j.points[2]).toEqual(["2026-12-02", 571.66]);
  });

  it("returns 502 when upstream fails", async () => {
    fetchMock.get("https://web.ifzq.gtimg.cn")
      .intercept({ path: "/appstock/app/fqkline/get?param=hk00700,day,,,60,qfq", method: "GET" })
      .reply(503, "unavailable");

    const r = await SELF.fetch("https://x/api/price-history?symbol=hk00700&days=10"); // clamped to 60
    expect(r.status).toBe(502);
    const j = await r.json();
    expect(j.ok).toBe(false);
    expect(j.error).toBe("price_history_unavailable");
  });
});
