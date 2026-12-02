// Valuation dynamic calibration preview modal (Before -> After live simulation + 1-click apply)
// and immutable revision history timeline component for saved valuation cards.
import { el, ri, setNum } from "../dom.js";
import { LANG, t } from "../i18n.js";
import { showToast } from "../ui-toast.js";
import { parseUsTicker } from "../sec-earnings.js";
import { cleanHistory, proposeValuationCalibration, simulateCalibration } from "../valuation/calibrate.js";
import { extractNewsSignals } from "../fundamental-tracking.js";
import { persistValuation } from "../valuation/save.js";
import { fmtPx } from "./charts.js";

const SAFE_URL_RX = /^https:\/\/[^\s"'<>]+$/;

// /api/my/management-research returns the research object at top level ({ status, sources, ... }).
export function unwrapManagementResearch(json) {
  if (!json || typeof json !== "object") return null;
  return json.research && typeof json.research === "object" ? json.research : json;
}

// /api/financials returns dividends.ttm as { perShare, ... } (or numeric in legacy mocks).
export function extractTtmDps(annual) {
  const ttm = annual?.dividends?.ttm;
  if (typeof ttm === "number" && Number.isFinite(ttm)) return ttm;
  if (ttm && typeof ttm.perShare === "number" && Number.isFinite(ttm.perShare)) return ttm.perShare;
  return undefined;
}

function fmtMoneyOrNum(val, { money = false, unit = "" } = {}) {
  if (typeof val !== "number" || !Number.isFinite(val)) return "—";
  if (money) {
    const abs = Math.abs(val);
    if (abs >= 1e12) return `${(val / 1e12).toFixed(2)}T`;
    if (abs >= 1e9) return `${(val / 1e9).toFixed(2)}B`;
    if (abs >= 1e6) return `${(val / 1e6).toFixed(2)}M`;
    return val.toFixed(0);
  }
  if (unit === "%") return `${Math.round(val * 100) / 100}%`;
  return String(Math.round(val * 100) / 100);
}

function fmtPctBadge(pct) {
  if (typeof pct !== "number" || !Number.isFinite(pct)) return "";
  if (Math.abs(pct) < 0.05) return "0%";
  return `${pct > 0 ? "+" : ""}${pct.toFixed(1)}%`;
}

function fmtRangeStr(low, high, singleMode) {
  const lo = fmtPx(Math.min(low, high));
  const hi = fmtPx(Math.max(low, high));
  return singleMode ? lo : `${lo} – ${hi}`;
}

function safeExtLink(url, text, cls = "cal-link") {
  if (typeof url !== "string" || !SAFE_URL_RX.test(url)) return el("span", cls, text);
  const a = el("a", cls);
  a.href = url;
  a.target = "_blank";
  a.rel = "noopener noreferrer";
  a.append(document.createTextNode(text), ri("external-link-line"));
  return a;
}

/**
 * Render collapsible revision history timeline inside a saved valuation card.
 * Supports 1-click lossless rollback for revisions with a saved pre-update input snapshot.
 */
export function renderRevisionHistory(card, { lang = LANG, item = null, onReverted = null } = {}) {
  const history = cleanHistory(card?.history);
  if (!history.length) return null;
  const zh = lang !== "en";
  const details = el("details", "vcard-history");
  const summary = el("summary", "vcard-history-sum");
  summary.append(
    ri("history-line"),
    el("span", "", zh ? `估值修订记录（${history.length}）` : `Valuation revisions (${history.length})`),
  );
  details.appendChild(summary);

  const list = el("div", "vcard-hist-list");
  for (const rev of history) {
    const row = el("div", "vcard-hist-item");
    const top = el("div", "vcard-hist-top");
    const dateStr = (rev.at || "").slice(0, 10);
    const tagMap = {
      auto_calibration: { cls: "auto", txt: zh ? "自动校准" : "Auto-calibrated" },
      calibration: { cls: "cal", txt: zh ? "动态校准" : "Calibrated" },
      revert: { cls: "rev", txt: zh ? "回滚恢复" : "Reverted" },
      manual: { cls: "man", txt: zh ? "手动编辑" : "Edited" },
    };
    const tag = tagMap[rev.source] || tagMap.manual;
    top.append(
      el("span", "vcard-hist-date", dateStr),
      el("span", `vcard-hist-tag ${tag.cls}`, tag.txt),
    );
    if (rev.revertedAt) {
      top.appendChild(el("span", "vcard-hist-reverted", zh ? "已回滚" : "Reverted"));
    } else if (rev.prevInputs && item?.id && typeof onReverted === "function") {
      const revBtn = el("button", "vcard-hist-revert-btn");
      revBtn.type = "button";
      revBtn.append(ri("arrow-go-back-line"), document.createTextNode(t("ft_revert_btn")));
      revBtn.addEventListener("click", async () => {
        revBtn.disabled = true;
        revBtn.textContent = t("ft_reverting");
        try {
          const r = await fetch(`/api/my/fundamentals/tracking/${encodeURIComponent(item.id)}/revert`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ cardId: card.id, revisionId: rev.id || "", lang: zh ? "zh" : "en" }),
          });
          const j = await r.json().catch(() => ({}));
          if (!r.ok || !j.ok || !j.item) throw new Error(j.error || `HTTP ${r.status}`);
          showToast(t("ft_reverted_toast"), "ok");
          onReverted(j.item, j.revertRevision);
        } catch {
          showToast(t("st_failed"), "err");
          if (revBtn.isConnected) {
            revBtn.disabled = false;
            revBtn.replaceChildren(ri("arrow-go-back-line"), document.createTextNode(t("ft_revert_btn")));
          }
        }
      });
      top.appendChild(revBtn);
    }
    const single = rev.scenarioMode === "single";
    const oldMid = (rev.low + rev.high) / 2;
    const newMid = (rev.nextLow + rev.nextHigh) / 2;
    const deltaPct = oldMid > 0 ? Math.round(((newMid - oldMid) / oldMid) * 1000) / 10 : null;
    const rangeLine = el("div", "vcard-hist-range");
    rangeLine.append(
      el("span", "old", fmtRangeStr(rev.low, rev.high, single)),
      el("span", "arr", "→"),
      el("span", "new", fmtRangeStr(rev.nextLow, rev.nextHigh, single)),
    );
    if (deltaPct !== null && Math.abs(deltaPct) >= 0.1) {
      rangeLine.appendChild(el("span", `vcard-hist-delta ${deltaPct > 0 ? "up" : "down"}`, fmtPctBadge(deltaPct)));
    }
    row.append(top, rangeLine);

    if (rev.reason) {
      row.appendChild(el("div", "vcard-hist-reason", rev.reason));
    }
    if (rev.changes?.length) {
      const chips = el("div", "vcard-hist-chips");
      for (const ch of rev.changes) {
        const txt = `${ch.label}: ${ch.before} → ${ch.after}${ch.source ? ` (${ch.source})` : ""}`;
        chips.appendChild(el("span", "vcard-hist-chip", txt));
      }
      row.appendChild(chips);
    }
    list.appendChild(row);
  }
  details.appendChild(list);
  return details;
}

/**
 * Open interactive Before -> After Valuation Calibration preview modal for a saved card.
 */
export function openCalibrationModal({
  item,
  card,
  ctx,
  loadFinancials,
  verdictFn,
  onOpenEditor,
  onApplied,
} = {}) {
  const zh = LANG === "zh";
  const T = (a, b) => (zh ? a : b);
  const prevFocus = document.activeElement;
  const ov = el("div", "overlay cal-ov");
  const mod = el("div", "modal cal-modal");
  mod.setAttribute("role", "dialog");
  mod.setAttribute("aria-modal", "true");

  const head = el("div", "modal-head");
  const titleWrap = el("div", "cal-head-title");
  titleWrap.append(
    el("span", "modal-title", T("动态估值校准", "Dynamic valuation calibration")),
    el("span", "cal-head-sub", `${item.cfg.name || item.cfg.ticker || ""} · ${(item.cfg.ticker || "").toUpperCase()}`),
  );
  const closeBtn = el("button", "btn icon sm");
  closeBtn.type = "button";
  closeBtn.setAttribute("aria-label", T("关闭", "Close"));
  closeBtn.appendChild(ri("close-line"));
  head.append(titleWrap, closeBtn);

  const body = el("div", "cal-body");
  body.innerHTML = `<div class="cal-loading"><i class="ri-loader-4-line" aria-hidden="true"></i> ${T("正在汇总最新财报与可溯源资讯…", "Loading latest financials & source-grounded filings…")}</div>`;

  const foot = el("div", "modal-foot cal-foot");
  const cancelBtn = el("button", "btn ghost", T("取消", "Cancel"));
  cancelBtn.type = "button";
  const applyBtn = el("button", "btn primary", T("应用并保存新估值", "Apply & save valuation"));
  applyBtn.type = "button";
  applyBtn.disabled = true;
  foot.append(cancelBtn, applyBtn);

  mod.append(head, body, foot);
  ov.appendChild(mod);
  document.body.appendChild(ov);

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    document.removeEventListener("keydown", onKey, true);
    ov.remove();
    if (prevFocus && prevFocus.isConnected && typeof prevFocus.focus === "function") prevFocus.focus();
  };
  const onKey = (e) => {
    if (e.key === "Escape") { e.stopPropagation(); e.preventDefault(); close(); }
  };
  document.addEventListener("keydown", onKey, true);
  let downOnOv = false;
  ov.addEventListener("mousedown", (e) => { downOnOv = e.target === ov; });
  ov.addEventListener("click", (e) => { if (downOnOv && e.target === ov) close(); downOnOv = false; });
  closeBtn.addEventListener("click", close);
  cancelBtn.addEventListener("click", close);

  // Load latest financial statements, SEC EDGAR (US), and source-grounded management research in parallel
  const symbol = item.cfg.symbol || "";
  const isUs = parseUsTicker(symbol).isUs;
  const reqs = [
    loadFinancials(item, "annual").catch(() => null),
    isUs && item.id > 0
      ? fetch(`/api/my/items/${encodeURIComponent(item.id)}/sec-earnings`, { credentials: "same-origin" }).then((r) => r.ok ? r.json() : null).catch(() => null)
      : Promise.resolve(null),
    symbol
      ? fetch(`/api/my/management-research?symbol=${encodeURIComponent(symbol)}&name=${encodeURIComponent(item.cfg.name || "")}`, { credentials: "same-origin" })
        .then((r) => r.ok ? r.json() : null).then(unwrapManagementResearch).catch(() => null)
      : Promise.resolve(null),
  ];

  Promise.all(reqs).then(([annual, secData, mgmtResearch]) => {
    if (closed) return;
    const latestAnnual = annual?.latest || {};
    const dpsTtm = extractTtmDps(annual);
    const enrichedCtx = {
      ...ctx,
      ...(Number.isFinite(latestAnnual.revenue) ? { revenue: latestAnnual.revenue } : {}),
      ...(Number.isFinite(latestAnnual.netIncome) ? { netIncome: latestAnnual.netIncome } : {}),
      ...(Number.isFinite(latestAnnual.fcf) ? { fcf: latestAnnual.fcf } : {}),
      ...(Number.isFinite(latestAnnual.netDebt) ? { netDebt: latestAnnual.netDebt } : {}),
      ...(Number.isFinite(dpsTtm) ? { dpsTtm } : {}),
    };

    const plan = proposeValuationCalibration({
      card,
      ctx: enrichedCtx,
      annualFinancials: annual?.financials || null,
      secData,
      dividends: annual?.dividends || null,
      financialsSource: annual?.financialsSource || "",
      lang: LANG,
    });
    const newsSignals = extractNewsSignals(mgmtResearch, { valuedAt: card.reviewedAt || card.updatedAt || "" });

    body.replaceChildren();

    // Render attributed news/official research block helper
    const renderNewsBlock = () => {
      if (!newsSignals.length) return null;
      const box = el("div", "cal-news");
      box.appendChild(el("div", "cal-sec-title", T("估值后的可溯源官方披露与新闻", "Source-grounded official filings & news since valuation")));
      const ul = el("ul", "cal-news-list");
      for (const n of newsSignals) {
        const li = el("li", "cal-news-item");
        const top = el("div", "cal-news-top");
        top.append(
          el("span", `cal-src-tag ${n.sourceType}`, n.sourceType === "official" ? T("官方原文", "Official") : T("可溯新闻", "News")),
          el("span", "cal-news-date", n.publishedAt || n.reportPeriod || ""),
          safeExtLink(n.url, n.title, "cal-news-link"),
        );
        li.append(top, el("p", "cal-news-excerpt", n.excerpt));
        ul.appendChild(li);
      }
      box.appendChild(ul);
      return box;
    };

    if (!plan.supported || !plan.proposals.length) {
      const empty = el("div", "cal-empty");
      empty.append(
        ri(plan.supported ? "checkbox-circle-line" : "information-line"),
        el("p", "", !plan.supported
          ? T("当前估值模型（如 SOTP / 资源 NAV）结构较复杂，暂不支持自动基期校准，请在估值工作台手动调整。", "This valuation model requires manual editing in the Valuation Workbench.")
          : T("当前估值卡的基期财务数据与最新已披露财报基本一致，暂无需要自动校准的参数。", "This valuation card's baseline figures already match the latest reported financials.")),
      );
      if (onOpenEditor) {
        const goEdit = el("button", "btn sm", T("打开估值工作台手动调整", "Open Valuation Workbench"));
        goEdit.type = "button";
        goEdit.addEventListener("click", () => { close(); onOpenEditor(card); });
        empty.appendChild(goEdit);
      }
      body.appendChild(empty);
      const nb = renderNewsBlock();
      if (nb) body.appendChild(nb);
      applyBtn.hidden = true;
      return;
    }

    // Live interactive state
    const selectedKeys = new Set(plan.proposals.filter((p) => p.checked).map((p) => p.k));
    const overrides = {};
    const singleMode = card.scenarioMode === "single";

    // Before -> After preview banner
    const compare = el("div", "cal-compare");
    const beforeBox = el("div", "cal-cbox");
    beforeBox.append(el("span", "cal-ck", T("原合理区间", "Previous range")));
    const beforeNum = el("div", "cal-cv");
    setNum(beforeNum, fmtRangeStr(card.low, card.high, singleMode));
    beforeBox.appendChild(beforeNum);

    const arrow = el("div", "cal-carrow");
    arrow.appendChild(ri("arrow-right-line"));

    const afterBox = el("div", "cal-cbox after");
    afterBox.append(el("span", "cal-ck", T("校准后区间（实时试算）", "Calibrated range (live)")));
    const afterRow = el("div", "cal-cv-row");
    const afterNum = el("div", "cal-cv");
    const deltaPill = el("span", "cal-delta-pill");
    afterRow.append(afterNum, deltaPill);
    const verdictLine = el("div", "cal-verdict");
    afterBox.append(afterRow, verdictLine);

    compare.append(beforeBox, arrow, afterBox);
    body.appendChild(compare);

    // Parameter diff list
    const listWrap = el("div", "cal-prop-list");
    listWrap.appendChild(el("div", "cal-sec-title", T("建议校准的参数（可勾选与微调）", "Proposed parameter updates (toggle or fine-tune)")));

    let latestSim = null;

    const refreshSim = () => {
      latestSim = simulateCalibration({
        card,
        ctx: enrichedCtx,
        proposals: plan.proposals,
        selectedKeys,
        overrides,
        lang: LANG,
      });
      if (!selectedKeys.size) {
        setNum(afterNum, fmtRangeStr(card.low, card.high, singleMode));
        deltaPill.textContent = T("未勾选变更", "No changes selected");
        deltaPill.className = "cal-delta-pill neutral";
        verdictLine.textContent = "";
        applyBtn.disabled = true;
        return;
      }
      if (!latestSim.valid) {
        afterNum.textContent = T("输入无法算出有效区间", "Invalid result");
        deltaPill.textContent = "";
        deltaPill.className = "cal-delta-pill down";
        verdictLine.textContent = "";
        applyBtn.disabled = true;
        return;
      }
      setNum(afterNum, fmtRangeStr(latestSim.after.low, latestSim.after.high, singleMode));
      const d = latestSim.deltaMidPct;
      deltaPill.textContent = fmtPctBadge(d);
      deltaPill.className = "cal-delta-pill " + (d > 0.05 ? "up" : d < -0.05 ? "down" : "neutral");
      if (verdictFn) {
        const v = verdictFn(latestSim.after.low, latestSim.after.high);
        verdictLine.textContent = v?.text || "";
        verdictLine.className = "cal-verdict " + (v?.cls || "");
      }
      applyBtn.disabled = false;
    };

    for (const p of plan.proposals) {
      const row = el("div", `cal-prop-row ${p.kind}`);
      const checkLabel = el("label", "cal-prop-check");
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = selectedKeys.has(p.k);
      cb.addEventListener("change", () => {
        if (cb.checked) selectedKeys.add(p.k);
        else selectedKeys.delete(p.k);
        row.classList.toggle("off", !cb.checked);
        refreshSim();
      });
      const kindTag = el("span", `cal-kind-tag ${p.kind}`, p.kind === "baseline" ? T("基期事实", "Baseline") : T("假设参考", "Assumption"));
      checkLabel.append(cb, el("strong", "", p.label), kindTag);

      const vals = el("div", "cal-prop-vals");
      const curStr = p.col === "dual"
        ? (singleMode ? fmtMoneyOrNum(p.current?.c, p) : `${fmtMoneyOrNum(p.current?.c, p)} / ${fmtMoneyOrNum(p.current?.o, p)}`)
        : fmtMoneyOrNum(p.current, p);
      vals.append(el("span", "cal-old-val", curStr), el("span", "cal-varr", "→"));

      if (p.col === "dual") {
        const cIn = el("input", "cal-num-in");
        cIn.type = "number"; cIn.step = "0.1"; cIn.value = String(p.proposed.c);
        cIn.setAttribute("aria-label", `${p.label} ${T("保守", "Conservative")}`);
        const syncDual = () => {
          const c = Number(cIn.value);
          const o = singleMode ? p.proposed.o : Number(oIn?.value);
          overrides[p.k] = { c, o };
          refreshSim();
        };
        cIn.addEventListener("input", syncDual);
        vals.appendChild(cIn);
        let oIn = null;
        if (!singleMode) {
          vals.appendChild(el("span", "cal-vsep", "/"));
          oIn = el("input", "cal-num-in");
          oIn.type = "number"; oIn.step = "0.1"; oIn.value = String(p.proposed.o);
          oIn.setAttribute("aria-label", `${p.label} ${T("乐观", "Optimistic")}`);
          oIn.addEventListener("input", syncDual);
          vals.appendChild(oIn);
        }
        if (p.unit) vals.appendChild(el("span", "cal-vunit", p.unit));
      } else {
        const sIn = el("input", "cal-num-in wide");
        sIn.type = "number"; sIn.step = "any"; sIn.value = String(p.proposed);
        sIn.setAttribute("aria-label", p.label);
        sIn.addEventListener("input", () => {
          overrides[p.k] = Number(sIn.value);
          refreshSim();
        });
        vals.appendChild(sIn);
        if (p.money) {
          const hint = el("span", "cal-vunit", fmtMoneyOrNum(p.proposed, p));
          sIn.addEventListener("input", () => { hint.textContent = fmtMoneyOrNum(Number(sIn.value), p); });
          vals.appendChild(hint);
        }
      }

      const meta = el("div", "cal-prop-meta");
      meta.appendChild(el("span", "", p.rationale));
      const srcLabel = [p.source, p.period].filter(Boolean).join(" · ");
      if (srcLabel) {
        meta.append(" · ", p.filingUrl ? safeExtLink(p.filingUrl, srcLabel, "cal-src-link") : el("span", "cal-src-txt", srcLabel));
      }

      row.classList.toggle("off", !cb.checked);
      row.append(checkLabel, vals, meta);
      listWrap.appendChild(row);
    }
    body.appendChild(listWrap);

    const nb = renderNewsBlock();
    if (nb) body.appendChild(nb);

    // Revision reason input
    const reasonWrap = el("label", "cal-reason-wrap");
    reasonWrap.appendChild(el("span", "cal-sec-title", T("修订说明（记入估值历史）", "Revision note (saved to history)")));
    const defaultSource = secData?.filings?.[0]
      ? `${secData.filings[0].form} ${secData.filings[0].filingDate}`
      : (plan.proposals[0]?.period || "");
    const reasonIn = el("input", "cal-reason-in");
    reasonIn.type = "text";
    reasonIn.maxLength = 180;
    reasonIn.value = defaultSource
      ? T(`${defaultSource} 动态基本面校准`, `Dynamic calibration from ${defaultSource}`)
      : T("动态基本面校准", "Dynamic fundamental calibration");
    reasonWrap.appendChild(reasonIn);
    body.appendChild(reasonWrap);

    refreshSim();

    applyBtn.addEventListener("click", async () => {
      if (!latestSim?.valid || !selectedKeys.size) return;
      applyBtn.disabled = true;
      cancelBtn.disabled = true;
      applyBtn.textContent = T("保存中…", "Saving…");
      try {
        const nextValue = {
          method: card.method,
          inputs: latestSim.nextInputs,
          low: latestSim.after.low,
          high: latestSim.after.high,
          note: card.note || "",
          thesis: card.thesis,
          derivations: card.derivations,
          segments: card.segments,
          ...(card.scenarioMode ? { scenarioMode: card.scenarioMode } : {}),
          ...(card.managementResearch ? { managementResearch: card.managementResearch } : {}),
          calibrationMeta: {
            source: "calibration",
            reason: reasonIn.value.trim(),
            changes: latestSim.changes,
          },
        };
        const result = await persistValuation(item, card.id, nextValue, fetch, LANG);
        if (item.id > 0) {
          fetch(`/api/my/fundamentals/tracking/${encodeURIComponent(item.id)}/ack`, {
            method: "POST",
            credentials: "same-origin",
            headers: { "content-type": "application/json" },
            body: "{}",
          }).catch(() => {});
        }
        showToast(t("cal_saved_toast"), "ok");
        close();
        if (onApplied) onApplied(result);
      } catch (err) {
        showToast((T("保存失败：", "Save failed: ")) + (err?.message || err), "err");
        applyBtn.disabled = false;
        cancelBtn.disabled = false;
        applyBtn.textContent = T("应用并保存新估值", "Apply & save valuation");
      }
    });
  });
}
