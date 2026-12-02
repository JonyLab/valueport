// Modular bilingual SEC EDGAR earnings delta radar & valuation assumption calibrator UI.
import { el, ri } from "../dom.js";
import { LANG, t } from "../i18n.js";
import { aiErrorText } from "../ai-common.js";
import {
  parseUsTicker,
  formatSecMoney,
  formatDeltaPct,
  formatPeriodLabel,
  metricLabel,
  formatAnomalyText,
  formatCalibrationReason,
} from "../sec-earnings.js";

const SEC_SAFE_LINK_RX = /^https:\/\/www\.sec\.gov\/(?:Archives\/edgar\/data\/\d{1,10}\/\d{18}\/[A-Za-z0-9._-]{1,180}|edgar\/browse\/\?CIK=CIK\d{10})$/;

function extLink(href, label, cls = "sec-link") {
  if (typeof href !== "string" || href.includes("..") || !SEC_SAFE_LINK_RX.test(href)) {
    return el("span", cls, label);
  }
  const a = el("a", cls);
  a.href = href;
  a.target = "_blank";
  a.rel = "noopener noreferrer";
  a.append(document.createTextNode(label), ri("external-link-line"));
  return a;
}

function skeletonHtml() {
  return `<div class="sk-card" style="margin-bottom:14px" aria-hidden="true">
    <div class="sk-row"><span class="sk sk-line" style="width:180px;height:16px"></span><span class="sk-grow"></span><span class="sk sk-line" style="width:96px;height:28px;border-radius:999px"></span></div>
    <span class="sk sk-line" style="width:72%;margin-top:10px"></span>
    <span class="sk sk-line" style="width:58%;margin-top:8px"></span>
  </div>
  <div class="sk-card" aria-hidden="true">
    <span class="sk sk-line" style="width:160px;height:15px"></span>
    <span class="sk" style="height:150px;border-radius:14px;margin-top:12px"></span>
  </div>`;
}

function renderEmptyCard(iconName, titleText, bodyText, { onRetry } = {}) {
  const box = el("div", "sec-empty");
  const head = el("div", "sec-empty-head");
  head.append(ri(iconName), el("span", "sec-empty-title", titleText));
  box.append(head, el("p", "sec-empty-body", bodyText));
  if (onRetry) {
    const btn = el("button", "btn sm");
    btn.type = "button";
    btn.append(ri("refresh-line"), document.createTextNode(t("sec_retry")));
    btn.addEventListener("click", onRetry);
    box.appendChild(btn);
  }
  return box;
}

function statusPillMeta(status) {
  if (status === "review_needed") return { cls: "sec-badge-review", icon: "alarm-warning-line", label: t("sec_cal_review_needed") };
  if (status === "watch") return { cls: "sec-badge-watch", icon: "eye-line", label: t("sec_cal_watch") };
  return { cls: "sec-badge-aligned", icon: "checkbox-circle-line", label: t("sec_cal_aligned") };
}

function deltaClass(key, pct) {
  if (typeof pct !== "number" || !Number.isFinite(pct) || pct === 0) return "";
  if (key === "capex" || key === "debt") return pct > 40 ? "sec-delta-warn" : "";
  return pct > 0 ? "sec-delta-pos" : "sec-delta-neg";
}

function renderCalibrationCard(data, item, onGoValuation, onCalibrate) {
  const cal = data.calibration;
  if (!cal) return null;
  const card = el("div", `sec-card sec-cal sec-cal-${cal.status}`);
  const head = el("div", "sec-cal-head");
  const left = el("div", "sec-cal-left");
  const pillMeta = statusPillMeta(cal.status);
  const pill = el("span", `sec-pill ${pillMeta.cls}`);
  pill.append(ri(pillMeta.icon), document.createTextNode(pillMeta.label));
  left.append(el("span", "sec-sec-title", t("sec_cal_heading")), pill);
  head.appendChild(left);

  if (onCalibrate || onGoValuation) {
    const actWrap = el("div", "sec-cal-acts");
    if (onCalibrate) {
      const calBtn = el("button", "btn sm primary");
      calBtn.type = "button";
      calBtn.append(ri("equalizer-line"), document.createTextNode(t("cal_open_btn")));
      calBtn.addEventListener("click", onCalibrate);
      actWrap.appendChild(calBtn);
    }
    if (onGoValuation) {
      const go = el("button", "btn sm");
      go.type = "button";
      go.append(ri("scales-3-line"), document.createTextNode(t("sec_open_valuation")));
      go.addEventListener("click", onGoValuation);
      actWrap.appendChild(go);
    }
    head.appendChild(actWrap);
  }
  card.appendChild(head);

  const cfg = item.cfg || {};
  const fairText = (cfg.fairLow > 0 && cfg.fairHigh >= cfg.fairLow)
    ? (cfg.fairLow === cfg.fairHigh ? String(cfg.fairLow) : `${cfg.fairLow} – ${cfg.fairHigh}`)
    : t("sec_cal_not_set");
  const zoneKey = cal.zone && cal.zone !== "unvalued" && cal.zone !== "unknown" ? t("zone_" + cal.zone) : "—";

  const metaGrid = el("div", "sec-cal-meta");
  const metaCell = (label, value, extraNode = null) => {
    const cell = el("div", "sec-cal-cell");
    cell.append(el("span", "sec-cal-k", label));
    const v = el("span", "sec-cal-v", value);
    if (extraNode) v.append(" ", extraNode);
    cell.appendChild(v);
    return cell;
  };
  metaGrid.append(
    metaCell(t("sec_cal_fair"), fairText),
    metaCell(t("d_verdict"), zoneKey),
    metaCell(t("sec_cal_valued_at"), cal.valuedAt || "—"),
    metaCell(
      t("sec_cal_latest_filing"),
      cal.latestFilingDate ? `${cal.latestFilingForm} · ${cal.latestFilingDate}` : "—",
      cal.latestFilingUrl ? extLink(cal.latestFilingUrl, t("sec_link_filing"), "sec-inline-link") : null,
    ),
  );
  card.appendChild(metaGrid);

  if (Array.isArray(cal.reasons) && cal.reasons.length) {
    const rList = el("ul", "sec-reason-list");
    for (const reason of cal.reasons) {
      const txt = formatCalibrationReason(reason, LANG);
      if (!txt) continue;
      const li = el("li");
      li.append(ri("information-line"), el("span", "", txt));
      rList.appendChild(li);
    }
    if (rList.childElementCount) card.appendChild(rList);
  }

  if (Array.isArray(cal.anomalies) && cal.anomalies.length) {
    const aList = el("ul", "sec-anomaly-list");
    for (const a of cal.anomalies) {
      const li = el("li", `sec-anom sec-anom-${a.severity}`);
      const icon = a.severity === "high" ? "error-warning-fill" : a.severity === "positive" ? "arrow-up-circle-fill" : "alert-line";
      const body = el("div", "sec-anom-body");
      body.appendChild(el("span", "sec-anom-txt", formatAnomalyText(a, LANG)));
      if (a.filingUrl && a.filingDate) {
        body.appendChild(extLink(a.filingUrl, `${a.form || "SEC"} · ${a.filingDate}`, "sec-cite-pill"));
      }
      li.append(ri(icon), body);
      aList.appendChild(li);
    }
    card.appendChild(aList);
  }
  return card;
}

function renderAiBriefCard(data, item) {
  const cfg = item.cfg || {};
  const sym = cfg.symbol || cfg.ticker || "";
  const latestAccn = data.filings?.[0]?.accessionNumber || "none";
  const cacheKey = `sec_ai_${sym}_${LANG}_${latestAccn}`;

  const box = el("div", "sec-card sec-ai");
  const head = el("div", "sec-ai-head");
  const titleWrap = el("div");
  const title = el("div", "sec-ai-title");
  title.append(ri("sparkling-2-fill"), document.createTextNode(t("sec_ai_title")));
  titleWrap.append(title, el("div", "sec-ai-sub", t("sec_ai_sub")));

  const btn = el("button", "vc-note-ai");
  btn.type = "button";
  const body = el("div", "sec-ai-body");
  const errBox = el("div", "vc-note-err");
  errBox.hidden = true;

  head.append(titleWrap, btn);
  box.append(head, body, errBox);

  const setBtn = (busy, hasResult) => {
    btn.disabled = busy;
    btn.replaceChildren(
      ri(busy ? "loader-4-line" : hasResult ? "refresh-line" : "sparkling-2-fill"),
      document.createTextNode(busy ? t("sec_ai_busy") : hasResult ? t("sec_ai_rerun") : t("sec_ai_run")),
    );
  };

  const renderSummary = (summary) => {
    body.replaceChildren();
    const top = el("div", "sec-ai-headline-row");
    const pm = statusPillMeta(summary.verdict);
    const badge = el("span", `sec-pill ${pm.cls}`);
    badge.append(ri(pm.icon), document.createTextNode(pm.label));
    top.append(badge, el("p", "sec-ai-headline", summary.headline || ""));
    body.appendChild(top);

    const renderGroup = (heading, list, cls, icon) => {
      if (!Array.isArray(list) || !list.length) return;
      const g = el("div", "sec-ai-group");
      g.appendChild(el("div", "sec-ai-glabel", heading));
      const ul = el("ul", "sec-ai-list");
      for (const row of list) {
        const li = el("li", cls);
        const content = el("div", "sec-ai-item");
        content.appendChild(el("span", "", row.text || ""));
        if (row.citation?.filingUrl) {
          content.appendChild(extLink(
            row.citation.filingUrl,
            `${row.citation.form || "SEC"} · ${row.citation.filingDate || row.citation.accn}`,
            "sec-cite-pill",
          ));
        }
        li.append(ri(icon), content);
        ul.appendChild(li);
      }
      g.appendChild(ul);
      body.appendChild(g);
    };

    renderGroup(t("sec_ai_highlights"), summary.highlights, "", "checkbox-blank-circle-fill");
    renderGroup(t("sec_ai_risks"), summary.risks, "risk", "error-warning-line");

    if (summary.valuationImpact) {
      const imp = el("div", "sec-ai-impact");
      imp.append(el("strong", "", t("sec_ai_impact") + ": "), el("span", "", summary.valuationImpact));
      body.appendChild(imp);
    }
    body.appendChild(el("div", "sec-ai-foot", t("sec_ai_disclaimer")));
  };

  let cached = null;
  try { cached = JSON.parse(sessionStorage.getItem(cacheKey) || "null"); } catch { cached = null; }
  if (cached && cached.headline) {
    renderSummary(cached);
    setBtn(false, true);
  } else {
    setBtn(false, false);
  }

  btn.addEventListener("click", async () => {
    setBtn(true, !!body.firstChild);
    errBox.hidden = true;
    try {
      const payload = {
        lang: LANG,
        stock: {
          name: cfg.name || item.statics?.name || cfg.ticker || "",
          ticker: cfg.ticker || data.ticker || "",
          symbol: cfg.symbol || "",
          price: cfg.price > 0 ? cfg.price : null,
          fairLow: cfg.fairLow || 0,
          fairHigh: cfg.fairHigh || 0,
          mos: cfg.mos || 0,
          ext: cfg.ext || 0,
          valuedAt: data.calibration?.valuedAt || "",
        },
        entity: data.entity,
        filings: (data.filings || []).slice(0, 12),
        metrics: data.metrics || [],
        calibration: data.calibration || null,
      };
      const res = await fetch("/api/my/ai/sec-earnings", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.summary) throw new Error(aiErrorText(res.status, json, LANG));
      try { sessionStorage.setItem(cacheKey, JSON.stringify(json.summary)); } catch { /* quota */ }
      renderSummary(json.summary);
      setBtn(false, true);
    } catch (err) {
      errBox.textContent = t("sec_ai_fail") + (err?.message || err);
      errBox.hidden = false;
      setBtn(false, !!body.firstChild);
    }
  });
  return box;
}

function renderMetricsSection(data) {
  const sec = el("div", "sec-section");
  const head = el("div", "sec-sec-head");
  head.appendChild(el("div", "sec-sec-title", t("sec_metrics_heading")));
  const legend = el("div", "sec-legend");
  const rawTag = el("span", "sec-kind-badge raw", t("sec_badge_raw"));
  const derTag = el("span", "sec-kind-badge derived", t("sec_badge_derived"));
  legend.append(rawTag, el("span", "sec-legend-txt", t("sec_metrics_legend_raw")), derTag, el("span", "sec-legend-txt", t("sec_metrics_legend_derived")));
  head.appendChild(legend);
  sec.appendChild(head);

  const metrics = Array.isArray(data.metrics) ? data.metrics : [];
  if (!metrics.length) {
    sec.appendChild(el("p", "sec-note", t("sec_metrics_empty")));
    return sec;
  }

  const wrap = el("div", "sec-table-wrap");
  const table = el("table", "sec-table");
  const thead = el("thead");
  const hr = el("tr");
  for (const col of [t("sec_col_metric"), t("sec_col_period"), t("sec_col_current"), t("sec_col_prior"), t("sec_col_yoy"), t("sec_col_qoq"), t("sec_col_source")]) {
    const th = el("th", "", col);
    th.scope = "col";
    hr.appendChild(th);
  }
  thead.appendChild(hr);
  table.appendChild(thead);

  const tbody = el("tbody");
  for (const m of metrics) {
    const tr = el("tr", m.isDerived ? "sec-row-derived" : "");
    const nameTd = el("th", "sec-metric-cell");
    nameTd.scope = "row";
    const nameLine = el("div", "sec-metric-name");
    nameLine.append(
      el("span", "", metricLabel(m.key, LANG)),
      el("span", `sec-kind-badge ${m.isDerived ? "derived" : "raw"}`, m.isDerived ? t("sec_badge_derived") : t("sec_badge_raw")),
    );
    const subTag = m.isDerived ? (m.formula || m.tag) : `${m.taxonomy}:${m.tag}`;
    nameTd.append(nameLine, el("div", "sec-xbrl-tag", subTag));
    tr.appendChild(nameTd);

    const periodTd = el("td", "sec-period-cell");
    periodTd.append(
      el("div", "", formatPeriodLabel(m.current, LANG)),
      el("div", "sec-submono", m.current.start ? `${m.current.start} ~ ${m.current.end}` : m.current.end),
    );
    tr.appendChild(periodTd);

    tr.appendChild(el("td", "sec-num", formatSecMoney(m.current.value, m.unit, LANG)));
    tr.appendChild(el("td", "sec-num muted", m.priorYoY ? formatSecMoney(m.priorYoY.value, m.unit, LANG) : "—"));

    const yoyTd = el("td", `sec-num ${deltaClass(m.key, m.derived?.yoyPct)}`, formatDeltaPct(m.derived?.yoyPct));
    const qoqTd = el("td", `sec-num ${deltaClass(m.key, m.derived?.qoqPct)}`, formatDeltaPct(m.derived?.qoqPct));
    tr.append(yoyTd, qoqTd);

    const srcTd = el("td", "sec-src-cell");
    if (m.current.filingUrl) {
      srcTd.appendChild(extLink(m.current.filingUrl, `${m.current.form} · ${m.current.filed}`, "sec-link"));
    } else {
      srcTd.appendChild(el("span", "", `${m.current.form} · ${m.current.filed}`));
    }
    srcTd.appendChild(el("div", "sec-submono", m.current.accn));
    tr.appendChild(srcTd);
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);
  wrap.appendChild(table);
  sec.appendChild(wrap);
  return sec;
}

function renderFilingsSection(data) {
  const sec = el("div", "sec-section");
  const head = el("div", "sec-sec-head");
  head.appendChild(el("div", "sec-sec-title", t("sec_filings_heading")));

  const filings = Array.isArray(data.filings) ? data.filings : [];
  const filters = el("div", "sec-filters");
  const listWrap = el("div", "sec-filings-list");
  let activeFilter = "ALL";

  const drawList = () => {
    listWrap.replaceChildren();
    const visible = activeFilter === "ALL"
      ? filings
      : filings.filter((f) => f.baseForm === activeFilter || (activeFilter === "10-K" && f.baseForm === "20-F") || (activeFilter === "8-K" && f.baseForm === "6-K"));
    if (!visible.length) {
      listWrap.appendChild(el("p", "sec-note", t("sec_filings_empty")));
      return;
    }
    for (const f of visible) {
      const row = el("div", "sec-filing-row");
      const badgeCls = f.baseForm === "10-K" || f.baseForm === "20-F"
        ? "sec-form-k"
        : f.baseForm === "10-Q"
          ? "sec-form-q"
          : f.isEarningsRelease ? "sec-form-8k-er" : "sec-form-8k";
      const formWrap = el("div", "sec-filing-form");
      formWrap.appendChild(el("span", `sec-form-badge ${badgeCls}`, f.form));
      if (f.isEarningsRelease) formWrap.appendChild(el("span", "sec-er-tag", t("sec_earnings_8k")));

      const meta = el("div", "sec-filing-meta");
      const dates = el("div", "sec-filing-dates");
      dates.append(
        el("strong", "", f.filingDate),
        ...(f.reportDate ? [el("span", "sec-filing-rep", ` · ${LANG === "zh" ? "报告期" : "Period"} ${f.reportDate}`)] : []),
        ...(f.items?.length ? [el("span", "sec-filing-items", ` · Item ${f.items.join(", ")}`)] : []),
      );
      const desc = el("div", "sec-submono", f.accessionNumber + (f.primaryDocDescription ? ` · ${f.primaryDocDescription}` : ""));
      meta.append(dates, desc);

      const links = el("div", "sec-filing-links");
      links.append(
        extLink(f.filingUrl, t("sec_link_filing"), "sec-btn-link"),
        extLink(f.indexUrl, t("sec_link_index"), "sec-btn-link ghost"),
      );
      row.append(formWrap, meta, links);
      listWrap.appendChild(row);
    }
  };

  for (const [key, label] of [["ALL", t("sec_filter_all")], ["10-K", "10-K"], ["10-Q", "10-Q"], ["8-K", "8-K"]]) {
    const b = el("button", "sec-filter" + (key === activeFilter ? " on" : ""), label);
    b.type = "button";
    b.addEventListener("click", () => {
      activeFilter = key;
      filters.querySelectorAll(".sec-filter").forEach((x) => x.classList.toggle("on", x === b));
      drawList();
    });
    filters.appendChild(b);
  }
  head.appendChild(filters);
  sec.append(head, listWrap);
  drawList();
  return sec;
}

export function renderSecEarningsPanel(item, panel, { onGoValuation, onCalibrate } = {}) {
  const cfg = item.cfg || {};
  const symbol = cfg.symbol || cfg.ticker || "";
  const parsed = parseUsTicker(symbol);

  if (!parsed.isUs) {
    panel.replaceChildren(renderEmptyCard("global-line", t("sec_non_us_title"), t("sec_non_us_body")));
    return;
  }

  let reqSeq = 0;
  const load = async (refresh = false) => {
    const seq = ++reqSeq;
    panel.innerHTML = skeletonHtml();
    try {
      const qs = new URLSearchParams();
      if (cfg.price > 0) qs.set("price", String(cfg.price));
      if (refresh) qs.set("refresh", "1");
      let url;
      if (item.id > 0) {
        url = `/api/my/items/${encodeURIComponent(item.id)}/sec-earnings` + (qs.toString() ? "?" + qs : "");
      } else {
        if (cfg.fairLow > 0) qs.set("fairLow", String(cfg.fairLow));
        if (cfg.fairHigh > 0) qs.set("fairHigh", String(cfg.fairHigh));
        if (cfg.mos > 0) qs.set("mos", String(cfg.mos));
        if (cfg.ext > 0) qs.set("ext", String(cfg.ext));
        url = `/api/my/sec-earnings/${encodeURIComponent(symbol)}` + (qs.toString() ? "?" + qs : "");
      }
      const res = await fetch(url, { credentials: "same-origin" });
      const data = await res.json().catch(() => ({}));
      if (seq !== reqSeq) return;
      if (res.status === 429 || data.status === "rate_limited") {
        panel.replaceChildren(renderEmptyCard("time-line", t("sec_rate_limited"), "", { onRetry: () => load(true) }));
        return;
      }
      if (!res.ok) {
        panel.replaceChildren(renderEmptyCard("wifi-off-line", t("sec_load_failed"), "", { onRetry: () => load(true) }));
        return;
      }
      if (data.status === "unsupported_market") {
        panel.replaceChildren(renderEmptyCard("global-line", t("sec_non_us_title"), t("sec_non_us_body")));
        return;
      }
      if (data.status === "not_found") {
        panel.replaceChildren(renderEmptyCard("search-line", t("sec_not_found_title"), t("sec_not_found_body"), { onRetry: () => load(true) }));
        return;
      }

      const root = el("div", "sec-root");
      const topBar = el("div", "sec-topbar");
      const entityInfo = el("div", "sec-entity");
      const titleRow = el("div", "sec-entity-title");
      titleRow.appendChild(el("span", "", data.entity?.title || cfg.name || parsed.ticker));
      if (data.entity?.cik10) {
        titleRow.appendChild(extLink(data.entity.companyUrl, `CIK ${data.entity.cik10}`, "sec-cik-pill"));
      }
      const subParts = [
        data.entity?.sicDescription,
        t("sec_subtitle"),
      ].filter(Boolean);
      entityInfo.append(titleRow, el("div", "sec-entity-sub", subParts.join(" · ")));

      const refreshBtn = el("button", "btn sm ghost");
      refreshBtn.type = "button";
      refreshBtn.append(ri("refresh-line"), document.createTextNode(t("sec_refresh")));
      refreshBtn.addEventListener("click", () => load(true));
      topBar.append(entityInfo, refreshBtn);
      root.appendChild(topBar);

      const calCard = renderCalibrationCard(data, item, onGoValuation, onCalibrate);
      if (calCard) root.appendChild(calCard);

      if (data.filings?.length) {
        root.appendChild(renderAiBriefCard(data, item));
      }

      root.appendChild(renderMetricsSection(data));
      root.appendChild(renderFilingsSection(data));
      panel.replaceChildren(root);
    } catch {
      if (seq !== reqSeq) return;
      panel.replaceChildren(renderEmptyCard("wifi-off-line", t("sec_load_failed"), "", { onRetry: () => load(true) }));
    }
  };

  load(false);
}
