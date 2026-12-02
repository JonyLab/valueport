import { REVIEW_VERSION, cleanReviewEvidence } from "../public/shared/valuation/review.js";
import { metricKey } from "../public/shared/metric-spark.js";
import { cleanThesis } from "../public/shared/valuation/thesis.js";
import { cleanManagementResearch } from "../public/shared/valuation/management-research.js";
import { cleanHistory } from "../public/shared/valuation/calibrate.js";

// 估值方法白名单（与 public/shared/valuation/* 的 model.key 一致）
import { validValuationRange } from "../public/shared/valuation/save.js";
import { validParts } from "../public/shared/valuation/sotp.js";
import { MODELS } from "../public/shared/valuation/index.js";
const METHODS = new Set(MODELS.map(model => model.key));

// 校验估值卡片数组。返回 { ok, value } 或 { ok:false }。
// AI 复核结果（可选）：只留合法的结论与有限长度的文字，其余丢掉
const REVIEW_OVERALL = new Set(["hold", "watch", "broken"]), REVIEW_STATUS = new Set(["ok", "watch", "broken"]);
function cleanReview(r, method) {
  if (!r || typeof r !== "object" || !REVIEW_OVERALL.has(r.overall)) return undefined;
  const checks = (Array.isArray(r.checks) ? r.checks : []).slice(0, method === "sotp" ? 240 : 40)
    .filter((c) => c && typeof c.k === "string" && REVIEW_STATUS.has(c.status))
    .map((c) => ({ k: c.k.slice(0, 80), status: c.status, reason: typeof c.reason === "string" ? c.reason.slice(0, 240) : "", ...(metricKey(c.metric) ? { metric: c.metric } : {}), ...(typeof c.condition === "string" && c.condition ? { condition: c.condition.slice(0, 240) } : {}) }));
  return { ...(r.version === REVIEW_VERSION && ["single", "range"].includes(r.scenarioMode) ? { version: REVIEW_VERSION, scenarioMode: r.scenarioMode, valuedAt: typeof r.valuedAt === "string" ? r.valuedAt.slice(0, 40) : "", evidence: cleanReviewEvidence(r.evidence) } : {}), overall: r.overall, summary: typeof r.summary === "string" ? r.summary.slice(0, 400) : "", checks, at: typeof r.at === "string" ? r.at.slice(0, 40) : "" };
}
function validateValuations(raw) {
  if (raw === undefined || raw === null) return { ok: true, value: [] };
  if (!Array.isArray(raw)) return { ok: false };
  const out = [];
  for (const card of raw) {
    if (!card || typeof card !== "object") return { ok: false };
    if (typeof card.id !== "string" || !card.id) return { ok: false };
    if (!METHODS.has(card.method)) return { ok: false };
    if (!card.inputs || typeof card.inputs !== "object") return { ok: false };
    if (card.method === "sotp" && !validParts(card.inputs._parts)) return { ok: false };
    const low = Number(card.low), high = Number(card.high);
    if (!validValuationRange({ ...card, low, high })) return { ok: false };
    if (card.scenarioMode !== undefined && !["single", "range"].includes(card.scenarioMode)) return { ok: false };
    out.push({ id: card.id, method: card.method, inputs: card.inputs, low, high,
      ...(card.scenarioMode ? { scenarioMode: card.scenarioMode } : {}),
      note: typeof card.note === "string" ? card.note.slice(0, 2000) : "",
      thesis: cleanThesis(card.thesis),
      ...(cleanManagementResearch(card.managementResearch) ? { managementResearch: cleanManagementResearch(card.managementResearch) } : {}),
      derivations: (card.derivations && typeof card.derivations === "object" && !Array.isArray(card.derivations)) ? card.derivations : {},
      segments: (card.segments && typeof card.segments === "object" && !Array.isArray(card.segments)) ? card.segments : {},
      updatedAt: typeof card.updatedAt === "string" ? card.updatedAt : "",
      ...(typeof card.reviewedAt === "string" && card.reviewedAt ? { reviewedAt: card.reviewedAt.slice(0, 40) } : {}), // 手动「标记已复核」的时间
      ...(cleanHistory(card.history).length ? { history: cleanHistory(card.history) } : {}),
      ...(cleanReview(card.review, card.method) ? { review: cleanReview(card.review, card.method) } : {}) });
  }
  return { ok: true, value: out };
}

// 校验后台提交的配置；ok=false 时 errors 描述原因。
export function validateItem(b) {
  const errors = [];
  const mos = Number(b.mos), ext = Number(b.ext);
  // 内在价值区间可选：留空（"" / null / 0）表示「未估值」，存 0。填了才校验低<高。
  const rawLow = b.fairLow, rawHigh = b.fairHigh;
  const lowSet = rawLow !== "" && rawLow != null && Number(rawLow) > 0;
  const highSet = rawHigh !== "" && rawHigh != null && Number(rawHigh) > 0;
  const fairLow = lowSet ? Number(rawLow) : 0;
  const fairHigh = highSet ? Number(rawHigh) : 0;
  const hasFair = lowSet || highSet;
  if (!b.symbol || typeof b.symbol !== "string") errors.push("symbol required");
  if (!b.ticker || typeof b.ticker !== "string") errors.push("ticker required");
  const vals = validateValuations(b.valuations);
  const selectedSingle = vals.ok && vals.value.find((v) => v.id === b.selectedValuationId && v.scenarioMode === "single" && Math.abs(v.low - fairLow) <= 0.0051 && Math.abs(v.high - fairHigh) <= 0.0051);
  if (hasFair) {
    if (!(fairLow > 0)) errors.push("fairLow must be > 0");
    else if (!(fairHigh > fairLow) && !(selectedSingle && fairHigh === fairLow)) errors.push("fairHigh must be > fairLow");
  }
  if (!(mos > 0 && mos < 100)) errors.push("mos must be in (0,100)");
  if (!(ext > 0)) errors.push("ext must be > 0");

  if (!vals.ok) errors.push("valuations invalid");
  // 未设定区间 ⇒ 不可能有选中的估值卡片
  let selectedValuationId = (hasFair && typeof b.selectedValuationId === "string" && b.selectedValuationId) ? b.selectedValuationId : null;
  if (vals.ok && selectedValuationId && !vals.value.some((c) => c.id === selectedValuationId)) {
    errors.push("selectedValuationId not found");
  }

  return errors.length
    ? { ok: false, errors }
    : { ok: true, value: { ticker: b.ticker, name: b.name || "", symbol: b.symbol,
        fairLow, fairHigh, mos, ext, sortOrder: Number(b.sortOrder) || 0,
        valuations: vals.value, selectedValuationId } };
}

export function rowToItem(r) {
  let valuations = [];
  try { const p = r.valuations ? JSON.parse(r.valuations) : []; if (Array.isArray(p)) valuations = p; } catch { /* 坏 JSON 兜底空 */ }
  return {
    id: r.id, ticker: r.ticker, name: r.name, symbol: r.symbol,
    fairLow: r.fair_low, fairHigh: r.fair_high, mos: r.mos, ext: r.ext, sortOrder: r.sort_order,
    valuations, selectedValuationId: r.selected_valuation_id ?? null,
  };
}
