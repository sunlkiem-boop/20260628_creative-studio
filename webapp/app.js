/* Uplane Creative Studio — Tab 1 front-end (vanilla JS, no build step). */
"use strict";

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));

const state = {
  clients: [],
  client: "",
  adType: "image",
  uploadId: null,
  inspect: null,        // /inspect response
  session: null,        // previous-session thresholds for current client
  ageSegments: [],      // present segments from inspect
  ageAvailable: false,
  ageSelection: ["all"],
  mode: "live",         // "live" (has uploadId) | "loaded" (from a saved view)
  mediaFilter: "all",   // all | image | video
  lastResult: null,
  lastSettings: null,
  currentViewId: null,
  uploadingEl: null,
  prevLive: null,       // snapshot of the live analysis, so a loaded view can return to it
};

const CATEGORY_DOTS = {
  winners: "dot-winners", heavyweight: "dot-heavyweight", lightweight: "dot-lightweight",
  strong_potential: "dot-strong_potential", medium_potential: "dot-medium_potential",
  weak_potential: "dot-weak_potential", losers: "dot-losers",
};

/* ----------------------------- formatting ----------------------------- */
const na = `<span class="na">—</span>`;
const fmtInt = (n) => (n == null ? na : Number(n).toLocaleString("en-US"));
const fmtPct = (n) => (n == null ? na : Number(n).toFixed(2) + "%");
const fmtUsd = (n) => (n == null ? na : "$" + Number(n).toFixed(2));
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

/* ----------------------------- API ----------------------------- */
async function api(path, opts) {
  const r = await fetch(path, opts);
  if (!r.ok) {
    let detail = r.statusText;
    try { detail = (await r.json()).detail || detail; } catch (e) {}
    throw new Error(detail);
  }
  return r.json();
}

/* ----------------------------- init ----------------------------- */
async function init() {
  wireTabs();
  wireDropzone();
  $("#client-select").addEventListener("change", onClientChange);
  $("#analyze-btn").addEventListener("click", runAnalyze);
  $("#build-creative-btn").addEventListener("click", buildCreativeFromResults);
  $("#new-analysis-btn").addEventListener("click", resetToUpload);
  $("#back-to-analysis-btn").addEventListener("click", backToAnalysis);
  $("#pull-creatives-btn").addEventListener("click", pullCreatives);
  $("#refresh-views").addEventListener("click", loadSidebar);

  $("#open-library").addEventListener("click", openLibrary);
  $("#lib-close").addEventListener("click", () => $("#creative-library").classList.add("hidden"));
  $("#lib-client").addEventListener("change", () => renderLibrary($("#lib-client").value));

  $("#prev-close").addEventListener("click", closePreview);
  $("#creative-preview").addEventListener("click", (e) => { if (e.target.id === "creative-preview") closePreview(); });
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    if (!$("#creative-preview").classList.contains("hidden")) closePreview();
    else if (!$("#creative-library").classList.contains("hidden")) $("#creative-library").classList.add("hidden");
  });

  // per-ad creative upload (delegated on document — covers setup list, results cards, library)
  const up = document;
  up.addEventListener("click", (e) => {
    const pb = e.target.closest(".ad-preview-btn");
    if (pb) {   // play / view in the lightbox instead of replacing
      e.preventDefault();
      const cc = pb.closest(".ad-creative");
      if (cc) openPreview(cc.dataset.ad, cc.dataset.type, cc.dataset.url, cc.dataset.poster);
      return;
    }
    const c = e.target.closest(".ad-creative");
    if (c && c.dataset.ad) { state.uploadingEl = c; $("#creative-file").click(); }
  });
  up.addEventListener("dragover", (e) => { const c = e.target.closest(".ad-creative"); if (c) { e.preventDefault(); c.classList.add("drag"); } });
  up.addEventListener("dragleave", (e) => { const c = e.target.closest(".ad-creative"); if (c) c.classList.remove("drag"); });
  up.addEventListener("drop", (e) => {
    const c = e.target.closest(".ad-creative");
    if (!c) return; e.preventDefault(); c.classList.remove("drag");
    const f = e.dataTransfer.files[0]; if (f) uploadCreative(c.dataset.ad, f, c);
  });
  $("#creative-file").addEventListener("change", (e) => {
    const f = e.target.files[0];
    if (f && state.uploadingEl) uploadCreative(state.uploadingEl.dataset.ad, f, state.uploadingEl);
    e.target.value = "";
  });

  // helper status
  try {
    await api("/health");
    setStatus(true);
  } catch (e) { setStatus(false); }

  try {
    const { clients } = await api("/clients");
    state.clients = clients;
    const sel = $("#client-select");
    sel.innerHTML = `<option value="">Select a client…</option>` +
      clients.map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join("");
    // default to vocara if present (the sample data)
    if (clients.includes("vocara")) { sel.value = "vocara"; onClientChange(); }
  } catch (e) {
    $("#client-select").innerHTML = `<option value="">(helper offline)</option>`;
  }

  loadSidebar();
}

function setStatus(ok) {
  const el = $("#helper-status");
  el.textContent = ok ? "helper connected" : "helper offline";
  el.className = "helper-status " + (ok ? "ok" : "bad");
}

/* ----------------------------- tabs / toggles ----------------------------- */
function wireTabs() {
  $$(".tab").forEach((t) =>
    t.addEventListener("click", () => {
      $$(".tab").forEach((x) => x.classList.remove("active"));
      t.classList.add("active");
      const name = t.dataset.tab;
      $$(".tab-panel").forEach((p) => p.classList.toggle("active", p.id === "tab-" + name));
      if (name === "creative" && !cs.studio) csRenderSource();
    })
  );
}

function wireAdType() {
  $$("#adtype-toggle .toggle-opt").forEach((b) =>
    b.addEventListener("click", () => {
      $$("#adtype-toggle .toggle-opt").forEach((x) => x.classList.remove("active"));
      b.classList.add("active");
      state.adType = b.dataset.adtype;
    })
  );
}

async function onClientChange() {
  state.client = $("#client-select").value;
  state.session = null;
  if (state.client) {
    try {
      const { session } = await api("/session/" + encodeURIComponent(state.client));
      state.session = session;
    } catch (e) {}
  }
  // if filter panel is open, refresh the "previous session" radios
  if (state.inspect) renderFilterPanel();
}

/* ----------------------------- dropzone / inspect ----------------------------- */
function wireDropzone() {
  const dz = $("#dropzone");
  const input = $("#csv-input");
  dz.addEventListener("click", () => input.click());
  input.addEventListener("change", () => input.files[0] && handleFile(input.files[0]));
  ["dragenter", "dragover"].forEach((ev) =>
    dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add("drag"); })
  );
  ["dragleave", "drop"].forEach((ev) =>
    dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.remove("drag"); })
  );
  dz.addEventListener("drop", (e) => {
    const f = e.dataTransfer.files[0];
    if (f) handleFile(f);
  });
}

async function handleFile(file) {
  $("#dz-filename").textContent = file.name;
  $("#inspect-error").classList.add("hidden");
  $("#filter-panel").classList.add("hidden");
  const fd = new FormData();
  fd.append("file", file);
  let info;
  try {
    info = await api("/inspect", { method: "POST", body: fd });
  } catch (e) {
    return showInspectError("Could not read that file: " + e.message);
  }
  if (!info.ok) return showInspectError(info.error);

  state.uploadId = info.upload_id;
  state.inspect = info;
  state.ageSegments = info.age_segments || [];
  state.ageAvailable = !!info.age_available;
  renderFilterPanel();
}

function showInspectError(msg) {
  const el = $("#inspect-error");
  el.textContent = msg;
  el.classList.remove("hidden");
}

/* ----------------------------- filter panel ----------------------------- */
function renderFilterPanel() {
  const info = state.inspect;
  if (!info) return;

  // summary
  const p = info.periods.map((x) => `<span><b>${x.which === "period1" ? "Period 1" : "Period 2"}:</b> ${esc(x.label)}</span>`).join("");
  $("#inspect-summary").innerHTML =
    `<span><b>${info.n_ads}</b> ads</span>${p}` +
    `<span><b>${info.age_segments.length}</b> age segments</span>` +
    (info.warnings && info.warnings.length ? `<span class="muted">⚠ ${esc(info.warnings.join("; "))}</span>` : "");

  // delivery checkboxes (default: active checked if present)
  const present = info.delivery_statuses.length ? info.delivery_statuses : ["active", "inactive", "not_delivering"];
  $("#delivery-options").innerHTML = present.map((d) =>
    `<label><input type="checkbox" name="delivery" value="${esc(d)}" ${d === "active" ? "checked" : ""}/> ${esc(d)}</label>`
  ).join("");

  // metric radios
  renderMetric("impressions", info.prefills.impressions, state.session && state.session.impressions_min, fmtInt);
  renderMetric("ctr", info.prefills.ctr, state.session && state.session.ctr_min, fmtPct);
  renderMetric("cpa", info.prefills.cpa, state.session && state.session.cpa_max, fmtUsd);

  renderSetupCreatives(info.ad_names || []);
  $("#filter-panel").classList.remove("hidden");
}

function anaTag(analyzed) {
  // whether this creative has Creative-Studio metadata yet (read by the schema engine)
  return analyzed
    ? `<span class="ana-tag yes" title="Creative Studio has read this creative's metadata">✓ analyzed</span>`
    : `<span class="ana-tag no" title="Not yet read by Creative Studio — run /label-creatives or add a key">not analyzed</span>`;
}

function setupTags(type, source, analyzed) {
  const media = type === "video"
    ? `<span class="media-tag video">video</span>`
    : `<span class="media-tag image">image</span>`;
  const src = source === "added"
    ? `<span class="src-tag added">added now</span>`
    : `<span class="src-tag library">from library</span>`;
  return media + src + anaTag(analyzed);
}

async function renderSetupCreatives(adNames) {
  const box = $("#setup-creatives");
  box.innerHTML = adNames.map((name) =>
    `<div class="scb-item" title="${esc(name)}">
       <div class="ad-creative compact empty" data-ad="${esc(name)}"><span>＋</span></div>
       <div class="scb-info">
         <span class="scb-name">${esc(name)}</span>
         <span class="scb-tags"></span>
       </div>
     </div>`).join("") || `<span class="muted small">No ads found.</span>`;
  // pre-fill ads that already have a creative (from a prior upload or pull)
  try {
    const s = await api("/creatives-status?client=" + encodeURIComponent(state.client));
    const byName = {};
    (s.items || []).forEach((it) => (byName[it.name] = it));
    box.querySelectorAll(".ad-creative").forEach((el) => {
      const it = byName[el.dataset.ad];
      if (!it) return;
      const url = `/creative?client=${encodeURIComponent(state.client)}&name=${encodeURIComponent(el.dataset.ad)}`;
      el.classList.remove("empty");
      const media = it.type === "video"
        ? (it.poster_url ? `<img src="${esc(it.poster_url)}" alt="" />` : `<video src="${url}#t=0.5" muted playsinline preload="metadata"></video>`)
        : `<img src="${url}" alt="" />`;
      el.innerHTML = media + `<span class="cr-overlay">replace</span>`;
      const item = el.closest(".scb-item");
      if (item) { const tg = item.querySelector(".scb-tags"); if (tg) tg.innerHTML = setupTags(it.type, "library", it.analyzed); }
    });
  } catch (e) {}
}

function renderMetric(metric, avgVal, prevVal, fmt) {
  const box = $(`.metric-radios[data-metric="${metric}"]`);
  const hasPrev = prevVal != null && prevVal !== undefined;
  box.innerHTML = `
    <label class="radio-line"><input type="radio" name="m-${metric}" value="zero" checked/> Off / no minimum <span class="muted small">(0)</span></label>
    <label class="radio-line"><input type="radio" name="m-${metric}" value="average"/> Average <span class="radio-val">${fmt(avgVal)}</span></label>
    <label class="radio-line"><input type="radio" name="m-${metric}" value="custom"/> Custom <input type="number" step="any" min="0" data-custom="${metric}" placeholder="value"/></label>
    <label class="radio-line ${hasPrev ? "" : "disabled"}"><input type="radio" name="m-${metric}" value="previous" ${hasPrev ? "" : "disabled"}/> Previous session ${hasPrev ? `<span class="radio-val">${fmt(prevVal)}</span>` : `<span class="muted small">(none yet)</span>`}</label>`;
}

function resolveMetric(metric, avgVal, prevVal) {
  const sel = $(`input[name="m-${metric}"]:checked`);
  const mode = sel ? sel.value : "zero";
  if (mode === "zero") return 0;
  if (mode === "average") return Number(avgVal) || 0;
  if (mode === "previous") return Number(prevVal) || 0;
  if (mode === "custom") return Number($(`input[data-custom="${metric}"]`).value) || 0;
  return 0;
}

function gatherSettings() {
  const info = state.inspect;
  const delivery = $$('input[name="delivery"]:checked').map((c) => c.value);
  const filters = {
    delivery,
    impressions_min: resolveMetric("impressions", info.prefills.impressions, state.session && state.session.impressions_min),
    ctr_min: resolveMetric("ctr", info.prefills.ctr, state.session && state.session.ctr_min),
    cpa_max: resolveMetric("cpa", info.prefills.cpa, state.session && state.session.cpa_max),
  };
  const display = {
    per_category: Number($("#per-category").value) || 10,
    percentile: Number($("#percentile").value) || 50,
  };
  return { filters, display };
}

/* ----------------------------- analyze ----------------------------- */
async function runAnalyze() {
  if (!state.client) return alert("Pick a client first.");
  if (!state.uploadId) return alert("Upload a CSV first.");
  const { filters, display } = gatherSettings();
  state.ageSelection = ["all"];
  state.mediaFilter = "all";
  state.lastSettings = { filters, display };
  await doAnalyze(filters, display, state.ageSelection);
}

async function doAnalyze(filters, display, ageSelection) {
  let result;
  try {
    result = await api("/analyze", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ upload_id: state.uploadId, client: state.client, filters, display, age_selection: ageSelection, media_filter: state.mediaFilter }),
    });
  } catch (e) {
    return alert("Analysis failed: " + e.message);
  }
  state.mode = "live";
  state.lastResult = result;
  renderResults(result, { title: state.client, loaded: false });
}

/* ----------------------------- results ----------------------------- */
function renderResults(result, { title, loaded }) {
  $("#upload-screen").classList.add("hidden");
  $("#results-screen").classList.remove("hidden");

  $("#results-title").textContent = title || "Results";
  $("#loaded-banner").classList.toggle("hidden", !loaded);
  if (loaded) $("#loaded-banner").textContent = "Viewing this client's saved profile. “New analysis” starts a fresh one (it updates the profile automatically).";
  $("#build-creative-btn").classList.remove("hidden");
  // back button: from a saved snapshot → "Back to analysis"; from a live analysis → "Adjust filters"
  const backBtn = $("#back-to-analysis-btn");
  if (loaded && state.prevLive) {
    backBtn.classList.remove("hidden"); backBtn.textContent = "← Back to analysis";
  } else if (!loaded && state.uploadId) {
    backBtn.classList.remove("hidden"); backBtn.textContent = "← Adjust filters";
  } else {
    backBtn.classList.add("hidden");
  }

  // period header
  $("#period-header").innerHTML = result.periods.map((p) =>
    `<span class="period-chip"><b>${p.which === "period1" ? "Period 1 (recent)" : "Period 2 (prior)"}</b> · ${esc(p.label)}</span>`
  ).join("");

  // counts
  const c = result.counts || {};
  const cut = result.cutoffs || {};
  $("#counts-line").textContent =
    `${c.kept} of ${c.input} ads analyzed · ${c.excluded_delivery || 0} excluded by delivery · ` +
    `${c.excluded_filters || 0} excluded by filters · ` +
    `high/low split at the ${cut.percentile}th percentile (impressions ${fmtNum(cut.impressions)}, CTR ${cut.ctr == null ? "—" : cut.ctr + "%"}, CPA ${cut.cpa == null ? "—" : "$" + cut.cpa})`;

  const b = result.benchmark || {};
  $("#bench-bar").innerHTML = (b.ctr == null && b.cpa == null) ? "" :
    `Account average <span class="tip" data-tip="Average across active ads with at least 1 impression (all ages, recent period). The red ‘below avg’ tag marks ads under this on click rate and over it on cost per result."><span class="tip-mark">i</span></span> · ` +
    `CTR <span class="bench-val">${b.ctr == null ? "—" : b.ctr + "%"}</span> · ` +
    `Cost/result <span class="bench-val">${b.cpa == null ? "—" : "$" + b.cpa}</span>` +
    (b.n ? ` <span class="muted">(${b.n} ads)</span>` : "");

  const warns = result.warnings || [];
  const wEl = $("#results-warn");
  wEl.classList.toggle("hidden", warns.length === 0);
  wEl.innerHTML = warns.map((w) => `<div>⚠ ${esc(w)}</div>`).join("");

  renderSummary(result);
  renderMediaBar(result);
  renderAgeChips(result);
  renderCategories(result.categories);
}

const fmtNum = (n) => (n == null ? "—" : Number(n).toLocaleString("en-US"));

function renderSummary(result) {
  const s = result.summary, el = $("#summary-panel");
  if (!el) return;
  if (!s) { el.innerHTML = ""; return; }
  const p = result.periods || [];
  const recent = p[0] ? p[0].label : "recent", prior = p[1] ? p[1].label : "prior";
  const pct = (v, goodUp) => v == null ? "" :
    `<span class="delta ${v === 0 ? "flat" : ((goodUp ? v > 0 : v < 0) ? "good" : "bad")}">${v > 0 ? "▲" : v < 0 ? "▼" : "→"} ${Math.abs(v).toFixed(1)}%</span>`;
  const pp = (v) => v == null ? "" :
    `<span class="delta ${v === 0 ? "flat" : (v > 0 ? "good" : "bad")}">${v > 0 ? "▲" : v < 0 ? "▼" : "→"} ${Math.abs(v).toFixed(2)}pp</span>`;
  const stat = (label, val, sub) => `<div class="sm-stat"><div class="sm-stat-label">${label}</div><div class="sm-stat-val">${val}</div><div class="sm-stat-sub">${sub || ""}</div></div>`;
  const stats = [
    stat("Click rate (CTR)", s.p1.ctr == null ? "—" : s.p1.ctr + "%", `${pp(s.wow.ctr_pp)} <span class="muted">vs prior</span>`),
    stat("Cost / result", s.p1.cpa == null ? "—" : "$" + s.p1.cpa, `${pct(s.wow.cpa_pct, false)} <span class="muted">vs prior</span>`),
    stat("Impressions", fmtNum(s.p1.imp), `${pct(s.wow.imp_pct, true)} <span class="muted">vs prior</span>`),
    stat("Results", fmtNum(s.p1.results), s.p1.spend ? `<span class="muted">$${fmtNum(s.p1.spend)} spent</span>` : ""),
  ].join("");
  const tline = (t) => { const d = s.by_type[t]; return d ? `<div class="sm-row"><span class="media-tag ${t}">${t}</span> CTR <b>${d.ctr == null ? "—" : d.ctr + "%"}</b> · cost/result <b>${d.cpa == null ? "—" : "$" + d.cpa}</b> <span class="muted">(${fmtNum(d.imp)} imp)</span></div>` : ""; };
  const typeBlock = (s.by_type.image || s.by_type.video) ? `<div class="sm-block"><div class="sm-block-title">Image vs video</div>${tline("image")}${tline("video")}</div>` : "";
  const ages = Object.entries(s.by_age || {});
  const ageBlock = ages.length ? `<div class="sm-block"><div class="sm-block-title">By age segment</div>${ages.map(([a, d]) => `<div class="sm-row"><span class="sm-age">${esc(a)}</span> CTR <b>${d.ctr == null ? "—" : d.ctr + "%"}</b> · cost/result <b>${d.cpa == null ? "—" : "$" + d.cpa}</b></div>`).join("")}</div>` : "";
  el.innerHTML = `<div class="sm-head">Account summary <span class="muted small">· ${esc(recent)} vs ${esc(prior)} (week on week)</span></div>
    <div class="sm-stats">${stats}</div>
    ${typeBlock || ageBlock ? `<div class="sm-blocks">${typeBlock}${ageBlock}</div>` : ""}`;
}

function renderMediaBar(result) {
  const bar = $("#media-bar");
  const mc = result.media_counts || { image: 0, video: 0, untyped: 0 };
  const typed = (mc.image || 0) + (mc.video || 0);
  if (typed === 0) { bar.innerHTML = ""; bar.classList.add("hidden"); return; }  // no creatives uploaded yet
  bar.classList.remove("hidden");
  const total = typed + (mc.untyped || 0);
  const cur = state.mediaFilter || "all";
  const chip = (val, label, n) => `<button class="media-chip ${cur === val ? "active" : ""}" data-media="${val}">${label} <span class="mc-n">${n}</span></button>`;
  bar.innerHTML =
    `<span class="media-label">Media:</span>` +
    chip("all", "All", total) + chip("image", "Image", mc.image || 0) + chip("video", "Video", mc.video || 0) +
    (mc.untyped ? `<span class="muted small">${mc.untyped} untyped — add a creative to classify; shown only under All</span>` : "");
  bar.classList.toggle("disabled", state.mode !== "live");
  if (state.mode === "live") {
    $$(".media-chip", bar).forEach((c) => c.addEventListener("click", () => onMediaClick(c.dataset.media)));
  }
}

function onMediaClick(val) {
  if (val === state.mediaFilter || !state.lastSettings) return;
  state.mediaFilter = val;
  const { filters, display } = state.lastSettings;
  doAnalyze(filters, display, state.ageSelection);
}

function renderAgeChips(result) {
  const bar = $("#age-chips");
  const note = $("#age-disabled-note");
  if (!state.ageAvailable) {
    bar.innerHTML = "";
    bar.classList.add("disabled");
    note.classList.remove("hidden");
    return;
  }
  note.classList.add("hidden");
  bar.classList.toggle("disabled", state.mode === "loaded");
  const sel = state.ageSelection;
  const allActive = sel.includes("all") || sel.length === 0;
  const chips = [`<button class="age-chip ${allActive ? "active" : ""}" data-age="all">All</button>`]
    .concat(state.ageSegments.map((a) =>
      `<button class="age-chip ${!allActive && sel.includes(a) ? "active" : ""}" data-age="${esc(a)}">${esc(a)}</button>`));
  bar.innerHTML = chips.join("");
  if (state.mode === "live") {
    $$(".age-chip", bar).forEach((ch) => ch.addEventListener("click", () => onAgeClick(ch.dataset.age)));
  }
}

function onAgeClick(age) {
  let sel = state.ageSelection.filter((a) => a !== "all");
  if (age === "all") {
    sel = ["all"];
  } else if (sel.includes(age)) {
    sel = sel.filter((a) => a !== age);
  } else {
    sel.push(age);
  }
  if (sel.length === 0) sel = ["all"];
  state.ageSelection = sel;
  const { filters, display } = state.lastSettings;
  doAnalyze(filters, display, sel);
}

function renderCategories(categories) {
  $("#categories").innerHTML = categories.map(renderCategory).join("");
}

// Period-over-period change badge. kind: 'imp'|'ctr'(pp)|'cpa'(lower is better).
function fmtDelta(value, kind) {
  if (value == null) return "";
  const unit = kind === "ctr" ? "pp" : "%";
  const mag = Math.abs(value).toFixed(kind === "ctr" ? 2 : 1);
  let cls = "flat", arrow = "→";
  if (value !== 0) {
    const better = kind === "cpa" ? value < 0 : value > 0;
    cls = better ? "good" : "bad";
    arrow = value > 0 ? "▲" : "▼";
  }
  return `<span class="delta ${cls}">${arrow} ${mag}${unit}</span>`;
}

function renderAd(a) {
  const tag = a.delivery ? `<span class="delivery-tag ${esc(a.delivery)}">${esc(a.delivery)}</span>` : "";
  const d = a.delta || {};
  const flag = a.below_avg
    ? `<span class="below-tag" data-tip="Click rate below and cost per result above your account average (active ads, ≥1 impression).">below avg</span>`
    : "";
  const mediaBadge = a.media_type ? `<span class="media-tag ${a.media_type}">${a.media_type}</span>` : "";
  const media = !a.creative_url ? null
    : (a.creative_type === "video"
        ? (a.creative_poster ? `<img src="${esc(a.creative_poster)}" alt="" />` : `<video src="${esc(a.creative_url)}#t=0.5" muted playsinline preload="metadata"></video>`)
        : `<img src="${esc(a.creative_url)}" alt="" />`);
  const previewBtn = !a.creative_url ? ""
    : (a.creative_type === "video"
        ? `<button class="ad-preview-btn play" title="Play video">▶</button>`
        : `<button class="ad-preview-btn zoom" title="View full size">⤢</button>`);
  const creative = media
    ? `<div class="ad-creative" data-ad="${esc(a.ad_name)}" data-type="${esc(a.creative_type || "")}" data-url="${esc(a.creative_url || "")}" data-poster="${esc(a.creative_poster || "")}" title="Click or drop to replace">${media}<span class="cr-overlay">replace</span>${previewBtn}</div>`
    : `<div class="ad-creative empty" data-ad="${esc(a.ad_name)}" title="Click or drop an image or video to add a creative"><span>＋ add<br/>creative</span></div>`;
  return `<div class="ad">
    ${creative}
    <div class="ad-body">
      <div class="ad-top">
        <div class="ad-titlewrap">
          <span class="ad-name">${esc(a.ad_name)}</span>
          <span class="ad-tags">${tag}${mediaBadge}${a.creative_url ? anaTag(a.creative_analyzed) : ""}${flag}</span>
        </div>
        <div class="ad-metrics">
          <div></div><div class="gh">Imp</div><div class="gh">CTR</div><div class="gh">Cost/result</div>
          <div class="rl">Period 1 (recent)</div>
          <div class="val">${fmtInt(a.p1.imp)} ${fmtDelta(d.imp_pct, "imp")}</div>
          <div class="val">${fmtPct(a.p1.ctr)} ${fmtDelta(d.ctr_pp, "ctr")}</div>
          <div class="val">${fmtUsd(a.p1.cpa)} ${fmtDelta(d.cpa_pct, "cpa")}</div>
          <div class="rl">Period 2 (prior)</div>
          <div class="val p2">${fmtInt(a.p2.imp)}</div><div class="val p2">${fmtPct(a.p2.ctr)}</div><div class="val p2">${fmtUsd(a.p2.cpa)}</div>
        </div>
      </div>
      <div class="ad-read">
        <div>${esc(a.read)}</div>
        ${a.trend ? `<div class="trend">${esc(a.trend)}</div>` : ""}
        ${a.segment_insight ? `<div class="seg">${esc(a.segment_insight)}</div>` : ""}
      </div>
    </div>
  </div>`;
}

function renderCategory(cat) {
  const avg = cat.avg || {};
  const avgHtml = (avg.ctr == null && avg.cpa == null) ? "" :
    `<div class="cat-avg">avg CTR <b>${avg.ctr == null ? "—" : avg.ctr + "%"}</b><span class="cat-avg-sep">·</span>cost/result <b>${avg.cpa == null ? "—" : "$" + avg.cpa}</b>` +
    `<span class="tip" data-tip="Average across this category's active ads with at least 1 impression."><span class="tip-mark">i</span></span></div>`;
  const byType = [];
  if (avg.image && avg.image.n) byType.push(`<span class="cat-avg-type"><span class="media-tag image">image</span> ${fmtPct(avg.image.ctr)} · ${fmtUsd(avg.image.cpa)} <span class="muted">×${avg.image.n}</span></span>`);
  if (avg.video && avg.video.n) byType.push(`<span class="cat-avg-type"><span class="media-tag video">video</span> ${fmtPct(avg.video.ctr)} · ${fmtUsd(avg.video.cpa)} <span class="muted">×${avg.video.n}</span></span>`);
  const byTypeHtml = byType.length ? `<div class="cat-avg-split">${byType.join("")}</div>` : "";
  const head = `
    <div class="cat-head">
      <div class="cat-titlerow">
        <span class="cat-dot ${CATEGORY_DOTS[cat.key] || ""}"></span>
        <span class="cat-title">${esc(cat.label)}</span>
        <span class="cat-desc">${esc(cat.description)}</span>
        <span class="cat-count">${cat.shown}${cat.count > cat.shown ? " of " + cat.count : ""}</span>
      </div>
      ${avgHtml}${byTypeHtml}
    </div>`;
  if (!cat.ads.length) {
    return `<div class="category">${head}<div class="cat-empty">${esc(cat.note || "No ads in this category.")}</div></div>`;
  }
  const body = cat.ads.map(renderAd).join("");
  const note = cat.note ? `<div class="cat-note">${esc(cat.note)}</div>` : "";
  return `<div class="category">${head}${body}${note}</div>`;
}

/* ----------------------------- save / load views ----------------------------- */
async function saveView() {
  if (!state.lastResult) return;
  const label = window.prompt("Name this view:", `${state.client} ${new Date().toISOString().slice(0, 10)}`);
  if (label == null) return;
  try {
    await api("/views", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client: state.client, label, ad_type: state.adType,
        settings: { ...state.lastSettings, age_selection: state.ageSelection, media_filter: state.mediaFilter },
        result: state.lastResult,
      }),
    });
    await loadSidebar();
    flash("#save-view-btn", "Saved ✓");
  } catch (e) {
    alert("Could not save: " + e.message);
  }
}

function flash(sel, text) {
  const b = $(sel);
  const orig = b.textContent;
  b.textContent = text;
  setTimeout(() => (b.textContent = orig), 1400);
}

/* ----------------------------- pull creatives (Meta) ----------------------------- */
function allAdNames(result) {
  const names = new Set();
  (result.categories || []).forEach((c) => (c.ads || []).forEach((a) => names.add(a.ad_name)));
  return Array.from(names);
}

async function pullCreatives() {
  if (!state.lastResult || !state.client) return;
  const names = allAdNames(state.lastResult);
  try {
    await api("/pull-request", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client: state.client, ad_names: names }),
    });
  } catch (e) { return alert("Could not save the pull request: " + e.message); }
  const help = $("#creative-help");
  help.innerHTML =
    `<h4>Pull creatives for ${esc(state.client)} — ${names.length} ads</h4>
     <ol>
       <li>Open <code>adsmanager.facebook.com</code> in the Chrome profile signed into this client's Meta account.</li>
       <li>One time: load the extension at <code>chrome://extensions</code> → Developer mode → Load unpacked → the product's <code>extension/</code> folder.</li>
       <li>On Ads Manager switch to the right account (check "owned by"), open the <b>Ads</b> tab, then in the panel pick <b>${esc(state.client)}</b> and click <b>Scan visible ads</b> (or <b>Auto-search from app</b>).</li>
       <li>Come back and click <b>Show thumbnails</b>.</li>
     </ol>
     <div class="ch-actions">
       <button class="primary-btn" id="refresh-creatives">Show thumbnails</button>
       <span class="muted small" id="creative-count"></span>
       <button class="ch-close" id="ch-close">✕</button>
     </div>`;
  help.classList.remove("hidden");
  $("#refresh-creatives").addEventListener("click", refreshCreatives);
  $("#ch-close").addEventListener("click", () => help.classList.add("hidden"));
  updateCreativeCount();
}

async function updateCreativeCount() {
  try {
    const s = await api("/creatives-status?client=" + encodeURIComponent(state.client));
    const el = $("#creative-count");
    if (el) el.textContent = s.count ? `${s.count} creatives stored for ${state.client}.` : "No creatives stored yet.";
  } catch (e) {}
}

async function refreshCreatives() {
  if (state.mode === "loaded" && state.currentViewId) {
    await openView(state.currentViewId, state.client, state.adType);
  } else if (state.uploadId && state.lastSettings) {
    await doAnalyze(state.lastSettings.filters, state.lastSettings.display, state.ageSelection);
  }
  updateCreativeCount();
}

async function uploadCreative(adName, file, el) {
  const client = (el && el.dataset.client) || state.client;
  if (!client) return alert("Pick a client first.");
  const isVideo = file.type.startsWith("video/");
  if (!file.type.startsWith("image/") && !isVideo) return alert("Please choose an image or video file.");
  let dataUrl;
  try {
    dataUrl = await new Promise((res, rej) => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.onerror = rej; fr.readAsDataURL(file); });
  } catch (e) { return alert("Could not read that file."); }
  // show it immediately (optimistic), then persist to the helper
  if (el) {
    el.classList.remove("empty"); el.title = "Click or drop to replace";
    const media = isVideo
      ? `<video src="${dataUrl}" muted playsinline preload="metadata"></video>`
      : `<img src="${dataUrl}" alt="" />`;
    el.innerHTML = media + `<span class="cr-overlay">replace</span>`;
    const item = el.closest(".scb-item");   // in the "Add creatives" grid: badge it as a fresh, not-yet-analyzed add
    if (item) { const tg = item.querySelector(".scb-tags"); if (tg) tg.innerHTML = setupTags(isVideo ? "video" : "image", "added", false); }
  }
  try {
    await api("/creatives", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client, ads: [{ name: adName, image_base64: dataUrl }] }),
    });
    // the helper just transcoded the video + made a poster — swap the heavy <video>
    // thumbnail for the poster image (no decode) once it's ready. (Library re-renders below.)
    if (el && isVideo && el.isConnected && $("#creative-library").classList.contains("hidden")) {
      const pUrl = `/creative?client=${encodeURIComponent(client)}&name=${encodeURIComponent(adName)}&poster=1&_=${Date.now()}`;
      const probe = new Image();
      probe.onload = () => { if (el.isConnected) el.innerHTML = `<img src="${pUrl}" alt="" /><span class="cr-overlay">replace</span>`; };
      probe.src = pUrl;
    }
  } catch (e) { alert("Shown locally, but saving to the helper failed: " + e.message); }
  // if the library modal is open, refresh it so a just-added creative moves out of "to add"
  if (!$("#creative-library").classList.contains("hidden")) renderLibrary($("#lib-client").value);
}

function openLibrary() {
  const sel = $("#lib-client");
  sel.innerHTML = state.clients.map((c) => `<option value="${esc(c)}" ${c === state.client ? "selected" : ""}>${esc(c)}</option>`).join("");
  $("#creative-library").classList.remove("hidden");
  renderLibrary(sel.value || state.client || state.clients[0] || "");
}

async function renderLibrary(client) {
  const body = $("#lib-body");
  $("#lib-count").textContent = "";
  if (!client) { body.innerHTML = `<div class="muted small">Pick a client.</div>`; return; }
  body.innerHTML = `<div class="muted small">Loading…</div>`;
  let s;
  try { s = await api("/library?client=" + encodeURIComponent(client)); }
  catch (e) { body.innerHTML = `<div class="muted small">Couldn't load: ${esc(e.message)}</div>`; return; }
  const items = (s.items || []).slice().sort((a, b) => {
    if (a.has_creative !== b.has_creative) return a.has_creative ? -1 : 1;  // creatives first
    return a.name.localeCompare(b.name);
  });
  $("#lib-count").textContent =
    `${s.count} creative${s.count === 1 ? "" : "s"}` + (s.missing ? ` · ${s.missing} to add` : "");
  if (!items.length) { body.innerHTML = `<div class="muted small">Nothing recorded for ${esc(client)} yet. Upload a CSV and add creatives in Performance Review.</div>`; return; }
  const rows = items.map((it) => {
    const url = `/creative?client=${encodeURIComponent(client)}&name=${encodeURIComponent(it.name)}`;
    if (it.has_creative) {
      const media = it.type === "video"
        ? (it.poster_url
            ? `<img src="${esc(it.poster_url)}" alt="" />`
            : `<video src="${url}#t=0.5" muted playsinline preload="metadata"></video>`)
        : `<img src="${url}" alt="" />`;
      return `<tr>
        <td><div class="lib-thumb" data-ad="${esc(it.name)}" data-client="${esc(client)}" data-type="${esc(it.type)}" data-url="${esc(url)}" data-poster="${esc(it.poster_url || "")}" title="Click to preview">${media}${it.type === "video" ? '<span class="lib-play">▶</span>' : ""}<span class="lib-zoom">⤢</span></div></td>
        <td class="lib-name">${esc(it.name)}</td>
        <td class="lib-typecell"><span class="media-tag ${it.type}">${it.type}</span> ${anaTag(it.analyzed)}</td>
        <td class="lib-actions">
          <a class="lib-btn" href="${url}&download=1" download>Download</a>
          <button class="lib-btn lib-replace" data-client="${esc(client)}">Replace</button>
        </td>
      </tr>`;
    }
    return `<tr class="lib-missing">
      <td><div class="ad-creative compact empty" data-ad="${esc(it.name)}" data-client="${esc(client)}" title="Click to add an image or video"><span>＋</span></div></td>
      <td class="lib-name">${esc(it.name)}</td>
      <td><span class="muted small">—</span></td>
      <td class="lib-actions">
        <span class="lib-btn disabled" title="No creative yet">Download</span>
        <button class="lib-btn primary lib-add" data-client="${esc(client)}">＋ Add</button>
      </td>
    </tr>`;
  }).join("");
  body.innerHTML = `<table class="lib-table"><thead><tr><th>Creative</th><th>Ad name</th><th>Type</th><th></th></tr></thead><tbody>${rows}</tbody></table>`;
  // click a thumbnail → enlarged preview (videos play with sound)
  $$(".lib-thumb", body).forEach((t) => t.addEventListener("click", () =>
    openPreview(t.dataset.ad, t.dataset.type, t.dataset.url, t.dataset.poster)));
  // Replace / Add → file picker (reuses the hidden input + uploadCreative)
  $$(".lib-replace, .lib-add", body).forEach((b) => b.addEventListener("click", () => {
    state.uploadingEl = b.closest("tr").querySelector(".lib-thumb, .ad-creative");
    $("#creative-file").click();
  }));
}

function openPreview(name, type, url, poster) {
  const body = $("#prev-body");
  body.dataset.failed = "";
  if (type === "video") {
    const posterAttr = poster ? ` poster="${esc(poster)}"` : "";
    body.innerHTML = `<video src="${url}" controls autoplay playsinline preload="auto"${posterAttr}></video>`;
    const v = body.querySelector("video");
    const fail = () => {
      if (body.dataset.failed) return;
      body.dataset.failed = "1";
      body.innerHTML = `<div class="prev-fail">
        <div class="prev-fail-icon">▶</div>
        <div class="prev-fail-title">Can't play this video here</div>
        <div class="prev-fail-sub">This export isn't browser-playable — it opens fine in QuickTime. Download it to watch.</div>
        <a class="lib-btn primary" href="${url}&download=1" download>⬇&nbsp; Download video</a>
      </div>`;
    };
    v.addEventListener("error", fail);
    // be patient: only fall back on a real decode error, or a genuine stall
    // (still no metadata at all after 12s). Slow first loads should NOT trip it.
    setTimeout(() => { if (v.isConnected && v.readyState === 0) fail(); }, 12000);
  } else {
    body.innerHTML = `<img src="${url}" alt="${esc(name || "")}" />`;
  }
  $("#prev-name").textContent = name || "";
  $("#creative-preview").classList.remove("hidden");
}

function closePreview() {
  $("#creative-preview").classList.add("hidden");
  $("#prev-body").innerHTML = "";  // unload the video so its sound stops
}

async function loadSidebar() {
  let profiles;
  try { ({ profiles } = await api("/profiles")); } catch (e) { return; }
  const list = $("#views-list");
  if (!profiles || !profiles.length) {
    list.innerHTML = `<div class="muted small">No client profiles yet. Analyze a client and it appears here.</div>`;
    return;
  }
  list.innerHTML = profiles.map((p) => {
    const upd = (p.updated_at || "").replace("T", " ").slice(0, 16);
    const meta = (p.ads != null ? `${p.ads} ads · ` : "") + (p.winners != null ? `${p.winners} winners · ` : "") + `updated ${upd}`;
    return `<div class="view-item" data-client="${esc(p.client)}">
        <div class="vi-label">${esc(p.client)}</div>
        <div class="vi-meta"><span>${esc(meta)}</span></div>
      </div>`;
  }).join("");
  $$(".view-item", list).forEach((it) => it.addEventListener("click", () => openProfile(it.dataset.client)));
}

async function openProfile(client) {
  let resp;
  try { resp = await api("/profile-analysis?client=" + encodeURIComponent(client)); }
  catch (e) { return alert("Could not open profile: " + e.message); }
  state.mode = "loaded";
  state.currentViewId = null;
  state.prevLive = null;
  state.client = client;
  state.lastResult = resp.result;
  state.ageSelection = resp.result.age_selection || ["all"];
  state.mediaFilter = resp.result.media_filter || "all";
  state.ageAvailable = resp.result.age_available;
  $$(".tab").forEach((x) => x.classList.toggle("active", x.dataset.tab === "performance"));
  $$(".tab-panel").forEach((p) => p.classList.toggle("active", p.id === "tab-performance"));
  renderResults(resp.result, { title: `${client} — what's working`, loaded: true });
}

// Performance Review → Studio hand-off: jump straight to this client's profile.
function buildCreativeFromResults() {
  const client = state.client;
  if (!client) { alert("Pick a client first."); return; }
  $$(".tab").forEach((x) => x.classList.toggle("active", x.dataset.tab === "creative"));
  $$(".tab-panel").forEach((p) => p.classList.toggle("active", p.id === "tab-creative"));
  cs.studio = null; cs.source = "profile"; cs.client = client;
  csShow("entry");
  csRenderSource();
}

async function openView(id, client, adType) {
  let rec;
  try { rec = await api(`/views/${encodeURIComponent(id)}?client=${encodeURIComponent(client)}`); }
  catch (e) { return alert("Could not open view: " + e.message); }
  // remember the live analysis (if any) so "Back to analysis" can restore it
  if (state.mode === "live" && state.lastResult && state.uploadId) {
    state.prevLive = {
      result: state.lastResult, settings: state.lastSettings, ageSelection: state.ageSelection,
      mediaFilter: state.mediaFilter, client: state.client, uploadId: state.uploadId, title: state.client,
    };
  }
  state.mode = "loaded";
  state.currentViewId = id;
  state.client = client;
  state.adType = adType;
  state.lastResult = rec.result;
  state.ageSelection = (rec.settings && rec.settings.age_selection) || ["all"];
  state.mediaFilter = (rec.settings && rec.settings.media_filter) || "all";
  state.ageAvailable = rec.result.age_available;
  state.ageSegments = (rec.result.age_selection || []).length ? rec.result.age_selection : state.ageSegments;
  // make sure performance tab is active
  $$(".tab").forEach((x) => x.classList.toggle("active", x.dataset.tab === "performance"));
  $$(".tab-panel").forEach((p) => p.classList.toggle("active", p.id === "tab-performance"));
  renderResults(rec.result, { title: `${esc(rec.label)}`, loaded: true });
}

function resetToUpload() {
  $("#results-screen").classList.add("hidden");
  $("#upload-screen").classList.remove("hidden");
  state.mode = "live";
}

function backToAnalysis() {
  // Viewing a saved snapshot with a live analysis stashed → restore the live results.
  if (state.mode === "loaded" && state.prevLive) {
    const p = state.prevLive;
    state.mode = "live";
    state.client = p.client; state.uploadId = p.uploadId; state.lastResult = p.result;
    state.lastSettings = p.settings; state.ageSelection = p.ageSelection; state.mediaFilter = p.mediaFilter;
    state.ageAvailable = p.result.age_available;
    renderResults(p.result, { title: p.title, loaded: false });
    return;
  }
  // From a live analysis → back to the filter panel to adjust the numbers (CSV stays in memory).
  if (state.uploadId) {
    $("#results-screen").classList.add("hidden");
    $("#upload-screen").classList.remove("hidden");
    $("#filter-panel").classList.remove("hidden");
    state.mode = "live";
    $("#filter-panel").scrollIntoView({ behavior: "smooth", block: "start" });
    return;
  }
  resetToUpload();
}

/* ===================== TAB 2: CREATIVE STUDIO ===================== */
const cs = { adType: "image", studio: null, client: "", viewLabel: "", overrides: {}, typeFilter: "all", source: "profile" };
const humanize = (s) => String(s == null ? "" : s).replace(/[_/]+/g, " ").trim();
// The control center (compliance helper) is where links are dropped, analyzed & saved.
const CS_HELPER = `${location.protocol}//${location.hostname}:8787`;
const CS_CAT_ORDER = ["winners", "strong_potential", "heavyweight", "lightweight", "medium_potential", "weak_potential"];
const CS_CAT_LABEL = { winners: "Winners", strong_potential: "Strong potential", heavyweight: "Heavyweight", lightweight: "Lightweight", medium_potential: "Medium potential", weak_potential: "Weak potential" };
const CS_GROUP_LABEL = { attention: "Attention (drives clicks)", conversion: "Conversion (drives cost)", format: "Format", look: "Look knobs" };

function csInit() {
  $$("#cs-adtype .toggle-opt").forEach((b) =>
    b.addEventListener("click", () => {
      if (b.disabled) return;
      $$("#cs-adtype .toggle-opt").forEach((x) => x.classList.remove("active"));
      b.classList.add("active");
      cs.adType = b.dataset.adtype;
      csRenderSource();
    }));
  $$("#cs-source .toggle-opt").forEach((b) =>
    b.addEventListener("click", () => {
      if (b.disabled || b.classList.contains("disabled")) return;
      cs.source = b.dataset.source;
      csRenderSource();
    }));
  $("#cs-back").addEventListener("click", csReset);
  csRenderSource();
}

function csShow(which) {
  $("#cs-entry").classList.toggle("hidden", which !== "entry");
  $("#cs-results").classList.toggle("hidden", which !== "results");
  $("#cs-loading").classList.toggle("hidden", which !== "loading");
}
function csReset() { cs.studio = null; cs.source = "profile"; csShow("entry"); csRenderSource(); }

// Source picker: "Performance profile" (the client's living winning formula) vs
// "Marketing links" (analyzed in the control center). "Upload your own" is next.
function csRenderSource() {
  const src = cs.source || "profile";
  $$("#cs-source .toggle-opt").forEach((b) => b.classList.toggle("active", b.dataset.source === src));
  const pw = $("#cs-profile-wrap"), lw = $("#cs-link-wrap");
  if (pw) pw.classList.toggle("hidden", src !== "profile");
  if (lw) lw.classList.toggle("hidden", src !== "links");
  if (src === "links") csLoadLinkList();
  else csLoadProfile();
}

// ---- Performance profile source: pick a client -> its living profile ----
async function csLoadProfile() {
  const sel = $("#cs-profile-client");
  if (!sel) return;
  if (!sel.dataset.filled) {
    let clients = [];
    try { clients = (await api("/clients")).clients || []; } catch (e) {}
    sel.innerHTML = clients.map((c) => `<option>${esc(c)}</option>`).join("") || `<option value="">(no clients)</option>`;
    sel.dataset.filled = "1";
    sel.onchange = () => csRenderProfileCard(sel.value);
  }
  if (cs.client && [...sel.options].some((o) => o.value === cs.client)) sel.value = cs.client;
  csRenderProfileCard(sel.value);
}

async function csRenderProfileCard(client) {
  const box = $("#cs-profile-card");
  if (!box) return;
  if (!client) { box.innerHTML = `<div class="muted small">No clients found.</div>`; return; }
  box.innerHTML = `<div class="muted small">Loading ${esc(client)}'s profile…</div>`;
  let p;
  try { p = await api("/profile?client=" + encodeURIComponent(client)); }
  catch (e) { box.innerHTML = `<div class="muted small">Helper offline.</div>`; return; }
  if (!p.has_data) {
    box.innerHTML = `<div class="cs-profile-empty"><b>No analysis yet for ${esc(client)}.</b><div class="muted small">Run a Performance Review for ${esc(client)} and this profile fills in automatically — what's working, the winning formula, the averages.</div></div>`;
    return;
  }
  const pct = (v) => (v == null ? "—" : v + "%");
  const money = (v) => (v == null ? "—" : "$" + v);
  const a = p.averages || {}, w = a.winners || {}, all = a.all || {};
  const metric = (label, val, allVal) =>
    `<div class="cs-metric"><div class="cs-metric-label">${label}</div><div class="cs-metric-val">${val}</div><div class="cs-metric-sub">all ads ${allVal}</div></div>`;
  const traits = (p.formula || []).map((t) =>
    `<div class="cs-trait"><span class="cs-trait-k">${esc(t.label)}</span><span class="cs-trait-v">${esc(t.value)}</span>
       <span class="cs-trait-stat">${t.winners_pct}% of winners · ${t.losers_pct}% of losers</span>
       ${t.edge >= 40 ? `<span class="cs-strong">strong</span>` : ""}</div>`).join("");
  const upd = (p.updated_at || "").replace("T", " ").slice(0, 16);
  box.innerHTML = `
    <div class="cs-profile">
      <div class="cs-profile-head">
        <div><div class="cs-profile-title">${esc(client)} — what's working</div>
          <div class="muted small">${p.totals.ads} ads analyzed · ${p.totals.winners} winners · ${p.totals.losers} losers · ${p.totals.between} in between</div></div>
        <span class="cs-live">● updated ${esc(upd)}</span>
      </div>
      <div class="cs-metric-label-row">Average performance — winners vs all ads</div>
      <div class="cs-metrics">
        ${metric("CTR", pct(w.ctr), pct(all.ctr))}
        ${metric("CPA", money(w.cpa), money(all.cpa))}
        <div class="cs-metric"><div class="cs-metric-label">Winners</div><div class="cs-metric-val">${p.totals.winners}</div><div class="cs-metric-sub">of ${p.totals.ads} ads</div></div>
      </div>
      ${p.formula.length ? `<div class="cs-metric-label-row">Winning formula — traits that separate winners from losers</div>
        <div class="cs-traits">${traits}</div>
        ${p.formula_hidden ? `<div class="muted small cs-hidden-note">${p.formula_hidden} weaker trait${p.formula_hidden === 1 ? "" : "s"} hidden — under a ~18-point gap, not a reliable signal.</div>` : ""}`
        : `<div class="muted small" style="margin:10px 0">Generate once to compute the winning formula for ${esc(client)}.</div>`}
      <div class="cs-profile-foot">
        <button class="cs-gen-btn" id="cs-build-profile">Generate concepts from this profile</button>
        ${p.history_count ? `<span class="muted small">${p.history_count} earlier run${p.history_count === 1 ? "" : "s"} in history</span>` : ""}
      </div>
    </div>`;
  $("#cs-build-profile").addEventListener("click", () => csBuildFromProfile(client, p));
}

async function csBuildFromProfile(client, p) {
  const cats = p.categories || {};
  if (!Object.keys(cats).length) { alert("No analyzed ads in this profile yet."); return; }
  csShow("loading");
  const poll = setInterval(async () => {
    try {
      const pr = await api("/metadata-progress?client=" + encodeURIComponent(client));
      if (pr && pr.total) { csProgress(pr.done, pr.total); $("#cs-loading-text").textContent = `Reading ${pr.done} of ${pr.total} creatives for ${client}…`; }
    } catch (e) {}
  }, 600);
  let resp;
  try {
    resp = await api("/studio", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client, ad_type: p.ad_type || cs.adType, categories: cats }) });
  } catch (e) { clearInterval(poll); csShow("entry"); return alert("Studio failed: " + e.message); }
  clearInterval(poll);
  cs.studio = resp; cs.client = client; cs.adType = p.ad_type || cs.adType; cs.overrides = {}; cs.viewLabel = `${client} — what's working`;
  cs.categories = cats;
  cs.foundation = "";
  try { const kb = await api("/knowledge-base?client=" + encodeURIComponent(client)); cs.foundation = (kb && kb.foundation) || ""; } catch (e) {}
  csRender();
}

async function csLoadLinkList() {
  const box = $("#cs-link-list");
  if (!box) return;
  box.innerHTML = `<div class="muted small">Loading analyzed links…</div>`;
  let links;
  try {
    links = (await fetch(CS_HELPER + "/analyzed-links").then((r) => r.json())).links || [];
  } catch (e) {
    box.innerHTML = `<div class="muted small">Couldn't reach the control center (compliance helper on :8787). Start it, then drop links in the <a href="${CS_HELPER}/notes" target="_blank" rel="noopener">Notes console</a>.</div>`;
    return;
  }
  let clientOpts = [];
  try { clientOpts = (await api("/clients")).clients || []; } catch (e) {}
  if (!links.length) {
    box.innerHTML = `<div class="muted small">No analyzed ad links yet. Open the <a href="${CS_HELPER}/notes" target="_blank" rel="noopener">Notes console</a> → “Drop a marketing link” with a real ad, teardown, or landing page — it’ll show up here, analysis-ready.</div>`;
    return;
  }
  const fmtOpts = [["auto", "Auto-detect"], ["static", "Static image"], ["ugc_video", "UGC video"], ["carousel", "Carousel"]];
  box.innerHTML = links.map((l) => {
    const ins = l.insights || [];
    const defClient = (l.client && l.client !== "general") ? l.client : (clientOpts[0] || "");
    const clientSel = clientOpts.map((c) => `<option ${c === defClient ? "selected" : ""}>${esc(c)}</option>`).join("") || `<option>general</option>`;
    const fmtSel = fmtOpts.map(([v, t]) => `<option value="${v}">${esc(t)}</option>`).join("");
    return `
    <div class="cs-link-card" data-id="${esc(l.id)}">
      <button class="cs-link-head" type="button">
        <div class="vi-label">🔗 ${esc(l.topic || l.domain)} <span class="cs-ready">✓ analysis-ready</span></div>
        <div class="vi-meta"><span class="vi-pill">${esc(l.client || "general")}</span><span>${esc(l.domain || "")}</span><span>${ins.length} idea${ins.length === 1 ? "" : "s"}</span>${l.date ? `<span>${esc(l.date)}</span>` : ""}<span class="cs-link-caret">▸</span></div>
      </button>
      <div class="cs-link-body hidden">
        <div class="cs-link-ideas">
          ${ins.map((x) => `<div class="cs-link-idea"><span class="cs-cat">${esc(x.category || "idea")}</span><span>${esc(x.insight || "")}</span></div>`).join("")}
        </div>
        <div class="cs-gen-bar">
          <span class="muted small">Generate for</span>
          <select class="cs-gen-client">${clientSel}</select>
          <span class="muted small">as</span>
          <select class="cs-gen-format">${fmtSel}</select>
          <button class="cs-gen-btn" type="button">Generate concepts</button>
        </div>
        <div class="cs-gen-out"></div>
      </div>
    </div>`;
  }).join("");
  $$(".cs-link-head", box).forEach((h) => h.addEventListener("click", () => {
    const body = h.parentElement.querySelector(".cs-link-body");
    body.classList.toggle("hidden");
    const caret = h.querySelector(".cs-link-caret");
    if (caret) caret.textContent = body.classList.contains("hidden") ? "▸" : "▾";
  }));
  $$(".cs-gen-btn", box).forEach((b) => b.addEventListener("click", () => csGenerateConcepts(b.closest(".cs-link-card"))));
}

async function csGenerateConcepts(card) {
  if (!card) return;
  const id = card.dataset.id;
  const client = $(".cs-gen-client", card).value;
  const format = $(".cs-gen-format", card).value;
  const out = $(".cs-gen-out", card);
  const btn = $(".cs-gen-btn", card);
  const label = btn.textContent;
  btn.disabled = true; btn.textContent = "Generating…";
  out.innerHTML = `<div class="muted small">Writing ${esc(client)} concepts, grounded in the knowledge base… (a few seconds)</div>`;
  let d;
  try {
    d = await fetch(CS_HELPER + "/generate-concepts", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ link_id: id, format, client }),
    }).then((r) => r.json());
  } catch (e) {
    out.innerHTML = `<div class="muted small">Couldn’t reach the generator on :8787.</div>`; btn.disabled = false; btn.textContent = label; return;
  }
  btn.disabled = false; btn.textContent = label;
  if (!d || !d.ok) { out.innerHTML = `<div class="muted small">${esc((d && d.detail) || "Generation failed.")}</div>`; return; }
  const ground = d.grounded ? `grounded in ${esc(d.client)}’s knowledge base` : `${esc(d.client)} — no knowledge base on file`;
  out.innerHTML = `<div class="muted small cs-gen-head">${d.concepts.length} concept${d.concepts.length === 1 ? "" : "s"} · ${ground}</div>` +
    (d.concepts || []).map((c) => `
      <div class="cs-concept">
        <div class="cs-concept-top"><span class="cs-concept-title">${esc(c.title || "Concept")}</span><button class="cs-concept-copy" type="button">Copy</button></div>
        <div class="cs-concept-prompt">${esc(c.prompt || "")}</div>
      </div>`).join("");
  $$(".cs-concept-copy", out).forEach((cb) => cb.addEventListener("click", () => {
    navigator.clipboard.writeText(cb.closest(".cs-concept").querySelector(".cs-concept-prompt").textContent);
    const t = cb.textContent; cb.textContent = "Copied ✓"; setTimeout(() => (cb.textContent = t), 1200);
  }));
}

async function csLoadViewList() {
  const box = $("#cs-view-list");
  if (!box) return;
  let views;
  try { ({ views } = await api("/views")); } catch (e) { box.innerHTML = `<div class="muted small">Helper offline.</div>`; return; }
  // each view contains BOTH image and video creatives — don't gate the list by type
  const matching = views;
  if (!matching.length) {
    box.innerHTML = `<div class="muted small">No saved views yet. In Performance Review, run an analysis and click Save view.</div>`;
    return;
  }
  box.innerHTML = matching.map((v) =>
    `<button class="cs-view-card" data-id="${esc(v.id)}" data-client="${esc(v.client)}" data-adtype="${esc(v.ad_type)}">
       <div class="vi-label">${esc(v.label)}</div>
       <div class="vi-meta"><span class="vi-pill">${esc(v.client)}</span><span>${esc(v.saved_at.replace("T", " "))}</span></div>
     </button>`).join("");
  $$(".cs-view-card", box).forEach((c) => c.addEventListener("click", () => csImportView(c.dataset.id, c.dataset.client, c.dataset.adtype)));
}

async function csImportView(id, client, adType) {
  let rec;
  try { rec = await api(`/views/${encodeURIComponent(id)}?client=${encodeURIComponent(client)}`); }
  catch (e) { return alert("Could not open view: " + e.message); }
  const cats = {};
  (rec.result.categories || []).forEach((c) => { cats[c.key] = (c.ads || []).map((a) => a.ad_name); });
  const nAds = Object.values(cats).flat().length;
  csShow("loading");
  $("#cs-loading-text").textContent = `Reading ${nAds} creatives for ${client}…`;
  csProgress(0, 0);  // start indeterminate until the first poll
  // poll the helper for per-creative progress while /studio runs (it's a long sync call,
  // served in a threadpool so these quick polls come back concurrently)
  const poll = setInterval(async () => {
    try {
      const p = await api("/metadata-progress?client=" + encodeURIComponent(client));
      if (p && p.total) {
        csProgress(p.done, p.total);
        $("#cs-loading-text").textContent = `Reading ${p.done} of ${p.total} creatives for ${client}…`;
      }
    } catch (e) {}
  }, 600);
  let resp;
  try {
    resp = await api("/studio", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client, ad_type: adType, categories: cats }) });
  } catch (e) { clearInterval(poll); csShow("entry"); return alert("Studio failed: " + e.message); }
  clearInterval(poll);
  cs.studio = resp; cs.client = client; cs.adType = adType; cs.overrides = {}; cs.viewLabel = rec.label;
  cs.categories = cats;   // kept so the what-if explorer can re-query the same set
  cs.foundation = "";     // brand/compliance non-negotiables from the knowledge base
  try {
    const kb = await api("/knowledge-base?client=" + encodeURIComponent(client));
    cs.foundation = (kb && kb.foundation) || "";
  } catch (e) { /* no KB -> prompts still generate, just ungrounded */ }
  csRender();
}

function csProgress(done, total) {
  const fill = $("#cs-progress-fill"), label = $("#cs-progress-label"), bar = $(".cs-progress");
  if (!bar) return;
  if (!total) { bar.classList.add("indet"); fill.style.width = ""; label.textContent = ""; return; }
  bar.classList.remove("indet");
  fill.style.width = Math.min(100, Math.round((done / total) * 100)) + "%";
  label.textContent = `${done} of ${total}`;
}

function csFormulaValue(field, fallback) {
  return field && cs.overrides[field] != null ? cs.overrides[field] : fallback;
}

function csRender() {
  csShow("results");
  const r = cs.studio;
  $("#cs-title").textContent = `${cs.client} — creative breakdown`;
  const skipped = (r.status || []).filter((s) => !s.ok);
  const notPulled = skipped.filter((s) => /no creative pulled/i.test(s.reason || "")).length;
  const authFail = skipped.filter((s) => /401|authenticat|credential/i.test(s.reason || "")).length;
  const other = skipped.length - notPulled - authFail;
  const bits = [];
  if (notPulled) bits.push(`${notPulled} not pulled yet`);
  if (authFail) bits.push(`${authFail} couldn't read`);
  if (other) bits.push(`${other} unreadable`);
  $("#cs-sub").innerHTML = `From “${esc(cs.viewLabel)}” · ${r.counts.winners} winners vs ${r.counts.losers} losers analyzed` +
    (bits.length ? ` · <span class="muted">${bits.join(" · ")}</span>` : "");

  // If vision couldn't authenticate, that's the whole story — say so clearly.
  if (authFail && r.counts.analyzed === 0) {
    $("#cs-formula").innerHTML =
      `<div class="cs-auth-warn">
        <b>Vision couldn't authenticate.</b> The helper's <code>claude</code> command returned a 401, so none of
        the ${authFail} matched creative${authFail === 1 ? "" : "s"} could be read.
        <div style="margin-top:8px">Fix: start the helper from a terminal where <code>claude</code> is logged in
        (<code>cd helper &amp;&amp; ./run.sh</code> there), <i>or</i> add <code>ANTHROPIC_API_KEY=sk-ant-…</code> to
        <code>helper/.env</code>, then click <b>New import</b> and re-import.</div>
      </div>`;
    $("#cs-cards").innerHTML = "";
    return;
  }
  $("#cs-formula").innerHTML = "";   // top "winning formula" panel removed — there isn't one single formula
  renderCsTypeFilter();
  renderTraits(r.traits);
  renderExplore();
  csRenderCards(r.cards);
}

function renderCsTypeFilter() {
  const el = $("#cs-typefilter");
  if (!el || !cs.studio) return;
  // which types are present across the cards?
  const types = new Set();
  Object.values(cs.studio.cards || {}).flat().forEach((c) => types.add(c.creative_type || "image"));
  if (types.size < 2) { el.innerHTML = ""; return; }   // only one type -> no toggle needed
  const opt = (val, label) => `<button class="media-chip ${cs.typeFilter === val ? "active" : ""}" data-tf="${val}">${label}</button>`;
  el.innerHTML = `<span class="media-label">Show:</span>${opt("all", "All")}${opt("image", "Image")}${opt("video", "Video")}`;
  $$("[data-tf]", el).forEach((b) => b.addEventListener("click", () => {
    cs.typeFilter = b.dataset.tf;
    renderCsTypeFilter(); renderTraits(cs.studio.traits); csRenderCards(cs.studio.cards);
  }));
}

function renderTraits(traits) {
  const el = $("#cs-traits");
  if (!el) return;
  const shown = (traits || []).filter((t) => (cs.typeFilter || "all") === "all" || t.type === cs.typeFilter);
  if (!shown.length) { el.innerHTML = ""; return; }
  const hum = (arr) => (arr && arr.length) ? arr.map(humanize).join(", ") : "—";
  const lines = shown.map((t) => `<div class="ct-line">
      <span class="media-tag ${t.type}">${t.type}</span>
      <span class="ct-text">The <b>${t.non_losers_n} non-losing</b> ${t.type} ad${t.non_losers_n === 1 ? "" : "s"} lean
        <span class="ct-good">${esc(hum(t.non_losers))}</span>;
        the <b>${t.losers_n} loser${t.losers_n === 1 ? "" : "s"}</b> lean <span class="ct-bad">${esc(hum(t.losers))}</span>.</span>
    </div>`).join("");
  el.innerHTML = `<div class="cs-panel">
      <div class="cs-panel-head"><span class="cs-panel-title">What sets the winners apart</span>
        <span class="muted small">general traits across non-losers vs losers, by format</span></div>
      ${lines}
    </div>`;
}

function renderExplore() {
  const el = $("#cs-explore");
  if (!el) return;
  el.innerHTML = `<div class="cs-panel">
    <div class="cs-panel-head"><span class="cs-panel-title">Ask the data</span>
      <span class="muted small">what happens if I do X — answered from your winners vs losers, no guessing</span></div>
    <div class="ex-input"><input id="ex-q" placeholder="e.g. human face · price comparison · warm colors · testimonial" /><button id="ex-go" class="lib-btn primary">Ask</button></div>
    <div id="ex-answer"></div>
    <div id="ex-signals"></div>
  </div>`;
  $("#ex-go").addEventListener("click", () => exAsk());
  $("#ex-q").addEventListener("keydown", (e) => { if (e.key === "Enter") exAsk(); });
  exAsk("");   // load the standing "what's winning / failing" signals
}

async function exAsk(q) {
  const query = typeof q === "string" ? q : ($("#ex-q").value || "");
  let r;
  try {
    r = await api("/explore", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client: cs.client, categories: cs.categories || {}, query }) });
  } catch (e) { $("#ex-answer").innerHTML = `<div class="muted small">Couldn't run: ${esc(e.message)}</div>`; return; }
  renderExAnswer(r);
}

function renderExAnswer(r) {
  const ans = $("#ex-answer");
  if (r.query && r.matched) {
    if (!r.matched.field) {
      ans.innerHTML = `<div class="ex-note">Couldn't map “<b>${esc(r.query)}</b>” to a creative attribute. Try a word like: face, price, video, warm, proof, testimonial, benefit, comparison, headline.</div>`;
    } else {
      const ww = r.with_without;
      let html = `<div class="ex-q-label">${esc(r.matched.field_label)}${r.matched.value ? " = " + esc(humanize(r.matched.value)) : ""}</div>`;
      if (ww) {
        const verdict = ww.with.win_rate > ww.without.win_rate ? "win more often" : (ww.with.win_rate < ww.without.win_rate ? "win less often" : "show no clear difference");
        html += `<div class="ex-ww">
          <div class="ex-ww-cell"><div class="ex-ww-k">WITH ${esc(humanize(ww.value))}</div><div class="ex-ww-v"><b>${ww.with.win_rate}%</b> win <span class="muted">· ${ww.with.winners}W / ${ww.with.losers}L of ${ww.with.n}</span></div></div>
          <div class="ex-ww-cell"><div class="ex-ww-k">WITHOUT</div><div class="ex-ww-v"><b>${ww.without.win_rate}%</b> win <span class="muted">· ${ww.without.winners}W / ${ww.without.losers}L of ${ww.without.n}</span></div></div>
        </div><div class="ex-verdict">→ creatives with <b>${esc(humanize(ww.value))}</b> ${verdict} here.</div>`;
      }
      html += `<table class="ex-table"><thead><tr><th>${esc(r.matched.field_label)}</th><th>ads</th><th>win</th><th>lose</th><th>win&nbsp;rate</th></tr></thead><tbody>` +
        (r.breakdown || []).map((b) => `<tr><td>${esc(humanize(b.value))}</td><td>${b.n}</td><td class="ex-w">${b.winners}</td><td class="ex-l">${b.losers}</td><td><b>${b.win_rate}%</b></td></tr>`).join("") +
        `</tbody></table>`;
      ans.innerHTML = html;
    }
  } else { ans.innerHTML = ""; }
  const sg = r.signals || { wins: [], fails: [] };
  const list = (arr) => arr.length ? arr.map((s) => `<div class="ex-sig"><span class="ex-sig-v">${esc(humanize(s.value))}</span> <span class="muted small">${esc(s.field.replace(/_/g, " "))}</span> <span class="ex-sig-n">${s.winners}W / ${s.losers}L</span></div>`).join("") : `<div class="muted small">not enough data yet</div>`;
  $("#ex-signals").innerHTML = `<div class="ex-signals-grid">
    <div><div class="ex-sig-head good">What's winning</div>${list(sg.wins)}</div>
    <div><div class="ex-sig-head bad">What's failing</div>${list(sg.fails)}</div>
  </div>`;
}

function csRenderFormula(preset) {
  if (!preset || !preset.length) { $("#cs-formula").innerHTML = `<div class="cs-panel"><div class="muted small">Not enough analyzed creatives to codify a formula yet.</div></div>`; return; }
  const rows = preset.map((p) => {
    const opts = (p.options || []).map((o) => `<option value="${esc(o)}" ${o === csFormulaValue(p.field, p.value) ? "selected" : ""}>${esc(humanize(o))}</option>`).join("");
    const edgeCls = p.edge >= 40 ? "strong" : p.edge > 0 ? "ok" : "weak";
    return `<tr>
      <td class="fp-label">${esc(p.label)}<span class="fp-group">${esc(CS_GROUP_LABEL[p.group] || p.group)}</span></td>
      <td><select class="fp-val" data-field="${esc(p.field)}">${opts}</select></td>
      <td class="fp-edge"><span class="edge ${edgeCls}">winners ${p.winners_pct}% · losers ${p.losers_pct}%</span></td>
    </tr>`;
  }).join("");
  $("#cs-formula").innerHTML =
    `<div class="cs-panel">
      <div class="cs-panel-head"><span class="cs-panel-title">Winning formula</span>
        <span class="muted small">codified by contrasting winners vs losers · edit a value to override the Locked parts below</span></div>
      <table class="formula-table"><tbody>${rows}</tbody></table>
    </div>`;
  $$(".fp-val").forEach((sel) => sel.addEventListener("change", () => {
    cs.overrides[sel.dataset.field] = sel.value;
    csRenderCards(cs.studio.cards);
  }));
}

function csRenderCards(cards) {
  const tf = cs.typeFilter || "all";
  const keep = (c) => tf === "all" || (c.creative_type || "image") === tf;
  const html = CS_CAT_ORDER.map((k) => {
    const list = (cards[k] || []).filter(keep);
    if (!list.length) return "";
    return `<div class="cs-cat">
      <div class="cs-cat-head"><span class="cat-dot ${CATEGORY_DOTS[k] || ""}"></span>
        <span class="cat-title">${esc(CS_CAT_LABEL[k] || k)}</span><span class="cs-mode">${esc(list[0].mode)}</span></div>
      ${list.map(csCard).join("")}</div>`;
  }).join("");
  $("#cs-cards").innerHTML = html || `<div class="muted">No ${tf === "all" ? "" : tf + " "}creatives to build from.</div>`;
  $$(".cs-card").forEach(csWireCard);
  $$(".cs-thumb-play").forEach((b) => b.addEventListener("click", (e) => {
    e.preventDefault();
    const w = b.closest(".cs-thumb-wrap");
    if (w) openPreview(w.dataset.ad, w.dataset.type, w.dataset.url, w.dataset.poster);
  }));
}

function csCard(card) {
  const isVid = card.creative_type === "video";
  const thumbSrc = isVid ? (card.creative_poster || card.creative_url) : card.creative_url;
  const thumb = thumbSrc
    ? `<div class="cs-thumb-wrap" data-ad="${esc(card.ad_name)}" data-type="${esc(card.creative_type || "")}" data-url="${esc(card.creative_url || "")}" data-poster="${esc(card.creative_poster || "")}" title="${isVid ? "Play video" : "View"}">
         <img class="cs-thumb" src="${esc(thumbSrc)}" loading="lazy" alt="" />
         ${isVid ? '<button class="cs-thumb-play" title="Play video">▶</button>' : '<button class="cs-thumb-play zoom" title="View">⤢</button>'}
       </div>`
    : `<div class="cs-thumb empty">no creative</div>`;
  const partsHtml = ["attention", "conversion", "format", "look"].map((g) => {
    const ps = card.parts.filter((p) => p.group === g);
    if (!ps.length) return "";
    return `<div class="cs-pgroup"><div class="cs-pgroup-label">${esc(CS_GROUP_LABEL[g])}</div>${ps.map(csPart).join("")}</div>`;
  }).join("");
  const d = card.description || {};
  const drow = (k, v) => v ? `<div class="cs-desc-row"><span class="cs-desc-k">${k}</span><span class="cs-desc-v">${esc(v)}</span></div>` : "";
  const desc = (d.headline || d.sub_headline || d.subtext || d.cta || d.visual)
    ? `<details class="cs-desc" open>
         <summary class="cs-desc-title">Original creative</summary>
         ${drow("Headline", d.headline)}${drow("Sub-headline", d.sub_headline)}${drow("Subtext", d.subtext)}${drow("CTA", d.cta)}${drow("Visual", d.visual)}
       </details>` : "";
  return `<div class="cs-card" data-ad="${esc(card.ad_name)}">
    <div class="cs-card-creative">${thumb}<div class="cs-card-name">${esc(card.ad_name)}</div></div>
    <div class="cs-card-body">
      ${desc}
      ${(isVid && card.video) ? csVideoKnobs(card) : `<div class="cs-parts">${partsHtml}</div>`}
      <div class="cs-prompt-wrap">
        <div class="cs-prompt-head"><span>Prompt</span><button class="cs-copy">Copy</button></div>
        <textarea class="cs-prompt" rows="${isVid ? 8 : 5}" readonly></textarea>
      </div>
    </div>
  </div>`;
}

function csPart(p) {
  const label = `<span class="cs-part-label">${esc(p.label)}</span>`;
  if (p.control === "locked") {
    return `<div class="cs-part" data-key="${esc(p.key)}" data-control="locked" data-field="${esc(p.field || "")}">
      ${label}<span class="cs-chip locked" data-tip="Locked to the winning formula. Edit the formula above to change it.">🔒 <span class="cs-chip-val">${esc(humanize(csFormulaValue(p.field, p.value)))}</span></span></div>`;
  }
  if (p.control === "recommended") {
    const opts = (p.options || []).map((o) => `<option value="${esc(o)}" ${o === p.value ? "selected" : ""}>${esc(humanize(o))}</option>`).join("");
    return `<div class="cs-part" data-key="${esc(p.key)}" data-control="recommended">
      ${label}<select class="cs-chip rec" data-tip="Recommended (the winning value) — switch if you like.">${opts}</select></div>`;
  }
  const btns = (p.options || []).map((o, i) => `<button class="cs-opt ${i === 0 ? "active" : ""}" data-val="${esc(o)}">${esc(humanize(o))}</button>`).join("");
  return `<div class="cs-part" data-key="${esc(p.key)}" data-control="freeform">${label}<div class="cs-opts">${btns}</div></div>`;
}

function csFindCard(adName) {
  for (const k in cs.studio.cards) {
    const c = (cs.studio.cards[k] || []).find((x) => x.ad_name === adName);
    if (c) return c;
  }
  return null;
}

function csWireCard(el) {
  const card = csFindCard(el.dataset.ad);
  if (!card) return;
  $$(".cs-part[data-control='freeform']", el).forEach((part) => {
    $$(".cs-opt", part).forEach((btn) => btn.addEventListener("click", () => {
      $$(".cs-opt", part).forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      csAssemble(el, card);
    }));
  });
  $$(".cs-part[data-control='recommended'] select", el).forEach((sel) => sel.addEventListener("change", () => csAssemble(el, card)));
  const aa = el.querySelector(".cs-antiai");
  if (aa) aa.addEventListener("change", () => csAssemble(el, card));
  $$(".cs-vk", el).forEach((c) => c.addEventListener(c.tagName === "SELECT" ? "change" : "input", () => csAssemble(el, card)));
  $(".cs-copy", el).addEventListener("click", () => {
    navigator.clipboard.writeText($(".cs-prompt", el).value);
    const b = $(".cs-copy", el), t = b.textContent; b.textContent = "Copied ✓"; setTimeout(() => (b.textContent = t), 1200);
  });
  csAssemble(el, card);
}

function csCurrentValues(el, card) {
  const v = {};
  card.parts.forEach((p) => {
    const part = el.querySelector(`.cs-part[data-key="${p.key}"]`);
    if (!part) { v[p.key] = p.value; return; }
    const control = part.dataset.control;
    if (control === "locked") v[p.key] = csFormulaValue(p.field, p.value);
    else if (control === "recommended") v[p.key] = part.querySelector("select").value;
    else { const a = part.querySelector(".cs-opt.active"); v[p.key] = a ? a.dataset.val : (p.options[0] || ""); }
  });
  return v;
}

function csAssemble(el, card) {
  if (card.creative_type === "video" && card.video) {
    const v = csVideoValues(el, card);
    const aa = el.querySelector(".cs-antiai");
    $(".cs-prompt", el).value = csVideoPrompt(v, cs.client, card, !!(aa && aa.checked));
  } else {
    $(".cs-prompt", el).value = csPrompt(csCurrentValues(el, card), cs.client, card);
  }
}

// translate schema values into actual visual direction so the brief reads like a brief, not keywords
const CS_VIS = {
  hook: {
    "product_hero": "the product as the hero — shown large and central, sharply lit on a clean background",
    "UGC_testimonial": "an authentic user-generated feel, as if a real customer shot it on their phone",
    "talking_head": "a single person speaking straight to camera",
    "day_in_life": "a slice-of-life moment of the product fitting into someone's day",
    "routine/GRWM": "a get-ready / routine the product slots into",
    "demo/how_to": "a clear step-by-step demo of the product in use",
    "myth_busting": "a myth-vs-fact framing that corrects a common misconception",
    "founder_story": "a personal, founder-to-camera story",
    "expert_explainer": "an expert explaining the value with authority",
    "meme/trend": "a native meme/trend format that feels organic in the feed",
    "comparison": "a side-by-side comparison layout",
    "before_after": "a clear before-and-after split",
    "graphic_card": "a bold graphic card driven by big typography and simple shapes",
  },
  visual: {
    "face": "a person's face featured prominently, warm and making eye contact",
    "hands_only": "just a pair of hands interacting with the product",
    "body_no_face": "a person shown from the body, face out of frame",
    "full_body": "a full-body shot of a person using the product",
    "multiple_people": "a small, relatable group of people",
  },
  aesthetic: {
    "raw_UGC": "a raw, unpolished phone-shot look with natural light",
    "polished_UGC": "a UGC feel but cleanly shot and colour-corrected",
    "clean_wellness": "a calm, clean wellness aesthetic — soft light, lots of whitespace",
    "clinical": "a precise, clinical look that signals efficacy and trust",
    "cozy_home": "a warm, cozy in-home setting",
    "mainstream_retail": "a bright, friendly mainstream-retail look — approachable and mass-market, not luxury or clinical",
    "luxury": "a premium, refined look with elegant contrast and restraint",
    "minimalist": "a minimalist composition with generous negative space",
    "colorful_playful": "a bold, colourful, playful style",
    "editorial": "a polished editorial / magazine style",
    "corporate": "a clean, corporate style",
    "meme_native": "a scrappy, meme-native style that blends into the feed",
  },
  claim: {
    "save_money": "saving money", "save_time": "saving time", "convenience": "everyday convenience",
    "quality": "superior quality", "performance": "better performance", "beauty": "looking your best",
    "health/wellness": "health and wellbeing", "safety/security": "safety and peace of mind",
    "status": "status and confidence", "entertainment": "fun and entertainment",
  },
  headline: {
    "benefit_led": "lead the headline with the core benefit",
    "problem_solution": "open on the pain point, then resolve it",
    "offer_led": "lead with the offer up front", "social_proof": "lead with social proof",
    "educational": "teach something useful first", "comparison": "frame it as a comparison",
    "testimonial": "use a customer's own words", "routine_integration": "show it fitting a routine",
    "authority_led": "lead with authority / expertise", "urgency_led": "lead with urgency",
  },
  offer: {
    "discount": "a discount", "free_trial": "a free trial", "free_quote": "a free quote",
    "bundle": "a bundle deal", "subscription": "a subscription offer", "limited_time": "a limited-time offer",
    "guarantee": "a money-back guarantee", "price_anchor": "a price-anchored deal",
  },
  proof: {
    "number": "a hard number or stat", "review/rating": "star ratings or reviews",
    "testimonial": "a customer testimonial", "customer_count": "a customer count",
    "expert": "an expert endorsement", "certification": "a certification badge",
    "demo": "a quick demo", "before_after": "a before / after", "comparison": "a direct comparison",
  },
};
const CS_LAYOUT = {
  "headline top": "set the headline across the top", "headline bottom": "anchor the headline along the bottom",
  "centered overlay": "center the copy as an overlay", "minimal text": "keep on-image text minimal",
  "left-aligned block": "set the copy in a left-aligned block",
};
const CS_GFX = {
  "product hero": "feature the product itself as a hero element", "before / after": "use a before-and-after device",
  "badge / seal": "add a badge or trust seal", "icon callouts": "use small icon callouts for key points",
  "lifestyle scene": "place it in a real lifestyle scene", "data / stat callout": "highlight one big data/stat callout",
};

function csPrompt(v, client, card) {
  const H = humanize;
  const ph = (map, key) => (map[key] || (key ? H(key) : "")).trim();
  const desc = (card && card.description) || {};
  const mode = ((card && card.mode) || "").toLowerCase();
  const out = [];

  // 1) the make + composition
  let scene = `Design a social ad for ${client} built on ${ph(CS_VIS.hook, v.hook)}`;
  if (v.visual === "none") scene += ", with no people in frame — let the product and graphics carry it";
  else if (CS_VIS.visual[v.visual]) scene += `, featuring ${CS_VIS.visual[v.visual]}`;
  out.push(scene + ".");

  // 2) ground it in the actual creative this card came from
  if (desc.visual) {
    out.push((mode.startsWith("keep") || mode.startsWith("scale"))
      ? `This one is winning — keep its core idea and vary only the look. It currently shows: ${desc.visual}`
      : `Starting point to improve on — the current creative shows: ${desc.visual}`);
  }

  // 3) art direction + brand
  const colour = v.color === "brand palette" ? `${client}'s own brand palette` : `a ${H(v.color)} palette`;
  out.push(`Art direction: ${ph(CS_VIS.aesthetic, v.aesthetic)}, in ${colour}, using ${client}'s typography.`);

  // 4) message
  out.push(`Message: ${ph(CS_VIS.headline, v.headline)}, built around ${ph(CS_VIS.claim, v.claim)}.`);

  // 5) conversion: offer + proof
  const conv = [];
  if (v.offer && v.offer !== "none") conv.push(`make the offer unmissable — ${ph(CS_VIS.offer, v.offer)}`);
  if (v.proof && v.proof !== "none") conv.push(`reinforce trust with ${ph(CS_VIS.proof, v.proof)}`);
  if (conv.length) out.push(conv.join("; ").replace(/^./, (c) => c.toUpperCase()) + ".");

  // 6) layout / look knobs
  const lay = [];
  if (v.text_placement) lay.push(ph(CS_LAYOUT, v.text_placement));
  if (v.tagline && v.tagline !== "no tagline") lay.push(`add a ${H(v.tagline)}`);
  if (v.graphics) lay.push(ph(CS_GFX, v.graphics));
  if (lay.filter(Boolean).length) out.push(`Layout: ${lay.filter(Boolean).join("; ")}.`);

  // 7) copy + CTA
  out.push(`Write fresh, specific headline and subhead copy (no placeholder text) and one clear call-to-action button.`);
  let prompt = out.join(" ").replace(/\s+/g, " ").replace(/\s+\./g, ".").trim();

  // 8) ground it in the knowledge base — the brand/legal non-negotiables win over everything above
  const f = (cs.foundation || "").trim();
  if (f) {
    prompt += `\n\nNon-negotiable brand & compliance rules from ${client}'s knowledge base — every one must hold (use only approved colors, claims and wording; apply any required FDA disclaimer/asterisk):\n${f}`;
  }
  return prompt;
}

// videos are briefed differently from images: a shot synopsis + one realistic motion + a UGC
// camera spec + a basic dialogue line, plus an optional anti-AI realism block. Same brand
// foundation appended at the end.
const CS_LIGHT = {
  "raw_UGC": "warm soft diffused indoor light", "polished_UGC": "soft natural window light",
  "clean_wellness": "bright, soft, even daylight", "clinical": "clean, even, slightly cool studio light",
  "cozy_home": "warm, soft, diffused indoor light", "mainstream_retail": "bright, warm, friendly daylight",
  "luxury": "moody, low-key directional light", "minimalist": "flat, even, near-shadowless light",
  "colorful_playful": "bright, punchy, even light", "editorial": "controlled, directional studio light",
  "corporate": "clean, even office light", "meme_native": "flat phone-camera indoor light",
};
const CS_ANTI_AI = "Anti-AI realism rules: render this as genuine camera footage, never CGI or animation. " +
  "No warping, rippling, or wobbling at frame edges. No floating, extra, or detaching limbs, fingers, or objects. " +
  "No melting, morphing, or smearing — surfaces stay solid and hold their shape. No duplicated, merged, or background " +
  "faces, and no face clearly visible or recognizable at any point. Hair, fabric, liquid, and steam move with correct " +
  "physical weight, gravity, and momentum — they settle, they do not drift or float. Keep skin true-to-life with visible " +
  "pores, fine lines, and slight natural imperfection — no plastic smoothing, no airbrushing, no uncanny glow. Hands keep " +
  "exactly five fingers with natural joints and proportions. Any product label or on-pack text stays legible and stable, " +
  "never garbled, warping, or shifting between frames. Lighting and shadows stay physically consistent from first frame to " +
  "last, with no blown-out windows and no impossible highlights. The background must feel real and lived-in with natural " +
  "clutter and imperfections — never sterile, glossy, or built from repeating patterns. Keep object identity, scale, and " +
  "colour consistent across the entire clip.";

const CS_VID_OPTS = {
  format_type: ["ugc_selfie", "ugc_product_demo", "talking_head", "founder_creator", "testimonial", "how_to_tutorial", "infographic_motion_graphic", "screen_recording", "product_showcase", "meme_trend", "text_listicle"],
  aspect_ratio: ["9:16", "4:5", "1:1", "16:9"],
  hook: ["problem", "question", "benefit", "visual_demo", "pattern_interrupt", "offer", "stat"],
  pace: ["slow", "moderate", "fast"],
  audio_type: ["voiceover", "talking_head", "trending_audio", "music", "asmr_sound", "silent_captions"],
  angle: ["problem_solution", "benefit_led", "offer_led", "social_proof", "comparison", "urgency"],
  core_benefit: ["save_money", "save_time", "convenience", "quality", "performance", "beauty", "health/wellness", "safety/security", "status", "entertainment", "other"],
  emotional_driver: ["relief", "trust", "confidence", "fomo", "aspiration", "curiosity", "comfort", "desire"],
};
const csIsInfographic = (t) => /infographic|text_listicle|screen_recording/.test(t || "");
function csVideoSelect(field, val) {
  const opts = (CS_VID_OPTS[field] || []).map((o) => `<option value="${esc(o)}" ${o === val ? "selected" : ""}>${esc(humanize(o))}</option>`).join("");
  return `<select class="cs-vk" data-k="${field}">${opts}</select>`;
}
function csVideoKnobs(card) {
  const vd = card.video || {};
  const f = (label, ctrl) => `<label class="cs-vfield"><span>${label}</span>${ctrl}</label>`;
  const txt = (k) => `<input class="cs-vk" data-k="${k}" type="text" value="${esc(vd[k] || "")}" />`;
  const grp = (label, html) => `<div class="cs-vgroup"><div class="cs-pgroup-label">${esc(label)}</div><div class="cs-vgrid">${html}</div></div>`;
  return `<div class="cs-vknobs">
    ${grp("Format", f("Type", csVideoSelect("format_type", vd.format_type)) + f("Length (s)", `<input class="cs-vk" data-k="duration_sec" type="number" min="1" max="60" step="1" value="${Math.round(vd.duration_sec || 6)}" />`) + f("Aspect", csVideoSelect("aspect_ratio", vd.aspect_ratio)))}
    ${grp("Hook & pace", f("Hook", csVideoSelect("hook", vd.hook)) + f("Pace", csVideoSelect("pace", vd.pace)) + f("Audio", csVideoSelect("audio_type", vd.audio_type)))}
    ${grp("Subject", f("Setting", txt("setting")) + f("Characters", txt("characters")) + f("Motion", txt("motion")))}
    ${grp("Message", f("Angle", csVideoSelect("angle", vd.angle)) + f("Benefit", csVideoSelect("core_benefit", vd.core_benefit)) + f("Emotion", csVideoSelect("emotional_driver", vd.emotional_driver)) + f("Claim", txt("specific_claim")))}
    <label class="cs-antiai-row"><input type="checkbox" class="cs-antiai" checked /> <b>Anti-AI realism rules</b> <span class="muted small">live-action only (auto-off for infographic)</span></label>
  </div>`;
}
function csVideoValues(el, card) {
  const v = Object.assign({}, card.video || {});
  $$(".cs-vk", el).forEach((c) => { v[c.dataset.k] = c.value; });
  v.scenes = (card.video || {}).scenes || [];
  return v;
}
function csCardOffer(card) {
  const p = (card.parts || []).find((x) => x.key === "offer");
  const val = p ? (p.value || "") : "";
  return (val && val !== "none") ? humanize(val) : "";
}

// the structured video brief: FORMAT / ANTI-AI / SETTING / CHARACTERS / SCENE 1..n / DIALOGUE / CTA
function csVideoPrompt(v, client, card, antiAI) {
  const H = humanize;
  const info = csIsInfographic(v.format_type);
  const len = Math.round(v.duration_sec || 6);
  const lines = [];
  lines.push(`FORMAT — ${H(v.format_type)} · ${len}s · ${v.aspect_ratio || "9:16"} · ${H(v.pace)} pace`);
  if (antiAI && !info) lines.push(`ANTI-AI — ${CS_ANTI_AI}`);
  lines.push(`SETTING — ${v.setting || (info ? "on-screen graphics, no real location" : "—")}`);
  if (!info && v.characters && v.characters.toLowerCase().trim() !== "none") lines.push(`CHARACTERS — ${v.characters}`);
  const scenes = (v.scenes && v.scenes.length) ? v.scenes : [{ t: `0-${len}s`, action: v.motion || "single continuous product shot" }];
  scenes.forEach((s, i) => lines.push(`SCENE ${i + 1} (${s.t || ""}) — ${info ? "animated card — " : ""}${s.action || ""}`));
  const silent = H(v.audio_type) === "silent captions";
  lines.push(`DIALOGUE / VO — one short, natural ${silent ? "on-screen caption" : "spoken line"} leading with ${H(v.core_benefit)}${v.specific_claim ? `: "${v.specific_claim}"` : ""}. Write fresh copy in ${client}'s voice.`);
  const offer = csCardOffer(card);
  lines.push(`MESSAGE — ${H(v.angle)}, driving ${H(v.emotional_driver)}${offer ? `; offer: ${offer}` : ""}.`);
  const cta = (card.description || {}).cta || "the offer";
  lines.push(`CTA — "${cta}"`);
  lines.push(info
    ? `STYLE — clean animated typography, data and brand graphics in ${client}'s palette; crisp legible text, no AI artifacts in the type; no watermarks.`
    : `STYLE — authentic UGC, handheld iPhone back camera, fixed framing with a subtle natural shake, ${v.aspect_ratio || "9:16"}, true-to-life skin and material texture with visible pores and grain, candid and unstaged, in ${client}'s palette; no on-screen text other than the offer/CTA, no logos or watermarks except the product.`);
  let prompt = lines.join("\n");
  const f = (cs.foundation || "").trim();
  if (f) prompt += `\n\nNon-negotiable brand & compliance rules from ${client}'s knowledge base — every one must hold (approved colours, claims and wording; apply any required disclaimer):\n${f}`;
  return prompt;
}

init();
csInit();
