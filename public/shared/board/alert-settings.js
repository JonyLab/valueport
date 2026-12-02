// Active valuation-zone alerts settings panel inside board Settings.
import { LANG, t } from "../i18n.js";
import { el, ri } from "../dom.js";
import { ZONES } from "../core.js";
import { armSafeClick } from "../ui-toast.js";
import {
  ALERT_ZONE_KEYS,
  DEFAULT_ALERT_ZONES,
  DEFAULT_COOLDOWN_HOURS,
  MIN_COOLDOWN_HOURS,
  MAX_COOLDOWN_HOURS,
  ZONE_META,
  validateWebhookUrl,
} from "../valuation-alerts.js";

const COOLDOWN_PRESETS = [
  { h: 6, zh: "6 小时", en: "6h" },
  { h: 24, zh: "24 小时", en: "24h" },
  { h: 72, zh: "3 天", en: "3d" },
  { h: 168, zh: "7 天", en: "7d" },
];

function fmtTime(iso) {
  if (!iso) return t("al_never");
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(LANG === "zh" ? "zh-CN" : "en-US", {
    month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
  });
}

function mapApiError(code) {
  switch (code) {
    case "invalid_webhook_url": return t("al_err_url");
    case "webhook_required": return t("al_err_hook_req");
    case "zones_required":
    case "invalid_zones": return t("al_err_zones");
    case "invalid_cooldown": return t("al_err_cooldown");
    case "alert_storage_unavailable":
    case "webhook_unreadable": return t("al_err_storage");
    case "rate_limit": return t("al_err_rate_limit");
    case "webhook_provider_rejected": return t("al_err_provider");
    case "quotes_unavailable": return t("al_err_quotes");
    case "webhook_redirect_blocked": return t("al_err_redirect");
    case "webhook_network_error": return t("al_err_net");
    default: return code || t("st_failed");
  }
}

export async function mountAlertSettings() {
  const host = document.getElementById("alertCfgBody");
  const saveEl = document.getElementById("alertSave");
  if (!host) return;

  const setSaveState = (cls, text) => {
    if (!saveEl) return;
    saveEl.className = "save-state" + (cls ? " " + cls : "");
    saveEl.textContent = text || "";
  };

  let config = {
    enabled: false,
    fundamentalAlerts: true,
    autoCalibrate: true,
    zones: [...DEFAULT_ALERT_ZONES],
    cooldownHours: DEFAULT_COOLDOWN_HOURS,
    lang: LANG === "en" ? "en" : "zh",
    webhookConfigured: false,
    webhookHint: "",
    lastCheckAt: null,
    lastSentAt: null,
    lastError: null,
  };
  let states = [];
  let busy = false;

  host.textContent = t("al_loading");

  async function refresh() {
    try {
      const r = await fetch("/api/my/alerts", { cache: "no-store" });
      if (!r.ok) throw new Error(String(r.status));
      const j = await r.json();
      if (j.config) config = j.config;
      states = Array.isArray(j.states) ? j.states : [];
      draw();
    } catch {
      host.textContent = t("al_load_fail");
    }
  }

  function draw() {
    host.replaceChildren();
    const zh = LANG === "zh";
    const zoneSet = new Set(config.zones && config.zones.length ? config.zones : DEFAULT_ALERT_ZONES);
    const zoneHex = Object.fromEntries(ZONES.map((z) => [z.key, z.hex]));

    host.appendChild(el("p", "quote-note ai-intro", t("al_intro")));

    const form = el("div", "ai-form al-form");

    // 1. Enable switch row
    const topRow = el("div", "al-toggle-row");
    const toggleLabel = el("label", "al-switch");
    const enableIn = document.createElement("input");
    enableIn.type = "checkbox";
    enableIn.checked = Boolean(config.enabled);
    const slider = el("span", "al-switch-track");
    const switchText = el("span", "al-switch-label", t("al_enable"));
    toggleLabel.append(enableIn, slider, switchText);
    const badge = el("span", "al-badge" + (config.enabled ? " on" : ""), config.enabled ? t("al_status_on") : t("al_status_off"));
    enableIn.addEventListener("change", () => {
      badge.className = "al-badge" + (enableIn.checked ? " on" : "");
      badge.textContent = enableIn.checked ? t("al_status_on") : t("al_status_off");
    });
    topRow.append(toggleLabel, badge);
    form.appendChild(topRow);

    // 1b. Fundamental & filings alert toggle
    const fundRow = el("div", "al-toggle-row al-sub-toggle");
    const fundLabel = el("label", "al-switch");
    const fundIn = document.createElement("input");
    fundIn.type = "checkbox";
    fundIn.checked = config.fundamentalAlerts !== false;
    fundLabel.append(fundIn, el("span", "al-switch-track"), el("span", "al-switch-label", t("al_fund_enable")));
    fundRow.append(fundLabel);
    form.appendChild(fundRow);

    // 1c. Auto-calibrate valuation toggle (default ON; writes revision log & supports 1-click rollback)
    const autoCalRow = el("div", "al-toggle-row al-sub-toggle");
    const autoCalLabel = el("label", "al-switch");
    const autoCalIn = document.createElement("input");
    autoCalIn.type = "checkbox";
    autoCalIn.checked = config.autoCalibrate !== false;
    autoCalLabel.append(autoCalIn, el("span", "al-switch-track"), el("span", "al-switch-label", t("al_auto_cal_enable")));
    autoCalRow.append(autoCalLabel);
    form.appendChild(autoCalRow);

    // 2. Target zones selector
    const zoneField = el("div", "field al-field");
    zoneField.appendChild(el("span", "f-lab", t("al_zones")));
    const zoneRow = el("div", "al-zones");
    for (const key of ALERT_ZONE_KEYS) {
      const btn = el("button", "al-zchip" + (zoneSet.has(key) ? " on" : ""));
      btn.type = "button";
      btn.dataset.zone = key;
      btn.setAttribute("aria-pressed", String(zoneSet.has(key)));
      const dot = el("i", "al-zdot");
      dot.style.background = zoneHex[key] || "var(--ink-mute)";
      btn.append(dot, document.createTextNode(zh ? ZONE_META[key].zh : ZONE_META[key].en));
      btn.addEventListener("click", () => {
        if (zoneSet.has(key)) zoneSet.delete(key);
        else zoneSet.add(key);
        const on = zoneSet.has(key);
        btn.classList.toggle("on", on);
        btn.setAttribute("aria-pressed", String(on));
      });
      zoneRow.appendChild(btn);
    }
    zoneField.append(zoneRow, el("span", "ai-default-hint", t("al_zones_hint")));
    form.appendChild(zoneField);

    // 3. Cooldown window + presets
    const coolField = el("div", "field al-field");
    coolField.appendChild(el("span", "f-lab", t("al_cooldown")));
    const coolRow = el("div", "al-cool-row");
    const coolIn = el("input", "plain al-cool-in");
    coolIn.type = "number";
    coolIn.min = String(MIN_COOLDOWN_HOURS);
    coolIn.max = String(MAX_COOLDOWN_HOURS);
    coolIn.step = "1";
    coolIn.inputMode = "numeric";
    coolIn.value = String(config.cooldownHours || DEFAULT_COOLDOWN_HOURS);
    const presetRow = el("div", "al-presets");
    const syncPresets = () => {
      const cur = Number(coolIn.value);
      presetRow.querySelectorAll("button").forEach((b) => b.classList.toggle("on", Number(b.dataset.h) === cur));
    };
    for (const p of COOLDOWN_PRESETS) {
      const b = el("button", "al-preset", zh ? p.zh : p.en);
      b.type = "button";
      b.dataset.h = String(p.h);
      b.addEventListener("click", () => { coolIn.value = String(p.h); syncPresets(); });
      presetRow.appendChild(b);
    }
    coolIn.addEventListener("input", syncPresets);
    syncPresets();
    coolRow.append(coolIn, presetRow);
    coolField.append(coolRow, el("span", "ai-default-hint", t("al_cooldown_hint")));
    form.appendChild(coolField);

    // 4. Webhook URL input
    const hookField = el("label", "field al-field");
    hookField.appendChild(el("span", "f-lab", t("al_webhook")));
    const hookIn = el("input", "plain");
    hookIn.type = "password";
    hookIn.autocomplete = "off";
    hookIn.spellcheck = false;
    hookIn.maxLength = 1000;
    hookIn.placeholder = config.webhookConfigured
      ? t("al_webhook_saved_ph", config.webhookHint || "https://…")
      : t("al_webhook_ph");
    hookField.append(hookIn, el("span", "ai-default-hint", t("al_webhook_note")));
    form.appendChild(hookField);

    // 5. Action buttons & live result
    const acts = el("div", "ai-acts");
    const saveBtn = el("button", "btn primary", t("al_save")); saveBtn.type = "button";
    const testBtn = el("button", "btn", t("al_test")); testBtn.type = "button";
    const checkBtn = el("button", "btn", t("al_check")); checkBtn.type = "button";
    const fundCheckBtn = el("button", "btn", t("al_fund_check")); fundCheckBtn.type = "button";
    const clearBtn = el("button", "btn ghost", t("al_clear")); clearBtn.type = "button";
    clearBtn.hidden = !config.webhookConfigured;
    const result = el("span", "ai-result");
    result.setAttribute("role", "status");
    result.setAttribute("aria-live", "polite");

    const setBusy = (v) => {
      busy = v;
      saveBtn.disabled = testBtn.disabled = checkBtn.disabled = fundCheckBtn.disabled = clearBtn.disabled = enableIn.disabled = fundIn.disabled = autoCalIn.disabled = v;
    };
    const showResult = (cls, text) => {
      result.className = "ai-result" + (cls ? " " + cls : "");
      result.textContent = text || "";
    };

    saveBtn.addEventListener("click", async () => {
      if (busy) return;
      const zones = ALERT_ZONE_KEYS.filter((k) => zoneSet.has(k));
      if (!zones.length) { showResult("bad", t("al_err_zones")); return; }
      const cooldownHours = Number(coolIn.value);
      if (!Number.isInteger(cooldownHours) || cooldownHours < MIN_COOLDOWN_HOURS || cooldownHours > MAX_COOLDOWN_HOURS) {
        showResult("bad", t("al_err_cooldown"));
        coolIn.focus();
        return;
      }
      const rawUrl = hookIn.value.trim();
      if (rawUrl && !validateWebhookUrl(rawUrl)) {
        showResult("bad", t("al_err_url"));
        hookIn.focus();
        return;
      }
      if (enableIn.checked && !rawUrl && !config.webhookConfigured) {
        showResult("bad", t("al_err_hook_req"));
        hookIn.focus();
        return;
      }
      setBusy(true);
      setSaveState("", t("st_saving"));
      showResult("", "");
      try {
        const payload = {
          enabled: enableIn.checked,
          fundamentalAlerts: fundIn.checked,
          autoCalibrate: autoCalIn.checked,
          zones,
          cooldownHours,
          lang: LANG === "en" ? "en" : "zh",
          ...(rawUrl ? { webhookUrl: rawUrl } : {}),
        };
        const r = await fetch("/api/my/alerts", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
        });
        const j = await r.json().catch(() => ({}));
        if (!r.ok) {
          const msg = mapApiError(j.error);
          setSaveState("err", t("st_failed"));
          showResult("bad", msg);
          return;
        }
        config = j.config;
        setSaveState("ok", t("st_saved"));
        draw();
      } catch {
        setSaveState("err", t("st_failed"));
        showResult("bad", t("al_err_net"));
      } finally {
        setBusy(false);
      }
    });

    testBtn.addEventListener("click", async () => {
      if (busy) return;
      const rawUrl = hookIn.value.trim();
      if (rawUrl && !validateWebhookUrl(rawUrl)) {
        showResult("bad", t("al_err_url"));
        hookIn.focus();
        return;
      }
      if (!rawUrl && !config.webhookConfigured) {
        showResult("bad", t("al_err_hook_req"));
        hookIn.focus();
        return;
      }
      setBusy(true);
      showResult("", t("al_testing"));
      try {
        const r = await fetch("/api/my/alerts/test", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            ...(rawUrl ? { webhookUrl: rawUrl } : {}),
            lang: LANG === "en" ? "en" : "zh",
          }),
        });
        const j = await r.json().catch(() => ({}));
        if (r.ok && j.ok) showResult("ok", t("al_test_ok", j.ms ?? 0));
        else showResult("bad", t("al_test_fail", mapApiError(j.error || String(r.status))));
      } catch {
        showResult("bad", t("al_err_net"));
      } finally {
        setBusy(false);
      }
    });

    checkBtn.addEventListener("click", async () => {
      if (busy) return;
      setBusy(true);
      showResult("", t("al_checking"));
      try {
        const r = await fetch("/api/my/alerts/check", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({}),
        });
        const j = await r.json().catch(() => ({}));
        if (!r.ok) {
          showResult("bad", t("al_check_fail", mapApiError(j.error || String(r.status))));
          return;
        }
        const n = j.evaluated || 0;
        let msg;
        if (j.delivered && j.triggered?.length) {
          const names = j.triggered.map((it) => it.ticker || it.symbol).slice(0, 4).join(zh ? "、" : ", ");
          msg = t("al_check_sent", n, j.triggered.length, names);
        } else if (j.reason === "alerts_disabled" && j.triggered?.length) {
          msg = t("al_check_disabled", n, j.triggered.length);
        } else if (j.reason === "webhook_not_configured" && j.triggered?.length) {
          msg = t("al_check_no_hook", n, j.triggered.length);
        } else if (j.suppressed?.length) {
          msg = t("al_check_cooldown", n, j.suppressed.length);
        } else {
          msg = t("al_check_none", n);
        }
        await refresh();
        const resEl = host.querySelector(".al-form .ai-result");
        if (resEl) { resEl.className = "ai-result ok"; resEl.textContent = msg; }
      } catch {
        showResult("bad", t("al_err_net"));
      } finally {
        setBusy(false);
      }
    });

    if (config.webhookConfigured) {
      armSafeClick(clearBtn, async () => {
        if (busy) return;
        setBusy(true);
        try {
          const r = await fetch("/api/my/alerts", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ clearWebhook: true, enabled: false }),
          });
          const j = await r.json().catch(() => ({}));
          if (r.ok && j.config) {
            config = j.config;
            setSaveState("ok", t("st_saved"));
            draw();
            const resEl = host.querySelector(".al-form .ai-result");
            if (resEl) { resEl.className = "ai-result ok"; resEl.textContent = t("al_cleared"); }
          } else {
            setSaveState("err", t("st_failed"));
            showResult("bad", mapApiError(j.error || String(r.status)));
          }
        } catch {
          showResult("bad", t("al_err_net"));
        } finally {
          setBusy(false);
        }
      }, LANG);
    }

    fundCheckBtn.addEventListener("click", async () => {
      if (busy) return;
      setBusy(true);
      showResult("", t("al_fund_checking"));
      try {
        const r = await fetch("/api/my/fundamentals/tracking/check", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ notify: Boolean(config.enabled && config.webhookConfigured && config.fundamentalAlerts !== false) }),
        });
        const j = await r.json().catch(() => ({}));
        if (!r.ok) {
          showResult("bad", t("al_check_fail", mapApiError(j.error || String(r.status))));
          return;
        }
        const pending = (j.states || []).filter((s) => s.pendingReview).length;
        const autoCount = Array.isArray(j.autoUpdated) ? j.autoUpdated.length : 0;
        const msg = j.delivered
          ? t("al_fund_check_sent", j.checked || 0, j.triggered?.length || 0)
          : autoCount > 0
            ? t("al_fund_check_auto", j.checked || 0, autoCount, pending)
            : t("al_fund_check_done", j.checked || 0, pending);
        showResult("ok", msg);
        window.dispatchEvent(new CustomEvent("vp:fundamentals-updated", { detail: { states: j.states || [], autoUpdated: j.autoUpdated || [] } }));
      } catch {
        showResult("bad", t("al_err_net"));
      } finally {
        setBusy(false);
      }
    });

    acts.append(saveBtn, testBtn, checkBtn, fundCheckBtn, clearBtn, result);
    form.appendChild(acts);

    // 6. Status metadata strip
    if (config.lastCheckAt || config.lastSentAt || config.lastError) {
      const meta = el("div", "al-meta");
      if (config.lastCheckAt) meta.appendChild(el("span", "", `${t("al_last_check")}: ${fmtTime(config.lastCheckAt)}`));
      if (config.lastSentAt) meta.appendChild(el("span", "", `${t("al_last_sent")}: ${fmtTime(config.lastSentAt)}`));
      if (config.lastError) {
        const errSpan = el("span", "al-meta-err");
        errSpan.append(ri("error-warning-line"), document.createTextNode(` ${t("al_last_err")}: ${mapApiError(config.lastError)}`));
        meta.appendChild(errSpan);
      }
      form.appendChild(meta);
    }

    // 7. Recent triggered alert history (dedup state visibility)
    const alerted = states.filter((s) => s.lastAlertAt && s.lastAlertZone).slice(0, 6);
    if (alerted.length) {
      const hist = el("div", "al-hist");
      hist.appendChild(el("div", "f-lab", t("al_recent_title")));
      const list = el("div", "al-hist-list");
      for (const s of alerted) {
        const row = el("div", "al-hist-row");
        const dot = el("i", "al-zdot");
        dot.style.background = zoneHex[s.lastAlertZone] || "var(--ink-mute)";
        const zName = ZONE_META[s.lastAlertZone] ? (zh ? ZONE_META[s.lastAlertZone].zh : ZONE_META[s.lastAlertZone].en) : s.lastAlertZone;
        const label = s.name && s.ticker ? `${s.name} (${s.ticker})` : (s.ticker || s.symbol);
        row.append(
          dot,
          el("span", "al-hist-sym", label),
          el("span", "al-hist-zone", zName),
          el("span", "al-hist-time", fmtTime(s.lastAlertAt)),
        );
        list.appendChild(row);
      }
      hist.appendChild(list);
      form.appendChild(hist);
    }

    host.appendChild(form);
  }

  refresh();
}
