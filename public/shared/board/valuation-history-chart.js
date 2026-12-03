// Interactive Valuation-vs-Price history chart component for the stock detail view.
// Supports both present-value models (100% historical width + optional strike line)
// and N-year forward target-price models (80% historical + 20% future target horizon + CAGR).
import { el, ri } from "../dom.js";
import { LANG, t } from "../i18n.js";
import { MODELS } from "../valuation/index.js";
import {
  buildValuationTimeline,
  computeChartBounds,
  findSnapEvent,
} from "../valuation/history-chart.js";
import { fmtPx } from "./charts.js";

const SVG_NS = "http://www.w3.org/2000/svg";
const VIEW_W = 1000;
const VIEW_H = 224;
const PAD_T = 14;
const PAD_B = 10;

function svgEl(tag, attrs = {}) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  return node;
}

function fmtRange(lo, hi, single) {
  const a = fmtPx(Math.min(lo, hi));
  const b = fmtPx(Math.max(lo, hi));
  return single ? a : `${a} – ${b}`;
}

function fmtCagr(cagr, single, zh) {
  if (!cagr) return "";
  const f = (v) => `${v > 0 ? "+" : ""}${v.toFixed(1)}%`;
  const body = single || Math.abs(cagr.lowPct - cagr.highPct) < 0.05
    ? f(cagr.lowPct)
    : `${f(cagr.lowPct)} ~ ${f(cagr.highPct)}`;
  return zh ? `${body}/年` : `${body}/yr`;
}

function sourceMeta(source, zh) {
  switch (source) {
    case "auto_calibration": return { cls: "auto", label: zh ? "自动校准" : "Auto-calibrated" };
    case "calibration": return { cls: "cal", label: zh ? "动态校准" : "Calibrated" };
    case "revert": return { cls: "rev", label: zh ? "回滚恢复" : "Reverted" };
    case "initial": return { cls: "init", label: zh ? "当前估值" : "Baseline" };
    default: return { cls: "man", label: zh ? "手动编辑" : "Edited" };
  }
}

function buildStepCoords(rows, xFn, yFn, getter) {
  const pts = [];
  for (let i = 0; i < rows.length; i++) {
    const val = getter(rows[i]);
    if (!(val > 0)) continue;
    const x = xFn(i);
    const y = yFn(val);
    if (pts.length) pts.push([x, pts[pts.length - 1][1]]);
    pts.push([x, y]);
  }
  return pts;
}

function toPathD(pts) {
  if (!pts.length) return "";
  return pts.map(([x, y], i) => `${i ? "L" : "M"}${x.toFixed(1)},${y.toFixed(1)}`).join("");
}

/**
 * Mount the interactive Valuation vs. Stock Price chart section inside the detail Valuation tab.
 */
export function mountValuationHistoryChart({
  item,
  cards = [],
  selectedCardId = null,
  loadPriceHistory,
  verdictFn,
  lang = LANG,
} = {}) {
  const zh = lang !== "en";
  const wrap = el("section", "vh-card");
  if (!cards.length) return wrap;

  let activeCardId = (selectedCardId && cards.some((c) => c.id === selectedCardId))
    ? selectedCardId
    : cards[0].id;
  let activeRange = "1y";
  let showStrike = Boolean(Number(item?.cfg?.mos) > 0);
  let priceState = { status: "loading", points: [] }; // loading | ok | error
  let pinnedEvent = null; // { index } | { future: true } | null
  let docClickCleanup = null;

  const currentCard = () => cards.find((c) => c.id === activeCardId) || cards[0];

  function cleanupDocListener() {
    if (docClickCleanup) {
      docClickCleanup();
      docClickCleanup = null;
    }
  }

  function render() {
    cleanupDocListener();
    wrap.replaceChildren();
    const card = currentCard();
    if (!card) return;

    const timeline = buildValuationTimeline({
      card,
      pricePoints: priceState.points,
      livePrice: Number(item?.cfg?.price) || 0,
      mos: Number(item?.cfg?.mos) || 0,
      range: activeRange,
    });
    if (timeline.empty) return;

    const isForward = timeline.horizon.kind === "forward_target";
    const canStrike = !isForward && Number(item?.cfg?.mos) > 0 && Number(item?.cfg?.mos) < 100;
    const useStrike = canStrike && showStrike;

    // ── Header ──
    const head = el("div", "vh-head");
    const headL = el("div", "vh-head-l");
    const titleRow = el("div", "vh-title-row");
    titleRow.appendChild(el("span", "vsec-title", t("vh_title")));
    if (isForward && timeline.futureProjection) {
      const hPill = el(
        "span",
        "vh-horizon-pill forward",
        t("vh_horizon_forward", timeline.horizon.years, timeline.futureProjection.targetYm),
      );
      titleRow.appendChild(hPill);
    } else {
      titleRow.appendChild(el("span", "vh-horizon-pill present", t("vh_horizon_present")));
    }
    headL.appendChild(titleRow);
    headL.appendChild(el("div", "vh-sub", isForward ? t("vh_sub_forward") : t("vh_sub_present")));

    const ctl = el("div", "vh-ctl");
    // Multi-card selector
    if (cards.length > 1) {
      const cardSeg = el("div", "vh-seg");
      for (const c of cards) {
        const model = MODELS.find((m) => m.key === c.method);
        const label = model ? (model.label[lang] || model.key) : c.method;
        const btn = el("button", c.id === card.id ? "on" : "", label);
        btn.type = "button";
        btn.addEventListener("click", () => {
          activeCardId = c.id;
          pinnedEvent = null;
          render();
        });
        cardSeg.appendChild(btn);
      }
      ctl.appendChild(cardSeg);
    }
    // Optional strike-line toggle (present-value models only)
    if (canStrike) {
      const sBtn = el("button", "vh-toggle" + (useStrike ? " on" : ""));
      sBtn.type = "button";
      sBtn.setAttribute("aria-pressed", String(useStrike));
      sBtn.append(el("i", "vh-toggle-dot"), document.createTextNode(t("vh_strike_toggle")));
      sBtn.addEventListener("click", () => {
        showStrike = !showStrike;
        render();
      });
      ctl.appendChild(sBtn);
    }
    // Range selector
    const rangeSeg = el("div", "vh-seg");
    const rangeOpts = [
      ["6m", t("vh_r_6m")],
      ["1y", t("vh_r_1y")],
      ["3y", t("vh_r_3y")],
      ["all", t("vh_r_all")],
    ];
    for (const [key, lab] of rangeOpts) {
      const btn = el("button", key === activeRange ? "on" : "", lab);
      btn.type = "button";
      btn.addEventListener("click", () => {
        activeRange = key;
        pinnedEvent = null;
        render();
      });
      rangeSeg.appendChild(btn);
    }
    ctl.appendChild(rangeSeg);
    head.append(headL, ctl);
    wrap.appendChild(head);

    // Loading placeholder on first fetch when pricePoints not yet loaded
    if (priceState.status === "loading" && !priceState.points.length) {
      const loading = el("div", "vh-loading");
      loading.append(ri("loader-4-line"), document.createTextNode(t("vh_loading")));
      wrap.appendChild(loading);
      return;
    }

    // ── Chart Geometry ──
    const rows = timeline.rows;
    const nPts = rows.length;
    const fp = timeline.futureProjection;
    const histW = isForward ? 800 : VIEW_W;
    const targetAnchorX = 960;
    const bounds = computeChartBounds(rows, { showStrike: useStrike, futureProjection: fp });
    const xAt = (i) => (nPts <= 1 ? histW : (i / (nPts - 1)) * histW);
    const yAt = (v) => PAD_T + ((bounds.hi - v) / (bounds.hi - bounds.lo)) * (VIEW_H - PAD_T - PAD_B);

    const stage = el("div", "vh-stage" + (isForward ? " is-forward" : ""));

    // HTML Y-axis gridlines & tick labels (share exact top/bottom box with plotBox)
    const gridLayer = el("div", "vh-grid");
    for (const tick of bounds.ticks) {
      const yPct = (yAt(tick) / VIEW_H) * 100;
      const gl = el("div", "vh-grid-line");
      gl.style.top = `${yPct.toFixed(2)}%`;
      gl.appendChild(el("span", "vh-grid-lab", fmtPx(tick)));
      gridLayer.appendChild(gl);
    }
    stage.appendChild(gridLayer);

    // SVG plot layer
    const plotBox = el("div", "vh-plot-box");
    const svg = svgEl("svg", {
      class: "vh-svg",
      viewBox: `0 0 ${VIEW_W} ${VIEW_H}`,
      preserveAspectRatio: "none",
    });

    // Future zone backdrop & "Today" vertical divider
    if (isForward && fp) {
      svg.appendChild(svgEl("rect", {
        class: "vh-future-bg",
        x: histW,
        y: 0,
        width: VIEW_W - histW,
        height: VIEW_H,
      }));
      svg.appendChild(svgEl("line", {
        class: "vh-today-line",
        x1: histW,
        x2: histW,
        y1: 0,
        y2: VIEW_H,
        "vector-effect": "non-scaling-stroke",
      }));
    }

    // Stepped valuation band (or single fair-value step line)
    const upperPts = buildStepCoords(rows, xAt, yAt, (r) => r.high);
    const lowerPts = buildStepCoords(rows, xAt, yAt, (r) => r.low);
    const hasBand = rows.some((r) => r.scenarioMode !== "single" && r.high > r.low);
    if (hasBand && upperPts.length >= 2 && lowerPts.length >= 2) {
      const polyD = `${toPathD(upperPts)} ${lowerPts.slice().reverse().map(([x, y]) => `L${x.toFixed(1)},${y.toFixed(1)}`).join("")} Z`;
      svg.appendChild(svgEl("path", { class: "vh-band-fill", d: polyD }));
      svg.appendChild(svgEl("path", { class: "vh-band-edge", d: toPathD(upperPts), "vector-effect": "non-scaling-stroke" }));
      svg.appendChild(svgEl("path", { class: "vh-band-edge", d: toPathD(lowerPts), "vector-effect": "non-scaling-stroke" }));
    } else if (upperPts.length >= 2) {
      svg.appendChild(svgEl("path", { class: "vh-band-single", d: toPathD(upperPts), "vector-effect": "non-scaling-stroke" }));
    }

    // Optional strike line (present-value models)
    if (useStrike) {
      const strikePts = buildStepCoords(rows, xAt, yAt, (r) => r.strikePrice);
      if (strikePts.length >= 2) {
        svg.appendChild(svgEl("path", { class: "vh-strike-line", d: toPathD(strikePts), "vector-effect": "non-scaling-stroke" }));
      }
    }

    // Future target projection cone & anchor bar (forward-target models)
    if (isForward && fp) {
      const yHi = yAt(fp.high);
      const yLo = yAt(fp.low);
      const yStart = fp.startPrice > 0 ? yAt(fp.startPrice) : yAt(fp.mid);
      if (fp.scenarioMode !== "single" && fp.high > fp.low) {
        svg.appendChild(svgEl("polygon", {
          class: "vh-future-cone",
          points: `${histW},${yStart.toFixed(1)} ${targetAnchorX},${yHi.toFixed(1)} ${targetAnchorX},${yLo.toFixed(1)}`,
        }));
        svg.appendChild(svgEl("line", {
          class: "vh-future-ray",
          x1: histW,
          y1: yStart.toFixed(1),
          x2: targetAnchorX,
          y2: yHi.toFixed(1),
          "vector-effect": "non-scaling-stroke",
        }));
        svg.appendChild(svgEl("line", {
          class: "vh-future-ray",
          x1: histW,
          y1: yStart.toFixed(1),
          x2: targetAnchorX,
          y2: yLo.toFixed(1),
          "vector-effect": "non-scaling-stroke",
        }));
        svg.appendChild(svgEl("line", {
          class: "vh-future-bar",
          x1: targetAnchorX,
          y1: yHi.toFixed(1),
          x2: targetAnchorX,
          y2: yLo.toFixed(1),
          "vector-effect": "non-scaling-stroke",
        }));
      } else {
        svg.appendChild(svgEl("line", {
          class: "vh-future-ray",
          x1: histW,
          y1: yStart.toFixed(1),
          x2: targetAnchorX,
          y2: yHi.toFixed(1),
          "vector-effect": "non-scaling-stroke",
        }));
      }
    }

    // Vertical dashed guide lines for each valuation revision marker
    for (const ev of timeline.events) {
      const gx = xAt(ev.index);
      svg.appendChild(svgEl("line", {
        class: `vh-ev-guide ${sourceMeta(ev.primarySource, zh).cls}`,
        x1: gx.toFixed(1),
        x2: gx.toFixed(1),
        y1: 0,
        y2: VIEW_H,
        "vector-effect": "non-scaling-stroke",
      }));
    }

    // Daily stock price curve
    const priceCoords = [];
    for (let i = 0; i < rows.length; i++) {
      if (rows[i].price > 0) priceCoords.push([xAt(i), yAt(rows[i].price)]);
    }
    if (priceCoords.length >= 2) {
      svg.appendChild(svgEl("path", {
        class: "vh-price-line",
        d: toPathD(priceCoords),
        "vector-effect": "non-scaling-stroke",
      }));
    }

    plotBox.appendChild(svg);

    // Future target compact callout pill inside future zone
    if (isForward && fp) {
      const pill = el("button", "vh-future-pill");
      pill.type = "button";
      const yMidPct = Math.max(10, Math.min(82, (yAt(fp.mid) / VIEW_H) * 100));
      pill.style.top = `${yMidPct.toFixed(1)}%`;
      const rangeStr = fmtRange(fp.low, fp.high, fp.scenarioMode === "single");
      const cagrStr = fmtCagr(fp.cagr, fp.scenarioMode === "single", zh);
      pill.append(
        el("strong", "", rangeStr),
        ...(cagrStr ? [el("span", "vh-future-cagr", cagrStr)] : []),
      );
      pill.addEventListener("click", (e) => {
        e.stopPropagation();
        pinnedEvent = pinnedEvent?.future ? null : { future: true };
        if (pinnedEvent) showFutureTooltip(true);
        else hideTooltip();
      });
      plotBox.appendChild(pill);
    }

    // HTML crosshair, price dot, and crisp circular event markers
    const hline = el("div", "vh-hline");
    hline.hidden = true;
    const priceDot = el("div", "vh-px-dot");
    priceDot.hidden = true;
    const tip = el("div", "vh-tip");
    tip.hidden = true;
    plotBox.append(hline, priceDot);

    const markerEls = new Map();
    for (const ev of timeline.events) {
      const meta = sourceMeta(ev.primarySource, zh);
      const btn = el("button", `vh-marker ${meta.cls}`);
      btn.type = "button";
      btn.style.left = `${(xAt(ev.index) / VIEW_W) * 100}%`;
      btn.style.top = `${(yAt(ev.mid) / VIEW_H) * 100}%`;
      btn.setAttribute("aria-label", `${ev.date} ${meta.label}`);
      if (ev.count > 1) btn.appendChild(el("span", "vh-marker-cnt", String(ev.count)));
      btn.addEventListener("mouseenter", () => {
        if (!pinnedEvent) showRowTooltip(ev.index, false);
      });
      btn.addEventListener("focus", () => {
        if (!pinnedEvent) showRowTooltip(ev.index, false);
      });
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        if (pinnedEvent && pinnedEvent.index === ev.index) {
          pinnedEvent = null;
          hideTooltip();
        } else {
          pinnedEvent = { index: ev.index };
          showRowTooltip(ev.index, true);
        }
      });
      markerEls.set(ev.index, btn);
      plotBox.appendChild(btn);
    }

    plotBox.appendChild(tip);
    stage.appendChild(plotBox);

    // X-axis date labels
    const axis = el("div", "vh-axis");
    const tickCount = Math.min(isForward ? 4 : 5, nPts);
    const usedLabels = new Set();
    for (let k = 0; k < tickCount; k++) {
      const idx = tickCount === 1 ? 0 : Math.round((k / (tickCount - 1)) * (nPts - 1));
      if (isForward && k === tickCount - 1) continue; // reserve 80% for "Today"
      const lbl = rows[idx].date.slice(0, 7);
      if (usedLabels.has(lbl)) continue;
      usedLabels.add(lbl);
      const sp = el("span", "", lbl);
      sp.style.left = `${(xAt(idx) / VIEW_W) * 100}%`;
      axis.appendChild(sp);
    }
    if (isForward && fp) {
      const td = el("span", "vh-axis-today", t("vh_today"));
      td.style.left = `${(histW / VIEW_W) * 100}%`;
      const tg = el("span", "vh-axis-target", fp.targetYm);
      tg.style.left = `${(targetAnchorX / VIEW_W) * 100}%`;
      axis.append(td, tg);
    }
    stage.appendChild(axis);
    wrap.appendChild(stage);

    // ── Tooltip positioning & content builders ──
    function positionTip(xRatio) {
      tip.hidden = false;
      const boxW = plotBox.clientWidth || 600;
      const xPx = xRatio * boxW;
      const tw = tip.offsetWidth || 240;
      const preferRight = xPx + 16 + tw <= boxW;
      const left = preferRight ? xPx + 14 : Math.max(4, xPx - tw - 14);
      tip.style.left = `${left}px`;
    }

    function clearActiveMarkers() {
      for (const m of markerEls.values()) m.classList.remove("active");
    }

    function hideTooltip() {
      hline.hidden = true;
      priceDot.hidden = true;
      tip.hidden = true;
      clearActiveMarkers();
    }

    function showFutureTooltip(pinned) {
      if (!fp) return;
      clearActiveMarkers();
      const xRatio = targetAnchorX / VIEW_W;
      hline.style.left = `${xRatio * 100}%`;
      hline.hidden = false;
      priceDot.hidden = true;

      tip.replaceChildren();
      const top = el("div", "vh-tip-d");
      top.append(document.createTextNode(t("vh_tip_future_head", fp.years, fp.targetYm)));
      if (pinned) top.appendChild(el("span", "vh-tip-pin", t("vh_pinned")));
      tip.appendChild(top);

      if (fp.startPrice > 0) {
        const pr = el("div", "vh-tip-r");
        pr.append(el("i", "vh-dot-ink"), document.createTextNode(t("vh_tip_now_price")), el("b", "", fmtPx(fp.startPrice)));
        tip.appendChild(pr);
      }
      const vr = el("div", "vh-tip-r");
      vr.append(
        el("i", "vh-dot-val"),
        document.createTextNode(t("vh_tip_target_range", fp.years)),
        el("b", "", fmtRange(fp.low, fp.high, fp.scenarioMode === "single")),
      );
      tip.appendChild(vr);
      if (fp.cagr) {
        const cr = el("div", "vh-tip-r vh-tip-cagr");
        cr.append(document.createTextNode(t("vh_tip_cagr")), el("b", "", fmtCagr(fp.cagr, fp.scenarioMode === "single", zh)));
        tip.appendChild(cr);
      }
      positionTip(xRatio);
    }

    function showRowTooltip(idx, pinned) {
      const row = rows[idx];
      if (!row) return;
      clearActiveMarkers();
      if (markerEls.has(idx)) markerEls.get(idx).classList.add("active");

      const xRatio = xAt(idx) / VIEW_W;
      hline.style.left = `${xRatio * 100}%`;
      hline.hidden = false;
      if (row.price > 0) {
        priceDot.style.left = `${xRatio * 100}%`;
        priceDot.style.top = `${(yAt(row.price) / VIEW_H) * 100}%`;
        priceDot.hidden = false;
      } else {
        priceDot.hidden = true;
      }

      tip.replaceChildren();
      const top = el("div", "vh-tip-d");
      top.appendChild(document.createTextNode(row.date));
      if (pinned) top.appendChild(el("span", "vh-tip-pin", t("vh_pinned")));
      tip.appendChild(top);

      // Price row
      if (row.price > 0) {
        const pr = el("div", "vh-tip-r");
        pr.append(el("i", "vh-dot-ink"), document.createTextNode(t("vh_tip_price")), el("b", "", fmtPx(row.price)));
        tip.appendChild(pr);
      }

      // Valuation row (horizon-aware label)
      const valLabel = row.horizonYears > 0
        ? t("vh_tip_target_at", row.horizonYears, row.targetYm)
        : (row.scenarioMode === "single" ? t("vh_tip_fair_single") : t("vh_tip_fair_range"));
      const vr = el("div", "vh-tip-r");
      vr.append(
        el("i", "vh-dot-val"),
        document.createTextNode(valLabel),
        el("b", "", fmtRange(row.low, row.high, row.scenarioMode === "single")),
      );
      tip.appendChild(vr);

      // Model-aware comparative metric: CAGR for forward-target, Margin-of-Safety verdict for present-value
      if (row.horizonYears > 0 && row.cagr) {
        const cr = el("div", "vh-tip-r vh-tip-cagr");
        cr.append(document.createTextNode(t("vh_tip_cagr")), el("b", "", fmtCagr(row.cagr, row.scenarioMode === "single", zh)));
        tip.appendChild(cr);
      } else if (!row.horizonYears && row.price > 0 && typeof verdictFn === "function") {
        const vv = verdictFn(row.price, row.low, row.high, row.scenarioMode);
        if (vv && vv.text) {
          const mr = el("div", "vh-tip-r vh-tip-verdict");
          mr.append(document.createTextNode(t("vh_tip_status")), el("b", "", vv.text));
          tip.appendChild(mr);
        }
      }

      // Valuation change events on this date (with reason & parameter diffs!)
      if (row.events && row.events.length) {
        const evWrap = el("div", "vh-tip-events");
        for (const ev of row.events) {
          const meta = sourceMeta(ev.source, zh);
          const itemBox = el("div", "vh-tip-ev");
          const evTop = el("div", "vh-tip-ev-top");
          evTop.appendChild(el("span", `vh-tip-tag ${meta.cls}`, meta.label));
          if (ev.at && ev.at.length >= 16) {
            evTop.appendChild(el("span", "vh-tip-ev-time", ev.at.slice(0, 16).replace("T", " ")));
          }
          if (ev.revertedAt) {
            evTop.appendChild(el("span", "vh-tip-ev-rev", zh ? "已回滚" : "Reverted"));
          }
          itemBox.appendChild(evTop);

          if (ev.source !== "initial") {
            const single = ev.scenarioMode === "single";
            const jmp = el("div", "vh-tip-ev-jump");
            jmp.append(
              el("span", "old", fmtRange(ev.low, ev.high, single)),
              el("span", "arr", " → "),
              el("span", "new", fmtRange(ev.nextLow, ev.nextHigh, single)),
            );
            if (typeof ev.deltaMidPct === "number" && Number.isFinite(ev.deltaMidPct) && Math.abs(ev.deltaMidPct) >= 0.1) {
              jmp.appendChild(el("span", `vh-tip-delta ${ev.deltaMidPct > 0 ? "up" : "down"}`, `${ev.deltaMidPct > 0 ? "+" : ""}${ev.deltaMidPct.toFixed(1)}%`));
            }
            itemBox.appendChild(jmp);
          }

          const reasonText = ev.reason
            || (ev.source === "initial"
              ? t("vh_initial_reason")
              : ev.changes?.length
                ? t("vh_manual_fallback_reason")
                : t("vh_no_reason"));
          itemBox.appendChild(el("div", "vh-tip-ev-reason", reasonText));

          if (ev.changes?.length) {
            const chips = el("div", "vh-tip-chips");
            for (const ch of ev.changes.slice(0, 4)) {
              chips.appendChild(el("span", "vh-tip-chip", `${ch.label}: ${ch.before} → ${ch.after}`));
            }
            itemBox.appendChild(chips);
          }
          evWrap.appendChild(itemBox);
        }
        tip.appendChild(evWrap);
      }

      positionTip(xRatio);
    }

    // Pointer interaction across plotBox
    plotBox.addEventListener("mousemove", (e) => {
      if (pinnedEvent) return;
      const rect = plotBox.getBoundingClientRect();
      if (!rect.width) return;
      const mouseX = e.clientX - rect.left;
      const histPx = (histW / VIEW_W) * rect.width;
      if (isForward && fp && mouseX > histPx + 6) {
        showFutureTooltip(false);
        return;
      }
      const clampedX = Math.max(0, Math.min(histPx, mouseX));
      const snapped = findSnapEvent(timeline.events, nPts, clampedX, histPx, 14);
      if (snapped) {
        showRowTooltip(snapped.index, false);
        return;
      }
      const idx = nPts <= 1 ? 0 : Math.max(0, Math.min(nPts - 1, Math.round((clampedX / Math.max(1, histPx)) * (nPts - 1))));
      showRowTooltip(idx, false);
    });

    plotBox.addEventListener("mouseleave", () => {
      if (!pinnedEvent) hideTooltip();
    });

    plotBox.addEventListener("click", (e) => {
      if (e.target.closest(".vh-marker, .vh-future-pill")) return;
      if (pinnedEvent) {
        pinnedEvent = null;
        hideTooltip();
      }
    });

    const onDocClick = (e) => {
      if (pinnedEvent && !wrap.contains(e.target)) {
        pinnedEvent = null;
        hideTooltip();
      }
    };
    const onKeyDown = (e) => {
      if (e.key === "Escape" && pinnedEvent) {
        pinnedEvent = null;
        hideTooltip();
      }
    };
    document.addEventListener("click", onDocClick);
    document.addEventListener("keydown", onKeyDown);
    docClickCleanup = () => {
      document.removeEventListener("click", onDocClick);
      document.removeEventListener("keydown", onKeyDown);
    };

    // ── Legend & Status Footer ──
    const foot = el("div", "vh-foot");
    const legend = el("div", "vh-legend");
    const addLeg = (cls, text) => {
      const s = el("span", "vh-leg-item");
      s.append(el("i", cls), document.createTextNode(text));
      legend.appendChild(s);
    };
    if (timeline.hasPrices) addLeg("vh-leg-line ink", t("vh_leg_price"));
    addLeg("vh-leg-band", isForward ? t("vh_leg_target", timeline.horizon.years) : t("vh_leg_fair"));
    if (useStrike) addLeg("vh-leg-line strike", t("vh_leg_strike"));
    if (timeline.hasRevisions) {
      addLeg("vh-leg-dot auto", zh ? "自动校准" : "Auto");
      addLeg("vh-leg-dot cal", zh ? "动态校准" : "Calibrated");
      addLeg("vh-leg-dot man", zh ? "手动编辑" : "Edited");
      if (timeline.events.some((e) => e.events.some((x) => x.source === "revert"))) {
        addLeg("vh-leg-dot rev", zh ? "回滚" : "Reverted");
      }
    }
    foot.appendChild(legend);

    if (priceState.status === "error") {
      const errRow = el("div", "vh-note err");
      errRow.append(document.createTextNode(t("vh_price_err") + " "));
      const retry = el("button", "vh-retry", t("vh_retry"));
      retry.type = "button";
      retry.addEventListener("click", () => fetchHistory(true));
      errRow.appendChild(retry);
      foot.appendChild(errRow);
    } else if (!timeline.hasRevisions) {
      foot.appendChild(el("div", "vh-note", t("vh_no_rev_hint")));
    }
    wrap.appendChild(foot);
  }

  async function fetchHistory(force = false) {
    if (typeof loadPriceHistory !== "function") {
      priceState = { status: "ok", points: [] };
      render();
      return;
    }
    priceState = { status: "loading", points: priceState.points };
    render();
    try {
      const res = await loadPriceHistory(item, force);
      if (res && Array.isArray(res.points) && res.points.length) {
        priceState = { status: "ok", points: res.points };
      } else {
        priceState = { status: "error", points: [] };
      }
    } catch {
      priceState = { status: "error", points: [] };
    }
    if (wrap.isConnected) render();
  }

  // Kick off async history load (instant if already cached on item._priceHistory)
  if (item?._priceHistory?.points?.length) {
    priceState = { status: "ok", points: item._priceHistory.points };
    render();
  } else {
    render();
    fetchHistory(false);
  }

  return wrap;
}
