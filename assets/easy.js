/* かんたんモード — 4 つの質問に答えて実行し、終わったら説明付きの図を出す。
 * サーバとのやり取りや見積りは app.js（window.C8）のものを使う。 */
(() => {
  "use strict";
  const C8 = window.C8;
  const { state, $, $$, esc, fmtE, fmtDur } = C8;

  // ------------------------------------------------------------ 選択肢
  // minTeV: 原子核は 1 核子あたり約 80 GeV を下回ると、この .sif では空気との反応が計算されない
  const PRIMARY = {
    proton: { label: "陽子", note: "宇宙線でいちばん多い粒子", params: { pdg: 2212 } },
    iron: { label: "鉄の原子核", note: "陽子 26 個と中性子 30 個のかたまり", params: { Z: 26, A: 56 }, minTeV: 10 },
    gamma: { label: "光（ガンマ線）", note: "とてもエネルギーの高い光", params: { pdg: 22 } },
  };
  const ENERGY_TEV = [1, 3, 10, 30, 100];
  const ANGLES = [[0, "真上から"], [30, "少し斜め"], [45, "斜め"], [60, "大きく斜め"]];
  const COUNTS = [1, 3, 10];

  // 図と、その見方。many は 2 本以上のときに足す一文
  const FIGS = [
    { file: "shower_3d_full.png", title: "シャワーの全体像",
      text: "上から入ってきた粒子が空気とぶつかり、増えながら地面へ向かう様子です。線が太い所ほど、電気を持つ粒子がたくさん飛んでいます。床の点は、地表に届いた粒子です。",
      many: n => `床の点は ${n} 本分を重ねています。` },
    { file: "shower_footprint.png", title: "地表に届いた粒子の位置",
      text: "地面を真上から見た図です。点の 1 つ 1 つが届いた粒子で、色は種類を表します。十字は、入ってきた粒子がまっすぐ進んだ場合に地面とぶつかる所です。",
      many: n => `${n} 本分を重ねています。` },
    { file: "shower_longitudinal.png", title: "粒子の数の移り変わり",
      text: "横軸は通ってきた空気の量で、右へ行くほど地面に近づきます。山の頂上が、粒子の最も多い所です。縦軸は 1 目盛りごとに 10 倍になるので、少しの高さの差でも数は大きく違います。",
      many: n => `${n} 本の平均です。` },
    { file: "shower_ldf.png", title: "中心からの距離と、粒子の混み具合",
      text: "1 m² の地面に、平均で何個の粒子が届いたかを表します。右へ行くほど中心から遠く、粒子はまばらになります。横軸も縦軸も、1 目盛りごとに 10 倍です。",
      many: n => `${n} 本の平均です。`, need: f => (f.ldf_points || 0) >= 3 },
  ];
  const BOOT_SEC = 9;     // 計算が始まるまでの準備にかかる時間（実測）
  const STEPS = ["準備中", "計算中", "図を作成中", "完了"];

  const easy = {
    current: null,        // 右側に出している実行
    launched: null,       // この画面から最後に始めた実行
    starting: false, reports: {}, loading: new Set(), errors: {},
    mode: "free",         // free: 自分で選ぶ / mission: ミッション（missions.js）
    pace: {},             // 本数の進み方から出した、全体の秒数
    log: { name: null, offset: 0, busy: false },
  };
  const store = {
    get(k) { try { return localStorage.getItem(k); } catch { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch { /* 保存できなくても動く */ } },
  };

  /** 中身が変わったときだけ書き換える（読み込み済みの図やフォーカスを保つ）。 */
  function setHTML(el, html) { if (el._html !== html) { el._html = html; el.innerHTML = html; } }

  // ------------------------------------------------------------ 画面の切り替え
  function setView(view) {
    const isEasy = view === "easy";
    document.body.dataset.view = view;
    $("#view-easy").hidden = !isEasy;
    $("#view-detail").hidden = isEasy;
    $$("#view-switch button").forEach(b => b.setAttribute("aria-pressed", String(b.dataset.view === view)));
    if (isEasy) render();
  }

  /** 「ミッション」と「自分で選ぶ」の切り替え。どちらも、かんたんモードの中の画面。 */
  function setMode(mode) {
    easy.mode = mode; store.set("c8-easy-mode", mode);
    const mission = mode === "mission";
    $("#m-form").hidden = $("#m-result").hidden = !mission;
    $("#e-form").hidden = $("#e-result").hidden = mission;
    $$("#e-mode button").forEach(b => b.setAttribute("aria-pressed", String(b.dataset.mode === mode)));
    render();
  }

  // ------------------------------------------------------------ 質問
  const picked = name => $(`input[name="${name}"]:checked`)?.value;
  const chip = (group, value, title, note, checked, art = "") =>
    `<label class="chip"><input type="radio" name="${group}" value="${value}"${checked ? " checked" : ""}>
      <span class="chip-in">${art}<b>${title}</b><small>${note}</small></span></label>`;
  /** 地面に向かう矢印。天頂角ぶん傾ける。 */
  const arrow = deg => `<svg viewBox="0 0 48 34" aria-hidden="true"><path class="ground" d="M4 31h40"/>
    <g transform="rotate(${deg} 24 31)"><path d="M24 5v25M20.5 25.5 24 30l3.5-4.5"/></g></svg>`;

  function buildForm() {
    $("#e-primary").innerHTML = Object.entries(PRIMARY)
      .map(([k, p]) => chip("e-primary", k, esc(p.label), esc(p.note), k === "proton")).join("");
    $("#e-energy").innerHTML = ENERGY_TEV
      .map(e => chip("e-energy", e, `${e} TeV`, `<span data-est="${e}"></span>`, e === 1)).join("");
    $("#e-angle").innerHTML = ANGLES
      .map(([d, t]) => chip("e-angle", d, `${d}°`, t, d === 0, arrow(d))).join("");
    $("#e-count").innerHTML = COUNTS.map(n => chip("e-count", n, `${n} 本`, n === 1 ? "まずはここから" : "平均が出せる", n === 1)).join("");
  }

  function paramsOf(tev = picked("e-energy")) {
    const p = { ...PRIMARY[picked("e-primary")].params, energy: String(Number(tev) * 1000), nevent: Number(picked("e-count")) };
    const z = Number(picked("e-angle"));
    if (z) p.zenith = String(z);
    return p;
  }
  /** 待ち時間の色分け。1 分以内 / 1 時間以内 / それ以上 */
  const paceClass = sec => sec <= 60 ? "fast" : sec <= C8.LONG_RUN_SEC ? "mid" : "slow";

  /** 計算を始められない理由。無ければ空文字。 */
  function blocked() {
    const v = state.env;
    if (!state.online || !v) return "サーバにつながっていません";
    if (!v.sif_exists) return "計算プログラム（.sif ファイル）が見つかりません。画面の上の「診断」で直し方が分かります";
    if (!/version/i.test(String(v.apptainer || ""))) return "Apptainer が見つかりません。画面の上の「診断」で直し方が分かります";
    if (!v.venv_python || !v.plot_script) return "図を作るための Python が見つかりません。画面の上の「診断」で直し方が分かります";
    return "";
  }

  function renderForm() {
    const min = PRIMARY[picked("e-primary")].minTeV || 0;
    $$('input[name="e-energy"]').forEach(i => { i.disabled = Number(i.value) < min; });
    if (Number(picked("e-energy")) < min) $(`input[name="e-energy"][value="${min}"]`).checked = true;
    $("#e-energy-note").textContent = min
      ? `鉄の原子核は ${min} TeV から選べます。これより低いと、このプログラムでは空気との反応が計算されません。` : "";
    for (const el of $$("#e-energy [data-est]")) {
      const sec = C8.estimateSeconds(paramsOf(el.dataset.est));
      el.className = `pace ${paceClass(sec)}`;
      el.textContent = fmtDur(sec);
    }
    const sec = C8.estimateSeconds(paramsOf());
    $("#e-time").className = `pace ${paceClass(sec)}`;
    $("#e-time").textContent = `約 ${fmtDur(sec)}`;
    $("#e-time-note").textContent = sec > C8.LONG_RUN_SEC ? "とても長くかかります。始める前に確認が出ます。"
      : sec > 60 ? "待っている間、このページを閉じても計算は続きます。" : "";

    const why = blocked(), mine = findRun(easy.launched);
    const busy = easy.starting || isActive(mine);
    const btn = $("#e-run");
    btn.disabled = !!why || busy;
    btn.textContent = busy ? "計算しています…" : "シミュレーションを始める";
    if (why) setMsg(why, "bad");
    else if ($("#e-msg").dataset.from === "blocked") setMsg("");
    if (why) $("#e-msg").dataset.from = "blocked";
  }
  function setMsg(text, cls = "") { const m = $("#e-msg"); m.className = `msg ${cls}`; m.textContent = text; delete m.dataset.from; }

  async function start() {
    const params = { ...paramsOf(), seed: C8.randSeed() };
    const sec = C8.estimateSeconds(params);
    if (sec > C8.LONG_RUN_SEC && !confirm(`終わるまで約 ${fmtDur(sec)} かかる見込みです。\n\nこのまま始めますか？`)) return;
    easy.starting = true; setMsg(""); renderForm();
    const name = C8.freshName();
    try {
      await C8.postJSON("/api/runs", { name, params });
      easy.launched = name;
      show(name);
      await C8.refreshRuns();
      if (matchMedia("(max-width:1000px)").matches) $("#e-result").scrollIntoView({ behavior: "smooth", block: "start" });
    } catch (e) { setMsg(`始められませんでした: ${e.message}`, "bad"); }
    easy.starting = false; renderForm();
  }

  // ------------------------------------------------------------ 結果
  const findRun = name => name ? state.runs.find(r => r.name === name) : null;
  const isActive = r => !!r && ["running", "queued"].includes(r.status);

  /** 「陽子・10 TeV・真上から・1 本」 */
  function describe(r) {
    const p = r.params || {}, a = C8.parseArgs(r.args);
    const known = Object.values(PRIMARY).find(q => Object.entries(q.params).every(([k, v]) => Number(p[k]) === v));
    const E = p.energy != null ? fmtE(Number(p.energy)) : p.energy_range ? p.energy_range.map(x => fmtE(Number(x))).join("〜")
      : a.E != null ? fmtE(a.E) : a.Erange ? a.Erange.map(fmtE).join("〜") : "";
    const z = Number(p.zenith ?? a.zenith ?? 0);
    const n = p.nevent || r.particles?.showers || 1;
    return [known ? known.label : a.primary, E, z ? `${z}° 傾けて` : "真上から", `${n} 本`].filter(Boolean).join("・");
  }

  function show(name) {
    easy.current = name; store.set("c8-easy-run", name);
    easy.log = { name, offset: 0, busy: false };
    $("#e-log").textContent = ""; $("#e-logbox").open = false;
    render();
  }

  /** 1 件の実行の結果を「自分で選ぶ」側で開く。 */
  function openRun(name) {
    show(name); setMode("free");
    $("#e-result").scrollIntoView({ behavior: "smooth", block: "start" });
  }

  /** 計算が終わった実行の図と要点を受け取る。無ければサーバが作る（数秒）。 */
  async function loadReport(name) {
    if (easy.loading.has(name)) return;
    easy.loading.add(name); delete easy.errors[name];
    try { easy.reports[name] = await C8.postJSON(`/api/runs/${encodeURIComponent(name)}/easy`); }
    catch (e) { easy.errors[name] = e.message; }
    easy.loading.delete(name); render();
  }

  const stepsHTML = at => `<ol class="steps">${STEPS.map((s, i) =>
    `<li class="${i < at ? "past" : i === at ? "now" : ""}"${i === at ? ' aria-current="step"' : ""}>${s}</li>`).join("")}</ol>`;
  const count = x => x >= 100 || Number.isInteger(x) ? Math.round(x).toLocaleString() : x.toFixed(1);

  function factsHTML(f) {
    const avg = f.showers > 1 ? `<span class="muted">1 本あたりの平均</span>` : "";
    const g = f.ground || {};
    const parts = [["photon", "光（ガンマ線）"], ["em", "電子・陽電子"], ["muon", "ミューオン"], ["hadron", "そのほか（陽子や中性子など）"]]
      .filter(([k]) => g[k] > 0).map(([k, l]) => `<li><i class="dot ${k}"></i>${l} <b>${count(g[k])}</b></li>`).join("");
    const ground = f.ground_total == null ? "" : `<div class="fact"><h3>地表に届いた粒子 ${avg}</h3>
      <p class="big">${count(f.ground_total)} <small>個</small></p>
      ${f.ground_total > 0 ? `<ul class="split">${parts}</ul>` : `<p class="cap">増えた粒子は、地表に届く前にすべて止まりました。エネルギーを上げると届きやすくなります。</p>`}</div>`;
    const peak = f.xmax_height_km == null ? "" : `<div class="fact"><h3>粒子が最も多くなった高さ ${f.showers > 1 ? `<span class="muted">全部を平均した線の頂上</span>` : ""}</h3>
      <p class="big">${f.xmax_height_km.toFixed(1)} <small>km</small></p>
      <p class="cap">この高さまで増え、そこから下では減っていきます。</p></div>`;
    return `<div class="facts">${ground}${peak}</div>`;
  }

  function reportHTML(r, rep) {
    const f = rep.facts || {}, n = f.showers || 1;
    const fig = (x, text) => {
      const src = `/api/runs/${encodeURIComponent(r.name)}/easy/${x.file}?t=${encodeURIComponent(rep.made)}`;
      return `<section class="efig"><h3>${x.title}</h3><p>${text}</p>
        <a href="${src}" target="_blank" rel="noopener" title="大きく表示"><img src="${src}" alt="${x.title}の図"></a></section>`;
    };
    const figs = FIGS.filter(x => rep.files.includes(x.file) && (!x.need || x.need(f)));
    const font = rep.lang === "en" ? `<p class="cap">日本語フォントが見つからないため、図の中の言葉は英語です。</p>` : "";
    if (f.interacted === false) return `<p class="lead">入ってきた粒子は、空気と一度も反応しませんでした。シャワーは起きていません。</p>
      ${r.params?.Z != null ? `<p class="cap">原子核は、エネルギーが低いとこのプログラムでは反応が計算されません。エネルギーを上げて試してください。</p>` : ""}
      ${font}${figs.slice(0, 1).map(x => fig(x, "途中で増えることなく、細い線のまま進んでいます。")).join("")}`;
    return `${factsHTML(f)}${font}
      ${figs.map(x => fig(x, x.text + (n > 1 ? x.many(n) : ""))).join("")}
      <p class="cap">同じ条件でも、どこで反応するかは毎回変わるので、結果も少しずつ違います。</p>`;
  }

  function renderResult() {
    const r = findRun(easy.current), box = $("#e-result-body");
    $("#e-title").textContent = r ? describe(r) : "結果";
    $("#e-detail").hidden = !r; $("#e-logbox").hidden = !r;
    $("#e-cancel").hidden = !isActive(r);
    let html, say = "";
    if (!r) {
      html = `<p class="cap">条件を選んで始めると、ここに図と説明が出ます。</p>`;
    } else if (isActive(r)) {
      const at = r.status === "running" && r.progress ? 1 : 0;
      say = r.status === "queued" ? "ほかの計算が終わるのを待っています。" : at ? "空気シャワーを計算しています。" : "計算の準備をしています。";
      html = `${stepsHTML(at)}<div class="ebar"><i id="e-bar"></i></div><p id="e-left"></p>`;
    } else if (r.status === "done") {
      const rep = easy.reports[r.name], err = easy.errors[r.name];
      if (rep) { say = "完了しました。"; html = `${stepsHTML(3)}${reportHTML(r, rep)}`; }
      else if (err) html = `<p class="msg bad">${esc(err)}</p><button type="button" class="btn small" id="e-retry">図をもう一度作る</button>`;
      else { say = "図を作っています。10 秒ほどかかります。"; html = stepsHTML(2); loadReport(r.name); }
    } else {
      say = r.status === "cancelled" ? "中止しました。" : "計算が途中で止まりました。";
      html = r.error && r.status !== "cancelled" ? `<p class="msg bad">${esc(r.error)}</p>` : "";
    }
    setHTML(box, html);
    if ($("#e-say").textContent !== say) $("#e-say").textContent = say;
    tick();
  }

  /** 経過と残り時間。1 秒ごとに文字だけ書き換える。 */
  function tick() {
    const left = $("#e-left"), r = findRun(easy.current);
    if (!left || !r) return;
    if (r.status === "queued") { left.textContent = ""; $("#e-bar").style.width = "0"; return; }
    const el = Math.max(0, (Date.now() - Date.parse(r.started)) / 1000);
    const pr = r.progress, nth = pr && pr.total > 1 ? `${pr.total} 本中 ${pr.current} 本目。` : "";
    const whole = done => BOOT_SEC + Math.max(el - BOOT_SEC, 0) / done * pr.total;
    // 1 本でも終わっていれば、実際の速さから全体の時間を出し直す。
    // 途中から見始めたときは、今の 1 本がどこまで進んだか分からないので半分とみなす
    const seen = easy.pace[r.name];
    if (pr && seen?.at !== pr.current)
      easy.pace[r.name] = { at: pr.current, sec: pr.current > 1 ? whole(pr.current - (seen ? 1 : 0.5)) : null };
    let total = easy.pace[r.name]?.sec ?? C8.estimateSeconds(r.params || {});
    // 今の 1 本が長引いているときに「残り数秒」と言わないよう、いま終わったとしても、で下限を取る
    if (pr) total = Math.max(total, whole(pr.current));
    const rest = total - el;
    left.textContent = `${nth}${fmtDur(el)} たちました。` + (!isFinite(rest) ? ""
      : rest > 0.5 ? `残りは約 ${fmtDur(Math.max(rest, 1))} です。` : "目安の時間を過ぎましたが、計算は続いています。");
    $("#e-bar").style.width = `${isFinite(rest) ? Math.min(96, 100 * el / Math.max(total, 1)) : 0}%`;
  }

  function renderRecent() {
    const M = window.C8Missions, seen = new Set(), items = [];
    for (const r of state.runs) {
      if (!r.console) continue;
      const key = M?.groupKey(r.name), g = key && M.group(key);
      if (!g) { items.push({ attr: `data-name="${esc(r.name)}"`, now: easy.mode === "free" && r.name === easy.current, title: describe(r), started: r.started, status: r.status }); continue; }
      if (seen.has(key)) continue;   // ミッションは 1 組を 1 行にまとめる
      seen.add(key);
      items.push({ attr: `data-mission="${esc(key)}"`, now: easy.mode === "mission" && key === M.current(), title: `ミッション: ${g.m.title}`, started: g.started,
        status: g.status === "active" ? "running" : g.status });
    }
    $("#e-recent-card").hidden = !items.length;
    setHTML($("#e-recent"), items.slice(0, 8).map(x => {
      const t = new Date(x.started), when = isNaN(t) ? "" : t.toLocaleString("ja-JP", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
      return `<li><button type="button" ${x.attr}${x.now ? ' aria-current="true"' : ""}>
        <b>${esc(x.title)}</b><small>${when}${x.status === "done" ? "" : ` ・${x.status === "missing" ? "そろっていません" : C8.statusLabel(x.status)}`}</small></button></li>`;
    }).join(""));
  }

  // ------------------------------------------------------------ ログ（開いたときだけ読む）
  async function pollLog() {
    const L = easy.log;
    if (!L.name || L.busy || !$("#e-logbox").open) return;
    L.busy = true;
    const box = $("#e-log");
    try {
      for (let more = true; more && L === easy.log;) {
        const j = await C8.api(`/api/runs/${encodeURIComponent(L.name)}/log?offset=${L.offset}`);
        if (L !== easy.log) return;   // 読んでいる間に別の実行へ切り替わった
        if (j.data) {
          box.textContent = ((L.offset ? box.textContent : "") + j.data).slice(-200000);
          box.scrollTop = box.scrollHeight;
        }
        more = j.offset > L.offset && j.offset < j.size;
        L.offset = j.offset;
      }
      if (!box.textContent) box.textContent = "（まだ記録がありません）";
    } catch (e) { box.textContent = `記録を読めませんでした: ${e.message}`; }
    finally { L.busy = false; }
  }

  // ------------------------------------------------------------ まとめ
  function render() {
    if (document.body.dataset.view !== "easy") return;
    if (!easy.current && state.runs.length) {
      // 開き直したとき: 計算中のもの → 前に見ていたもの、の順で戻す
      const M = window.C8Missions, free = r => !M?.groupKey(r.name);
      const back = state.runs.find(r => r.console && isActive(r) && free(r)) || findRun(store.get("c8-easy-run"));
      if (back) { if (isActive(back)) easy.launched = back.name; easy.current = easy.log.name = back.name; }
    }
    if (easy.mode === "mission") window.C8Missions?.render();
    else { renderForm(); renderResult(); }
    renderRecent();
    if (easy.mode === "free" && isActive(findRun(easy.current))) pollLog();
  }

  buildForm();
  $("#view-switch").addEventListener("click", e => {
    const b = e.target.closest("button[data-view]"); if (!b) return;
    store.set("c8-view", b.dataset.view); setView(b.dataset.view);
  });
  $("#e-form").addEventListener("change", () => { setMsg(""); renderForm(); });
  $("#e-form").addEventListener("submit", e => { e.preventDefault(); start(); });
  $("#e-cancel").addEventListener("click", () => C8.cancelRun(easy.current));
  $("#e-detail").addEventListener("click", () => { store.set("c8-view", "detail"); setView("detail"); C8.showRun(easy.current); });
  $("#e-result-body").addEventListener("click", e => { if (e.target.id === "e-retry") { delete easy.errors[easy.current]; render(); } });
  $("#e-recent").addEventListener("click", e => {
    const b = e.target.closest("button"); if (!b) return;
    if (b.dataset.mission) { window.C8Missions.open(b.dataset.mission); setMode("mission"); $("#m-result").scrollIntoView({ behavior: "smooth", block: "start" }); }
    else openRun(b.dataset.name);
  });
  $("#e-mode").addEventListener("click", e => { const b = e.target.closest("button[data-mode]"); if (b) setMode(b.dataset.mode); });
  $("#e-logbox").addEventListener("toggle", pollLog);
  setInterval(() => { if (document.body.dataset.view === "easy") tick(); }, 1000);

  // サーバなしで開いたときは計算できないので、コマンドを作れる「くわしい」を出す
  // ミッションの画面は、部品を受け取った missions.js が読み込まれてから出す
  window.C8Easy = { render, openRun, setHTML, store, isActive, findRun, count, paceClass, blocked, BOOT_SEC };
  setView(C8.IS_FILE ? "detail" : store.get("c8-view") === "detail" ? "detail" : "easy");
  document.addEventListener("DOMContentLoaded", () => setMode(store.get("c8-easy-mode") === "mission" && window.C8Missions ? "mission" : "free"));
})();
