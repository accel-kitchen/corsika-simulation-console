/* CORSIKA 8 Console — フロントエンド */
(() => {
  "use strict";

  // file:// で開いたときはローカルサーバを直接指す（server.py は CORS を許可している）
  const API = location.protocol === "file:" ? "http://127.0.0.1:8765" : "";
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
  const OPT = Object.fromEntries(C8_OPTIONS.map(o => [o.key, o]));
  const NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/;

  const PLOT_KINDS = [
    ["long", "縦方向発達 N(X)"], ["footprint", "地表の足跡"], ["ldf", "横方向分布"],
    ["energyloss", "エネルギー損失 dE/dX"], ["production", "生成点プロファイル"],
    ["interactions", "最初の相互作用"], ["shower3d", "3D（発達部分に寄る）"],
    ["shower3d_full", "3D 全体図（注入点〜地表）"],
  ];
  const PLOT_SPECIES = [["photon", "光子"], ["em", "e⁻ + e⁺"], ["muon", "μ±"], ["hadron", "ハドロン"]];
  const DEFAULT_KINDS = ["long", "footprint", "ldf", "shower3d_full"];

  const state = {
    online: false, env: null, runs: [], running: new Set(), queued: new Set(),
    selected: null, logOffset: 0, logTimer: null, runsTimer: null,
    expanded: new Set(), lastLogStatus: null, presets: [],
    compare: new Set(), plotMsg: {}, notified: new Set(), grep: "",
  };

  // ------------------------------------------------------------ helpers
  const esc = s => String(s ?? "").replace(/[&<>"']/g, c =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const pad = n => String(n).padStart(2, "0");
  const nowName = () => { const d = new Date(); return `run_${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}`; };
  const randSeed = () => { const a = new Uint32Array(1); crypto.getRandomValues(a); return a[0]; };
  const fmtE = g => g == null || !isFinite(g) ? "—"
    : g >= 1e9 ? `${+(g / 1e9).toPrecision(3)} EeV` : g >= 1e6 ? `${+(g / 1e6).toPrecision(3)} PeV`
      : g >= 1e3 ? `${+(g / 1e3).toPrecision(3)} TeV` : `${+g.toPrecision(3)} GeV`;
  const fmtDur = s => !isFinite(s) ? "—" : s < 60 ? `${Math.round(s)} 秒`
    : s < 3600 ? `${Math.round(s / 60)} 分` : s < 86400 ? `${(s / 3600).toFixed(1)} 時間` : `${(s / 86400).toFixed(1)} 日`;
  const fmtBytes = b => b == null ? "—" : b >= 1e9 ? `${(b / 1e9).toFixed(2)} GB`
    : b >= 1e6 ? `${(b / 1e6).toFixed(1)} MB` : b >= 1e3 ? `${(b / 1e3).toFixed(0)} KB` : `${b} B`;
  const parseRuntime = s => {
    if (s == null || s === "") return null;
    if (typeof s === "number") return s;
    const m = String(s).match(/^(\d+):(\d+):(\d+(?:\.\d+)?)$/);
    return m ? (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3]) : (isFinite(Number(s)) ? Number(s) : null);
  };

  async function api(path, opt = {}) {
    const r = await fetch(API + path, { cache: "no-store", ...opt });
    let j = {};
    try { j = await r.json(); } catch { /* 本文なし */ }
    if (!r.ok) throw new Error(j.error || `${r.status} ${r.statusText}`);
    return j;
  }
  const postJSON = (p, b) => api(p, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b ?? {}) });

  // ------------------------------------------------------------ form build
  function buildPdgSelect() {
    const sel = $("#opt-pdg-select");
    sel.innerHTML = C8_PDG_CHOICES.map(c => `<option value="${c.pdg}">${esc(c.label)}</option>`).join("")
      + `<option value="">その他（直接入力）</option>`;
    sel.value = "2212";
    sel.addEventListener("change", () => { if (sel.value !== "") $("#opt-pdg").value = sel.value; update(); });
    $("#opt-pdg").addEventListener("input", () => {
      const v = $("#opt-pdg").value;
      sel.value = C8_PDG_CHOICES.some(c => String(c.pdg) === v) ? v : "";
    });
  }

  function fieldHTML(o) {
    const id = `opt-${o.key}`;
    const lab = `<label for="${id}">${esc(o.label)}${o.unit ? ` <span class="unit">${esc(o.unit)}</span>` : ""}${(o.min != null || o.max != null) ? ` <span class="range">${o.min ?? "−∞"}〜${o.max ?? "∞"}</span>` : ""}</label>`;
    const help = o.help ? `<small class="help">${esc(o.help)}</small>` : "";
    if (o.type === "flag") return `<div class="field"><label class="chk"><input type="checkbox" id="${id}" data-key="${o.key}"> ${esc(o.label)}</label>${help}</div>`;
    if (o.type === "choice") return `<div class="field">${lab}<select id="${id}" data-key="${o.key}">${o.choices.map(c => `<option${c === o.default ? " selected" : ""}>${esc(c)}</option>`).join("")}</select>${help}</div>`;
    const a = [`type="number"`, `id="${id}"`, `data-key="${o.key}"`, `step="${o.type === "int" ? 1 : "any"}"`, `value="${o.default ?? ""}"`];
    if (o.min != null) a.push(`min="${o.min}"`);
    if (o.max != null) a.push(`max="${o.max}"`);
    return `<div class="field">${lab}<input ${a.join(" ")}>${help}</div>`;
  }

  function buildGroups() {
    for (const g of ["physics", "cuts", "thin"])
      $(`#group-${g} .grid`).innerHTML = C8_OPTIONS.filter(o => o.ui !== "manual" && o.group === g).map(fieldHTML).join("");
  }

  function buildPlotPanel() {
    $("#plot-kinds").innerHTML = PLOT_KINDS.map(([k, l]) =>
      `<label class="chk"><input type="checkbox" class="pk" value="${k}"${DEFAULT_KINDS.includes(k) ? " checked" : ""}> ${esc(l)}</label>`).join("");
    $("#plot-species").innerHTML = PLOT_SPECIES.map(([k, l]) =>
      `<label class="chk"><input type="checkbox" class="ps" value="${k}"${k !== "hadron" ? " checked" : ""}> ${esc(l)}</label>`).join("");
  }

  const PLOT_DEFAULTS = {
    "p-fp": 97, "p-rmin": 1, "p-bins": 13, "p-minc": 3, "p-dpi": 140, "p-w": 8.6,
    "p-h": 5, "p-mmin": 6, "p-mmax": 24, "p-alpha": 0.6, "p-elev": 16, "p-azim": -58,
    "p-trails": 250, "p-zmax": "", "p-longxlo": "", "p-longxhi": "",
  };

  function resetPlotOptions() {
    for (const [id, v] of Object.entries(PLOT_DEFAULTS)) { const el = $("#" + id); if (el) el.value = v; }
    $("#p-longy").value = "log"; $("#p-ldfy").value = "log"; $("#p-ldfx").value = "log";
    $("#p-fmt").value = "png"; $("#p-csv").checked = false;
    $$(".pk").forEach(c => c.checked = DEFAULT_KINDS.includes(c.value));
    $$(".ps").forEach(c => c.checked = c.value !== "hadron");
  }

  /** プロット設定を集める（E-1〜E-10）。空欄は送らない＝サーバ側の既定にまかせる。 */
  function plotOptions() {
    const num = id => { const v = $("#" + id).value.trim(); return v === "" ? null : Number(v); };
    const o = {};
    const kinds = $$(".pk").filter(c => c.checked).map(c => c.value);
    const species = $$(".ps").filter(c => c.checked).map(c => c.value);
    if (kinds.length) o.plots = kinds;
    if (species.length) o.species = species;
    const map = {
      footprint_percentile: "p-fp", ldf_rmin: "p-rmin", ldf_bins: "p-bins",
      ldf_min_count: "p-minc", dpi: "p-dpi", width: "p-w", height: "p-h",
      marker_min: "p-mmin", marker_max: "p-mmax", alpha: "p-alpha",
      elev: "p-elev", azim: "p-azim", zmax: "p-zmax", trails: "p-trails",
    };
    for (const [k, id] of Object.entries(map)) { const v = num(id); if (v != null && isFinite(v)) o[k] = v; }
    o.long_yscale = $("#p-longy").value;
    o.ldf_yscale = $("#p-ldfy").value;
    o.ldf_xscale = $("#p-ldfx").value;
    o.format = $("#p-fmt").value;
    if ($("#p-csv").checked) o.csv = true;
    const lo = num("p-longxlo"), hi = num("p-longxhi");
    if (lo != null && hi != null && lo < hi) o.long_xlim = [lo, hi];
    return o;
  }

  // ------------------------------------------------------------ presets (F-11)
  function renderPresets() {
    $("#presets").innerHTML = state.presets.map((p, i) =>
      `<button type="button" class="preset" data-i="${i}"><b>${esc(p.label)}</b><small>${esc(p.note || "")}</small></button>`).join("")
      || `<span class="muted small">プリセットがありません</span>`;
  }

  function applyPreset(p) {
    for (const o of C8_OPTIONS) {
      if (o.ui === "manual") continue;
      const el = $(`#opt-${o.key}`); if (!el) continue;
      if (o.type === "flag") el.checked = false; else el.value = o.default ?? "";
    }
    const q = p.params || {};
    if ("pdg" in q) { setMode("pmode", "pdg"); $("#opt-pdg").value = q.pdg; $("#opt-pdg-select").value = C8_PDG_CHOICES.some(c => String(c.pdg) === String(q.pdg)) ? String(q.pdg) : ""; }
    if ("Z" in q) { setMode("pmode", "nucleus"); $("#opt-Z").value = q.Z; if (q.A != null) $("#opt-A").value = q.A; }
    if ("energy" in q) { setMode("emode", "single"); $("#opt-energy").value = q.energy; }
    if ("energy_range" in q) { setMode("emode", "range"); $("#opt-energy-lo").value = q.energy_range[0]; $("#opt-energy-hi").value = q.energy_range[1]; $("#opt-eslope").value = q.eslope ?? -1; }
    $("#opt-zenith").value = q.zenith ?? 0;
    $("#opt-azimuth").value = q.azimuth ?? 0;
    $("#opt-nevent").value = q.nevent ?? 1;
    if (q.seed != null) $("#opt-seed").value = q.seed;
    if (q.verbosity) $("#opt-verbosity").value = q.verbosity;
    const skip = ["pdg", "Z", "A", "energy", "energy_range", "eslope", "zenith", "azimuth", "nevent", "seed", "verbosity"];
    for (const [k, v] of Object.entries(q)) {
      if (skip.includes(k)) continue;
      const el = $(`#opt-${k}`); if (!el) continue;
      if (el.type === "checkbox") el.checked = !!v; else el.value = v;
      if (el.closest("details")) el.closest("details").open = true;
    }
    update();
  }

  async function savePreset() {
    const { params, errors } = collect();
    if (errors.length) return alert("設定にエラーがあるので保存できません:\n" + errors.join("\n"));
    const label = prompt("プリセットの名前は？", "自作 " + (state.presets.length + 1));
    if (!label) return;
    const note = prompt("ひとこと説明（空でも可）", "") || "";
    delete params.seed;   // 種はプリセットに含めない
    const next = state.presets.concat([{ id: label, label, note, params }]);
    try { const j = await postJSON("/api/presets", { presets: next }); state.presets = j.presets; renderPresets(); }
    catch (e) { alert(e.message); }
  }

  async function managePresets() {
    if (!state.presets.length) return alert("プリセットがありません");
    const list = state.presets.map((p, i) => `${i + 1}. ${p.label}`).join("\n");
    const s = prompt(`消したいプリセットの番号（カンマ区切り）:\n\n${list}`, "");
    if (!s) return;
    const del = new Set(s.split(",").map(x => parseInt(x.trim(), 10) - 1).filter(n => n >= 0));
    const next = state.presets.filter((_, i) => !del.has(i));
    try { const j = await postJSON("/api/presets", { presets: next }); state.presets = j.presets; renderPresets(); }
    catch (e) { alert(e.message); }
  }

  // ------------------------------------------------------------ modes
  function setMode(name, value) {
    const r = document.querySelector(`input[name="${name}"][value="${value}"]`);
    if (r) { r.checked = true; syncModes(); }
  }
  function syncModes() {
    const pm = document.querySelector('input[name="pmode"]:checked').value;
    $("#pmode-pdg").hidden = pm !== "pdg";
    $("#pmode-nucleus").hidden = pm !== "nucleus";
    const em = document.querySelector('input[name="emode"]:checked').value;
    $("#emode-single").hidden = em !== "single";
    $("#emode-range").hidden = em !== "range";
    $("#batch-fields").hidden = !$("#batch-on").checked;
  }

  // ------------------------------------------------------------ collect & validate
  function check(el, o, errors, label) {
    const s = el.value.trim(); const x = s === "" ? NaN : Number(s);
    let bad = null;
    if (!isFinite(x)) bad = `${label}: 数値を入れてください`;
    else if (o.type === "int" && x !== Math.trunc(x)) bad = `${label}: 整数にしてください`;
    else if (o.min != null && x < o.min) bad = `${label}: ${o.min} 以上にしてください`;
    else if (o.max != null && x > o.max) bad = `${label}: ${o.max} 以下にしてください`;
    el.classList.toggle("invalid", !!bad);
    if (bad) errors.push(bad);
    return { s, x, ok: !bad };
  }

  function collect() {
    const p = {}, errors = [];
    const pm = document.querySelector('input[name="pmode"]:checked').value;
    if (pm === "pdg") { const r = check($("#opt-pdg"), OPT.pdg, errors, "PDG コード"); if (r.ok) p.pdg = r.x; }
    else {
      const z = check($("#opt-Z"), OPT.Z, errors, "Z"), a = check($("#opt-A"), OPT.A, errors, "A");
      if (z.ok) p.Z = z.x; if (a.ok) p.A = a.x;
    }
    const em = document.querySelector('input[name="emode"]:checked').value;
    if (em === "single") {
      const r = check($("#opt-energy"), OPT.energy, errors, "一次エネルギー");
      if (r.ok && r.x <= 0) { errors.push("一次エネルギー: 正の値にしてください"); $("#opt-energy").classList.add("invalid"); }
      else if (r.ok) p.energy = r.s;
    } else {
      const lo = check($("#opt-energy-lo"), OPT.energy_range, errors, "下限");
      const hi = check($("#opt-energy-hi"), OPT.energy_range, errors, "上限");
      if (lo.ok && hi.ok) {
        if (lo.x <= 0 || hi.x <= 0) errors.push("エネルギー範囲: 正の値にしてください");
        else if (lo.x >= hi.x) { errors.push("エネルギー範囲: 下限 < 上限 にしてください"); $("#opt-energy-hi").classList.add("invalid"); }
        else p.energy_range = [lo.s, hi.s];
      }
      const es = check($("#opt-eslope"), OPT.eslope, errors, "eslope"); if (es.ok) p.eslope = es.s;
    }
    const zn = check($("#opt-zenith"), OPT.zenith, errors, "天頂角"); if (zn.ok && zn.x !== 0) p.zenith = zn.s;
    const az = check($("#opt-azimuth"), OPT.azimuth, errors, "方位角"); if (az.ok && az.x !== 0) p.azimuth = az.s;
    const ne = check($("#opt-nevent"), OPT.nevent, errors, "本数"); if (ne.ok) p.nevent = ne.x;
    const sd = check($("#opt-seed"), OPT.seed, errors, "乱数種"); if (sd.ok) p.seed = sd.x;
    if ($("#opt-verbosity").value !== "info") p.verbosity = $("#opt-verbosity").value;
    if ($("#opt-compress").checked) p.compress = true;
    if ($("#opt-disable_interaction_histograms").checked) p.disable_interaction_histograms = true;

    for (const o of C8_OPTIONS) {
      if (o.ui === "manual") continue;
      const el = $(`#opt-${o.key}`); if (!el) continue;
      if (o.type === "flag") { if (el.checked) p[o.key] = true; continue; }
      if (o.type === "choice") { if (el.value !== o.default) p[o.key] = el.value; continue; }
      const r = check(el, o, errors, o.label);
      if (r.ok && r.x !== o.default) p[o.key] = r.s;
    }

    const name = $("#opt-name").value.trim();
    const batch = $("#batch-on").checked;
    if (!NAME_RE.test(name)) { errors.push("実行名: 英数字と _ . - で 64 文字以内にしてください"); $("#opt-name").classList.add("invalid"); }
    else $("#opt-name").classList.remove("invalid");
    if (batch) {
      const c = Number($("#batch-count").value);
      if (!isFinite(c) || c < 1 || c > 200 || c !== Math.trunc(c)) errors.push("バッチの本数: 1〜200 の整数にしてください");
      const s0 = Number($("#batch-seed").value);
      if (!isFinite(s0) || s0 < 0) errors.push("開始の種: 0 以上にしてください");
      if (Number($("#batch-step").value) === 0) errors.push("種の刻み: 0 以外にしてください");
      const w = Math.max(3, String(c).length);
      const first = `${name}_${String(1).padStart(w, "0")}`;
      if (state.runs.some(r => r.name === first)) errors.push(`実行名: 「${first}」が既にあります`);
    } else if (NAME_RE.test(name) && state.runs.some(r => r.name === name)) {
      errors.push(`実行名: 「${name}」は既にあります`); $("#opt-name").classList.add("invalid");
    }
    return { params: p, name, errors, batch };
  }

  // ------------------------------------------------------------ command & estimate
  function cmdString(params, name, batch) {
    const parts = [];
    for (const o of C8_OPTIONS) {
      if (!(o.key in params)) continue;
      const v = params[o.key];
      if (o.type === "flag") parts.push(o.flag);
      else if (o.type === "float2") parts.push(`${o.flag} ${v[0]} ${v[1]}`);
      else parts.push(`${o.flag} ${v}`);
    }
    const lines = []; let cur = "";
    for (const t of parts) { if ((cur + " " + t).length > 68 && cur) { lines.push(cur); cur = t; } else cur = cur ? `${cur} ${t}` : t; }
    if (cur) lines.push(cur);
    const body = lines.map(l => `  ${l} \\`).join("\n");
    const base = `apptainer run --bind $(pwd):$(pwd) corsika8-icrc2025.sif \\\n${body}`;
    if (!batch) return `cd ~/corsika8 && mkdir -p runs\n${base}\n  -f $(pwd)/runs/${name || "<名前>"}`;
    const c = $("#batch-count").value, s0 = $("#batch-seed").value, st = $("#batch-step").value;
    return `cd ~/corsika8 && mkdir -p runs\nfor i in $(seq 1 ${c}); do\n  s=$(( ${s0} + (i-1)*${st} ))\n${base.split("\n").map(l => "  " + l).join("\n")}\n    -s "$s" -f "$(pwd)/runs/${name || "<名前>"}_$(printf '%03d' "$i")"\ndone`;
  }

  function estimate(params, batch) {
    const E = params.energy != null ? Number(params.energy) : (params.energy_range ? Number(params.energy_range[0]) : NaN);
    const N = params.nevent || 1;
    if (!isFinite(E) || E <= 0) return "";
    const emcut = params.emcut != null ? Number(params.emcut) : 0.0005;
    let s = 14 * Math.pow(E / 1e3, 1.1) * N;
    if (emcut > 0.0005) s *= Math.pow(0.0005 / emcut, 0.5);
    let msg = `1 本あたり約 ${fmtDur(s)}`;
    if (batch) {
      const c = Number($("#batch-count").value) || 1;
      const conc = state.env?.max_concurrent || 1;
      msg += ` × ${c} 本 ÷ 同時 ${conc} = 全体で約 ${fmtDur(s * c / conc)}`;
    }
    if (params.energy_range) msg += "（範囲の下限で見積り。実際はもっとかかる）";
    return msg + " — 1 TeV=14 秒、100 TeV=39 分の実測から外挿";
  }

  function update() {
    syncModes();
    const { params, name, errors, batch } = collect();
    $("#cmd").textContent = cmdString(params, name, batch);
    $("#estimate").textContent = estimate(params, batch);
    const eb = $("#errors");
    eb.hidden = errors.length === 0;
    eb.innerHTML = errors.length ? `<ul>${errors.map(e => `<li>${esc(e)}</li>`).join("")}</ul>` : "";
    $("#run").disabled = !state.online || errors.length > 0;
    $("#run").textContent = batch ? "まとめて実行" : "実行";
    return { params, name, errors, batch };
  }

  // ------------------------------------------------------------ env / status
  function setPill(id, cls, text) { const el = $(id); el.className = `pill ${cls}`; el.textContent = text; }

  function renderFixed(fc) {
    if (!fc) return;
    const JP = {
      atmosphere: "大気モデル", magnetic_field: "地磁気", refractive_index: "屈折率",
      profile_binning: "プロファイルのビン幅", radio_observers: "電波観測点", radio_window: "電波の時間窓",
    };
    $("#fixed-grid").innerHTML = Object.entries(JP)
      .filter(([k]) => fc[k]).map(([k, jp]) => `<div><dt>${esc(jp)}</dt><dd>${esc(fc[k])}</dd></div>`).join("");
  }

  async function checkEnv() {
    try {
      state.env = await api("/api/env");
      state.online = true;
      setPill("#pill-server", "ok", "サーバ接続中");
      setPill("#pill-sif", state.env.sif_exists ? "ok" : "bad",
        state.env.sif_exists ? `.sif ${(state.env.sif_size / 1e9).toFixed(2)} GB` : ".sif 無し");
      const ap = String(state.env.apptainer || "");
      setPill("#pill-apptainer", /version/i.test(ap) ? "ok" : "bad", ap.replace("apptainer version", "apptainer") || "apptainer ?");
      const d = state.env.disk;
      if (d) {
        const lowSpace = d.free < 5e9;
        setPill("#pill-disk", lowSpace ? "warn" : "", `空き ${fmtBytes(d.free)} · runs ${fmtBytes(state.env.runs_size)}`);
      }
      $("#batch-conc").textContent = `${state.env.max_concurrent} 本まで同時`;
      renderFixed(state.env.fixed_conditions);
      $("#banner-offline").hidden = true;
    } catch {
      state.online = false; state.env = null;
      setPill("#pill-server", "bad", "サーバ未接続");
      setPill("#pill-sif", "", ".sif ?"); setPill("#pill-apptainer", "", "apptainer ?");
      setPill("#pill-disk", "", "ディスク ?");
      $("#banner-offline").hidden = false;
    }
    update();
  }

  // ------------------------------------------------------------ runs table
  const PDG_NAME = { 2212: "陽子", 22: "光子", 11: "電子", "-11": "陽電子", 13: "μ−", "-13": "μ+", 12: "νe", 14: "νμ", 15: "τ", 16: "ντ" };
  const EL = ["", "H", "He", "Li", "Be", "B", "C", "N", "O", "F", "Ne", "Na", "Mg", "Al", "Si", "P", "S", "Cl", "Ar", "K", "Ca", "Sc", "Ti", "V", "Cr", "Mn", "Fe"];

  function parseArgs(args) {
    const o = { primary: "—", E: null, Erange: null, zenith: 0 };
    if (!args) return o;
    const t = String(args).split(/\s+/);
    for (let i = 0; i < t.length; i++) {
      const k = t[i], v = t[i + 1];
      if (k === "-p" || k === "--pdg") o.primary = PDG_NAME[v] ? `${PDG_NAME[v]} (${v})` : `PDG ${v}`;
      else if (k === "-Z") o.Z = +v; else if (k === "-A") o.A = +v;
      else if (k === "-E" || k === "--energy") o.E = Number(v);
      else if (k === "--energy_range") o.Erange = [Number(v), Number(t[i + 2])];
      else if (k === "-z" || k === "--zenith") o.zenith = Number(v);
    }
    if (o.Z != null) o.primary = `${EL[o.Z] || "Z=" + o.Z}${o.A ? "-" + o.A : ""} 核`;
    return o;
  }

  const statusLabel = s => ({ running: "実行中", queued: "順番待ち", done: "完了", failed: "失敗", cancelled: "中止", unknown: "不明" }[s] || s);

  function renderRuns() {
    const tb = $("#runs tbody"), runs = state.runs;
    $("#runs-empty").hidden = runs.length > 0;
    const nRun = runs.filter(r => r.status === "running").length;
    const nQ = runs.filter(r => r.status === "queued").length;
    $("#runs-meta").textContent = `${runs.length} 件${nRun ? ` · 実行中 ${nRun}` : ""}${nQ ? ` · 順番待ち ${nQ}` : ""}`;
    $("#compare").disabled = state.compare.size < 2;
    $("#compare").textContent = state.compare.size >= 2 ? `選択した ${state.compare.size} 件を比較` : "選択したものを比較";

    tb.innerHTML = runs.map(r => {
      const a = parseArgs(r.args);
      const E = a.E != null ? fmtE(a.E) : (a.Erange ? `${fmtE(a.Erange[0])}〜${fmtE(a.Erange[1])}` : "—");
      let rt = r.runtime ? fmtDur(parseRuntime(r.runtime))
        : (r.status === "running" && r.started ? fmtDur((Date.now() - Date.parse(r.started)) / 1000) + "…" : "—");
      if (r.status === "running" && r.progress) {
        const pct = Math.round(100 * r.progress.current / Math.max(r.progress.total, 1));
        rt = `<div class="prog"><span class="bar"><i style="width:${pct}%"></i></span>${r.progress.current}/${r.progress.total}</div>`;
      }
      const pc = r.particles ? `${r.particles.total.toLocaleString()} <span class="muted small">(em ${r.particles.em.toLocaleString()} / μ ${r.particles.muon.toLocaleString()})</span>` : "—";
      const canPlot = r.status === "done" || (!r.console && r.status !== "running");
      const canDel = r.console && !["running", "queued"].includes(r.status);
      const n = esc(r.name);
      const ops = [
        r.console ? `<button type="button" class="btn small" data-op="log" data-name="${n}">ログ</button>` : "",
        `<button type="button" class="btn small" data-op="plot" data-name="${n}" ${canPlot ? "" : "disabled"}>${r.plots.length ? "再生成" : "プロット"}</button>`,
        r.plots.length ? `<button type="button" class="btn small ok" data-op="show" data-name="${n}">${state.expanded.has(r.name) ? "閉じる" : "表示"}</button>` : "",
        r.params ? `<button type="button" class="btn small" data-op="rerun" data-name="${n}" title="この設定をフォームに読み込む">再実行</button>` : "",
        canPlot ? `<a class="btn small" href="${API}/api/runs/${encodeURIComponent(r.name)}/download" download>DL</a>` : "",
        r.console ? `<button type="button" class="btn small" data-op="note" data-name="${n}">メモ</button>` : "",
        ["running", "queued"].includes(r.status) && r.console ? `<button type="button" class="btn small danger" data-op="cancel" data-name="${n}">中止</button>` : "",
        canDel ? `<button type="button" class="btn small danger" data-op="del" data-name="${n}">削除</button>` : "",
      ].join("");
      const notes = r.notes || r.tags?.length
        ? `<div class="notes-cell">${esc(r.notes || "")}${r.tags?.length ? `<div class="tags">${r.tags.map(t => `<span class="tag">${esc(t)}</span>`).join("")}</div>` : ""}</div>` : "";
      let row = `<tr class="${state.selected === r.name ? "sel" : ""}" data-name="${n}">
        <td class="cb"><input type="checkbox" data-op="cmp" data-name="${n}" ${state.compare.has(r.name) ? "checked" : ""} ${canPlot ? "" : "disabled"}></td>
        <td><span class="mono">${n}</span>${r.console ? "" : ' <span class="muted small">手動</span>'}${notes}</td>
        <td>${esc(a.primary)}</td><td>${E}</td><td>${a.zenith}°</td>
        <td class="mono">${r.seed ?? "—"}</td>
        <td><span class="st ${esc(r.status)}">${statusLabel(r.status)}</span></td>
        <td>${rt}</td><td>${pc}</td><td class="mono small">${fmtBytes(r.size_bytes)}</td>
        <td><div class="ops">${ops}</div></td></tr>`;
      if (state.expanded.has(r.name)) {
        const figs = r.plots.filter(f => /\.(png|svg)$/.test(f)).map(f =>
          `<figure><img src="${API}/api/runs/${encodeURIComponent(r.name)}/plots/${f}?t=${Date.now()}" alt="${f}" loading="lazy"><figcaption>${f}</figcaption></figure>`).join("");
        const others = r.plots.filter(f => !/\.(png|svg)$/.test(f));
        const msg = state.plotMsg[r.name] ? `<p class="plot-msg">${esc(state.plotMsg[r.name])}</p>` : "";
        const fc = r.fixed_conditions || {};
        row += `<tr class="expand"><td colspan="11">
          ${msg}
          <div class="notes-edit">
            <textarea data-note-for="${n}" placeholder="この実行のメモ（何のために回したか）">${esc(r.notes || "")}</textarea>
            <input type="text" class="taginput" data-tag-for="${n}" placeholder="タグ（カンマ区切り）" value="${esc((r.tags || []).join(", "))}">
            <button type="button" class="btn small" data-op="savenote" data-name="${n}">保存</button>
          </div>
          <div class="plots">${figs || '<span class="muted">画像はまだありません</span>'}</div>
          ${others.length ? `<p class="muted small">ほか: ${others.map(f => `<a href="${API}/api/runs/${encodeURIComponent(r.name)}/plots/${f}" download>${esc(f)}</a>`).join(" · ")}</p>` : ""}
          <p class="muted small" style="margin:10px 0 0">${esc(r.args || "")}</p>
          <p class="fixed-inline">固定条件: ${esc(fc.atmosphere || "")} / B = ${esc(fc.magnetic_field || "")}</p>
        </td></tr>`;
      }
      return row;
    }).join("");
  }

  function maybeNotify() {
    if (!$("#notify").checked) return;
    for (const r of state.runs) {
      if (!r.console || state.notified.has(r.name)) continue;
      if (["done", "failed", "cancelled"].includes(r.status) && state.running.has(r.name) === false
        && state.notifyWatch?.has(r.name)) {
        state.notified.add(r.name);
        const body = `${r.name}: ${statusLabel(r.status)}`;
        if (window.Notification && Notification.permission === "granted") new Notification("CORSIKA 8", { body });
        else document.title = `● ${body}`;
      }
    }
  }

  async function refreshRuns() {
    if (!state.online) return;
    try {
      const j = await api("/api/runs");
      state.runs = j.runs || [];
      state.running = new Set(j.running || []);
      state.queued = new Set(j.queued || []);
      renderRuns(); syncCancelButton(); maybeNotify(); update();
    } catch { /* 次の周期で */ }
  }

  const syncCancelButton = () =>
    $("#cancel").disabled = !(state.selected && (state.running.has(state.selected) || state.queued.has(state.selected)));

  // ------------------------------------------------------------ log
  function selectJob(name) {
    state.selected = name; state.logOffset = 0; state.lastLogStatus = null;
    $("#log").textContent = ""; $("#log-name").textContent = name;
    $("#log-dl").href = `${API}/api/runs/${encodeURIComponent(name)}/log/download`;
    renderRuns(); syncCancelButton(); pollLog(true);
  }

  async function pollLog(force) {
    clearTimeout(state.logTimer);
    if (!state.selected || !state.online) return;
    try {
      const g = state.grep ? `&grep=${encodeURIComponent(state.grep)}` : "";
      const j = await api(`/api/runs/${encodeURIComponent(state.selected)}/log?offset=${state.grep ? 0 : state.logOffset}${g}`);
      const box = $("#log");
      if (j.filtered) {
        box.textContent = j.data || "（一致する行がありません）";
        state.logOffset = j.offset;
      } else if (j.data) {
        box.textContent += j.data; state.logOffset = j.offset;
        if ($("#autoscroll").checked) box.scrollTop = box.scrollHeight;
      }
      const wasRunning = state.lastLogStatus === "running";
      state.lastLogStatus = j.status;
      if (j.status === "running") state.logTimer = setTimeout(() => pollLog(), 1000);
      else if (wasRunning) refreshRuns();
    } catch (e) {
      $("#log").textContent += `\n[console] ログ取得に失敗: ${e.message}\n`;
    }
  }

  // ------------------------------------------------------------ actions
  async function startRun() {
    const { params, name, errors, batch } = update();
    if (errors.length) return;
    const btn = $("#run"); btn.disabled = true;
    const msg = $("#run-msg"); msg.className = "msg"; msg.textContent = "起動中…";
    state.notifyWatch = state.notifyWatch || new Set();
    if ($("#notify").checked && window.Notification && Notification.permission === "default")
      try { await Notification.requestPermission(); } catch { }
    try {
      if (batch) {
        const j = await postJSON("/api/runs/batch", {
          base: name, params,
          count: Number($("#batch-count").value),
          seed_start: Number($("#batch-seed").value),
          seed_step: Number($("#batch-step").value),
        });
        j.names.forEach(n => state.notifyWatch.add(n));
        msg.className = "msg ok"; msg.textContent = `${j.names.length} 本を投入: ${j.names[0]} …`;
        selectJob(j.names[0]);
      } else {
        await postJSON("/api/runs", { name, params });
        state.notifyWatch.add(name);
        msg.className = "msg ok"; msg.textContent = `開始: ${name}`;
        selectJob(name);
      }
      await refreshRuns();
      $("#opt-name").value = nowName();
      $("#opt-seed").value = randSeed();
      update();
    } catch (e) {
      msg.className = "msg bad"; msg.textContent = e.message; btn.disabled = false;
    }
  }

  async function cancelRun(name = state.selected) {
    if (!name || !confirm(`「${name}」を中止しますか？`)) return;
    try { await postJSON(`/api/runs/${encodeURIComponent(name)}/cancel`); await refreshRuns(); pollLog(true); }
    catch (e) { alert(e.message); }
  }

  async function deleteRun(name) {
    const r = state.runs.find(x => x.name === name);
    if (!confirm(`「${name}」を完全に削除します。\n出力（${fmtBytes(r?.size_bytes)}）とログが消え、元に戻せません。\n\n続けますか？`)) return;
    try {
      const j = await postJSON(`/api/runs/${encodeURIComponent(name)}/delete`, { confirm: name });
      state.compare.delete(name); state.expanded.delete(name);
      if (state.selected === name) { state.selected = null; $("#log").textContent = ""; $("#log-name").textContent = ""; }
      await refreshRuns(); await checkEnv();
      $("#run-msg").className = "msg"; $("#run-msg").textContent = `削除しました（${fmtBytes(j.freed_bytes)} 解放）`;
    } catch (e) { alert(e.message); }
  }

  async function makePlots(name, btn) {
    if (btn) { btn.disabled = true; btn.textContent = "生成中…"; }
    try {
      const j = await postJSON(`/api/runs/${encodeURIComponent(name)}/plot`, { options: plotOptions() });
      state.plotMsg[name] = j.ok ? "" : `失敗:\n${j.stderr || j.stdout || "(出力なし)"}`;
      state.expanded.add(name);
    } catch (e) { state.plotMsg[name] = `失敗: ${e.message}`; state.expanded.add(name); }
    await refreshRuns();
  }

  async function comparePlots() {
    const names = Array.from(state.compare);
    if (names.length < 2) return;
    const out = $("#compare-out");
    out.innerHTML = `<section class="card wide"><div class="card-h"><h2>比較</h2><span class="muted">生成中…</span></div></section>`;
    const tag = "cmp_" + names.map(n => n.slice(0, 10)).join("-").replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 60);
    try {
      const j = await postJSON("/api/plots", { names, outdir: tag, options: plotOptions() });
      const figs = j.files.filter(f => /\.(png|svg)$/.test(f)).map(f =>
        `<figure><img src="${API}/api/runs/${encodeURIComponent(tag)}/plots/${f}?compare=1&t=${Date.now()}" alt="${f}"><figcaption>${f}</figcaption></figure>`).join("");
      out.innerHTML = `<section class="card wide">
        <div class="card-h"><h2>比較 — ${names.map(esc).join(" vs ")}</h2>
        <button type="button" class="btn small" id="cmp-close">閉じる</button></div>
        ${j.ok ? "" : `<p class="plot-msg">${esc(j.stderr || j.stdout)}</p>`}
        <div class="plots">${figs || '<span class="muted">画像がありません</span>'}</div></section>`;
      $("#cmp-close").addEventListener("click", () => { out.innerHTML = ""; });
      out.scrollIntoView({ behavior: "smooth", block: "start" });
    } catch (e) {
      out.innerHTML = `<section class="card wide"><p class="plot-msg">比較に失敗: ${esc(e.message)}</p></section>`;
    }
  }

  async function saveNote(name) {
    const ta = document.querySelector(`textarea[data-note-for="${CSS.escape(name)}"]`);
    const ti = document.querySelector(`input[data-tag-for="${CSS.escape(name)}"]`);
    if (!ta) return;
    const tags = (ti?.value || "").split(",").map(s => s.trim()).filter(Boolean);
    try { await postJSON(`/api/runs/${encodeURIComponent(name)}/notes`, { notes: ta.value, tags }); await refreshRuns(); }
    catch (e) { alert(e.message); }
  }

  function rerun(name) {
    const r = state.runs.find(x => x.name === name);
    if (!r?.params) return alert("この実行には設定が記録されていません");
    applyPreset({ params: r.params });
    $("#opt-seed").value = randSeed();       // 種は振り直す
    $("#opt-name").value = nowName();
    update();
    $("#form").scrollIntoView({ behavior: "smooth", block: "start" });
    $("#run-msg").className = "msg"; $("#run-msg").textContent = `${name} の設定を読み込みました（種は振り直し）`;
  }

  function onRunsClick(e) {
    const cb = e.target.closest('input[data-op="cmp"]');
    if (cb) {
      if (cb.checked) state.compare.add(cb.dataset.name); else state.compare.delete(cb.dataset.name);
      renderRuns(); return;
    }
    const b = e.target.closest("button[data-op]"); if (!b) return;
    const name = b.dataset.name;
    ({
      log: () => selectJob(name), plot: () => makePlots(name, b),
      show: () => { state.expanded.has(name) ? state.expanded.delete(name) : state.expanded.add(name); renderRuns(); },
      cancel: () => cancelRun(name), del: () => deleteRun(name), rerun: () => rerun(name),
      savenote: () => saveNote(name),
      note: () => { state.expanded.add(name); renderRuns(); document.querySelector(`textarea[data-note-for="${CSS.escape(name)}"]`)?.focus(); },
    }[b.dataset.op] || (() => { }))();
  }

  async function copyCmd() {
    const text = $("#cmd").textContent;
    try { await navigator.clipboard.writeText(text); }
    catch { const ta = document.createElement("textarea"); ta.value = text; document.body.appendChild(ta); ta.select(); document.execCommand("copy"); ta.remove(); }
    const b = $("#copy"), t = b.textContent; b.textContent = "コピーしました"; setTimeout(() => (b.textContent = t), 1200);
  }

  // ------------------------------------------------------------ init
  async function init() {
    buildPdgSelect(); buildGroups(); buildPlotPanel();
    $("#opt-name").value = nowName();
    $("#opt-seed").value = randSeed();
    $("#reseed").addEventListener("click", () => { $("#opt-seed").value = randSeed(); update(); });
    $("#form").addEventListener("input", update);
    $("#form").addEventListener("change", update);
    $("#form").addEventListener("submit", e => e.preventDefault());
    $("#batch-on").addEventListener("change", update);
    $$("#batch-count, #batch-seed, #batch-step").forEach(el => el.addEventListener("input", update));
    $("#run").addEventListener("click", startRun);
    $("#cancel").addEventListener("click", () => cancelRun());
    $("#copy").addEventListener("click", copyCmd);
    $("#runs").addEventListener("click", onRunsClick);
    $("#compare").addEventListener("click", comparePlots);
    $("#plot-reset").addEventListener("click", resetPlotOptions);
    $("#preset-save").addEventListener("click", savePreset);
    $("#preset-manage").addEventListener("click", managePresets);
    $("#presets").addEventListener("click", e => {
      const b = e.target.closest(".preset"); if (b) applyPreset(state.presets[+b.dataset.i]);
    });
    let grepTimer;
    $("#log-grep").addEventListener("input", e => {
      clearTimeout(grepTimer);
      grepTimer = setTimeout(() => { state.grep = e.target.value.trim(); state.logOffset = 0; pollLog(true); }, 350);
    });
    $("#log-clear").addEventListener("click", () => {
      $("#log-grep").value = ""; state.grep = ""; state.logOffset = 0; $("#log").textContent = ""; pollLog(true);
    });
    document.addEventListener("visibilitychange", () => { if (!document.hidden) document.title = "CORSIKA 8 Console"; });

    update();
    await checkEnv();
    try { state.presets = (await api("/api/presets")).presets; } catch { state.presets = window.C8_PRESETS || []; }
    renderPresets();
    await refreshRuns();
    state.runsTimer = setInterval(async () => { if (!state.online) await checkEnv(); await refreshRuns(); }, 3000);
    setInterval(checkEnv, 30000);
  }

  document.addEventListener("DOMContentLoaded", init);
})();
