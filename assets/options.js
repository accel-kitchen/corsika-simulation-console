/*
 * c8_air_shower のコマンドラインオプション定義（単一の表）。
 *
 * 正は ~/corsika8/logs/c8_help.txt（配布 corsika8-icrc2025.sif の --help 実出力、2026-09-04 取得）。
 * server.py の ALLOWED と一致させること。ここを変えたら向こうも変える。
 *
 *   key      : フォームと API で使う識別子
 *   flag     : コマンドラインの表記
 *   type     : int | float | float2 | choice | flag
 *   ui       : 'manual' は index.html に手書きの入力欄がある（id="opt-<key>"）。無指定なら group の枠に自動生成
 *   group    : physics | cuts | thin（自動生成先）
 *   excludes : 同時に指定できないオプション
 */
window.C8_OPTIONS = [
  // ---- 一次粒子（index.html に手書き）----
  { key: "pdg",          flag: "-p",             type: "int",    ui: "manual", excludes: ["Z", "A"],
    label: "PDG コード", help: "陽子 2212 / 光子 22 / 電子 11 / μ− 13 / νe 12 / νμ 14 / τ 15 / ντ 16" },
  { key: "Z",            flag: "-Z",             type: "int",    ui: "manual", min: 0, max: 26, excludes: ["pdg"],
    label: "原子番号 Z" },
  { key: "A",            flag: "-A",             type: "int",    ui: "manual", min: 1, max: 58, excludes: ["pdg"], needs: "Z",
    label: "質量数 A" },
  { key: "energy",       flag: "-E",             type: "float",  ui: "manual", min: 0, excludes: ["energy_range"],
    label: "一次エネルギー", unit: "GeV" },
  { key: "energy_range", flag: "--energy_range", type: "float2", ui: "manual", min: 0, excludes: ["energy"],
    label: "エネルギー範囲", unit: "GeV" },
  { key: "eslope",       flag: "--eslope",       type: "float",  ui: "manual", default: -1,
    label: "べき指数", help: "dN/dE = E^eslope。範囲指定のときだけ効く" },
  { key: "zenith",       flag: "-z",             type: "float",  ui: "manual", min: 0, max: 90, default: 0,
    label: "天頂角", unit: "°" },
  { key: "azimuth",      flag: "-a",             type: "float",  ui: "manual", min: 0, max: 360, default: 0,
    label: "方位角", unit: "°" },

  // ---- 出力・実行制御（index.html に手書き）----
  { key: "nevent",       flag: "-N",             type: "int",    ui: "manual", min: 1, default: 1,
    label: "シャワー本数" },
  { key: "seed",         flag: "-s",             type: "int",    ui: "manual", min: 0, max: Number.MAX_SAFE_INTEGER, default: 0,
    label: "乱数種", help: "0 は「毎回ランダム」の意味。再現性のため必ず明示する" },
  { key: "verbosity",    flag: "-v",             type: "choice", ui: "manual", default: "info",
    choices: ["warn", "info", "debug", "trace"], label: "ログの詳細度" },
  { key: "compress",     flag: "--compress",     type: "flag",   ui: "manual",
    label: "出力を tarball に固める" },
  { key: "disable_interaction_histograms", flag: "--disable-interaction-histograms", type: "flag", ui: "manual",
    label: "相互作用ヒストグラムを出さない" },

  // ---- 物理モデル（自動生成）----
  { key: "hadronModel",  flag: "-M",             type: "choice", group: "physics", default: "SIBYLL-2.3d",
    choices: ["SIBYLL-2.3d", "QGSJet-II.04", "QGSJet-III", "EPOS-LHC", "Pythia8"],
    label: "高エネルギーハドロンモデル" },
  { key: "hadronModelTransitionEnergy", flag: "-T", type: "float", group: "physics", min: 0, default: 79.4328,
    label: "高/低エネルギーモデルの切替", unit: "GeV", help: "この下は FLUKA が担当" },
  { key: "neutrino_interaction_type", flag: "--neutrino-interaction-type", type: "choice", group: "physics", default: "both",
    choices: ["both", "CC", "NC", "charged", "neutral"], label: "ニュートリノ相互作用" },
  { key: "track_neutrinos",   flag: "--track-neutrinos",   type: "flag", group: "physics", label: "ニュートリノも追跡" },
  { key: "force_interaction", flag: "--force-interaction", type: "flag", group: "physics", label: "最初の相互作用点を固定" },
  { key: "force_decay",       flag: "--force-decay",       type: "flag", group: "physics", label: "一次粒子を即座に崩壊させる" },

  // ---- カットとジオメトリ（自動生成）----
  { key: "emcut",   flag: "--emcut",  type: "float", group: "cuts", min: 1e-6, max: 1e13, default: 0.0005,
    label: "電磁成分カット", unit: "GeV", help: "光子・電子・陽電子の下限運動エネルギー。計算時間に最も効く" },
  { key: "hadcut",  flag: "--hadcut", type: "float", group: "cuts", min: 0.02, max: 1e13, default: 0.3,
    label: "ハドロンカット", unit: "GeV" },
  { key: "mucut",   flag: "--mucut",  type: "float", group: "cuts", min: 1e-6, max: 1e13, default: 0.3,
    label: "ミューオンカット", unit: "GeV" },
  { key: "taucut",  flag: "--taucut", type: "float", group: "cuts", min: 1e-6, max: 1e13, default: 0.3,
    label: "タウカット", unit: "GeV" },
  { key: "max_deflection_angle", flag: "--max-deflection-angle", type: "float", group: "cuts", min: 1e-8, max: 1, default: 0.2,
    label: "最大偏向角", unit: "rad", help: "追跡 1 ステップあたり" },
  { key: "observation_level", flag: "--observation-level", type: "float", group: "cuts", min: -1000, max: 100000, default: 0,
    label: "観測面の高さ", unit: "m" },
  { key: "injection_height",  flag: "--injection-height",  type: "float", group: "cuts", min: -1000, max: 1e6, default: 112750,
    label: "入射点の高さ", unit: "m" },

  // ---- 間引きと電波（自動生成）----
  { key: "emthin",     flag: "--emthin",     type: "float", group: "thin", min: 0, max: 1, default: 1e-6,
    label: "間引き開始の割合", help: "一次エネルギーに対するこの割合を下回った電磁粒子から間引く" },
  { key: "max_weight", flag: "--max-weight", type: "float", group: "thin", min: 0, default: 0,
    label: "重みの上限", help: "0 で Kobal の最適値 × 0.5" },
  { key: "multithin",  flag: "--multithin",  type: "flag",  group: "thin", label: "間引いた粒子を重み 0 で残す" },
  { key: "ring",       flag: "--ring",       type: "int",   group: "thin", min: 0, max: 20, default: 0,
    label: "電波観測点のリング数", help: "星形配置の同心円の数。0 で電波出力なし" },
];

/* PDG コードのプルダウン */
window.C8_PDG_CHOICES = [
  { pdg: 2212, label: "陽子 (2212)" },
  { pdg: 22,   label: "光子 (22)" },
  { pdg: 11,   label: "電子 (11)" },
  { pdg: 13,   label: "ミューオン μ− (13)" },
  { pdg: 12,   label: "νe (12)" },
  { pdg: 14,   label: "νμ (14)" },
  { pdg: 15,   label: "τ (15)" },
  { pdg: 16,   label: "ντ (16)" },
];

/* マニュアル Part 5「よく使う組み合わせ」。名前と種は触らない */
window.C8_PRESETS = [
  { id: "test",     label: "1 TeV 動作確認",  note: "陽子・鉛直・1 本。十数秒",
    params: { pdg: 2212, energy: 1e3, zenith: 0, nevent: 1 } },
  { id: "iron",     label: "鉄核 30°",        note: "Z=26 A=56, 100 TeV, 10 本。数時間",
    params: { Z: 26, A: 56, energy: 1e5, zenith: 30, nevent: 10 } },
  { id: "spectrum", label: "スペクトル",      note: "1〜100 TeV を E^-2.7 で 100 本",
    params: { pdg: 2212, energy_range: [1e3, 1e5], eslope: -2.7, nevent: 100 } },
  { id: "fast",     label: "軽量",            note: "100 TeV, emcut 1e-2 で 5 本。低エネ成分は落ちる",
    params: { pdg: 2212, energy: 1e5, emcut: 1e-2, nevent: 5 } },
];
