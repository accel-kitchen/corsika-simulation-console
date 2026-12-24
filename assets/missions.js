/* ミッション — 問いを選んで予想し、条件をそろえた計算を並べて比べる。
 * 計算は普通の実行として流し、名前（mission_<題材>_<日時>_<番号>）で 1 組にまとめる。
 * 共通の部品は app.js（window.C8）と easy.js（window.C8Easy）のものを使う。 */
(() => {
  "use strict";
  const C8 = window.C8, Easy = window.C8Easy;
  const { state, $, esc, fmtDur } = C8;
  const { setHTML, store, isActive, findRun, count } = Easy;

  // ------------------------------------------------------------ 題材
  // sec: 1 本あたりの計算時間（実測）。metrics の 1 つ目が、問いの答えになる量。
  // answer は、今回の計算から出た答え（choices の番号）と、それを言葉にした文、必要なら但し書き（note）を返す。
  // 本数は、同じ条件を 8〜20 本ずつ起こしてばらつきを測り、違いが見える数にしてある。
  const mean = a => a.reduce((s, x) => s + x, 0) / a.length;
  const times = r => r >= 10 ? Math.round(r).toLocaleString() : r.toFixed(1);
  const TeV = n => String(n * 1000);

  const MUON = { title: "地表に届いたミューオン", of: e => e.ground.muon || 0, unit: "個" };
  const ELECTRON = { title: "地表に届いた電子・陽電子", of: e => e.ground.em || 0, unit: "個" };
  const TOTAL = { title: "地表に届いた粒子の合計", of: e => e.ground_total, unit: "個" };
  const PEAK = { title: "いちばん増えたときの、電気を持つ粒子の数", of: e => e.nmax, unit: "個" };
  const HEIGHT = { title: "粒子が最も多くなった高さ", of: e => e.xmax_height_km, unit: "km", digits: 1 };

  /**
   * 2 つの条件のどちらが多いか。choices は [1 つ目, 2 つ目, 差がない] の順にしておく。
   * 判定は「点が重なっているか」。図を見て自分でも確かめられる。
   */
  function whichIsMore(cases, values, what) {
    const [a, b] = values.map(mean), hi = a >= b ? 0 : 1, lo = 1 - hi;
    const apart = Math.min(...values[hi]) > Math.max(...values[lo]);
    const few = Math.min(a, b), ratio = Math.max(a, b) / Math.max(few, 1e-9);
    if (!apart && ratio < 1.2) return { pick: 2, text: `${what}の数は、平均で見てもほとんど同じでした。` };
    const by = few < 0.5 ? `「${cases[lo].label}」では、ほとんど届きませんでした。` : `平均では「${cases[lo].label}」の約 ${times(ratio)} 倍です。`;
    return { pick: hi, text: `${what}が多かったのは「${cases[hi].label}」でした。${by}`,
      note: apart ? "" : "ただし、2 色の点に重なりがあります。3 本ずつでは、たまたま逆の順になる回もあります。もう一度起こして、同じ向きの差が出るか確かめてみましょう。" };
  }

  const MISSIONS = [
    {
      id: "same", title: "同じ条件なら、結果も同じ？",
      question: "まったく同じ条件で 8 本起こします。地表に届く粒子の数は、いちばん多い回と少ない回でどのくらい違うでしょうか。",
      same: "陽子・1 TeV・真上から",
      cases: [{ label: "陽子 1 TeV", params: { pdg: 2212, energy: TeV(1), nevent: 8 }, sec: 6 }],
      choices: ["ほとんど同じ", "2 倍くらい違う", "3 倍より大きく違う"],
      metrics: [TOTAL, HEIGHT],
      answer(cases, [[v]]) {
        const hi = Math.max(...v), lo = Math.min(...v), r = hi / Math.max(lo, 0.5);
        return { pick: r < 1.5 ? 0 : r <= 3 ? 1 : 2,
          text: `いちばん多い回は ${count(hi)} 個、少ない回は ${count(lo)} 個でした。` };
      },
      why: ["粒子が空気のどこで最初にぶつかるか、ぶつかって何が飛び出すかは、毎回くじ引きのように決まります。低い所でぶつかれば地表に多く届き、高い所なら途中で止まってしまいます。",
        "これは計算の誤差ではなく、自然の性質です。だから研究では、同じ条件のシャワーをたくさん起こして平均とばらつきを調べます。"],
      next: ["もう一度起こすと、いちばん多い回と少ない回の差はどう変わりますか。", "「自分で選ぶ」で 10 TeV にすると、ばらつきは大きくなるでしょうか、小さくなるでしょうか。"],
    },
    {
      id: "iron", title: "陽子と鉄の原子核",
      question: "同じエネルギーの陽子と鉄。地表に届くミューオンが多いのはどちらでしょうか。",
      same: "10 TeV・真上から",
      cases: [{ label: "陽子", params: { pdg: 2212, energy: TeV(10), nevent: 3 }, sec: 72 },
        { label: "鉄", params: { Z: 26, A: 56, energy: TeV(10), nevent: 3 }, sec: 60 }],
      choices: ["陽子", "鉄", "ほとんど同じ"],
      metrics: [MUON, HEIGHT],
      answer: (cases, [mu]) => whichIsMore(cases, mu, "ミューオン"),
      why: ["鉄の原子核は、陽子と中性子が合わせて 56 個集まったものです。空気とぶつかると、10 TeV を 56 個で分け合った小さなシャワーが、たくさん重なったようになります。",
        "1 個あたりのエネルギーが低いと、途中でできたパイ中間子が次の空気にぶつかる前に壊れやすく、そのときミューオンが生まれます。だから鉄のほうがミューオンが多くなります。",
        "ぶつかりやすさも違います。大きな鉄は高い所ですぐにぶつかるので、粒子が最も多くなる高さも上がります。"],
      next: ["宇宙から来た粒子が陽子か鉄かは、直接は見えません。この結果を使うと、どうやって見分けられそうですか。", "鉄の 3 本の線と、陽子の 3 本の線。ばらつきが小さいのはどちらでしょうか。"],
    },
    {
      id: "gamma", title: "光が起こすシャワー",
      question: "陽子の代わりに、とてもエネルギーの高い光（ガンマ線）を飛び込ませます。地表に届くミューオンはどうなるでしょうか。",
      same: "3 TeV・真上から",
      cases: [{ label: "陽子", params: { pdg: 2212, energy: TeV(3), nevent: 3 }, sec: 30 },
        { label: "光", params: { pdg: 22, energy: TeV(3), nevent: 3 }, sec: 55 }],
      choices: ["陽子のほうが多い", "光のほうが多い", "ほとんど同じ"],
      metrics: [MUON, PEAK],
      answer: (cases, [mu]) => whichIsMore(cases, mu, "ミューオン"),
      why: ["光のシャワーでは、光が電子と陽電子の組に変わり、それらがまた光を出す、というくり返しで数が増えます。このくり返しでは、ミューオンはほとんど生まれません。",
        "陽子のシャワーでは、空気の原子核とぶつかってパイ中間子ができ、それが壊れてミューオンになります。"],
      next: ["天文台では、ミューオンの少ないシャワーを選んで、遠くの天体から来たガンマ線を探しています。なぜその方法で見つけられるのか、説明してみましょう。", "いちばん増えたときの数は、陽子と光でどのくらい違いますか。"],
    },
    {
      id: "angle", title: "斜めから来たシャワー",
      question: "真上からと、60° 傾けた場合を比べます。傾けたときに、地表に届く数が大きく減るのはどちらでしょうか。",
      same: "陽子・10 TeV",
      cases: [{ label: "真上から", params: { pdg: 2212, energy: TeV(10), nevent: 3 }, sec: 72 },
        { label: "60度傾けて", params: { pdg: 2212, energy: TeV(10), zenith: "60", nevent: 3 }, sec: 72 }],
      choices: ["電子・陽電子", "ミューオン", "どちらも同じくらい"],
      metrics: [ELECTRON, MUON],
      answer(cases, [em, mu]) {
        const left = ([a, b]) => mean(b) / Math.max(mean(a), 0.5), e = left(em), m = left(mu);
        const pct = x => `${Math.round(x * 100)}%`;
        const pick = e < m / 1.15 ? 0 : m < e / 1.15 ? 1 : 2;
        return { pick, text: `真上からを 100% とすると、傾けたときに届いたのは、電子・陽電子が ${pct(e)}、ミューオンが ${pct(m)} でした。`,
          note: pick === 0 ? "" : "ただし、地表に届く数は 1 本ごとの差が大きく、3 本ずつの平均でも揺れます。もう一度起こして、同じ結果になるか確かめてみましょう。" };
      },
      why: ["60° 傾けると、地表に着くまでに通る空気の量は 2 倍になります。図で、地面の位置がずっと右にあるのがその違いです。",
        "電子・陽電子は空気の中で早く止まるので、通る空気が増えると大きく減ります。ミューオンは空気を通り抜けやすく、電子ほどは減りません。それでも減るのは、長い道のりの途中で壊れたり、止まったりするものがあるからです。"],
      next: ["地面に置いた検出器で、真横に近い方向から来る粒子を調べると、主に何が見えそうですか。", "「自分で選ぶ」で 30° と 45° も試し、角度と数の関係をグラフにしてみましょう。"],
    },
    {
      id: "energy", title: "エネルギーを 10 倍にすると",
      question: "陽子のエネルギーを 1 TeV から 10 TeV にします。シャワーの粒子がいちばん増えたとき、その数は何倍になるでしょうか。",
      same: "陽子・真上から",
      cases: [{ label: "1 TeV", params: { pdg: 2212, energy: TeV(1), nevent: 8 }, sec: 6 },
        { label: "10 TeV", params: { pdg: 2212, energy: TeV(10), nevent: 3 }, sec: 72 }],
      choices: ["3 倍くらい", "10 倍くらい", "30 倍くらい"],
      metrics: [PEAK, TOTAL],
      answer(cases, [peak, tot]) {
        const r = mean(tot[1]) / Math.max(mean(tot[0]), 0.5), p = mean(peak[1]) / Math.max(mean(peak[0]), 0.5);
        return { pick: p < 5.5 ? 0 : p <= 17 ? 1 : 2,
          text: `いちばん増えたときの数は約 ${times(p)} 倍、地表に届いた粒子は約 ${times(r)} 倍になりました。` };
      },
      why: ["いちばん増えたときの粒子の数は、エネルギーにほぼ比例します。10 倍のエネルギーは、10 倍の粒子に分けられるからです。",
        "エネルギーが高いと、増え続ける時間も長くなり、山の頂上が地面に近づきます。そのぶん途中で止まる粒子が減るので、地表に届く数はふつう 10 倍よりもっと増えます。ただし地表の数は 1 本ごとのばらつきが大きく、今回の本数ではずれることもあります。"],
      next: ["図の 2 つの山の頂上は、横にどのくらいずれていますか。", "100 TeV にしたら、地表に届く数はいくつになるか予想してみましょう（計算には 40 分ほどかかります）。"],
    },
  ];
  const COLORS = ["c1", "c2"];
  const NAME = /^mission_([a-z]+)_(\d{8}_\d{6})_([1-4])$/;

  const ui = { key: null, starting: false, reports: {}, loading: new Set(), errors: {} };
  const byId = id => MISSIONS.find(m => m.id === id);

  // ------------------------------------------------------------ 1 組の実行
  /** 実行名から組を取り出す。ミッションの実行でなければ null。 */
  function groupKey(name) {
    const m = NAME.exec(name);
    return m && byId(m[1]) ? `${m[1]}_${m[2]}` : null;
  }
  function group(key) {
    const m = key && byId(key.split("_")[0]);
    if (!m) return null;
    const runs = m.cases.map((c, i) => findRun(`mission_${key}_${i + 1}`));
    const have = runs.filter(Boolean);
    if (!have.length) return null;
    const status = have.length < runs.length ? "missing" : have.some(isActive) ? "active"
      : have.find(r => r.status !== "done")?.status || "done";
    return { key, m, runs, status, started: have[0].started };
  }

  const guesses = () => { try { return JSON.parse(store.get("c8-guess")) || {}; } catch { return {}; } };
  function saveGuess(key, i) {
    const all = Object.entries({ ...guesses(), [key]: i }).slice(-50);
    store.set("c8-guess", JSON.stringify(Object.fromEntries(all)));
  }

  // ------------------------------------------------------------ 待ち時間
  const secOf = c => Easy.BOOT_SEC + c.sec * c.params.nevent;
  /** それぞれの残り時間から、同時に流せる数を考えて、全部終わるまでの秒数を出す。 */
  function wall(running, waiting) {
    const slots = Array(Math.max(state.env?.max_concurrent || 1, running.length)).fill(0);
    running.forEach((s, i) => { slots[i] = s; });
    waiting.forEach(s => { slots.sort((a, b) => a - b); slots[0] += s; });
    return Math.max(0, ...slots);
  }
  function remaining(g) {
    const running = [], waiting = [];
    let left = 0, all = 0, late = false;
    g.runs.forEach((r, i) => {
      const guess = secOf(g.m.cases[i]);
      all += guess;
      if (r.status === "queued") { waiting.push(guess); left += guess; return; }
      if (r.status !== "running") return;
      const el = Math.max(0, (Date.now() - Date.parse(r.started)) / 1000), pr = r.progress;
      // 1 本でも終わっていれば、実際の速さを混ぜていく（進むほど重く見る）。今の 1 本は半分進んだとみなす
      const done = pr?.current > 1 ? (pr.current - 0.5) / pr.total : 0;
      const whole = done ? guess * (1 - done) + (Easy.BOOT_SEC + (el - Easy.BOOT_SEC) / done) * done : guess;
      if (whole < el) late = true;
      const rest = Math.max(whole - el, 3);
      running.push(rest); left += Math.min(rest, guess);
    });
    return { sec: wall(running, waiting), part: 1 - left / all, late };
  }

  // ------------------------------------------------------------ 左: 題材と予想
  const picked = () => byId($('input[name="m-id"]:checked')?.value) || MISSIONS[0];
  const guessed = () => { const v = $('input[name="m-guess"]:checked')?.value; return v == null ? null : Number(v); };

  function buildForm() {
    $("#m-list").innerHTML = MISSIONS.map((m, i) => `<label class="chip"><input type="radio" name="m-id" value="${m.id}"${i ? "" : " checked"}>
      <span class="chip-in"><b>${m.title}</b><small><span class="pace" data-m="${m.id}"></span></small></span></label>`).join("");
  }
  function renderChoices() {
    const m = picked();
    $("#m-question").textContent = m.question;
    $("#m-same").textContent = m.cases.length > 1
      ? `そろえる条件: ${m.same}。変えるのは「${m.cases.map(c => c.label).join("」と「")}」の違いだけです。` : `条件: ${m.same}。`;
    setHTML($("#m-guess"), [...m.choices, "わからない"].map((t, i) => `<label class="chip"><input type="radio" name="m-guess" value="${i < m.choices.length ? i : -1}">
      <span class="chip-in"><b>${t}</b></span></label>`).join(""));
  }
  function renderForm() {
    for (const el of document.querySelectorAll("#m-list [data-m]")) {
      const sec = wall([], byId(el.dataset.m).cases.map(secOf));
      el.className = `pace ${Easy.paceClass(sec)}`; el.textContent = `約 ${fmtDur(sec)}`;
    }
    const why = Easy.blocked(), g = group(ui.key), busy = ui.starting || g?.status === "active";
    const btn = $("#m-run");
    btn.disabled = !!why || busy || guessed() == null;
    btn.textContent = busy ? "計算しています…" : guessed() == null ? "予想を選ぶと始められます" : "計算して確かめる";
    const msg = $("#m-msg");
    if (why) { msg.className = "msg bad"; msg.textContent = why; msg.dataset.from = "blocked"; }
    else if (msg.dataset.from === "blocked") { msg.textContent = ""; delete msg.dataset.from; }
  }

  async function start() {
    const m = picked(), guess = guessed(), msg = $("#m-msg");
    ui.starting = true; msg.textContent = ""; renderForm();
    const d = new Date(), p = n => String(n).padStart(2, "0");
    const key = `${m.id}_${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
    const sent = [];
    try {
      for (const [i, c] of m.cases.entries()) {
        const name = `mission_${key}_${i + 1}`;
        await C8.postJSON("/api/runs", { name, params: { ...c.params, seed: C8.randSeed() } });
        sent.push(name);
      }
      saveGuess(key, guess);
      open(key);
      await C8.refreshRuns();
      if (matchMedia("(max-width:1000px)").matches) $("#m-result").scrollIntoView({ behavior: "smooth", block: "start" });
    } catch (e) {
      // 片方だけでは比べられないので、始まった分も止める
      await Promise.allSettled(sent.map(n => C8.postJSON(`/api/runs/${encodeURIComponent(n)}/cancel`)));
      msg.className = "msg bad"; msg.textContent = `始められませんでした: ${e.message}`;
    }
    ui.starting = false; render();
  }

  async function cancel() {
    const g = group(ui.key);
    if (!g || !confirm("このミッションの計算を中止しますか？")) return;
    await Promise.allSettled(g.runs.filter(isActive).map(r => C8.postJSON(`/api/runs/${encodeURIComponent(r.name)}/cancel`)));
    await C8.refreshRuns();
  }

  // ------------------------------------------------------------ 右: 進み具合と結果
  async function loadReport(g) {
    if (ui.loading.has(g.key)) return;
    ui.loading.add(g.key); delete ui.errors[g.key];
    try {
      ui.reports[g.key] = await C8.postJSON("/api/missions/report",
        { names: g.runs.map(r => r.name), labels: g.m.cases.map(c => c.label) });
    } catch (e) { ui.errors[g.key] = e.message; }
    ui.loading.delete(g.key); render();
  }

  const show = (x, metric) => metric.digits ? x.toFixed(metric.digits) : count(x);
  /** 目盛りの右端。きりのよい数に切り上げる。 */
  function niceMax(x) {
    const u = 10 ** Math.floor(Math.log10(Math.max(x, 1)));
    return [1, 1.5, 2, 3, 4, 5, 6, 8, 10].map(k => k * u).find(v => v >= x);
  }

  /** 1 本ずつの値を点で、平均を縦線で示す。数値も文字で添える。 */
  function stripHTML(g, metric, values) {
    const top = niceMax(Math.max(...values.flat())), at = x => `${(100 * x / top).toFixed(2)}%`;
    const rows = values.map((v, i) => {
      const many = v.length > 1, list = v.map(x => show(x, metric)).join("、");
      return `<div class="srow ${COLORS[i]}">
        <span class="sname"><i></i>${g.m.cases[i].label}</span>
        <span class="track" aria-hidden="true">${many ? `<i class="avg" style="left:${at(mean(v))}"></i>` : ""}${v.map((x, k) =>
          `<i class="pt" style="left:${at(x)}" title="${k + 1} 本目: ${show(x, metric)} ${metric.unit}"></i>`).join("")}</span>
        <span class="sval">${many ? "平均 " : ""}<b>${show(mean(v), metric)}</b> ${metric.unit}</span>
        <small class="seach">1 本ずつ: ${list}</small></div>`;
    }).join("");
    return `<div class="strip"><h3>${metric.title}</h3>${rows}
      <div class="saxis" aria-hidden="true"><span>0</span><span>${top.toLocaleString()} ${metric.unit}</span></div></div>`;
  }

  function reportHTML(g, rep) {
    const { m } = g, each = rep.facts.map(f => f.each);
    // 高さは、反応しなかった 1 本では決まらないので除く
    const table = m.metrics.map(x => each.map(list => list.map(x.of).filter(v => v != null)));
    if (each.some(l => !l?.length) || table[0].some(v => !v.length)) return `<p class="msg bad">比べるための値を読み取れませんでした。</p>`;
    const res = m.answer(m.cases, table), guess = guesses()[g.key];
    const verdict = guess == null || guess < 0 ? "" : guess === res.pick
      ? `<p class="verdict hit"><b>予想どおりでした。</b>あなたの予想: ${m.choices[guess]}</p>`
      : `<p class="verdict"><b>予想とは違う結果でした。</b>あなたの予想: ${m.choices[guess]}</p>`;
    const src = `/api/missions/${rep.key}/shower_mission.png?t=${encodeURIComponent(rep.made)}`;
    const n = Math.max(...each.map(l => l.length));
    return `<p class="answer">${res.text}</p>${res.note ? `<p>${res.note}</p>` : ""}${verdict}
      ${m.metrics.map((x, i) => table[i].every(v => v.length) ? stripHTML(g, x, table[i]) : "").join("")}
      <p class="cap">点はシャワー 1 本ずつ、縦の線は平均です。${m.cases.length > 1 ? "同じ条件でも毎回違うので、2 色の点が重なっていないかどうかを見ます。" : ""}</p>
      <section class="efig"><h3>粒子の数の移り変わり</h3>
        <p>横軸は通ってきた空気の量で、右へ行くほど地面に近づきます。${n > 1 ? "細い線がシャワー 1 本ずつ、太い線が平均です。" : ""}縦軸は 1 目盛りごとに 10 倍になります。</p>
        <a href="${src}" target="_blank" rel="noopener" title="大きく表示"><img src="${src}" alt="${m.cases.map(c => c.label).join("と")}の、粒子の数の移り変わりの図"></a></section>
      <details class="mwhy"><summary>どうしてこうなる？（自分で考えてから開きましょう）</summary>${m.why.map(t => `<p>${t}</p>`).join("")}</details>
      <section class="mnext"><h3>さらに考えてみよう</h3><ul>${m.next.map(t => `<li>${t}</li>`).join("")}</ul>
        <div class="row-tight">${g.runs.map((r, i) => `<button type="button" class="btn small" data-run="${esc(r.name)}">${g.m.cases.length > 1 ? `「${m.cases[i].label}」の図を見る` : "ほかの図を見る"}</button>`).join("")}</div></section>`;
  }

  function caseState(r) {
    if (r.status === "queued") return ["wait", "順番を待っています"];
    if (r.status === "running") return ["now", r.progress ? `${r.progress.total} 本中 ${r.progress.current} 本目を計算中` : "準備中"];
    return r.status === "done" ? ["past", "計算が終わりました"] : ["bad", C8.statusLabel(r.status)];
  }

  function renderResult() {
    const g = group(ui.key);
    $("#m-title").textContent = g ? g.m.title : "結果";
    $("#m-cancel").hidden = g?.status !== "active";
    let say = "", html;
    const cases = () => `<ol class="mcases">${g.runs.map((r, i) => { const [c, t] = caseState(r); return `<li class="${c}"><b>${g.m.cases[i].label}</b><span>${t}</span></li>`; }).join("")}</ol>`;
    if (!g) html = `<p class="cap">問いを選んで予想し、計算を始めると、ここに結果が並びます。</p>`;
    else if (g.status === "active") {
      say = "計算しています。待っている間、このページを閉じても計算は続きます。";
      html = `${cases()}<div class="ebar"><i id="m-bar"></i></div><p id="m-left"></p>`;
    } else if (g.status === "done") {
      const rep = ui.reports[g.key], err = ui.errors[g.key];
      if (rep) html = `<p class="mq">${g.m.question}</p>${reportHTML(g, rep)}`;
      else if (err) html = `<p class="msg bad">${esc(err)}</p><button type="button" class="btn small" id="m-retry">もう一度まとめる</button>`;
      else { say = "結果をまとめています。数秒かかります。"; html = cases(); loadReport(g); }
    } else if (g.status === "missing") {
      html = `<p class="cap">この組は計算がそろっていないので、比べられません（途中で始められなかったか、一部が削除されています）。左で予想を選び直すと、もう一度起こせます。</p>`;
    } else {
      say = g.status === "cancelled" ? "中止しました。" : "計算が途中で止まりました。";
      html = g.runs.filter(r => r.status === "failed" && r.error).map(r => `<p class="msg bad">${esc(r.error)}</p>`).join("");
    }
    setHTML($("#m-body"), html);
    if ($("#m-say").textContent !== say) $("#m-say").textContent = say;
    tick();
  }

  function tick() {
    const left = $("#m-left"), g = group(ui.key);
    if (!left || g?.status !== "active") return;
    const { sec, part, late } = remaining(g);
    left.textContent = late && sec < 10 ? "目安の時間を過ぎましたが、計算は続いています。" : `残りは約 ${fmtDur(Math.max(sec, 1))} です。`;
    // 見積もりが変わっても、棒は後ろに戻さない
    ui.bar = { key: g.key, at: Math.max(ui.bar?.key === g.key ? ui.bar.at : 0, Math.min(96, 100 * part)) };
    $("#m-bar").style.width = `${ui.bar.at}%`;
  }

  // ------------------------------------------------------------ まとめ
  /** 組を右側に出し、左側の題材と予想もそれに合わせる。 */
  function open(key) {
    const m = byId(key.split("_")[0]); if (!m) return;
    ui.key = key; store.set("c8-mission", key);
    $(`input[name="m-id"][value="${m.id}"]`).checked = true;
    renderChoices();
    const i = guesses()[key], el = i == null ? null : $(`input[name="m-guess"][value="${i}"]`);
    if (el) el.checked = true;
  }
  function render() {
    if (!ui.key && state.runs.length) {
      const back = store.get("c8-mission");
      if (group(back)) open(back);
    }
    renderForm(); renderResult();
  }

  buildForm(); renderChoices();
  $("#m-form").addEventListener("change", e => { if (e.target.name === "m-id") renderChoices(); renderForm(); });
  $("#m-form").addEventListener("submit", e => { e.preventDefault(); start(); });
  $("#m-cancel").addEventListener("click", cancel);
  $("#m-body").addEventListener("click", e => {
    if (e.target.id === "m-retry") { delete ui.errors[ui.key]; render(); }
    const b = e.target.closest("[data-run]"); if (b) Easy.openRun(b.dataset.run);
  });
  setInterval(() => { if (!$("#m-result").hidden) tick(); }, 1000);

  window.C8Missions = { render, open, group, groupKey, current: () => ui.key };
})();
