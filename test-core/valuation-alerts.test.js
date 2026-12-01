import { describe, it, expect } from "vitest";
import {
  ALERT_ZONE_KEYS,
  DEFAULT_ALERT_ZONES,
  MAX_ALERT_ITEMS_IN_TEXT,
  zoneOfPrice,
  normalizeAlertZones,
  validateWebhookUrl,
  maskWebhookUrl,
  isProviderResponseOk,
  validateAlertConfigInput,
  evaluateValuationAlerts,
  commitAlertStates,
  buildAlertMessage,
  formatWebhookPayload,
} from "../public/shared/valuation-alerts.js";

const AAPL = { id: 1, symbol: "usAAPL", ticker: "AAPL", name: "Apple", fairLow: 200, fairHigh: 250, mos: 20, ext: 20 };
// anchors: t1 = 160, t2 = 200, t3 = 250, t4 = 300

describe("zoneOfPrice", () => {
  it("classifies prices accurately across all five zones and boundaries", () => {
    expect(zoneOfPrice(AAPL, 159.99)).toMatchObject({ key: "deep", index: 0, strikePrice: 160, bubblePrice: 300 });
    expect(zoneOfPrice(AAPL, 160)).toMatchObject({ key: "under", index: 1 });
    expect(zoneOfPrice(AAPL, 199.99)).toMatchObject({ key: "under", index: 1 });
    expect(zoneOfPrice(AAPL, 200)).toMatchObject({ key: "fair", index: 2, marginPct: 0 });
    expect(zoneOfPrice(AAPL, 225)).toMatchObject({ key: "fair", index: 2, marginPct: 0 });
    expect(zoneOfPrice(AAPL, 250)).toMatchObject({ key: "fair", index: 2, marginPct: 0 });
    expect(zoneOfPrice(AAPL, 250.01)).toMatchObject({ key: "over", index: 3 });
    expect(zoneOfPrice(AAPL, 299.99)).toMatchObject({ key: "over", index: 3 });
    expect(zoneOfPrice(AAPL, 300)).toMatchObject({ key: "xover", index: 4 });
    expect(zoneOfPrice(AAPL, 400)).toMatchObject({ key: "xover", index: 4 });
  });

  it("computes marginPct positive below fairLow and negative above fairHigh", () => {
    expect(zoneOfPrice(AAPL, 150).marginPct).toBe(25);
    expect(zoneOfPrice(AAPL, 300).marginPct).toBe(-20);
  });

  it("supports single-point valuation items", () => {
    const single = { id: 2, symbol: "usMSFT", ticker: "MSFT", fairLow: 400, fairHigh: 400, mos: 25, ext: 25, scenarioMode: "single" };
    expect(zoneOfPrice(single, 400)?.key).toBe("fair");
    expect(zoneOfPrice(single, 299)?.key).toBe("deep");
    expect(zoneOfPrice(single, 500)?.key).toBe("xover");
  });

  it("returns null for unvalued items or non-positive prices", () => {
    expect(zoneOfPrice({ ...AAPL, fairLow: 0, fairHigh: 0 }, 150)).toBeNull();
    expect(zoneOfPrice(AAPL, 0)).toBeNull();
    expect(zoneOfPrice(AAPL, -10)).toBeNull();
    expect(zoneOfPrice(AAPL, NaN)).toBeNull();
    expect(zoneOfPrice(null, 150)).toBeNull();
  });
});

describe("normalizeAlertZones", () => {
  it("deduplicates, drops invalid keys, and preserves canonical zone order", () => {
    expect(normalizeAlertZones(["xover", "deep", "bogus", "deep", "under"])).toEqual(["deep", "under", "xover"]);
    expect(normalizeAlertZones("deep")).toEqual([]);
    expect(ALERT_ZONE_KEYS).toEqual(["deep", "under", "fair", "over", "xover"]);
    expect(DEFAULT_ALERT_ZONES).toEqual(["deep", "xover"]);
  });
});

describe("validateWebhookUrl & maskWebhookUrl", () => {
  it("accepts public HTTPS webhook URLs and masks token paths", () => {
    const u1 = validateWebhookUrl("https://hooks.slack.com/services/T000/B000/secret-token#frag");
    expect(u1).toBe("https://hooks.slack.com/services/T000/B000/secret-token");
    expect(maskWebhookUrl(u1)).toBe("https://hooks.slack.com/…");
    expect(maskWebhookUrl(u1)).not.toContain("secret-token");

    const u2 = validateWebhookUrl("https://open.feishu.cn/open-apis/bot/v2/hook/abc123?k=v");
    expect(u2).toBe("https://open.feishu.cn/open-apis/bot/v2/hook/abc123?k=v");
    expect(maskWebhookUrl(u2)).toBe("https://open.feishu.cn/…");

    // Explicit default HTTPS port :443 is allowed
    const u3 = validateWebhookUrl("https://hooks.slack.com:443/services/T000/B000/token");
    expect(u3).toBe("https://hooks.slack.com/services/T000/B000/token");
  });

  it("rejects non-HTTPS, credentials, custom ports, private/local/self hosts, trailing dots, and IP literals", () => {
    const bad = [
      "",
      123,
      {},
      "not-a-url",
      "http://hooks.slack.com/services/1",
      "https://user:pass@hooks.slack.com/hook",
      "https://hooks.slack.com:8443/hook",
      "https://hooks.slack.com./services/1",
      "https://localhost/hook",
      "https://sub.localhost/hook",
      "https://app.internal/hook",
      "https://printer.local/hook",
      "https://metadata.google.internal/computeMetadata/v1/",
      "https://127.0.0.1/hook",
      "https://0177.0.0.1/hook",
      "https://0x7f.0.0.1/hook",
      "https://169.254.169.254/latest/meta-data",
      "https://10.0.0.1/hook",
      "https://[::1]/hook",
      "https://[::ffff:127.0.0.1]/hook",
      "https://2130706433/hook",
      "https://0x7f000001/hook",
      "https://example.com/hook with space",
      "https://example.com/" + "a".repeat(1000),
    ];
    for (const url of bad) {
      expect(validateWebhookUrl(url), `should reject ${String(url)}`).toBeNull();
    }
    expect(validateWebhookUrl("https://board.valueport.app/api/hook", { selfHost: "board.valueport.app" })).toBeNull();
  });
});

describe("isProviderResponseOk", () => {
  it("validates Feishu, DingTalk, and WeCom HTTP-200 business payloads", () => {
    expect(isProviderResponseOk("feishu", JSON.stringify({ code: 0, msg: "success" }))).toBe(true);
    expect(isProviderResponseOk("feishu", JSON.stringify({ StatusCode: 0, StatusMessage: "success" }))).toBe(true);
    expect(isProviderResponseOk("feishu", JSON.stringify({ code: 19024, msg: "Key Words Not Found" }))).toBe(false);
    expect(isProviderResponseOk("feishu", JSON.stringify({ StatusCode: 19024 }))).toBe(false);
    expect(isProviderResponseOk("feishu", JSON.stringify({ ok: true }))).toBe(false);
    expect(isProviderResponseOk("feishu", "not json")).toBe(false);

    expect(isProviderResponseOk("dingtalk", JSON.stringify({ errcode: 0, errmsg: "ok" }))).toBe(true);
    expect(isProviderResponseOk("dingtalk", JSON.stringify({ errcode: 310000, errmsg: "sign not match" }))).toBe(false);

    expect(isProviderResponseOk("wecom", JSON.stringify({ errcode: 0, errmsg: "ok" }))).toBe(true);
    expect(isProviderResponseOk("wecom", JSON.stringify({ errcode: 93000, errmsg: "invalid webhook" }))).toBe(false);

    expect(isProviderResponseOk("generic", "")).toBe(true);
  });
});

describe("validateAlertConfigInput", () => {
  it("validates defaults, required webhook when enabled, cooldown bounds, and clearWebhook", () => {
    expect(validateAlertConfigInput({ enabled: true })).toEqual({ ok: false, error: "webhook_required" });
    expect(validateAlertConfigInput({ enabled: false, zones: [] })).toEqual({ ok: false, error: "zones_required" });
    expect(validateAlertConfigInput({ enabled: false, cooldownHours: 0 })).toEqual({ ok: false, error: "invalid_cooldown" });
    expect(validateAlertConfigInput({ enabled: false, cooldownHours: 721 })).toEqual({ ok: false, error: "invalid_cooldown" });
    expect(validateAlertConfigInput({ enabled: false, cooldownHours: 2.5 })).toEqual({ ok: false, error: "invalid_cooldown" });
    expect(validateAlertConfigInput({ enabled: false, lang: "fr" })).toEqual({ ok: false, error: "invalid_lang" });
    expect(validateAlertConfigInput({ enabled: true, webhookUrl: "http://example.com/hook" })).toEqual({ ok: false, error: "invalid_webhook_url" });
    // Non-string webhookUrl values must fail validation instead of silently keeping existing webhook
    const existingWithHook = { enabled: true, zones: ["deep"], cooldownHours: 24, lang: "zh", webhookConfigured: true };
    expect(validateAlertConfigInput({ webhookUrl: 12345 }, existingWithHook)).toEqual({ ok: false, error: "invalid_webhook_url" });
    expect(validateAlertConfigInput({ webhookUrl: { url: "https://hooks.slack.com/a" } }, existingWithHook)).toEqual({ ok: false, error: "invalid_webhook_url" });
    expect(validateAlertConfigInput({ webhookUrl: ["https://hooks.slack.com/a"] }, existingWithHook)).toEqual({ ok: false, error: "invalid_webhook_url" });
    expect(validateAlertConfigInput({ enabled: true, webhookUrl: "https://self.example.org/hook" }, null, { selfHost: "self.example.org" })).toEqual({ ok: false, error: "invalid_webhook_url" });

    const okNew = validateAlertConfigInput({
      enabled: true,
      zones: ["xover", "deep"],
      cooldownHours: 12,
      lang: "en",
      webhookUrl: "https://hooks.slack.com/services/a/b/c",
    });
    expect(okNew).toEqual({
      ok: true,
      value: {
        enabled: true,
        zones: ["deep", "xover"],
        cooldownHours: 12,
        lang: "en",
        webhookAction: "set",
        webhookUrl: "https://hooks.slack.com/services/a/b/c",
      },
    });

    // Keeps existing webhook when omitted
    const okKeep = validateAlertConfigInput(
      { enabled: true, cooldownHours: 48 },
      { enabled: true, zones: ["deep"], cooldownHours: 24, lang: "zh", webhookConfigured: true }
    );
    expect(okKeep).toEqual({
      ok: true,
      value: { enabled: true, zones: ["deep"], cooldownHours: 48, lang: "zh", webhookAction: "keep" },
    });

    // Clearing webhook auto-disables when enabled is omitted
    const okClear = validateAlertConfigInput(
      { clearWebhook: true },
      { enabled: true, zones: ["deep", "xover"], cooldownHours: 24, lang: "zh", webhookConfigured: true }
    );
    expect(okClear).toEqual({
      ok: true,
      value: { enabled: false, zones: ["deep", "xover"], cooldownHours: 24, lang: "zh", webhookAction: "clear" },
    });

    // Cannot both clear webhook and force enabled: true
    expect(validateAlertConfigInput(
      { clearWebhook: true, enabled: true },
      { enabled: true, zones: ["deep"], cooldownHours: 24, lang: "zh", webhookConfigured: true }
    )).toEqual({ ok: false, error: "webhook_required" });
  });
});

describe("evaluateValuationAlerts & commitAlertStates", () => {
  const T0 = Date.UTC(2026, 11, 1, 10, 0, 0);
  const HOUR = 3600 * 1000;
  const NVDA = { id: 2, symbol: "usNVDA", ticker: "NVDA", name: "NVIDIA", fairLow: 100, fairHigh: 130, mos: 20, ext: 25 };
  // NVDA anchors: t1 = 80, t2 = 100, t3 = 130, t4 = 162.5
  const UNVALUED = { id: 3, symbol: "usMETA", ticker: "META", name: "Meta", fairLow: 0, fairHigh: 0, mos: 20, ext: 25 };

  it("triggers on initial target-zone hit, skips unvalued/unquoted items, and suppresses duplicates within cooldown", () => {
    const r1 = evaluateValuationAlerts({
      items: [AAPL, NVDA, UNVALUED],
      quotes: { usAAPL: 150, usNVDA: 120, usMETA: 500 },
      zones: ["deep", "xover"],
      cooldownHours: 24,
      states: [],
      now: T0,
    });
    expect(r1.evaluated).toBe(2);
    expect(r1.skipped).toBe(1);
    expect(r1.triggered).toHaveLength(1);
    expect(r1.triggered[0]).toMatchObject({ itemId: 1, zone: "deep", reason: "in_target_zone", prevZone: null });

    // Commit after successful delivery
    const committed = commitAlertStates(r1.nextStates, true, new Date(T0).toISOString());
    expect(committed.find((s) => s.itemId === 1)).toMatchObject({ lastZone: "deep", lastAlertZone: "deep", lastAlertAt: new Date(T0).toISOString() });
    expect(committed.find((s) => s.itemId === 2)).toMatchObject({ lastZone: "fair", lastAlertZone: null, lastAlertAt: null });

    // Re-evaluate 6 hours later at same zone -> suppressed by 24h cooldown
    const r2 = evaluateValuationAlerts({
      items: [AAPL, NVDA],
      quotes: { usAAPL: 148, usNVDA: 120 },
      zones: ["deep", "xover"],
      cooldownHours: 24,
      states: committed,
      now: T0 + 6 * HOUR,
    });
    expect(r2.triggered).toHaveLength(0);
    expect(r2.suppressed).toHaveLength(1);
    expect(r2.suppressed[0]).toMatchObject({ itemId: 1, zone: "deep", reason: "cooldown" });
    expect(r2.suppressed[0].cooldownRemainingMs).toBe(18 * HOUR);
  });

  it("prevents whipsaw spam when price bounces out and back into the same zone within cooldown", () => {
    const s1 = [{ itemId: 1, symbol: "usAAPL", lastZone: "deep", lastPrice: 155, lastAlertZone: "deep", lastAlertAt: new Date(T0).toISOString() }];
    // 2 hours later, bounces up into "under" (165)
    const rOut = evaluateValuationAlerts({
      items: [AAPL],
      quotes: { usAAPL: 165 },
      zones: ["deep", "xover"],
      cooldownHours: 24,
      states: s1,
      now: T0 + 2 * HOUR,
    });
    expect(rOut.triggered).toHaveLength(0);
    const s2 = commitAlertStates(rOut.nextStates, false, new Date(T0 + 2 * HOUR).toISOString());
    expect(s2[0]).toMatchObject({ lastZone: "under", lastAlertZone: "deep", lastAlertAt: new Date(T0).toISOString() });

    // 4 hours later, dips back into "deep" (158) -> still suppressed by cooldown for "deep"!
    const rBack = evaluateValuationAlerts({
      items: [AAPL],
      quotes: { usAAPL: 158 },
      zones: ["deep", "xover"],
      cooldownHours: 24,
      states: s2,
      now: T0 + 4 * HOUR,
    });
    expect(rBack.triggered).toHaveLength(0);
    expect(rBack.suppressed).toHaveLength(1);

    // 25 hours later (past cooldown), re-entry into "deep" triggers with reason "reentered_zone"
    const rLater = evaluateValuationAlerts({
      items: [AAPL],
      quotes: { usAAPL: 158 },
      zones: ["deep", "xover"],
      cooldownHours: 24,
      states: s2,
      now: T0 + 25 * HOUR,
    });
    expect(rLater.triggered).toHaveLength(1);
    expect(rLater.triggered[0].reason).toBe("reentered_zone");
  });

  it("triggers immediately when escalating to a more severe zone or opposite side, but suppresses adjacent oscillation (deep <-> under)", () => {
    // Escalation: under -> deep within cooldown triggers immediately
    const fromUnder = [{ itemId: 1, symbol: "usAAPL", lastZone: "under", lastPrice: 180, lastAlertZone: "under", lastAlertAt: new Date(T0).toISOString() }];
    const escalated = evaluateValuationAlerts({
      items: [AAPL],
      quotes: { usAAPL: 155 },
      zones: ["deep", "under", "xover"],
      cooldownHours: 24,
      states: fromUnder,
      now: T0 + 1 * HOUR,
    });
    expect(escalated.triggered).toHaveLength(1);
    expect(escalated.triggered[0]).toMatchObject({ itemId: 1, zone: "deep", prevZone: "under", reason: "zone_changed" });

    // Oscillation bounce back: deep -> under within cooldown is suppressed!
    const fromDeep = commitAlertStates(escalated.nextStates, true, new Date(T0 + 1 * HOUR).toISOString());
    const bounceToUnder = evaluateValuationAlerts({
      items: [AAPL],
      quotes: { usAAPL: 165 },
      zones: ["deep", "under", "xover"],
      cooldownHours: 24,
      states: fromDeep,
      now: T0 + 2 * HOUR,
    });
    expect(bounceToUnder.triggered).toHaveLength(0);
    expect(bounceToUnder.suppressed).toHaveLength(1);
    expect(bounceToUnder.suppressed[0]).toMatchObject({ itemId: 1, zone: "under", reason: "cooldown" });

    // And dipping back to deep 1 hour later is still suppressed!
    const bounceBackDeep = evaluateValuationAlerts({
      items: [AAPL],
      quotes: { usAAPL: 155 },
      zones: ["deep", "under", "xover"],
      cooldownHours: 24,
      states: commitAlertStates(bounceToUnder.nextStates, false, new Date(T0 + 2 * HOUR).toISOString()),
      now: T0 + 3 * HOUR,
    });
    expect(bounceBackDeep.triggered).toHaveLength(0);
    expect(bounceBackDeep.suppressed).toHaveLength(1);

    // Opposite side of fair value (deep -> xover) still triggers immediately!
    const opposite = evaluateValuationAlerts({
      items: [AAPL],
      quotes: { usAAPL: 320 },
      zones: ["deep", "under", "xover"],
      cooldownHours: 24,
      states: fromDeep,
      now: T0 + 2 * HOUR,
    });
    expect(opposite.triggered).toHaveLength(1);
    expect(opposite.triggered[0]).toMatchObject({ itemId: 1, zone: "xover", reason: "zone_changed" });
  });

  it("ignores stale cooldown state when itemId stays the same but symbol changed", () => {
    const staleForOldSymbol = [{ itemId: 1, symbol: "usGOOG", lastZone: "deep", lastPrice: 120, lastAlertZone: "deep", lastAlertAt: new Date(T0).toISOString() }];
    const r = evaluateValuationAlerts({
      items: [AAPL],
      quotes: { usAAPL: 150 },
      zones: ["deep"],
      cooldownHours: 24,
      states: staleForOldSymbol,
      now: T0 + 1 * HOUR,
    });
    expect(r.triggered).toHaveLength(1);
    expect(r.triggered[0]).toMatchObject({ itemId: 1, symbol: "usAAPL", prevZone: null, reason: "in_target_zone" });
  });

  it("re-triggers after cooldown elapses while remaining in target zone", () => {
    const states = [{ itemId: 1, symbol: "usAAPL", lastZone: "deep", lastPrice: 155, lastAlertZone: "deep", lastAlertAt: new Date(T0).toISOString() }];
    const r = evaluateValuationAlerts({
      items: [AAPL],
      quotes: { usAAPL: 150 },
      zones: ["deep"],
      cooldownHours: 24,
      states,
      now: T0 + 24 * HOUR,
    });
    expect(r.triggered).toHaveLength(1);
    expect(r.triggered[0].reason).toBe("cooldown_elapsed");
  });

  it("does not advance lastAlertAt when delivery fails so transient errors retry safely", () => {
    const r = evaluateValuationAlerts({
      items: [AAPL],
      quotes: { usAAPL: 150 },
      zones: ["deep"],
      cooldownHours: 24,
      states: [],
      now: T0,
    });
    const failedCommit = commitAlertStates(r.nextStates, false, new Date(T0).toISOString());
    expect(failedCommit[0]).toMatchObject({ lastZone: "deep", lastPrice: 150, lastAlertZone: null, lastAlertAt: null });

    // Next check 5 minutes later should still trigger!
    const retry = evaluateValuationAlerts({
      items: [AAPL],
      quotes: { usAAPL: 150 },
      zones: ["deep"],
      cooldownHours: 24,
      states: failedCommit,
      now: T0 + 5 * 60 * 1000,
    });
    expect(retry.triggered).toHaveLength(1);
  });
});

describe("buildAlertMessage & formatWebhookPayload", () => {
  const sampleItem = {
    itemId: 1, symbol: "usAAPL", ticker: "AAPL", name: "Apple", price: 150,
    zone: "deep", zoneLabelZh: "击球区", zoneLabelEn: "Strike zone", prevZone: "under",
    reason: "zone_changed", fairLow: 200, fairHigh: 250, mos: 20, ext: 20,
    strikePrice: 160, bubblePrice: 300, marginPct: 25,
  };

  it("builds bilingual alert messages and test payloads", () => {
    const zh = buildAlertMessage([sampleItem], { board: { slug: "alice", name: "Alice" }, lang: "zh", triggeredAt: "2026-12-01T10:00:00.000Z" });
    expect(zh.event).toBe("valuation_zone_alert");
    expect(zh.count).toBe(1);
    expect(zh.text).toContain("击球区");
    expect(zh.text).toContain("AAPL");

    const en = buildAlertMessage([sampleItem], { board: { slug: "alice", name: "Alice" }, lang: "en", triggeredAt: "2026-12-01T10:00:00.000Z" });
    expect(en.text).toContain("Strike zone");
    expect(en.text).toContain("not a buy/sell signal".toLowerCase().replace("n", "N"));

    const testEn = buildAlertMessage([], { board: { slug: "alice", name: "Alice" }, lang: "en", isTest: true });
    expect(testEn.event).toBe("valuation_zone_alert_test");
    expect(testEn.text).toContain("Test alert");
  });

  it("adapts payload shape for Feishu, DingTalk, WeCom, Discord, Slack, and generic webhooks", () => {
    const ev = buildAlertMessage([sampleItem], { lang: "en" });
    expect(formatWebhookPayload("https://open.feishu.cn/open-apis/bot/v2/hook/abc", ev)).toEqual({
      msg_type: "text",
      content: { text: ev.text },
    });
    expect(formatWebhookPayload("https://oapi.dingtalk.com/robot/send?access_token=xyz", ev)).toEqual({
      msgtype: "text",
      text: { content: ev.text },
    });
    expect(formatWebhookPayload("https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=xyz", ev)).toEqual({
      msgtype: "text",
      text: { content: ev.text },
    });
    expect(formatWebhookPayload("https://discord.com/api/webhooks/123/abc", ev)).toEqual({
      content: ev.text,
    });
    expect(formatWebhookPayload("https://hooks.slack.com/services/T/B/X", ev)).toEqual({
      text: ev.text,
    });
    expect(formatWebhookPayload("https://my-hooks.example.org/valueport", ev)).toEqual(ev);
  });

  it("truncates large batches (>15 items) cleanly under Discord 2000-char and WeCom 2048-byte limits", () => {
    const many = Array.from({ length: 25 }, (_, i) => ({
      ...sampleItem,
      itemId: i + 1,
      symbol: `usSTK${i + 1}`,
      ticker: `STK${i + 1}`,
      name: `测试长公司名称股份有限企业编号${i + 1}`,
    }));
    const utf8Len = (s) => new TextEncoder().encode(s).byteLength;

    const zhMsg = buildAlertMessage(many, { board: { slug: "b", name: "价值组合" }, lang: "zh" });
    expect(zhMsg.count).toBe(25);
    expect(zhMsg.text.length).toBeLessThan(2000);
    expect(utf8Len(zhMsg.text)).toBeLessThan(2048);
    expect(zhMsg.text).toContain("请在看板查看");
    expect(zhMsg.text.split("\n").filter((l) => l.startsWith("• ")).length).toBeLessThanOrEqual(MAX_ALERT_ITEMS_IN_TEXT);

    const enMsg = buildAlertMessage(many, { board: { slug: "b", name: "Value Portfolio" }, lang: "en" });
    expect(enMsg.text.length).toBeLessThan(2000);
    expect(utf8Len(enMsg.text)).toBeLessThan(2048);
    expect(enMsg.text).toContain("view on your board");
    expect(enMsg.text.split("\n").filter((l) => l.startsWith("• ")).length).toBeLessThanOrEqual(MAX_ALERT_ITEMS_IN_TEXT);
  });
});
