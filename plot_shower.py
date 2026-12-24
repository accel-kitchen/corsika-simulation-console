#!/usr/bin/env python3
"""
CORSIKA 8 の出力を可視化する。

    python plot_shower.py --input-dir ~/corsika8/runs/foo --output-dir ~/corsika8/runs/foo/plots

複数の --input-dir を渡すと重ね描き（比較）になる。

    python plot_shower.py --input-dir A --input-dir B --plots long,ldf --output-dir cmp

作れる図（--plots で選ぶ。既定は long,footprint,ldf,shower3d_full）:

    long        縦方向発達 N(X)
    footprint   地表での粒子分布（x-y 散布図）
    ldf         横方向分布（コア距離に対する密度）
    energyloss  大気中のエネルギー損失 dE/dX
    production  生成点ベースの縦方向発達
    interactions 最初の相互作用で出た二次粒子
    shower3d    シャワー軸の 3D 表示 + 地表の足跡（発達している範囲に寄る）
    shower3d_full 3D 全体図。注入点から地表まで、地表の粒子も全部入れる
    all         上の全部

図中のラベルは既定で英語。--lang ja で日本語になる。日本語フォントが見つからない環境では、
文字化けを避けるため自動で英語に戻す。
"""

import argparse
import json
import math
import os
import sys

import matplotlib

matplotlib.use("Agg")  # 画面の無い環境でも動くように
import matplotlib.patheffects as pe
import matplotlib.pyplot as plt
import numpy as np
import yaml
from matplotlib.ticker import MaxNLocator

from corsika.io import Library

# --------------------------------------------------------------------------
# 配色 — 色覚多様性の検証を通した並び順を固定で使う。
# 散布図は全ペアが同時に見えるので、検証を通っている先頭 3 スロットに絞る。
# --------------------------------------------------------------------------
SLOTS = ["#2a78d6", "#eb6834", "#1baf7a", "#eda100",
         "#e87ba4", "#008300", "#4a3aa7", "#e34948"]

C_PHOTON, C_EM, C_MUON, C_HADRON = SLOTS[0], SLOTS[1], SLOTS[2], SLOTS[3]

INK, INK_2, INK_3 = "#1a1a17", "#55534c", "#8a877e"
SURFACE = "#fcfcfb"

# 配布 .sif ではソースに固定されていて変えられない条件（plan.html の D-1 / D-2）。
# 結果の解釈に直結するので、図と CSV に必ず書き出す。
FIXED_CONDITIONS = (
    "Atmosphere: US-Std (Keilhauer) · B-field: uniform 50 µT along x · "
    "profile binning: 10 g/cm² — all fixed in this build"
)

LANG = "en"


def tr(en, ja):
    """図中の文字。--lang ja のときだけ日本語にする。"""
    return ja if LANG == "ja" else en


# 日本語フォントの候補。前から順に探す。WSL では Windows 側のフォントも使える
JA_FONT_FAMILIES = ["Noto Sans CJK JP", "Noto Sans JP", "IPAexGothic", "IPAGothic",
                    "TakaoGothic", "VL Gothic", "Hiragino Sans", "Yu Gothic", "Meiryo"]
JA_FONT_FILES = [("YuGothM.ttc", "YuGothB.ttc"), ("meiryo.ttc", "meiryob.ttc"),
                 ("BIZ-UDGothicR.ttc", "BIZ-UDGothicB.ttc"), ("msgothic.ttc",)]
JA_FONT_DIRS = ["/mnt/c/Windows/Fonts", "C:/Windows/Fonts"]


def find_ja_font():
    """使える日本語フォントの名前を返す。無ければ None。"""
    from matplotlib import font_manager as fm
    have = {f.name for f in fm.fontManager.ttflist}
    for fam in JA_FONT_FAMILIES:
        if fam in have:
            return fam
    for d in JA_FONT_DIRS:
        for files in JA_FONT_FILES:
            paths = [os.path.join(d, f) for f in files]
            if not os.path.exists(paths[0]):
                continue
            try:
                for p in paths:
                    if os.path.exists(p):
                        fm.fontManager.addfont(p)
                return fm.FontProperties(fname=paths[0]).get_name()
            except Exception as e:
                print(f"  [warn] フォントを読めません: {paths[0]} ({e})", file=sys.stderr)
    return None


FIXED_CONDITIONS_JA = (
    "大気: 米国標準大気 (Keilhauer) · 磁場: x 方向に一様 50 µT · "
    "深さの刻み: 10 g/cm² — このバージョンでは固定"
)

SPECIES = {
    "photon": dict(label="Photons", color=C_PHOTON, pdg=[22]),
    "em":     dict(label="e$^-$ + e$^+$", color=C_EM, pdg=[11, -11]),
    "muon":   dict(label="$\\mu^\\pm$", color=C_MUON, pdg=[13, -13]),
    "hadron": dict(label="Hadrons", color=C_HADRON, pdg=None),  # 上記以外
}
SPECIES_ORDER = ["photon", "em", "muon", "hadron"]

PLOT_KINDS = ["long", "footprint", "ldf", "energyloss", "production",
              "interactions", "shower3d", "shower3d_full"]


# --------------------------------------------------------------------------
# 大気モデル — CORSIKA 8 が使っている USStdBK をそのまま実装する
# --------------------------------------------------------------------------
class Atmosphere:
    """
    米国標準大気（Keilhauer パラメータ化）。CORSIKA 8 の
    `corsika/media/CORSIKA7Atmospheres.hpp` にある USStdBK の 5 層と同じ係数を使う。

    鉛直方向の大気深さ:
        T(h) = a_i + b_i * exp(-h / c_i)     （第 1〜4 層）
        T(h) = a_5 - b_5 * h / c_5           （第 5 層）
    h, c は cm、T は g/cm²。a は「最上端で T=0」と層境界での連続性から決まる。
    この実装で海面の深さは 1033.9 g/cm² になり、既知の値と一致する。
    """

    # (層の上端 [km], b [g/cm²], c [cm])
    LAYERS = [
        (7.0, 1183.6071, 954248.34),
        (11.4, 1143.0425, 800005.34),
        (37.0, 1322.9748, 629568.93),
        (100.0, 655.67307, 737521.77),
        (112.8, 1.0, 1e9),
    ]

    def __init__(self):
        tops = [l[0] * 1e5 for l in self.LAYERS]  # cm
        b = [l[1] for l in self.LAYERS]
        c = [l[2] for l in self.LAYERS]
        a = [0.0] * 5
        # 最上端で T = 0
        a[4] = b[4] * tops[4] / c[4]
        # 下向きに連続性で決める
        for i in (3, 2, 1, 0):
            t_upper = self._eval(i + 1, tops[i], a, b, c)
            a[i] = t_upper - b[i] * math.exp(-tops[i] / c[i])
        self._a, self._b, self._c, self._tops = a, b, c, tops

    @staticmethod
    def _eval(i, h_cm, a, b, c):
        if i == 4:
            return a[4] - b[4] * h_cm / c[4]
        return a[i] + b[i] * math.exp(-h_cm / c[i])

    def depth(self, h_m):
        """高度 [m] → 鉛直大気深さ [g/cm²]"""
        h = np.atleast_1d(np.asarray(h_m, dtype=float)) * 100.0  # cm
        out = np.zeros_like(h)
        for k, hv in enumerate(h):
            hv = min(max(hv, 0.0), self._tops[4])
            i = next((j for j, t in enumerate(self._tops) if hv <= t), 4)
            out[k] = self._eval(i, hv, self._a, self._b, self._c)
        return out if np.ndim(h_m) else float(out[0])

    def height(self, depth_gcm2):
        """鉛直大気深さ [g/cm²] → 高度 [m]。depth() を二分法で逆に解く。"""
        d = np.atleast_1d(np.asarray(depth_gcm2, dtype=float))
        out = np.zeros_like(d)
        top = self._tops[4] / 100.0  # m
        for k, dv in enumerate(d):
            if dv <= 0:
                out[k] = top
                continue
            lo, hi = 0.0, top
            if dv >= self.depth(0.0):
                out[k] = 0.0
                continue
            for _ in range(80):
                mid = 0.5 * (lo + hi)
                if self.depth(mid) > dv:
                    lo = mid
                else:
                    hi = mid
            out[k] = 0.5 * (lo + hi)
        return out if np.ndim(depth_gcm2) else float(out[0])


ATM = Atmosphere()


# --------------------------------------------------------------------------
# 実行データの読み込み
# --------------------------------------------------------------------------
class Run:
    """1 つの出力ディレクトリ。必要になった時点で読む。"""

    def __init__(self, path, label=None):
        self.path = os.path.abspath(os.path.expanduser(path))
        self.lib = Library(self.path)
        self.config = self.lib.config or {}
        self.names = list(self.lib.names)
        self._cache = {}
        self.ldf_points = 0      # 横方向分布で実際に描けた点の数（いちばん多い粒子種）
        self.units = self._read_units("particles")
        self.meta = parse_args_string(self.config.get("args", ""))
        self.summary = self._read_yaml("summary.yaml") or {}
        self.label = label or os.path.basename(self.path)

    def _read_yaml(self, *parts):
        p = os.path.join(self.path, *parts)
        try:
            with open(p, encoding="utf-8") as f:
                return yaml.safe_load(f)
        except Exception:
            return None

    def _read_units(self, sub):
        cfg = self._read_yaml(sub, "config.yaml") or {}
        return cfg.get("units", {}) or {}

    def get(self, name):
        """出力を pandas で。無ければ None。"""
        if name in self._cache:
            return self._cache[name]
        df = None
        if name in self.names:
            try:
                df = self.lib.get(name).astype("pandas")
            except Exception as e:
                print(f"  [warn] {self.label}: {name} を読めません ({e})", file=sys.stderr)
        if df is not None and "weight" in df.columns:
            # --multithin は間引いた粒子も重み 0 で残す。数には入らないので落とす
            df = df[df["weight"] > 0]
        self._cache[name] = df
        return df

    @property
    def length_unit(self):
        return self.units.get("length", "m")

    @property
    def n_showers(self):
        """この出力に入っているシャワーの本数。1 本あたりに直すときの分母。"""
        try:
            n = int(self.summary.get("showers") or 0)
        except (TypeError, ValueError):
            n = 0
        if n < 1:
            prof = self.get("profile")
            n = int(prof["shower"].nunique()) if prof is not None and "shower" in prof else 1
        return max(n, 1)

    def title(self):
        n = self.n_showers
        if LANG == "ja":
            return self.title_ja() + (f"・{n} 本" if n > 1 else "")
        s = self.meta.get("desc", self.label)
        return f"{s}, {n} showers" if n > 1 else s

    def title_ja(self):
        prim = self.meta["primary"]
        prim = {"Proton": "陽子", "Photon": "光（ガンマ線）", "Electron": "電子", "Muon": "ミューオン",
                "Fe-56": "鉄の原子核", "He-4": "ヘリウムの原子核"}.get(prim, prim)
        return f"{prim}・{self.meta['energy_text']}・天頂角 {self.meta['zenith']:g}°"


def parse_args_string(args):
    """config.yaml の args から一次粒子・エネルギー・角度を読み取る。"""
    out = {"zenith": 0.0, "azimuth": 0.0, "obs_level": 0.0,
           "inj_height": 112750.0, "energy": None, "erange": None,
           "primary": "primary", "seed": None, "nevent": None}
    tok = str(args or "").split()
    el = ["", "H", "He", "Li", "Be", "B", "C", "N", "O", "F", "Ne", "Na", "Mg",
          "Al", "Si", "P", "S", "Cl", "Ar", "K", "Ca", "Sc", "Ti", "V", "Cr", "Mn", "Fe"]
    pdg_name = {"2212": "Proton", "22": "Photon", "11": "Electron", "13": "Muon",
                "12": "nu_e", "14": "nu_mu", "15": "Tau", "16": "nu_tau"}
    Z = A = None
    for i, t in enumerate(tok):
        nxt = tok[i + 1] if i + 1 < len(tok) else None
        if nxt is None:
            continue
        try:
            if t in ("-p", "--pdg"):
                out["primary"] = pdg_name.get(nxt, f"PDG {nxt}")
            elif t == "-Z":
                Z = int(float(nxt))
            elif t == "-A":
                A = int(float(nxt))
            elif t in ("-E", "--energy"):
                out["energy"] = float(nxt)
            elif t == "--energy_range":
                out["erange"] = (float(nxt), float(tok[i + 2]))
            elif t in ("-z", "--zenith"):
                out["zenith"] = float(nxt)
            elif t in ("-a", "--azimuth"):
                out["azimuth"] = float(nxt)
            elif t == "--observation-level":
                out["obs_level"] = float(nxt)
            elif t == "--injection-height":
                out["inj_height"] = float(nxt)
            elif t in ("-s", "--seed"):
                out["seed"] = int(float(nxt))
            elif t in ("-N", "--nevent"):
                out["nevent"] = int(float(nxt))
        except (ValueError, IndexError):
            pass
    if Z is not None:
        nm = el[Z] if 0 < Z < len(el) else f"Z={Z}"
        out["primary"] = f"{nm}-{A}" if A else nm
    e = out["energy"]
    if e:
        estr = (f"{e / 1e6:g} PeV" if e >= 1e6 else
                f"{e / 1e3:g} TeV" if e >= 1e3 else f"{e:g} GeV")
    elif out["erange"]:
        lo, hi = out["erange"]
        estr = f"{lo:g}–{hi:g} GeV"
    else:
        estr = "?"
    out["energy_text"] = estr
    out["desc"] = f"{out['primary']}, {estr}, zenith {out['zenith']:g}°"
    return out


# --------------------------------------------------------------------------
# 描画の共通部品
# --------------------------------------------------------------------------
def apply_lang(lang):
    """図の言語を決める。日本語フォントが無ければ英語のまま。"""
    global LANG
    LANG = "en"
    if lang != "ja":
        return
    fam = find_ja_font()
    if not fam:
        print("  [warn] 日本語フォントが見つからないので、図は英語で描きます", file=sys.stderr)
        return
    LANG = "ja"
    # 日本語フォントに無い記号は DejaVu Sans で補う
    plt.rcParams["font.family"] = [fam, "DejaVu Sans"]
    for key, name in (("photon", "光（ガンマ線）"), ("em", "電子・陽電子"),
                      ("muon", "ミューオン"), ("hadron", "ハドロン")):
        SPECIES[key]["label"] = name


def apply_style(opt):
    plt.rcParams.update({
        "figure.facecolor": SURFACE, "axes.facecolor": SURFACE,
        "savefig.facecolor": SURFACE, "axes.edgecolor": INK_3,
        "axes.labelcolor": INK, "axes.titlecolor": INK, "text.color": INK,
        "xtick.color": INK_2, "ytick.color": INK_2,
        "axes.linewidth": 0.8, "font.size": 11,
        "axes.spines.top": False, "axes.spines.right": False,
        "legend.frameon": False, "figure.dpi": opt.dpi,
    })


def title_block(ax, title, subtitle, note=True):
    ax.set_title(title, pad=30, fontsize=13, fontweight="bold", loc="left")
    ax.annotate(subtitle, xy=(0, 1.012), xycoords="axes fraction",
                color=INK_2, fontsize=10, va="bottom")


def fig_title(fig, title, subtitle=None, note=None):
    """
    図全体の見出し。図の高さが変わっても行間が詰まらないよう、
    軸座標ではなくインチ基準で置く。返り値は tight_layout に渡す rect の上端。
    """
    h = max(fig.get_figheight(), 1.0)
    fig.suptitle(title, x=0.006, y=1 - 0.26 / h, ha="left", va="top",
                 fontsize=13, fontweight="bold")
    used = 0.52
    if subtitle:
        fig.text(0.006, 1 - used / h, subtitle, ha="left", va="top",
                 color=INK_2, fontsize=10)
        used += 0.22
    if note:
        fig.text(0.006, 1 - used / h, note, ha="left", va="top",
                 color=INK_3, fontsize=8.5)
        used += 0.20
    return 1 - (used + 0.10) / h


def fixed_note(fig):
    """D-1 / D-2 の明示 — 変えられない前提を図に必ず残す。"""
    fig.text(0.005, 0.004, tr(FIXED_CONDITIONS, FIXED_CONDITIONS_JA), fontsize=7.2, color=INK_3,
             ha="left", va="bottom")


def end_labels(ax, entries, log_y=False, min_gap=0.052):
    """線の終端に直接ラベル。重なったら軸座標で押し広げる。"""
    placed = []
    for x, y, text, color in entries:
        y = np.asarray(y, dtype=float)
        good = np.isfinite(y) & (y > 0 if log_y else np.isfinite(y))
        if not good.any():
            continue
        i = np.where(good)[0][-1]
        placed.append([float(np.asarray(x)[i]), float(y[i]), text, color])
    if not placed:
        return
    lo, hi = ax.get_ylim()

    def frac(v):
        if log_y:
            if v <= 0 or lo <= 0:
                return 0.0
            return (np.log10(v) - np.log10(lo)) / (np.log10(hi) - np.log10(lo))
        return (v - lo) / (hi - lo)

    placed.sort(key=lambda p: p[1])
    fr = [frac(p[1]) for p in placed]
    for i in range(1, len(fr)):
        if fr[i] - fr[i - 1] < min_gap:
            fr[i] = fr[i - 1] + min_gap
    for (x, _, text, color), f in zip(placed, fr):
        ax.annotate(text, xy=(x, float(np.clip(f, 0.02, 0.98))),
                    xycoords=ax.get_xaxis_transform(), xytext=(7, 0),
                    textcoords="offset points", color=color, fontsize=9,
                    fontweight="bold", va="center", annotation_clip=False)


def set_scales(ax, opt, which):
    """E-8: 軸の対数/線形と範囲。"""
    xs = getattr(opt, f"{which}_xscale", None)
    ys = getattr(opt, f"{which}_yscale", None)
    if xs:
        ax.set_xscale(xs)
    if ys:
        ax.set_yscale(ys)
    xl = getattr(opt, f"{which}_xlim", None)
    yl = getattr(opt, f"{which}_ylim", None)
    if xl:
        ax.set_xlim(*xl)
    if yl:
        ax.set_ylim(*yl)


def save(fig, opt, outdir, stem):
    os.makedirs(outdir, exist_ok=True)
    fixed_note(fig)
    path = os.path.join(outdir, f"{stem}.{opt.format}")
    fig.savefig(path, bbox_inches="tight")
    plt.close(fig)
    return path


def dump_csv(opt, outdir, stem, df):
    """E-10: 図に使った数値をそのまま CSV で残す。"""
    if not opt.csv or df is None:
        return None
    os.makedirs(outdir, exist_ok=True)
    path = os.path.join(outdir, f"{stem}.csv")
    with open(path, "w", encoding="utf-8") as f:
        f.write(f"# {FIXED_CONDITIONS}\n")
        df.to_csv(f, index=False)
    return path


def species_split(df, wanted):
    """PDG コードで粒子種に切り分ける。wanted の順で返す。"""
    pdg = df["pdg"].to_numpy()
    known = [c for k in SPECIES_ORDER if SPECIES[k]["pdg"] for c in SPECIES[k]["pdg"]]
    out = {}
    for key in wanted:
        codes = SPECIES[key]["pdg"]
        out[key] = df[~np.isin(pdg, known)] if codes is None else df[np.isin(pdg, codes)]
    return out


def weights_of(df):
    """間引き（thinning）の重み。1 行が何個ぶんの粒子を代表しているか。"""
    if "weight" in df.columns:
        return df["weight"].to_numpy(dtype=float)
    return np.ones(len(df))


def count_text(df):
    """凡例に出す粒子数。間引いていれば、重みを足した推定値に ≈ を付ける。"""
    w = weights_of(df)
    return f"{len(df)}" if np.all(w == 1.0) else f"≈{w.sum():.0f}"


def run_colors(runs):
    """重ね描きのとき run ごとに色を割り当てる（折れ線なので隣接ペア基準で 8 まで）。"""
    return {r.label: SLOTS[i % len(SLOTS)] for i, r in enumerate(runs)}


def subtitle_for(runs, extra=""):
    if len(runs) == 1:
        s = runs[0].title()
    else:
        s = tr(f"{len(runs)} runs compared", f"{len(runs)} 件を比較")
    return f"{s}   ·   {extra}" if extra else s


# --------------------------------------------------------------------------
# 1) 縦方向発達
# --------------------------------------------------------------------------
def _profile_series(run, key, source="profile"):
    df = run.get(source)
    if df is None:
        return None, None
    df = df.groupby("X", as_index=False).mean(numeric_only=True)
    x = df["X"].to_numpy()
    if source == "profile":
        col = {"photon": ["photon"], "em": ["electron", "positron"],
               "muon": ["muplus", "muminus"], "hadron": ["hadron"]}[key]
    else:
        col = {"photon": ["photon"], "em": ["electron-positron"],
               "muon": ["muon"], "hadron": ["hadron"]}[key]
    have = [c for c in col if c in df.columns]
    if not have:
        return x, None
    return x, df[have].sum(axis=1).to_numpy()


def charged_profile(run):
    """
    荷電粒子数 N_ch(X)。Xmax は慣例どおりこれの最大で決める
    （光子の数は電磁カットの値に強く左右されるので使わない）。
    """
    df = run.get("profile")
    if df is None:
        return None, None
    df = df.groupby("X", as_index=False).mean(numeric_only=True)
    if "charged" in df.columns:
        y = df["charged"]
    else:
        have = [c for c in ("electron", "positron", "muplus", "muminus", "hadron")
                if c in df.columns]
        if not have:
            return df["X"].to_numpy(), None
        y = df[have].sum(axis=1)
    return df["X"].to_numpy(), np.nan_to_num(y.to_numpy())


def plot_longitudinal(runs, opt, outdir, source="profile"):
    stem = "shower_longitudinal" if source == "profile" else "shower_production"
    title = (tr("Longitudinal shower development", "粒子の数の移り変わり") if source == "profile"
             else tr("Production profile", "粒子が生まれた深さ"))
    species = opt.species
    multi = len(runs) > 1
    rc = run_colors(runs)
    rows = []

    if multi and len(species) > 1:
        # run × 粒子種 の 2 軸になるので、粒子種で面を分ける（色は run）
        n = len(species)
        ncol = min(2, n)
        nrow = int(math.ceil(n / ncol))
        fig, axes = plt.subplots(nrow, ncol, figsize=(opt.width * ncol / 1.35,
                                                      opt.height * nrow / 1.25),
                                 squeeze=False)
        for ax, key in zip(axes.flat, species):
            for r in runs:
                x, y = _profile_series(r, key, source)
                if y is None:
                    continue
                yy = np.where(y > 0, y, np.nan) if opt.long_yscale == "log" else y
                ax.plot(x, yy, color=rc[r.label], lw=2.0, label=r.label)
                rows += [dict(run=r.label, species=key, X=a, N=b) for a, b in zip(x, y)]
            ax.set_title(SPECIES[key]["label"], fontsize=11, color=INK_2, loc="left")
            set_scales(ax, opt, "long")
            ax.grid(True, which="major", color=INK_3, alpha=0.18, lw=0.7)
            ax.set_xlabel(tr("Slant depth $X$  (g/cm$^2$)", "通ってきた空気の量 $X$  (g/cm$^2$)"))
            ax.set_ylabel("$N(X)$")
        for ax in axes.flat[len(species):]:
            ax.remove()
        axes.flat[0].legend(fontsize=9, labelcolor=INK_2)
        top = fig_title(fig, title, subtitle_for(runs))
        fig.tight_layout(rect=(0, 0.015, 1, top))
    else:
        fig, ax = plt.subplots(figsize=(opt.width, opt.height))
        entries = []
        for r in runs:
            for key in species:
                x, y = _profile_series(r, key, source)
                if y is None:
                    continue
                color = rc[r.label] if multi else SPECIES[key]["color"]
                label = r.label if multi else SPECIES[key]["label"]
                yy = np.where(y > 0, y, np.nan) if opt.long_yscale == "log" else y
                ax.plot(x, yy, color=color, lw=2.0, label=label,
                        solid_capstyle="round")
                entries.append((x, yy, label, color))
                rows += [dict(run=r.label, species=key, X=a, N=b) for a, b in zip(x, y)]
        ax.set_xlabel(tr("Slant depth $X$  (g/cm$^2$)", "通ってきた空気の量 $X$  (g/cm$^2$)"))
        ax.set_ylabel(tr("Number of particles  $N(X)$", "粒子の数  $N(X)$"))
        set_scales(ax, opt, "long")
        ax.grid(True, which="major", color=INK_3, alpha=0.18, lw=0.7)
        # 日本語は Xmax の文字が長い。上に余白を取り、線の端の名前と重複する凡例は省く
        ax.margins(x=0.16, y=tr(0.05, 0.14))
        if len(entries) > (4 if LANG == "ja" else 1):
            ax.legend(loc="upper right", ncol=2, fontsize=9, labelcolor=INK_2)
        title_block(ax, title, subtitle_for(runs))
        # Xmax。比較のときは 1 本だけ線を引くと誤解するので出さない
        if source == "profile" and not multi:
            x, y = charged_profile(runs[0])
            if y is not None and np.nanmax(y) > 0:
                xmax = x[int(np.nanargmax(y))]
                ax.axvline(xmax, color=INK_3, lw=0.8, ls=(0, (4, 3)), zorder=0)
                ax.annotate(tr(f"$X_\\mathrm{{max}}\\approx{xmax:.0f}$ g/cm$^2$ (charged)",
                               f"電気を持つ粒子が最も多い所  約 {xmax:.0f} g/cm$^2$"),
                            xy=(xmax, 0.985), xycoords=ax.get_xaxis_transform(),
                            xytext=(6, 0), textcoords="offset points",
                            color=INK_2, fontsize=9, va="top")
        if len(entries) <= 4:
            end_labels(ax, entries, log_y=(opt.long_yscale == "log"))
        fig.tight_layout()

    import pandas as pd
    dump_csv(opt, outdir, stem, pd.DataFrame(rows))
    return save(fig, opt, outdir, stem)


# --------------------------------------------------------------------------
# 2) 地表の足跡
# --------------------------------------------------------------------------
def plot_footprint(runs, opt, outdir):
    multi = len(runs) > 1
    rc = run_colors(runs)
    n = len(runs)
    ncol = min(2, n) if multi else 1
    nrow = int(math.ceil(n / ncol))
    size = min(opt.width, opt.height) * 1.15
    fig, axes = plt.subplots(nrow, ncol, figsize=(size * ncol, size * nrow),
                             squeeze=False)
    rows = []
    for ax, r in zip(axes.flat, runs):
        df = r.get("particles")
        if df is None or len(df) == 0:
            ax.text(0.5, 0.5, tr("no particles", "地表に届いた粒子はありません"), ha="center", va="center",
                    transform=ax.transAxes, color=INK_3)
            continue
        groups = species_split(df, opt.species)
        rr = np.hypot(df["x"].to_numpy(), df["y"].to_numpy())
        lim = float(np.percentile(rr, opt.footprint_percentile)) if len(rr) else 1.0
        lim = max(lim, 1.0) * 1.15
        n_out = int((rr > lim).sum())
        order = sorted(opt.species, key=lambda k: -len(groups[k]))
        for key in order:
            g = groups[key]
            if len(g) == 0:
                continue
            e = g["kinetic_energy"].to_numpy()
            s = opt.marker_min + (opt.marker_max - opt.marker_min) * \
                (np.log10(np.clip(e, 1e-6, None)) + 6.0) / 8.0
            ax.scatter(g["x"], g["y"], s=np.clip(s, opt.marker_min, opt.marker_max),
                       c=SPECIES[key]["color"], alpha=opt.alpha, linewidths=0.35,
                       edgecolors=SURFACE, label=f"{SPECIES[key]['label']}  ({count_text(g)})",
                       zorder=3)
            rows += [dict(run=r.label, species=key, x=a, y=b, kinetic_energy=c, weight=d)
                     for a, b, c, d in zip(g["x"], g["y"], e, weights_of(g))]
        halo = [pe.withStroke(linewidth=3.0, foreground=SURFACE)]
        ax.plot(0, 0, marker="+", ms=14, mew=1.8, color=INK, zorder=5, path_effects=halo)
        ax.set_xlim(-lim, lim)
        ax.set_ylim(-lim, lim)
        ax.set_aspect("equal")
        L = r.length_unit
        ax.set_xlabel(tr(f"x  ({L})", f"x 方向の位置  ({L})"))
        ax.set_ylabel(tr(f"y  ({L})", f"y 方向の位置  ({L})"))
        ax.grid(True, color=INK_3, alpha=0.18, lw=0.7)
        ax.axhline(0, color=INK_3, lw=0.7, alpha=0.5, zorder=1)
        ax.axvline(0, color=INK_3, lw=0.7, alpha=0.5, zorder=1)
        leg = ax.legend(loc="upper right", fontsize=9, labelcolor=INK_2,
                        markerscale=1.6, handletextpad=0.4, frameon=True,
                        facecolor=SURFACE, edgecolor=INK_3, framealpha=0.94)
        leg.get_frame().set_linewidth(0.6)
        leg.set_zorder(6)
        sub = r.title() if multi else subtitle_for(runs)
        extra = []
        if n_out:
            extra.append(tr(f"{n_out} outside ({opt.footprint_percentile:g}th pct)",
                            f"図の外に {n_out} 個"))
        if extra:
            sub += "   ·   " + ", ".join(extra)
        if multi:
            ax.set_title(r.label, fontsize=12, fontweight="bold", loc="left", pad=26)
            ax.annotate(sub, xy=(0, 1.012), xycoords="axes fraction",
                        color=INK_2, fontsize=9, va="bottom")
        else:
            title_block(ax, tr("Particle footprint at the observation level",
                               "地表に届いた粒子の位置"), sub)
    for ax in axes.flat[n:]:
        ax.remove()
    fig.tight_layout()
    import pandas as pd
    dump_csv(opt, outdir, "shower_footprint", pd.DataFrame(rows))
    return save(fig, opt, outdir, "shower_footprint")


# --------------------------------------------------------------------------
# 3) 横方向分布
# --------------------------------------------------------------------------
def plot_ldf(runs, opt, outdir):
    multi = len(runs) > 1
    rc = run_colors(runs)
    fig, ax = plt.subplots(figsize=(opt.width, opt.height))
    entries, rows = [], []
    inner_total = 0
    for r in runs:
        df = r.get("particles")
        if df is None or len(df) == 0:
            continue
        groups = species_split(df, opt.species)
        r_all = np.hypot(df["x"].to_numpy(), df["y"].to_numpy())
        r_all = r_all[r_all > 0]
        if len(r_all) == 0:
            continue
        inner_total += int((r_all < opt.ldf_rmin).sum())
        edges = np.logspace(np.log10(opt.ldf_rmin),
                            np.log10(max(r_all.max() * 1.05, opt.ldf_rmin * 10)),
                            opt.ldf_bins)
        area = np.pi * (edges[1:] ** 2 - edges[:-1] ** 2)
        centre = np.sqrt(edges[1:] * edges[:-1])
        for key in opt.species:
            g = groups[key]
            if len(g) == 0:
                continue
            rad = np.hypot(g["x"].to_numpy(), g["y"].to_numpy())
            # 打ち切りは実際に記録された行数で、密度は重みを足してシャワー 1 本あたりで出す
            cnt, _ = np.histogram(rad, bins=edges)
            wsum, _ = np.histogram(rad, bins=edges, weights=weights_of(g))
            dens = np.where(cnt >= opt.ldf_min_count, wsum / area / r.n_showers, np.nan)
            color = rc[r.label] if multi else SPECIES[key]["color"]
            label = (f"{r.label} · {SPECIES[key]['label']}" if multi and len(opt.species) > 1
                     else (r.label if multi else SPECIES[key]["label"]))
            ls = "-" if not multi else ["-", "--", ":", "-."][opt.species.index(key) % 4]
            ax.plot(centre, dens, color=color, lw=2.0, marker="o", ms=5,
                    mec=SURFACE, mew=0.8, label=label, ls=ls)
            entries.append((centre, dens, label, color))
            r.ldf_points = max(r.ldf_points, int(np.isfinite(dens).sum()))
            rows += [dict(run=r.label, species=key, r=a, density=b, count=int(c),
                          weighted_count=d, showers=r.n_showers)
                     for a, b, c, d in zip(centre, dens, cnt, wsum)]
    L = runs[0].length_unit
    ax.set_xlabel(tr(f"Distance from shower core  ({L})", f"中心からの距離  ({L})"))
    ax.set_ylabel(tr(f"Particle density per shower  (1/{L}$^2$)",
                     f"1 {L}$^2$ あたりの粒子の数（シャワー 1 本あたり）"))
    if any(np.isfinite(e[1]).any() for e in entries):
        set_scales(ax, opt, "ldf")
        ax.grid(True, which="major", color=INK_3, alpha=0.18, lw=0.7)
        ax.grid(True, which="minor", color=INK_3, alpha=0.08, lw=0.5)
        ax.margins(x=0.18)
        ax.legend(loc="upper right", fontsize=9, labelcolor=INK_2)
    else:
        # 描ける点が無い。対数軸にすると範囲が決まらず失敗するので、理由だけを書く
        for line in list(ax.lines):
            line.remove()
        entries = []
        ax.set_xticks([])
        ax.set_yticks([])
        ax.text(0.5, 0.5, tr("too few particles to draw a distribution",
                             "地表に届いた粒子が少なすぎて、描けません"),
                ha="center", va="center", transform=ax.transAxes, color=INK_3)
    sub = subtitle_for(runs, tr(f"bins <{opt.ldf_min_count} particles omitted",
                                f"{opt.ldf_min_count} 個より少ない区間は省略")
                             + (tr(f";  {inner_total} inside {opt.ldf_rmin:g} {L}",
                                   f"、{opt.ldf_rmin:g} {L} より内側に {inner_total} 個")
                                if inner_total else ""))
    title_block(ax, tr("Lateral distribution", "中心からの距離と、粒子の混み具合"), sub)
    if len(entries) <= 4:
        end_labels(ax, entries, log_y=(opt.ldf_yscale == "log"))
    fig.tight_layout()
    import pandas as pd
    dump_csv(opt, outdir, "shower_ldf", pd.DataFrame(rows))
    return save(fig, opt, outdir, "shower_ldf")


# --------------------------------------------------------------------------
# 4) エネルギー損失 dE/dX
# --------------------------------------------------------------------------
def plot_energyloss(runs, opt, outdir):
    multi = len(runs) > 1
    rc = run_colors(runs)
    fig, ax = plt.subplots(figsize=(opt.width, opt.height))
    entries, rows = [], []
    for r in runs:
        df = r.get("energyloss")
        if df is None:
            continue
        df = df.groupby("X", as_index=False).mean(numeric_only=True)
        col = "total" if "total" in df.columns else df.columns[-1]
        x, y = df["X"].to_numpy(), df[col].to_numpy()
        color = rc[r.label] if multi else SLOTS[0]
        ax.plot(x, y, color=color, lw=2.0, label=r.label)
        entries.append((x, y, r.label, color))
        rows += [dict(run=r.label, X=a, dEdX=b) for a, b in zip(x, y)]
        if not multi:
            i = int(np.nanargmax(y))
            ax.axvline(x[i], color=INK_3, lw=0.8, ls=(0, (4, 3)), zorder=0)
            ax.annotate(tr(f"peak $\\approx${x[i]:.0f} g/cm$^2$", f"最大  約 {x[i]:.0f} g/cm$^2$"),
                        xy=(x[i], 0.985), xycoords=ax.get_xaxis_transform(),
                        xytext=(6, 0), textcoords="offset points",
                        color=INK_2, fontsize=9, va="top")
    ax.set_xlabel(tr("Slant depth $X$  (g/cm$^2$)", "通ってきた空気の量 $X$  (g/cm$^2$)"))
    ax.set_ylabel(tr("Energy deposit  $dE/dX$  (GeV per g/cm$^2$)",
                     "空気に渡したエネルギー  $dE/dX$  (GeV / (g/cm$^2$))"))
    set_scales(ax, opt, "eloss")
    ax.grid(True, which="major", color=INK_3, alpha=0.18, lw=0.7)
    ax.margins(x=0.16)
    if multi:
        ax.legend(loc="upper right", fontsize=9, labelcolor=INK_2)
        end_labels(ax, entries, log_y=(opt.eloss_yscale == "log"))
    title_block(ax, tr("Energy deposit in the atmosphere", "空気に渡したエネルギー"),
                subtitle_for(runs))
    fig.tight_layout()
    import pandas as pd
    dump_csv(opt, outdir, "shower_energyloss", pd.DataFrame(rows))
    return save(fig, opt, outdir, "shower_energyloss")


# --------------------------------------------------------------------------
# 5) 最初の相互作用
# --------------------------------------------------------------------------
def plot_interactions(runs, opt, outdir):
    import pandas as pd
    multi = len(runs) > 1
    rc = run_colors(runs)
    fig, axes = plt.subplots(1, 2, figsize=(opt.width * 1.25, opt.height))
    rows = []
    labels_all = []
    for r in runs:
        df = r.get("interactions")
        if df is None or len(df) == 0:
            continue
        pdg = df["pdg"].to_numpy()
        groups = species_split(df, SPECIES_ORDER)
        counts = {k: len(v) / r.n_showers for k, v in groups.items()}
        labels_all.append((r.label, counts))
        p = np.sqrt(df["px"].to_numpy() ** 2 + df["py"].to_numpy() ** 2
                    + df["pz"].to_numpy() ** 2)
        color = rc[r.label] if multi else SLOTS[0]
        pp = p[p > 0]
        if len(pp):
            bins = np.logspace(np.log10(pp.min()), np.log10(pp.max() * 1.05), 18)
            axes[1].hist(pp, bins=bins, weights=np.full(len(pp), 1.0 / r.n_showers),
                         histtype="step", lw=2.0, color=color,
                         label=r.label)
        rows += [dict(run=r.label, pdg=int(a), px=b, py=c, pz=d)
                 for a, b, c, d in zip(pdg, df["px"], df["py"], df["pz"])]

    # 左: 二次粒子の種類別本数
    ax = axes[0]
    keys = SPECIES_ORDER
    width = 0.8 / max(len(labels_all), 1)
    for i, (lab, counts) in enumerate(labels_all):
        xs = np.arange(len(keys)) + i * width - 0.4 + width / 2
        ax.bar(xs, [counts[k] for k in keys], width=width * 0.9,
               color=rc[lab] if multi else [SPECIES[k]["color"] for k in keys],
               label=lab if multi else None, edgecolor=SURFACE, linewidth=1.5)
    ax.set_xticks(np.arange(len(keys)))
    ax.set_xticklabels([SPECIES[k]["label"] for k in keys], fontsize=9)
    ax.set_ylabel(tr("Secondaries per shower", "生まれた粒子の数（シャワー 1 本あたり）"))
    ax.grid(True, axis="y", color=INK_3, alpha=0.18, lw=0.7)
    ax.set_title(tr("By particle type", "粒子の種類"), fontsize=11, color=INK_2, loc="left")
    if multi:
        ax.legend(fontsize=9, labelcolor=INK_2)

    # 右: 運動量分布
    ax = axes[1]
    ax.set_xscale("log")
    ax.set_yscale(opt.inter_yscale)
    ax.set_xlabel(tr("Momentum  |p|  (GeV/c)", "運動量 |p|  (GeV/c)"))
    ax.set_ylabel(tr("Secondaries per shower", "生まれた粒子の数（シャワー 1 本あたり）"))
    ax.grid(True, which="major", color=INK_3, alpha=0.18, lw=0.7)
    ax.set_title(tr("Momentum distribution", "運動量の分布"), fontsize=11, color=INK_2, loc="left")
    if multi:
        ax.legend(fontsize=9, labelcolor=INK_2)

    top = fig_title(fig, tr("First interactions", "最初の衝突で生まれた粒子"), subtitle_for(runs))
    fig.tight_layout(rect=(0, 0.02, 1, top))
    dump_csv(opt, outdir, "shower_interactions", pd.DataFrame(rows))
    return save(fig, opt, outdir, "shower_interactions")


# --------------------------------------------------------------------------
# 6) 3D — シャワー軸の発達 + 地表の足跡
# --------------------------------------------------------------------------
def plot_shower3d(runs, opt, outdir, full=False):
    """
    シャワー軸に沿った縦方向発達を、実際の高度に直して 3D で描く。

    full=False: シャワーが発達している範囲に寄って描く（既定）
    full=True : 注入点から地表まで、地表の粒子も切らずに全部入れた全体図

    注意: これは粒子の飛跡ではない。icrc2025-beta2 の c8_air_shower は tracks を
    出力しないので、描けるのは (a) 軸に沿った粒子数の発達 と (b) 地表に到達した
    粒子の位置 の 2 つ。高度への変換は CORSIKA 8 が使う US 標準大気を用いている。
    """
    import pandas as pd
    from mpl_toolkits.mplot3d import Axes3D  # noqa: F401  (3D 投影の登録に必要)

    r = runs[0]  # 3D は 1 run のみ（重ねると読めない）
    meta = r.meta
    theta = math.radians(meta["zenith"])
    phi = math.radians(meta["azimuth"])
    obs = meta["obs_level"]

    prof = r.get("profile")
    if prof is None:
        return None
    prof = prof.groupby("X", as_index=False).mean(numeric_only=True)
    X = prof["X"].to_numpy()

    # 斜め入射のスラント深さ → 鉛直深さ → 高度（平面大気近似）
    cos_t = max(math.cos(theta), 1e-3)
    h = ATM.height(X * cos_t)
    h = np.clip(h, obs, None)

    # 軸に沿った 3D 座標。地表のコアを原点に、上流へ遡る
    ux, uy = math.sin(theta) * math.cos(phi), math.sin(theta) * math.sin(phi)
    horiz = (h - obs) * math.tan(theta)
    ax_x = horiz * math.cos(phi)
    ax_y = horiz * math.sin(phi)
    ax_z = h

    rows = []
    for key in opt.species:
        _, y = _profile_series(r, key)
        if y is None:
            continue
        rows += [dict(species=key, X=a, N=b, height_m=c) for a, b, c in zip(X, y, h)]
    # 軸の太さと Xmax は荷電粒子数で決める（縦方向発達の図と同じ基準）
    _, n_tot = charged_profile(r)
    if n_tot is None or np.nanmax(n_tot) <= 0:
        _, n_tot = _profile_series(r, "photon")
    if n_tot is None:
        return None
    nmax = float(np.nanmax(n_tot)) or 1.0

    # --- 表示する高度の範囲。シャワーが生きている区間だけに絞らないと針になる ---
    active = np.where(n_tot > nmax * 0.005)[0]
    if opt.zmax is not None:
        ztop = opt.zmax * 1000.0
    elif full:
        # 全体図では一次粒子が入ってくる高さまで見せる
        ztop = max(float(meta["inj_height"]), float(np.max(h)) if len(h) else 0.0)
    elif len(active):
        ztop = float(np.max(h[active])) * 1.12
    else:
        ztop = 25000.0
    ztop = min(max(ztop, obs + 2000.0), 130000.0)

    # --- 地表の足跡の広がりから水平方向の範囲を決める ---
    df = r.get("particles")
    n_out = 0
    if df is not None and len(df):
        rr = np.hypot(df["x"].to_numpy(), df["y"].to_numpy())
        pct = 100.0 if full else opt.footprint_percentile
        lim = max(float(np.percentile(rr, pct)), 1.0) * (1.03 if full else 1.15)
        n_out = int((rr > lim).sum())
    else:
        lim = 1000.0
    # 軸が傾いている分も入るように広げる
    lim = max(lim, float(np.max(np.hypot(ax_x, ax_y)[h <= ztop]) if np.any(h <= ztop) else 0) * 1.1, 100.0)

    fig = plt.figure(figsize=(opt.width * 1.15, opt.height * 1.55))
    ax = fig.add_subplot(111, projection="3d")
    ax.set_facecolor(SURFACE)

    # --- 軸に沿った発達。線の太さで N(X) を表す ---
    vis = h <= ztop
    step = max(1, int(vis.sum()) // 150)
    idx = np.where(vis)[0]
    for a, b in zip(idx[:-step:step], idx[step::step]):
        # 最大でも 1 個なら一次粒子が飛んでいるだけなので、細い線のままにする
        wgt = float(np.clip(n_tot[a] / nmax, 0.0, 1.0)) if nmax > 1.0 else 0.0
        ax.plot(ax_x[a:b + 1] / 1000.0, ax_y[a:b + 1] / 1000.0, ax_z[a:b + 1] / 1000.0,
                color=INK_2, lw=0.8 + 9.0 * wgt, alpha=0.9, solid_capstyle="round",
                zorder=4)

    # --- 到達方向のトレイル。ground の nx,ny,nz は実データ ---
    # トレイルは「鉛直方向の伸びを揃える」。そうしないと大角度の粒子だけ
    # 横に伸びて図が線だらけになる。横に出すぎないよう倍率に上限を置く。
    trail_dz = (ztop - obs) * 0.06
    if opt.trails > 0 and not full and df is not None and len(df):
        rng = np.random.default_rng(12345)
        groups_t = species_split(df, opt.species)
        for key in opt.species:
            g = groups_t[key]
            if len(g) == 0:
                continue
            take = min(opt.trails, len(g))
            sel = rng.choice(len(g), size=take, replace=False)
            gx = g["x"].to_numpy()[sel]; gy = g["y"].to_numpy()[sel]
            nx = g["nx"].to_numpy()[sel]; ny = g["ny"].to_numpy()[sel]
            nz = g["nz"].to_numpy()[sel]
            inside = np.hypot(gx, gy) <= lim
            for xx, yy, ax_, ay_, az_ in zip(gx[inside], gy[inside],
                                             nx[inside], ny[inside], nz[inside]):
                # 粒子は -n の方向から飛んできたので、そちら側へ短く伸ばす
                L = trail_dz / max(abs(float(az_)), 0.25)
                ex, ey = xx - ax_ * L, yy - ay_ * L
                # 3D 軸は線を自動で切ってくれないので、箱からはみ出す分は縮める
                over = max(abs(ex) / lim, abs(ey) / lim, 1.0)
                if over > 1.0:
                    ex, ey = xx + (ex - xx) / over, yy + (ey - yy) / over
                    L = L / over
                ax.plot([xx / 1000.0, ex / 1000.0], [yy / 1000.0, ey / 1000.0],
                        [obs / 1000.0, (obs + trail_dz / max(over, 1.0)) / 1000.0],
                        color=SPECIES[key]["color"], lw=0.5, alpha=0.3, zorder=3)

    # --- 地表の足跡 ---
    if df is not None and len(df):
        groups = species_split(df, opt.species)
        for key in sorted(opt.species, key=lambda k: -len(groups[k])):
            g = groups[key]
            if len(g) == 0:
                continue
            gx, gy = g["x"].to_numpy(), g["y"].to_numpy()
            keep = np.hypot(gx, gy) <= lim
            ax.scatter(gx[keep] / 1000.0, gy[keep] / 1000.0,
                       np.full(int(keep.sum()), obs / 1000.0),
                       s=opt.marker_min * 0.8, c=SPECIES[key]["color"],
                       alpha=min(opt.alpha, 0.5), linewidths=0,
                       label=f"{SPECIES[key]['label']}  ({count_text(g)})",
                       depthshade=False, zorder=5)

    # --- 目印 ---
    halo_t = [pe.withStroke(linewidth=2.5, foreground=SURFACE)]

    def mark(i, text, dy=0.045):
        ax.scatter([ax_x[i] / 1000.0], [ax_y[i] / 1000.0], [ax_z[i] / 1000.0],
                   s=42, color=INK, marker="o", zorder=6, depthshade=False)
        ax.text(ax_x[i] / 1000.0, ax_y[i] / 1000.0,
                ax_z[i] / 1000.0 + (ztop - obs) * dy / 1000.0, text,
                color=INK, fontsize=8.5, ha="center", path_effects=halo_t)

    imax = int(np.nanargmax(n_tot))
    if full:
        # 全体図では「どこで入ってきて、どこで反応し、どこで最大になったか」を示す
        # 一次粒子自身も 1 個と数えられるので、合計が 1 を超えた所を最初の反応とみなす
        n_all = np.nan_to_num(n_tot)
        if "charged" in prof.columns and "photon" in prof.columns:
            n_all = n_all + np.nan_to_num(prof["photon"].to_numpy())
        first = np.where(n_all > 1.0)[0]
        i0 = int(first[0]) if len(first) else 0
        ax.scatter([ax_x[0] / 1000.0], [ax_y[0] / 1000.0], [ztop / 1000.0],
                   s=60, color=INK, marker="v", zorder=6, depthshade=False)
        ax.text(ax_x[0] / 1000.0, ax_y[0] / 1000.0, ztop / 1000.0 * 1.005,
                tr(f"injection  {ztop / 1000:.0f} km", f"入ってきた所  {ztop / 1000:.0f} km"), color=INK, fontsize=8.5,
                ha="center", va="bottom", path_effects=halo_t)
        # 一度も反応しなかったシャワーでは、どちらの印も意味を持たないので付けない
        if len(first):
            mark(i0, tr(f"first interaction  {ax_z[i0] / 1000:.0f} km",
                        f"最初の反応  {ax_z[i0] / 1000:.0f} km"), dy=0.02)
    peak = tr(f"$X_{{max}}$ {X[imax]:.0f} g/cm²  ({ax_z[imax] / 1000:.1f} km)",
              f"粒子が最も多い所  {ax_z[imax] / 1000:.1f} km")
    if nmax > 1.0:
        mark(imax, peak, **({"dy": 0.02} if full else {}))

    # 地表の面
    gl = lim / 1000.0
    gxm, gym = np.meshgrid(np.linspace(-gl, gl, 2), np.linspace(-gl, gl, 2))
    ax.plot_surface(gxm, gym, np.full_like(gxm, obs / 1000.0), color=INK_3,
                    alpha=0.08, shade=False, zorder=0)

    ax.set_xlabel("x  (km)")
    ax.set_ylabel("y  (km)")
    ax.set_zlabel(tr("altitude  (km)", "高さ  (km)"))
    ax.set_zlim(obs / 1000.0, ztop / 1000.0)
    ax.set_xlim(-gl, gl)
    ax.set_ylim(-gl, gl)
    ax.xaxis.set_major_locator(MaxNLocator(5))
    ax.yaxis.set_major_locator(MaxNLocator(5))
    ax.set_box_aspect((1, 1, 1.9 if full else 1.15))
    ax.view_init(elev=opt.elev, azim=opt.azim)
    ax.grid(True)
    for pane in (ax.xaxis, ax.yaxis, ax.zaxis):
        pane.pane.set_facecolor(SURFACE)
        pane.pane.set_edgecolor(INK_3)
        pane.pane.set_alpha(0.35)
    if ax.get_legend_handles_labels()[0]:
        ax.legend(loc="upper left", fontsize=9, labelcolor=INK_2, markerscale=2.4,
                  bbox_to_anchor=(-0.02, 0.98))
    extra = tr("axis width ∝ charged N(X)", "線の太さは、電気を持つ粒子の数")
    if full:
        # 縦横で縮尺が違う。何倍違うのかを書いておかないと形を誤解する
        # 縦と横で 1 単位あたりの km が違う。どちらがどれだけ誇張されているかを書く。
        # 斜め入射だと軸が横に伸びるので、比が逆転することもある。
        box_z = 1.9
        km_per_unit_z = (ztop - obs) / box_z
        km_per_unit_xy = max(2 * lim, 1.0)
        ratio = km_per_unit_z / km_per_unit_xy
        if ratio >= 1.5:
            scale = tr(f"Horizontal scale exaggerated ×{ratio:.0f} relative to vertical — "
                       "a real shower is far thinner than it looks here. ",
                       f"横を縦の {ratio:.0f} 倍に広げて描いています（実際はもっと細い）。")
        elif ratio <= 0.67:
            scale = tr(f"Vertical scale exaggerated ×{1 / ratio:.0f} relative to horizontal. ",
                       f"縦を横の {1 / ratio:.0f} 倍に伸ばして描いています。")
        else:
            scale = tr("Horizontal and vertical scales are within ×1.5 of each other. ",
                       "縦と横の縮尺はほぼ同じです。")
        # 描いた粒子種だけを数える（既定ではハドロンを描かない）
        n_rec = (sum(len(g) for g in species_split(df, opt.species).values())
                 if df is not None else 0)
        extra += tr(f";  all {n_rec} recorded ground particles shown",
                    f"、床の点は地表に届いた粒子 {n_rec} 個")
        note = scale + tr("Not particle tracks; altitudes from the US-Std atmosphere "
                          "used by the simulation.",
                          "粒子 1 個ずつの通り道ではありません。")
        title = tr("Whole shower, injection to ground (3D)", "シャワーの全体像")
    else:
        if opt.trails > 0:
            extra += tr(f";  trails = arrival directions of ≤{opt.trails} particles per species",
                        f"、細い線は届いた向き（種類ごとに最大 {opt.trails} 個）")
        if n_out:
            extra += tr(f";  {n_out} beyond the view", f"、図の外に {n_out} 個")
        note = tr("Not particle tracks — this build writes no track output. "
                  "Altitudes from the US-Std atmosphere used by the simulation.",
                  "粒子 1 個ずつの通り道ではありません。")
        title = tr("Shower axis and ground footprint (3D)", "シャワーの軸と、地表に届いた粒子")
    top = fig_title(fig, title, subtitle_for([r], extra), note)
    # 全体図は縦に長く軸ラベルが下端の注記とぶつかるので、下の余白を広めに取る
    fig.tight_layout(rect=(0, 0.045 if full else 0.015, 1, top))
    stem = "shower_3d_full" if full else "shower_3d"
    dump_csv(opt, outdir, stem, pd.DataFrame(rows))
    return save(fig, opt, outdir, stem)


# --------------------------------------------------------------------------
# 要点の数値 — 画面で「何個届いたか」を文章にするため
# --------------------------------------------------------------------------
def run_facts(run):
    """
    図と同じ基準で、結果の要点を数値にする。粒子数はシャワー 1 本あたり（重み込み）。
    interacted が False なら、一次粒子が空気と一度も反応しなかった。
    """
    n = run.n_showers
    out = dict(showers=n, ground=None, ground_total=None, interacted=None,
               xmax=None, xmax_height_km=None, ldf_points=run.ldf_points)
    df = run.get("particles")
    if df is not None:
        g = species_split(df, SPECIES_ORDER)
        out["ground"] = {k: float(weights_of(v).sum()) / n for k, v in g.items()}
        out["ground_total"] = sum(out["ground"].values())
    x, y = charged_profile(run)
    if y is not None and len(y):
        prof = run.get("profile").groupby("X", as_index=False).mean(numeric_only=True)
        phot = np.nan_to_num(prof["photon"].to_numpy()) if "photon" in prof.columns else 0.0
        # 一次粒子そのものも 1 個と数えられるので、合計が 1 を超えたかどうかで見る
        out["interacted"] = bool(np.max(y + phot) > 1.0)
        if out["interacted"] and np.max(y) > 1.0:
            out["xmax"] = float(x[int(np.argmax(y))])
            out["xmax_height_km"] = height_km(run, out["xmax"])
    return out


def cos_zenith(run):
    return max(math.cos(math.radians(run.meta["zenith"])), 1e-3)


def height_km(run, depth):
    """斜めに測った深さ [g/cm²] → 地面からの高さではなく、海抜の高度 [km]。"""
    return max(float(ATM.height(depth * cos_zenith(run))), run.meta["obs_level"]) / 1000.0


# --------------------------------------------------------------------------
# 9) ミッション用の比較（かんたんモード）
# --------------------------------------------------------------------------
def shower_profiles(run):
    """荷電粒子数 N_ch(X) を、シャワー 1 本ずつに分けて返す。(X, 番号, 本数 × 深さの表)"""
    df = run.get("profile")
    if df is None or "shower" not in df or "charged" not in df:
        return None, [], None
    t = df.pivot_table(index="shower", columns="X", values="charged", fill_value=0.0)
    return t.columns.to_numpy(dtype=float), list(t.index), np.nan_to_num(t.to_numpy(dtype=float))


def shower_facts(run):
    """シャワー 1 本ごとの要点。平均だけでは見えない、毎回のばらつきを示すために使う。"""
    x, ids, prof = shower_profiles(run)
    df = run.get("particles")
    groups = species_split(df, SPECIES_ORDER) if df is not None else {}
    out = []
    for i, sid in enumerate(ids):
        ground = {k: float(weights_of(v[v["shower"] == sid]).sum()) for k, v in groups.items()}
        j = int(np.argmax(prof[i]))
        reacted = bool(prof[i][j] > 1.0)
        out.append(dict(ground=ground, ground_total=sum(ground.values()), nmax=float(prof[i][j]),
                        xmax=float(x[j]) if reacted else None,
                        xmax_height_km=height_km(run, float(x[j])) if reacted else None))
    return out


def plot_mission(runs, opt, outdir):
    """条件どうしの比較。細い線がシャワー 1 本ずつ、太い線がその平均。"""
    fig, ax = plt.subplots(figsize=(opt.width, opt.height))
    rc = run_colors(runs)
    entries, grounds = [], {}
    for r in runs:
        x, ids, prof = shower_profiles(r)
        if prof is None:
            continue
        ground = float(ATM.depth(r.meta["obs_level"])) / cos_zenith(r)
        grounds.setdefault(round(ground), []).append(r.label)
        seen = x <= ground
        x, prof = x[seen], prof[:, seen]
        line = lambda y: np.where(y > 0, y, np.nan)
        if len(ids) > 1:
            for y in prof:
                ax.plot(x, line(y), color=rc[r.label], lw=0.9, alpha=0.38, zorder=2)
        mean = line(prof.mean(axis=0))
        ax.plot(x, mean, color=rc[r.label], lw=2.6, label=r.label, zorder=3, solid_capstyle="round")
        entries.append((x, mean, r.label, rc[r.label]))
    if not entries:
        plt.close(fig)
        return None
    ax.set_yscale("log")
    ax.set_ylim(bottom=0.8)
    ax.set_xlim(0, max(grounds) * 1.2)
    for g, names in grounds.items():
        ax.axvline(g, color=INK_3, lw=1.0, ls=(0, (4, 3)), zorder=1)
        what = tr("ground", "地面") if len(grounds) == 1 else tr("ground", "地面") + f"\n{' / '.join(names)}"
        ax.annotate(what, xy=(g, 0.985), xycoords=ax.get_xaxis_transform(), xytext=(-5, 0),
                    textcoords="offset points", ha="right", va="top", color=INK_2, fontsize=9)
    ax.grid(True, which="major", color=INK_3, alpha=0.18, lw=0.7)
    ax.set_xlabel(tr("Slant depth $X$  (g/cm$^2$)", "通ってきた空気の量 $X$  (g/cm$^2$)"))
    ax.set_ylabel(tr("Charged particles", "電気を持つ粒子の数"))
    many = max(r.n_showers for r in runs) > 1
    title_block(ax, tr("Shower development", "粒子の数の移り変わり"),
                tr("thin: single showers,  thick: mean", "細い線はシャワー 1 本ずつ、太い線は平均") if many else "")
    if len(entries) > 1:
        # 地面の線と重ならないよう、凡例は枠の外（題の右）に置く
        ax.legend(loc="lower right", bbox_to_anchor=(1.0, 1.0), ncol=len(entries), fontsize=9.5, labelcolor=INK_2)
        end_labels(ax, entries, log_y=True)
    fig.tight_layout()
    return save(fig, opt, outdir, "shower_mission")


# --------------------------------------------------------------------------
# CLI
# --------------------------------------------------------------------------
def parse_pair(s):
    parts = str(s).replace(",", " ").split()
    if len(parts) != 2:
        raise argparse.ArgumentTypeError("2 つの数値を指定してください（例: 0,1000）")
    return float(parts[0]), float(parts[1])


def build_parser():
    p = argparse.ArgumentParser(description="CORSIKA 8 の出力を可視化する",
                                formatter_class=argparse.ArgumentDefaultsHelpFormatter)
    p.add_argument("--input-dir", action="append", required=True,
                   help="出力ディレクトリ。複数回渡すと重ね描き（比較）になる")
    p.add_argument("--label", action="append", default=None,
                   help="凡例に使う名前。--input-dir と同じ数だけ渡す")
    p.add_argument("--output-dir", default=".", help="図の出力先")
    p.add_argument("--plots", default="long,footprint,ldf,shower3d_full",
                   help="作る図: " + ",".join(PLOT_KINDS) + ",all")
    p.add_argument("--species", default="photon,em,muon",
                   help="描く粒子種: " + ",".join(SPECIES_ORDER))
    # 見た目（E-7 / E-9）
    p.add_argument("--dpi", type=int, default=140)
    p.add_argument("--width", type=float, default=8.6, help="図の幅 [inch]")
    p.add_argument("--height", type=float, default=5.0, help="図の高さ [inch]")
    p.add_argument("--format", default="png", choices=["png", "pdf", "svg"])
    p.add_argument("--marker-min", type=float, default=6.0)
    p.add_argument("--marker-max", type=float, default=24.0)
    p.add_argument("--alpha", type=float, default=0.6)
    # 足跡（E-1）
    p.add_argument("--footprint-percentile", type=float, default=97.0,
                   help="表示範囲に含める粒子の割合 [%%]")
    # LDF（E-2 / E-3）
    p.add_argument("--ldf-rmin", type=float, default=1.0, help="内側の打ち切り半径")
    p.add_argument("--ldf-bins", type=int, default=13)
    p.add_argument("--ldf-min-count", type=int, default=3)
    # 軸（E-8）
    for k in ("long", "ldf", "eloss"):
        p.add_argument(f"--{k}-yscale", default="log", choices=["log", "linear"])
    p.add_argument("--inter-yscale", default="linear", choices=["log", "linear"])
    p.add_argument("--long-xscale", default="linear", choices=["log", "linear"])
    p.add_argument("--ldf-xscale", default="log", choices=["log", "linear"])
    p.add_argument("--eloss-xscale", default="linear", choices=["log", "linear"])
    for k in ("long", "ldf", "eloss"):
        p.add_argument(f"--{k}-xlim", type=parse_pair, default=None)
        p.add_argument(f"--{k}-ylim", type=parse_pair, default=None)
    # 3D
    p.add_argument("--elev", type=float, default=16.0, help="3D の仰角")
    p.add_argument("--azim", type=float, default=-58.0, help="3D の方位角")
    p.add_argument("--zmax", type=float, default=None,
                   help="3D の高度上限 [km]。既定はシャワーが活動している範囲に自動で合わせる")
    p.add_argument("--trails", type=int, default=250,
                   help="3D で到達方向のトレイルを描く粒子数（種ごと。0 で描かない）")
    # 出力（E-10）
    p.add_argument("--csv", action="store_true", help="図に使った数値を CSV でも出す")
    p.add_argument("--json", action="store_true",
                   help="作った図の一覧と要点の数値を JSON で標準出力に出す")
    p.add_argument("--lang", default="en", choices=["en", "ja"],
                   help="図の中の言葉。ja は日本語フォントが見つかったときだけ効く")
    return p


def main():
    opt = build_parser().parse_args()
    opt.eloss_yscale = getattr(opt, "eloss_yscale", "log")

    kinds = [k.strip() for k in opt.plots.split(",") if k.strip()]
    if "all" in kinds:
        kinds = list(PLOT_KINDS)
    bad = [k for k in kinds if k not in PLOT_KINDS + ["mission"]]   # mission は画面のミッション専用
    if bad:
        sys.exit(f"未知の図種別: {', '.join(bad)}（使えるのは {', '.join(PLOT_KINDS)},all）")

    opt.species = [s.strip() for s in opt.species.split(",") if s.strip()]
    bad = [s for s in opt.species if s not in SPECIES]
    if bad:
        sys.exit(f"未知の粒子種: {', '.join(bad)}（使えるのは {', '.join(SPECIES_ORDER)}）")
    if not opt.species:
        sys.exit("粒子種を 1 つ以上選んでください")
    opt.species = [s for s in SPECIES_ORDER if s in opt.species]

    labels = opt.label or []
    runs = []
    for i, d in enumerate(opt.input_dir):
        lab = labels[i] if i < len(labels) else os.path.basename(os.path.normpath(d))
        try:
            runs.append(Run(d, lab))
        except Exception as e:
            sys.exit(f"読み込めません: {d}\n  {e}")
    if len(runs) > len(SLOTS):
        print(f"  [warn] run が {len(runs)} 個。色は {len(SLOTS)} 色までなので "
              f"見分けがつきにくくなります", file=sys.stderr)

    apply_lang(opt.lang)
    apply_style(opt)
    outdir = os.path.abspath(os.path.expanduser(opt.output_dir))

    print(f"input : {', '.join(r.path for r in runs)}")
    print(f"names : {runs[0].names}")
    print(f"fixed : {FIXED_CONDITIONS}")

    made = []
    fns = {
        "long": lambda: plot_longitudinal(runs, opt, outdir, "profile"),
        "production": lambda: plot_longitudinal(runs, opt, outdir, "production_profile"),
        "footprint": lambda: plot_footprint(runs, opt, outdir),
        "ldf": lambda: plot_ldf(runs, opt, outdir),
        "energyloss": lambda: plot_energyloss(runs, opt, outdir),
        "interactions": lambda: plot_interactions(runs, opt, outdir),
        "shower3d": lambda: plot_shower3d(runs, opt, outdir),
        "shower3d_full": lambda: plot_shower3d(runs, opt, outdir, full=True),
        "mission": lambda: plot_mission(runs, opt, outdir),
    }
    for k in kinds:
        try:
            path = fns[k]()
            if path:
                made.append(path)
                print(f"saved : {path}")
            else:
                print(f"  [skip] {k}: 必要なデータがありません", file=sys.stderr)
        except Exception as e:
            print(f"  [fail] {k}: {e.__class__.__name__}: {e}", file=sys.stderr)

    if opt.json:
        facts = [run_facts(r) for r in runs]
        if "mission" in kinds:
            for f, r in zip(facts, runs):
                f["each"] = shower_facts(r)
        print("---JSON---")
        print(json.dumps({"files": [os.path.basename(m) for m in made], "lang": LANG,
                          "facts": facts,
                          "fixed_conditions": FIXED_CONDITIONS}, ensure_ascii=False))
    return 0 if made else 1


if __name__ == "__main__":
    sys.exit(main())
