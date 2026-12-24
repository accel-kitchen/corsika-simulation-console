/* CORSIKA 8 Console — フロントエンド */
(() => {
  "use strict";

  // サーバは同じ画面からの呼び出ししか受け付けない。file:// で開いたときはコマンド生成器として動く
  const API = "";
  const IS_FILE = location.protocol === "file:";
  const README_URL = "https://github.com/accel-kitchen/corsika-simulation-console#readme";
  const LONG_RUN_SEC = 3600;   // これを超える見込みなら実行前に確認する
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
    autoName: "", drafts: {}, plotting: new Set(), logSeq: 0,
  };

  // ------------------------------------------------------------ helpers
  const esc = s => String(s ?? "").replace(/[&<>"']/g, c =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const pad = n => String(n).padStart(2, "0");
  const nowName = () => { const d = new Date(); return `run_${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`; };
  const nameUsed = n => state.runs.some(r => r.name === n || r.name === `${n}_001`);
  /** 日時から作る実行名。既にある名前とは重ならないようにする。 */
  function freshName() {
    const base = nowName(); let n = base;
    for (let i = 2; nameUsed(n); i++) n = `${base}_${i}`;
    return n;
  }
  function setAutoName() { state.autoName = $("#opt-name").value = freshName(); }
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
    if (IS_FILE) throw new Error("サーバ経由で開いていません");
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
    $("#p-fmt").value = "png"; $("#p-lang").value = "en"; $("#p-csv").checked = false;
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
    o.lang = $("#p-lang").value;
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
    // 手書きの欄も、書かれていなければ既定に戻す（前の設定を引きずらない）
    $("#opt-verbosity").value = q.verbosity || "info";
    $("#opt-compress").checked = !!q.compress;
    $("#opt-disable_interaction_histograms").checked = !!q.disable_interaction_histograms;
    const skip = ["pdg", "Z", "A", "energy", "energy_range", "eslope", "zenith", "azimuth", "nevent", "seed",
      "verbosity", "compress", "disable_interaction_histograms"];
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

  /** 1 回の実行にかかる秒数の目安。計算できなければ NaN。 */
  function estimateSeconds(params) {
    const P = 1.1, cost = e => 14 * Math.pow(e / 1e3, P);
    let s = NaN;
    if (params.energy != null) s = cost(Number(params.energy));
    else if (params.energy_range) {
      // dN/dE ∝ E^g で選ばれるので、E^P の平均で見積もる
      const [lo, hi] = params.energy_range.map(Number), g = Number(params.eslope ?? -1);
      const integ = k => Math.abs(k + 1) < 1e-9 ? Math.log(hi / lo) : (Math.pow(hi, k + 1) - Math.pow(lo, k + 1)) / (k + 1);
      s = 14 * Math.pow(1e3, -P) * integ(g + P) / integ(g);
    }
    if (!(s > 0) || !isFinite(s)) return NaN;
    // 光や電子で始まるシャワーは、同じエネルギーの陽子より時間がかかる（1〜3 TeV の実測で約 1.5 倍）
    if ([22, 11, -11].includes(Number(params.pdg))) s *= 1.5;
    const emcut = params.emcut != null ? Number(params.emcut) : 0.0005;
    if (emcut > 0.0005) s *= Math.pow(0.0005 / emcut, 0.5);
    return s * (params.nevent || 1);
  }

  /** 全部終わるまでの見込み。{ sec, text } */
  function estimate(params, batch) {
    const one = estimateSeconds(params);
    if (!isFinite(one)) return { sec: NaN, text: "" };
    const N = params.nevent || 1;
    let sec = one, text = N > 1 ? `シャワー ${N} 本の合計で約 ${fmtDur(one)}` : `約 ${fmtDur(one)}`;
    if (batch) {
      const c = Number($("#batch-count").value) || 1;
      const conc = Math.min(state.env?.max_concurrent || 1, c);
      sec = one * Math.ceil(c / conc);
      text = `1 回あたり${text} × ${c} 回（同時 ${conc}）= 全体で約 ${fmtDur(sec)}`;
    }
    return { sec, text: `${text}${params.energy_range ? "（エネルギーの分布から見積り）" : ""} — 1 TeV=14 秒、100 TeV=39 分の実測から外挿した目安` };
  }

  /**
   * 原子核は、1 核子あたりのエネルギーが -T（高/低エネルギーモデルの切替）を下回ると空気と反応しない。
   * この .sif の低エネルギー側のモデルが原子核を扱わないためで、エラーにならず「完了」になる。
   * 該当するときだけ、知らせる文を返す。陽子と中性子（A=1）は対象外。
   */
  function noShowerWarning(p) {
    const code = Math.abs(p.pdg ?? 0), byCode = code >= 1e9;   // 原子核の PDG コードは 10LZZZAAAI
    const Z = byCode ? Math.floor(code / 1e4) % 1000 : p.Z;
    const A = byCode ? Math.floor(code / 10) % 1000 : p.A;
    const E = p.energy != null ? [p.energy] : p.energy_range;
    if (!(A > 1) || !E) return "";
    const min = A * Number(p.hadronModelTransitionEnergy ?? OPT.hadronModelTransitionEnergy.default);
    if (Number(E[0]) >= min) return "";
    // 表示どおりに入れれば足りるよう、3 桁で切り上げる
    const unit = 10 ** (Math.floor(Math.log10(min)) - 2), need = fmtE(Math.ceil(min / unit) * unit);
    const who = `${EL[Z] || `Z=${Z}`}-${A} 核`;
    const tail = `${who}は約 ${need} より低いと空気との反応が計算されず、エラーも出ないまま「完了」になります。`;
    return Number(E[E.length - 1]) < min ? `この条件ではシャワーが起きません。${tail}`
      : `エネルギー範囲の低い側では、シャワーが起きません。${tail}`;
  }

  function update() {
    syncModes();
    const { params, name, errors, batch } = collect();
    $("#cmd").textContent = cmdString(params, name, batch);
    $("#estimate").textContent = estimate(params, batch).text;
    const eb = $("#errors");
    eb.hidden = errors.length === 0;
    eb.innerHTML = errors.length ? `<ul>${errors.map(e => `<li>${esc(e)}</li>`).join("")}</ul>` : "";
    const warn = noShowerWarning(params), wb = $("#warns");
    if (wb.textContent !== warn) wb.textContent = warn;
    wb.hidden = !warn;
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
      const man = $("#manual-link");
      man.href = state.env.manual ? "/manual.html" : README_URL;
      man.textContent = state.env.manual ? "マニュアル ↗" : "使い方 ↗";
      $("#banner-offline").hidden = true;
      const lack = [!/version/i.test(ap) && "Apptainer", !state.env.sif_exists && "計算プログラム（.sif）",
        !state.env.venv_python && "図を作る Python"].filter(Boolean);
      $("#setup-what").textContent = `${lack.join("、")} が見つかりません。`;
      $("#banner-setup").hidden = !lack.length;
      $("#banner-stale").hidden = !state.env.stale;
    } catch {
      state.online = false; state.env = null;
      setPill("#pill-server", "bad", "サーバ未接続");
      setPill("#pill-sif", "", ".sif ?"); setPill("#pill-apptainer", "", "apptainer ?");
      setPill("#pill-disk", "", "ディスク ?");
      $("#banner-offline").hidden = false;
      $("#banner-setup").hidden = true; $("#banner-stale").hidden = true;
    }
    update();
    window.C8Easy?.render();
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

  /**
   * 表の行を差分で更新する。変わっていない行には触らないので、
   * 書きかけのメモ・フォーカス・表示中の図が定期更新で失われない。
   */
  function syncRows(tb, rows) {
    const have = new Map(Array.from(tb.children).map(tr => [tr.dataset.key, tr]));
    rows.forEach(({ key, html }, i) => {
      let tr = have.get(key);
      have.delete(key);
      if (!tr || tr._html !== html) {
        const t = document.createElement("template");
        t.innerHTML = html;
        const fresh = t.content.firstElementChild;
        fresh.dataset.key = key; fresh._html = html;
        restoreDraft(fresh);
        if (tr) {
          const a = tr.contains(document.activeElement) ? document.activeElement : null;
          const sel = a?.matches("textarea, .taginput") ? [a.selectionStart, a.selectionEnd] : null;
          const again = a && (a.matches("textarea") ? "textarea" : a.matches(".taginput") ? ".taginput"
            : a.dataset.op ? `[data-op="${a.dataset.op}"]` : null);
          tr.replaceWith(fresh);
          const f = again && fresh.querySelector(again);
          if (f) { f.focus({ preventScroll: true }); if (sel) f.setSelectionRange(...sel); }
        }
        tr = fresh;
      }
      if (tb.children[i] !== tr) tb.insertBefore(tr, tb.children[i] || null);
    });
    have.forEach(tr => tr.remove());
  }

  /** 保存前のメモを、作り直した行に戻す。 */
  function restoreDraft(tr) {
    const ta = tr.querySelector("textarea[data-note-for]"); if (!ta) return;
    const d = state.drafts[ta.dataset.noteFor]; if (!d) return;
    ta.value = d.notes; tr.querySelector(".taginput").value = d.tags;
  }

  function onNoteInput(e) {
    const tr = e.target.closest("tr.expand"); if (!tr) return;
    const ta = tr.querySelector("textarea[data-note-for]");
    state.drafts[ta.dataset.noteFor] = { notes: ta.value, tags: tr.querySelector(".taginput").value };
  }

  function renderRuns() {
    const tb = $("#runs tbody"), runs = state.runs;
    $("#runs-empty").hidden = runs.length > 0;
    const nRun = runs.filter(r => r.status === "running").length;
    const nQ = runs.filter(r => r.status === "queued").length;
    $("#runs-meta").textContent = `${runs.length} 件${nRun ? ` · 実行中 ${nRun}` : ""}${nQ ? ` · 順番待ち ${nQ}` : ""}`;
    $("#compare").disabled = state.compare.size < 2;
    $("#compare").textContent = state.compare.size >= 2 ? `選択した ${state.compare.size} 件を比較` : "選択したものを比較";

    syncRows(tb, runs.flatMap(r => {
      const a = parseArgs(r.args);
      const E = a.E != null ? fmtE(a.E) : (a.Erange ? `${fmtE(a.Erange[0])}〜${fmtE(a.Erange[1])}` : "—");
      let rt = r.runtime ? fmtDur(parseRuntime(r.runtime))
        : (r.status === "running" && r.started ? fmtDur((Date.now() - Date.parse(r.started)) / 1000) + "…" : "—");
      if (r.status === "running" && r.progress) {
        const pct = Math.round(100 * r.progress.current / Math.max(r.progress.total, 1));
        rt = `<div class="prog"><span class="bar"><i style="width:${pct}%"></i></span>${r.progress.current}/${r.progress.total}</div>`;
      }
      const nsh = r.particles?.showers > 1 ? `<div class="muted small">シャワー ${r.particles.showers} 本の合計</div>` : "";
      const pc = r.particles ? `${r.particles.total.toLocaleString()} <span class="muted small">(em ${r.particles.em.toLocaleString()} / μ ${r.particles.muon.toLocaleString()})</span>${nsh}` : "—";
      const canPlot = r.status === "done" || (!r.console && r.status !== "running");
      const canDel = r.console && !["running", "queued"].includes(r.status);
      const n = esc(r.name);
      const ops = [
        r.console ? `<button type="button" class="btn small" data-op="log" data-name="${n}">ログ</button>` : "",
        `<button type="button" class="btn small" data-op="plot" data-name="${n}" ${canPlot && !state.plotting.has(r.name) ? "" : "disabled"}>${state.plotting.has(r.name) ? "生成中…" : r.plots.length ? "再生成" : "プロット"}</button>`,
        r.plots.length ? `<button type="button" class="btn small ok" data-op="show" data-name="${n}">${state.expanded.has(r.name) ? "閉じる" : "表示"}</button>` : "",
        r.params ? `<button type="button" class="btn small" data-op="rerun" data-name="${n}" title="この設定をフォームに読み込む">再実行</button>` : "",
        canPlot ? `<a class="btn small" href="${API}/api/runs/${encodeURIComponent(r.name)}/download" download>DL</a>` : "",
        r.console ? `<button type="button" class="btn small" data-op="note" data-name="${n}">メモ</button>` : "",
        ["running", "queued"].includes(r.status) && r.console ? `<button type="button" class="btn small danger" data-op="cancel" data-name="${n}">中止</button>` : "",
        canDel ? `<button type="button" class="btn small danger" data-op="del" data-name="${n}">削除</button>` : "",
      ].join("");
      const notes = r.notes || r.tags?.length
        ? `<div class="notes-cell">${esc(r.notes || "")}${r.tags?.length ? `<div class="tags">${r.tags.map(t => `<span class="tag">${esc(t)}</span>`).join("")}</div>` : ""}</div>` : "";
      const why = r.status === "failed" && r.error ? `<div class="fail-why">${esc(r.error)}</div>` : "";
      const row = `<tr class="${state.selected === r.name ? "sel" : ""}" data-name="${n}">
        <td class="cb"><input type="checkbox" data-op="cmp" data-name="${n}" ${state.compare.has(r.name) ? "checked" : ""} ${canPlot ? "" : "disabled"}></td>
        <td><span class="mono">${n}</span>${r.console ? "" : ' <span class="muted small">手動</span>'}${why}${notes}</td>
        <td>${esc(a.primary)}</td><td>${E}</td><td>${a.zenith}°</td>
        <td class="mono">${r.seed ?? "—"}</td>
        <td><span class="st ${esc(r.status)}">${statusLabel(r.status)}</span></td>
        <td>${rt}</td><td>${pc}</td><td class="mono small">${fmtBytes(r.size_bytes)}</td>
        <td><div class="ops">${ops}</div></td></tr>`;
      const out = [{ key: `r:${r.name}`, html: row }];
      if (state.expanded.has(r.name)) {
        const figs = r.plots.filter(f => /\.(png|svg)$/.test(f)).map(f =>
          `<figure><img src="${API}/api/runs/${encodeURIComponent(r.name)}/plots/${f}?t=${r.plots_version}" alt="${f}"><figcaption>${f}</figcaption></figure>`).join("");
        const others = r.plots.filter(f => !/\.(png|svg)$/.test(f));
        const msg = state.plotMsg[r.name] ? `<p class="plot-msg">${esc(state.plotMsg[r.name])}</p>` : "";
        const fc = r.fixed_conditions || {};
        out.push({ key: `x:${r.name}`, html: `<tr class="expand"><td colspan="11">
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
        </td></tr>` });
      }
      return out;
    }));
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
      // 自動の名前が他の実行とぶつかったら付け直す（手で入れた名前には触らない）
      if ($("#opt-name").value === state.autoName && nameUsed(state.autoName)) setAutoName();
      renderRuns(); syncCancelButton(); maybeNotify(); update();
      window.C8Easy?.render();
    } catch { /* 次の周期で */ }
  }

  const syncCancelButton = () =>
    $("#cancel").disabled = !(state.selected && (state.running.has(state.selected) || state.queued.has(state.selected)));

  // ------------------------------------------------------------ log
  function selectJob(name) {
    state.selected = name; state.logOffset = 0; state.lastLogStatus = null;
    $("#log").textContent = ""; $("#log-name").textContent = name;
    $("#log-dl").href = `${API}/api/runs/${encodeURIComponent(name)}/log/download`;
    renderRuns(); syncCancelButton(); pollLog();
  }

  async function pollLog() {
    clearTimeout(state.logTimer);
    if (!state.selected || !state.online) return;
    const seq = ++state.logSeq, name = state.selected;
    const box = $("#log");
    try {
      const g = state.grep ? `&grep=${encodeURIComponent(state.grep)}` : "";
      const j = await api(`/api/runs/${encodeURIComponent(name)}/log?offset=${state.grep ? 0 : state.logOffset}${g}`);
      if (seq !== state.logSeq) return;   // 待っている間に別のログへ切り替わった
      if (j.filtered) {
        box.textContent = j.data || "（一致する行がありません）";
        state.logOffset = j.offset;
      } else if (j.data) {
        if (state.logOffset === 0) box.textContent = "";
        box.textContent += j.data; state.logOffset = j.offset;
        if ($("#autoscroll").checked) box.scrollTop = box.scrollHeight;
      } else if (state.logOffset === 0) {
        box.textContent = j.status === "queued" ? "（順番待ちです。始まるとここに出ます）" : "（まだ出力がありません）";
      }
      const active = s => s === "running" || s === "queued";
      const wasActive = active(state.lastLogStatus);
      const more = !j.filtered && j.offset < j.size;   // 長いログは分割で届く
      state.lastLogStatus = j.status;
      if (active(j.status) || more) state.logTimer = setTimeout(pollLog, more ? 0 : 1000);
      else if (wasActive) refreshRuns();
    } catch (e) {
      if (seq === state.logSeq) box.textContent += `\n[console] ログ取得に失敗: ${e.message}\n`;
    }
  }

  // ------------------------------------------------------------ actions
  async function startRun() {
    const { params, name, errors, batch } = update();
    if (errors.length) return;
    const est = estimate(params, batch);
    if (est.sec > LONG_RUN_SEC && !confirm(
      `終わるまで約 ${fmtDur(est.sec)} かかる見込みです。\n`
      + (est.sec > 86400 ? "1 日を超えます。エネルギーや本数の入れ間違いではありませんか？\n" : "")
      + "\nこのまま実行しますか？")) return;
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
      setAutoName();
      $("#opt-seed").value = randSeed();
      update();
    } catch (e) {
      msg.className = "msg bad"; msg.textContent = e.message; btn.disabled = false;
    }
  }

  async function cancelRun(name = state.selected) {
    if (!name || !confirm(`「${name}」を中止しますか？`)) return;
    try { await postJSON(`/api/runs/${encodeURIComponent(name)}/cancel`); await refreshRuns(); pollLog(); }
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

  async function makePlots(name) {
    state.plotting.add(name); renderRuns();
    try {
      const j = await postJSON(`/api/runs/${encodeURIComponent(name)}/plot`, { options: plotOptions() });
      state.plotMsg[name] = j.ok ? "" : `失敗:\n${j.stderr || j.stdout || "(出力なし)"}`;
      state.expanded.add(name);
    } catch (e) { state.plotMsg[name] = `失敗: ${e.message}`; state.expanded.add(name); }
    state.plotting.delete(name); renderRuns();
    await refreshRuns();
  }

  async function comparePlots() {
    const names = Array.from(state.compare);
    if (names.length < 2) return;
    const out = $("#compare-out");
    out.innerHTML = `<section class="card wide"><div class="card-h"><h2>比較</h2><span class="muted">生成中…</span></div></section>`;
    let h = 5381; for (const ch of names.join("|")) h = (h * 33 + ch.charCodeAt(0)) >>> 0;
    const tag = "cmp_" + names.join("-").replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 50) + "_" + h.toString(16);
    try {
      const j = await postJSON("/api/plots", { names, outdir: tag, options: plotOptions() });
      const figs = j.files.filter(f => /\.(png|svg)$/.test(f)).map(f =>
        `<figure><img src="${API}/api/runs/${encodeURIComponent(tag)}/plots/${f}?compare=1&t=${Date.now()}" alt="${f}"><figcaption>${f}</figcaption></figure>`).join("");
      const csv = j.files.filter(f => /\.(csv|pdf)$/.test(f)).map(f =>
        `<a href="${API}/api/runs/${encodeURIComponent(tag)}/plots/${f}?compare=1" download>${esc(f)}</a>`).join(" · ");
      out.innerHTML = `<section class="card wide">
        <div class="card-h"><h2>比較 — ${names.map(esc).join(" vs ")}</h2>
        <button type="button" class="btn small" id="cmp-close">閉じる</button></div>
        ${j.ok ? "" : `<p class="plot-msg">${esc(j.stderr || j.stdout)}</p>`}
        <div class="plots">${figs || '<span class="muted">画像がありません</span>'}</div>
        ${csv ? `<p class="muted small">ほか: ${csv}</p>` : ""}</section>`;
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
    try { await postJSON(`/api/runs/${encodeURIComponent(name)}/notes`, { notes: ta.value, tags }); delete state.drafts[name]; await refreshRuns(); }
    catch (e) { alert(e.message); }
  }

  function rerun(name) {
    const r = state.runs.find(x => x.name === name);
    if (!r?.params) return alert("この実行には設定が記録されていません");
    applyPreset({ params: r.params });
    $("#opt-seed").value = randSeed();       // 種は振り直す
    setAutoName();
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
      log: () => selectJob(name), plot: () => makePlots(name),
      show: () => { state.expanded.has(name) ? state.expanded.delete(name) : state.expanded.add(name); renderRuns(); },
      cancel: () => cancelRun(name), del: () => deleteRun(name), rerun: () => rerun(name),
      savenote: () => saveNote(name),
      note: () => { state.expanded.add(name); renderRuns(); document.querySelector(`textarea[data-note-for="${CSS.escape(name)}"]`)?.focus(); },
    }[b.dataset.op] || (() => { }))();
  }

  /** 履歴の該当行を開いて、そこまで移動する（かんたんモードから呼ばれる）。 */
  function showRun(name) {
    state.expanded.add(name); selectJob(name);
    $(`#runs tr[data-name="${CSS.escape(name)}"]`)?.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  async function copyText(text, b) {
    try { await navigator.clipboard.writeText(text); }
    catch {
      // 開いているダイアログの外は選択できないので、ボタンの隣に置く
      const ta = document.createElement("textarea"); ta.value = text; b.after(ta); ta.select(); document.execCommand("copy"); ta.remove();
    }
    b.textContent = "コピーしました"; setTimeout(() => (b.textContent = "コピー"), 1200);
  }

  // ------------------------------------------------------------ 診断
  const DIAG_MARK = { ok: "OK", warn: "注意", bad: "不足" };

  async function runDiag() {
    const dlg = $("#diag"), sum = $("#diag-sum"), again = $("#diag-again");
    if (!dlg.open) dlg.showModal();
    if (again.disabled) return;   // 調べている最中
    again.disabled = true;
    sum.className = "msg"; sum.textContent = "調べています…（はじめは 10 秒ほどかかることがあります）";
    $("#diag-list").innerHTML = ""; $("#diag-ver").textContent = "";
    try {
      const { checks, version } = await api("/api/diag");
      const has = l => checks.some(c => c.level === l);
      sum.className = `msg ${has("bad") ? "bad" : "ok"}`;
      sum.textContent = has("bad") ? "シミュレーションができない問題があります。「不足」から直してください。"
        : has("warn") ? "シミュレーションはできます。「注意」の項目は一部の機能だけに関わります。" : "すべて揃っています。";
      $("#diag-list").innerHTML = checks.map(c => `<li class="${c.level}">
        <span class="mark">${DIAG_MARK[c.level]}</span>
        <div><b>${esc(c.title)}</b><p>${esc(c.detail)}</p>
          ${c.fix.length ? `<p class="how">WSL（Linux）のターミナルで${c.fix.length > 1 ? "、上から順に" : "次を"}実行します。</p>` : ""}
          ${c.fix.map(f => `<div class="fix"><code>${esc(f)}</code><button type="button" class="btn small" data-copy="${esc(f)}">コピー</button></div>`).join("")}
          ${c.link ? `<p><a href="${esc(c.link)}" target="_blank" rel="noopener">くわしい説明 ↗</a></p>` : ""}
        </div></li>`).join("");
      $("#diag-ver").textContent = version ? `コンソールの版: ${version}` : "";
      checkEnv();   // 直したあとなら、画面の警告も消す
    } catch (e) {
      sum.className = "msg bad";
      sum.textContent = state.online ? `調べられませんでした: ${e.message}`
        : "サーバにつながっていないので、調べられません。ターミナルでは ./console.sh doctor で調べられます。";
    }
    again.disabled = false;
  }

  // ------------------------------------------------------------ init
  async function init() {
    buildPdgSelect(); buildGroups(); buildPlotPanel();
    setAutoName();
    $("#opt-seed").value = randSeed();
    $("#reseed").addEventListener("click", () => { $("#opt-seed").value = randSeed(); update(); });
    $("#form").addEventListener("input", update);
    $("#form").addEventListener("change", update);
    $("#form").addEventListener("submit", e => e.preventDefault());
    $("#batch-on").addEventListener("change", update);
    $$("#batch-count, #batch-seed, #batch-step").forEach(el => el.addEventListener("input", update));
    $("#run").addEventListener("click", startRun);
    $("#cancel").addEventListener("click", () => cancelRun());
    $("#copy").addEventListener("click", e => copyText($("#cmd").textContent, e.currentTarget));
    $("#diag-open").addEventListener("click", runDiag);
    $("#setup-open").addEventListener("click", runDiag);
    $("#diag-again").addEventListener("click", runDiag);
    $("#diag-close").addEventListener("click", () => $("#diag").close());
    $("#diag-list").addEventListener("click", e => { const b = e.target.closest("[data-copy]"); if (b) copyText(b.dataset.copy, b); });
    $("#runs").addEventListener("click", onRunsClick);
    $("#runs").addEventListener("input", onNoteInput);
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
      grepTimer = setTimeout(() => { state.grep = e.target.value.trim(); state.logOffset = 0; pollLog(); }, 350);
    });
    $("#log-clear").addEventListener("click", () => {
      $("#log-grep").value = ""; state.grep = ""; state.logOffset = 0; $("#log").textContent = ""; pollLog();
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

  // かんたんモード（easy.js）が使う部品
  window.C8 = {
    state, $, $$, esc, api, postJSON, IS_FILE, LONG_RUN_SEC, fmtE, fmtDur, parseArgs, statusLabel,
    estimateSeconds, randSeed, freshName, cancelRun, refreshRuns, showRun,
  };

  document.addEventListener("DOMContentLoaded", init);
})();
