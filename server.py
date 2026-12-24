#!/usr/bin/env python3
"""
CORSIKA 8 実行コンソール — ローカル API サーバ

    cd ~/corsika/console && python3 server.py
    → ブラウザで http://localhost:8765

Python 3 の標準ライブラリだけで動く（venv も pip も不要）。
127.0.0.1 にしかバインドしないので LAN には見えない。WSL2 なら Windows 側の
ブラウザから localhost でそのまま届く。
"""

import errno
import fcntl
import hashlib
import ipaddress
import json
import os
import re
import shlex
import shutil
import signal
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

HOST_DEFAULT, PORT_DEFAULT = "127.0.0.1", 8765

HOME = Path.home()
C8 = HOME / "corsika8"
SIF = C8 / "corsika8-icrc2025.sif"
SIF_MD5_EXPECTED = "79ad7707ef31009bb132c0e0ff2bc836"
SIF_SIZE_EXPECTED = 2527666176         # 途中で切れたダウンロードを見分ける
ZENODO_FILES = "https://zenodo.org/records/18195386/files"
RUNS = C8 / "runs"
JOBS = RUNS / ".jobs"
STATE = RUNS / ".console"              # プリセットなどコンソール側の設定
EXTRA_RUN_ROOTS = [C8]                 # 手で回した test_shower / viz_shower も拾う
VENV_PY = HOME / "venv" / "corsika8" / "bin" / "python"
CONSOLE_DIR = Path(__file__).resolve().parent
# マニュアルはリポジトリに含めていない。隣（../manual.html）に置いてあれば配信する
DOC_FILES = ("manual.html", "plan.html")
# 作図スクリプトはこのリポジトリに同梱。従来の ~/corsika8/plot_shower.py も見る
PLOT_SCRIPT = (CONSOLE_DIR / "plot_shower.py" if (CONSOLE_DIR / "plot_shower.py").exists()
               else C8 / "plot_shower.py")

NAME_RE = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$")
NUM_RE = re.compile(r"^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$")
PROGRESS_RE = re.compile(rb"Shower\s+(\d+)\s*/\s*(\d+)")

# plot_shower.py が作りうる図（ファイル名のホワイトリスト）
PLOT_STEMS = ["shower_longitudinal", "shower_footprint", "shower_ldf",
              "shower_energyloss", "shower_production", "shower_interactions",
              "shower_3d", "shower_3d_full"]
PLOT_EXTS = ["png", "pdf", "svg"]
OUTPUT_EXTS = PLOT_EXTS + ["csv"]      # 一覧・配信の対象（csv は図と同じ数値の書き出し）

# 配布 .sif ではソースに固定されていて変えられない条件（plan.html の D-1 / D-2）。
# 結果の解釈に直結するので、実行のたびに記録して画面にも出す。
FIXED_CONDITIONS = {
    "atmosphere": "US-Std (Keilhauer) — AtmosphereId::USStdBK",
    "magnetic_field": "uniform 50 µT along +x (the WMM model is loaded but unused)",
    "refractive_index": "1.000327",
    "profile_binning": "10 g/cm²",
    "radio_observers": "ring N = single ring at N×25 m, 8 azimuths (45° steps)",
    "radio_window": "400 ns @ 1 GHz",
    "note": "すべて c8_air_shower.cpp に固定。配布 .sif では変更できない",
}

# assets/options.js と対にする許可リスト。正は ~/corsika8/logs/c8_help.txt。
ALLOWED = {
    "pdg":          dict(flag="-p", type="int"),
    "Z":            dict(flag="-Z", type="int", min=0, max=26),
    "A":            dict(flag="-A", type="int", min=1, max=58),
    "energy":       dict(flag="-E", type="float", min=0),
    "energy_range": dict(flag="--energy_range", type="float2", min=0),
    "eslope":       dict(flag="--eslope", type="float"),
    "zenith":       dict(flag="-z", type="float", min=0, max=90),
    "azimuth":      dict(flag="-a", type="float", min=0, max=360),
    "emcut":        dict(flag="--emcut", type="float", min=1e-6, max=1e13),
    "hadcut":       dict(flag="--hadcut", type="float", min=0.02, max=1e13),
    "mucut":        dict(flag="--mucut", type="float", min=1e-6, max=1e13),
    "taucut":       dict(flag="--taucut", type="float", min=1e-6, max=1e13),
    "max_deflection_angle": dict(flag="--max-deflection-angle", type="float", min=1e-8, max=1),
    "track_neutrinos":      dict(flag="--track-neutrinos", type="flag"),
    "observation_level":    dict(flag="--observation-level", type="float", min=-1000, max=100000),
    "injection_height":     dict(flag="--injection-height", type="float", min=-1000, max=1e6),
    "neutrino_interaction_type": dict(flag="--neutrino-interaction-type", type="choice",
                                      choices=["neutral", "NC", "charged", "CC", "both"]),
    "seed":         dict(flag="-s", type="int", min=0, max=2**53 - 1),
    "force_interaction": dict(flag="--force-interaction", type="flag"),
    "force_decay":  dict(flag="--force-decay", type="flag"),
    "disable_interaction_histograms": dict(flag="--disable-interaction-histograms", type="flag"),
    "verbosity":    dict(flag="-v", type="choice", choices=["warn", "info", "debug", "trace"]),
    "hadronModel":  dict(flag="-M", type="choice",
                         choices=["SIBYLL-2.3d", "QGSJet-II.04", "QGSJet-III", "EPOS-LHC", "Pythia8"]),
    "hadronModelTransitionEnergy": dict(flag="-T", type="float", min=0),
    "nevent":       dict(flag="-N", type="int", min=1),
    "compress":     dict(flag="--compress", type="flag"),
    "emthin":       dict(flag="--emthin", type="float", min=0, max=1),
    "max_weight":   dict(flag="--max-weight", type="float", min=0),
    "multithin":    dict(flag="--multithin", type="flag"),
    "ring":         dict(flag="--ring", type="int", min=0, max=20),
}
ARG_ORDER = list(ALLOWED.keys())

# plot_shower.py に渡せる描画オプション（E-1 〜 E-10）
PLOT_ALLOWED = {
    "plots":      dict(flag="--plots", type="csv",
                       choices=["long", "footprint", "ldf", "energyloss",
                                "production", "interactions", "shower3d",
                                "shower3d_full", "all"]),
    "species":    dict(flag="--species", type="csv",
                       choices=["photon", "em", "muon", "hadron"]),
    "dpi":        dict(flag="--dpi", type="int", min=50, max=600),
    "width":      dict(flag="--width", type="float", min=2, max=40),
    "height":     dict(flag="--height", type="float", min=2, max=40),
    "format":     dict(flag="--format", type="choice", choices=PLOT_EXTS),
    "marker_min": dict(flag="--marker-min", type="float", min=1, max=200),
    "marker_max": dict(flag="--marker-max", type="float", min=1, max=400),
    "alpha":      dict(flag="--alpha", type="float", min=0.05, max=1),
    "footprint_percentile": dict(flag="--footprint-percentile", type="float", min=50, max=100),
    "ldf_rmin":   dict(flag="--ldf-rmin", type="float", min=0.01, max=1e5),
    "ldf_bins":   dict(flag="--ldf-bins", type="int", min=3, max=100),
    "ldf_min_count": dict(flag="--ldf-min-count", type="int", min=1, max=1000),
    "long_yscale": dict(flag="--long-yscale", type="choice", choices=["log", "linear"]),
    "ldf_yscale":  dict(flag="--ldf-yscale", type="choice", choices=["log", "linear"]),
    "eloss_yscale": dict(flag="--eloss-yscale", type="choice", choices=["log", "linear"]),
    "inter_yscale": dict(flag="--inter-yscale", type="choice", choices=["log", "linear"]),
    "long_xscale": dict(flag="--long-xscale", type="choice", choices=["log", "linear"]),
    "ldf_xscale":  dict(flag="--ldf-xscale", type="choice", choices=["log", "linear"]),
    "long_xlim":  dict(flag="--long-xlim", type="pair"),
    "long_ylim":  dict(flag="--long-ylim", type="pair"),
    "ldf_xlim":   dict(flag="--ldf-xlim", type="pair"),
    "ldf_ylim":   dict(flag="--ldf-ylim", type="pair"),
    "elev":       dict(flag="--elev", type="float", min=-90, max=90),
    "azim":       dict(flag="--azim", type="float", min=-360, max=360),
    "zmax":       dict(flag="--zmax", type="float", min=1, max=120),
    "trails":     dict(flag="--trails", type="int", min=0, max=5000),
    "csv":        dict(flag="--csv", type="flag"),
    "lang":       dict(flag="--lang", type="choice", choices=["en", "ja"]),
}

# かんたんモードの図。くわしい画面で作る図（plots/）とは別の場所に置き、互いに上書きしない
EASY_DIR = "plots_easy"
EASY_VERSION = 1                       # 図や要点の中身を変えたら上げる（古いものは作り直す）
EASY_PLOT_OPTIONS = {"plots": ["shower3d_full", "footprint", "long", "ldf"],
                     "species": ["photon", "em", "muon"], "lang": "ja"}
MISSION_VERSION = 1                    # 同じく、ミッションの比較図
REPORT_LOCKS = {}                      # 出力先 -> Lock（同じ図を二重に作らない）

LOCK = threading.Lock()
RUNNING = {}          # name -> Popen（再起動前から動いていたものは AdoptedProcess）
QUEUE = []            # 順番待ち: [{"name":..., "params":...}]
MAX_CONCURRENT = int(os.environ.get("C8_MAX_CONCURRENT", "2"))
_APPTAINER_VERSION = None


# ---------------------------------------------------------------- utilities

def now_iso():
    return datetime.now().astimezone().isoformat(timespec="seconds")


def read_json(path, default=None):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return default


def write_json(path, obj):
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    tmp = Path(str(path) + ".tmp")
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, indent=2)
    os.replace(tmp, path)


def pid_alive(pid):
    try:
        os.kill(int(pid), 0)
        return True
    except (OSError, ValueError, TypeError):
        return False


def proc_start_id(pid):
    """
    プロセスの身元（起動 ID + 開始時刻）。PID は使い回されるので、記録した PID が
    今も同じプロセスかどうかはこれで見分ける。読めなければ None。
    """
    try:
        stat = Path(f"/proc/{int(pid)}/stat").read_text()
        boot = Path("/proc/sys/kernel/random/boot_id").read_text().strip()
        fields = stat.rpartition(")")[2].split()   # comm に空白や括弧があっても崩れない
        if fields[0] == "Z":
            return None
        return f"{boot}:{fields[19]}"
    except (OSError, ValueError, TypeError, IndexError):
        return None


def job_alive(job):
    """job.json に残っているプロセスが、今も本当に動いているか。"""
    pid = (job or {}).get("pid")
    if not pid_alive(pid):
        return False
    want = job.get("pid_start")
    if want:
        return proc_start_id(pid) == want
    # 身元を記録していなかった頃の job。start_new_session で起動しているので先頭のはず
    try:
        return os.getsid(int(pid)) == int(pid)
    except OSError:
        return False


class AdoptedProcess:
    """サーバ再起動の前から動いているジョブ。子プロセスではないので終了は見張って知る。"""

    def __init__(self, job):
        self.pid = int(job["pid"])
        self._job = job

    def wait(self):
        while job_alive(self._job):
            time.sleep(1)
        return None   # 終了コードは分からない


def apptainer_version():
    global _APPTAINER_VERSION
    if _APPTAINER_VERSION is None:
        try:
            r = subprocess.run(["apptainer", "--version"], capture_output=True,
                               text=True, timeout=10)
            _APPTAINER_VERSION = r.stdout.strip() or r.stderr.strip() or "?"
        except Exception as e:
            _APPTAINER_VERSION = f"(not found: {e.__class__.__name__})"
    return _APPTAINER_VERSION


def dir_size(path):
    total = 0
    try:
        for root, _dirs, files in os.walk(path):
            for f in files:
                try:
                    total += os.path.getsize(os.path.join(root, f))
                except OSError:
                    pass
    except OSError:
        pass
    return total


def load_yaml(path):
    try:
        text = Path(path).read_text(encoding="utf-8")
    except Exception:
        return None
    try:
        import yaml
        return yaml.safe_load(text)
    except ImportError:
        return _mini_yaml(text)
    except Exception:
        return _mini_yaml(text)


def _mini_yaml(text):
    """CORSIKA 8 が書く程度の YAML だけ読む簡易パーサ（PyYAML が無い環境用）。"""
    lines = [l.rstrip() for l in text.splitlines() if l.strip() and not l.lstrip().startswith("#")]
    pos = 0

    def indent(l):
        return len(l) - len(l.lstrip(" "))

    def scalar(s):
        s = s.strip()
        if len(s) >= 2 and s[0] == s[-1] and s[0] in "\"'":
            return s[1:-1]
        for cast in (int, float):
            try:
                return cast(s)
            except ValueError:
                pass
        return s

    def block(ind):
        nonlocal pos
        if pos < len(lines) and lines[pos].lstrip().startswith("- "):
            out = []
            while pos < len(lines) and indent(lines[pos]) == ind and lines[pos].lstrip().startswith("- "):
                out.append(scalar(lines[pos].lstrip()[2:]))
                pos += 1
            return out
        out = {}
        while pos < len(lines) and indent(lines[pos]) == ind:
            l = lines[pos].strip()
            pos += 1
            if ":" not in l:
                continue
            k, _, v = l.partition(":")
            k, v = k.strip(), v.strip()
            if v == "":
                if pos < len(lines) and indent(lines[pos]) > ind:
                    out[k] = block(indent(lines[pos]))
                else:
                    out[k] = None
            else:
                out[k] = scalar(v)
        return out

    return block(indent(lines[0])) if lines else {}


# ---------------------------------------------------------------- validation

class BadRequest(Exception):
    pass


def _num(val, kind):
    if isinstance(val, bool):
        raise BadRequest("数値が必要です")
    if isinstance(val, (int, float)):
        s = repr(val) if isinstance(val, float) else str(val)
    else:
        s = str(val).strip()
    if not NUM_RE.match(s):
        raise BadRequest(f"数値として読めません: {s!r}")
    x = float(s)
    if kind == "int":
        if x != int(x):
            raise BadRequest(f"整数が必要です: {s!r}")
        return int(x), str(int(x))
    return x, s


def _check_range(spec, x, flag):
    if "min" in spec and x < spec["min"]:
        raise BadRequest(f"{flag} は {spec['min']} 以上にしてください")
    if "max" in spec and x > spec["max"]:
        raise BadRequest(f"{flag} は {spec['max']} 以下にしてください")


def build_argv(params):
    """フォームの params を検証して c8_air_shower の argv 断片にする。"""
    if not isinstance(params, dict):
        raise BadRequest("params はオブジェクトで送ってください")
    unknown = [k for k in params if k not in ALLOWED]
    if unknown:
        raise BadRequest(f"未知のオプション: {', '.join(unknown)}")

    has_pdg = "pdg" in params
    has_nuc = "Z" in params or "A" in params
    if has_pdg and has_nuc:
        raise BadRequest("PDG コードと Z/A は同時に指定できません")
    if not has_pdg and not has_nuc:
        raise BadRequest("一次粒子（PDG コードか Z/A）を指定してください")
    if "A" in params and "Z" not in params:
        raise BadRequest("A を使うときは Z も必要です")
    if "energy" in params and "energy_range" in params:
        raise BadRequest("-E と --energy_range は同時に指定できません")
    if "energy" not in params and "energy_range" not in params:
        raise BadRequest("一次エネルギーを指定してください")

    argv = []
    for key in ARG_ORDER:
        if key not in params:
            continue
        spec, val, t = ALLOWED[key], params[key], ALLOWED[key]["type"]
        if t == "flag":
            if val is True:
                argv.append(spec["flag"])
            elif val not in (False, None):
                raise BadRequest(f"{spec['flag']} は true/false で指定してください")
        elif t == "choice":
            if val not in spec["choices"]:
                raise BadRequest(f"{spec['flag']} に使える値は {', '.join(spec['choices'])} です")
            argv += [spec["flag"], str(val)]
        elif t in ("int", "float"):
            x, s = _num(val, t)
            _check_range(spec, x, spec["flag"])
            if key == "energy" and x <= 0:
                raise BadRequest("-E は正の値にしてください")
            argv += [spec["flag"], s]
        elif t == "float2":
            if not isinstance(val, (list, tuple)) or len(val) != 2:
                raise BadRequest(f"{spec['flag']} は [下限, 上限] の 2 値です")
            lo, slo = _num(val[0], "float")
            hi, shi = _num(val[1], "float")
            if lo <= 0 or hi <= 0:
                raise BadRequest(f"{spec['flag']} は正の値にしてください")
            if lo >= hi:
                raise BadRequest(f"{spec['flag']} は 下限 < 上限 にしてください")
            argv += [spec["flag"], slo, shi]
    return argv


def build_plot_argv(opts):
    """描画オプションを検証して plot_shower.py の argv 断片にする。"""
    if opts is None:
        return []
    if not isinstance(opts, dict):
        raise BadRequest("plot options はオブジェクトで送ってください")
    unknown = [k for k in opts if k not in PLOT_ALLOWED]
    if unknown:
        raise BadRequest(f"未知の描画オプション: {', '.join(unknown)}")
    argv = []
    for key, spec in PLOT_ALLOWED.items():
        if key not in opts:
            continue
        val, t = opts[key], spec["type"]
        if t == "flag":
            if val is True:
                argv.append(spec["flag"])
        elif t == "choice":
            if val not in spec["choices"]:
                raise BadRequest(f"{spec['flag']}: {val!r} は使えません")
            argv += [spec["flag"], str(val)]
        elif t == "csv":
            items = val if isinstance(val, list) else str(val).split(",")
            items = [str(i).strip() for i in items if str(i).strip()]
            bad = [i for i in items if i not in spec["choices"]]
            if bad:
                raise BadRequest(f"{spec['flag']}: {', '.join(bad)} は使えません")
            if not items:
                raise BadRequest(f"{spec['flag']} を 1 つ以上選んでください")
            argv += [spec["flag"], ",".join(items)]
        elif t in ("int", "float"):
            x, s = _num(val, t)
            _check_range(spec, x, spec["flag"])
            argv += [spec["flag"], s]
        elif t == "pair":
            if not isinstance(val, (list, tuple)) or len(val) != 2:
                raise BadRequest(f"{spec['flag']} は 2 値です")
            a, sa = _num(val[0], "float")
            b, sb = _num(val[1], "float")
            if a >= b:
                raise BadRequest(f"{spec['flag']} は 下限 < 上限 にしてください")
            argv += [spec["flag"], f"{sa},{sb}"]
    return argv


# ---------------------------------------------------------------- runs / jobs

def job_dir(name):
    return JOBS / name


def check_name(name):
    if not isinstance(name, str) or not NAME_RE.match(name):
        raise BadRequest("名前は英数字・_ . - で 64 文字以内にしてください")
    return name


def resolve_run_dir(name):
    check_name(name)
    if (RUNS / name).exists():
        return RUNS / name
    for root in EXTRA_RUN_ROOTS:
        d = root / name
        if d.is_dir() and (d / "summary.yaml").exists():
            return d
    raise FileNotFoundError(name)


def name_taken(name):
    if (RUNS / name).exists() or job_dir(name).exists():
        return True
    return any((root / name).exists() for root in EXTRA_RUN_ROOTS)


def _launch(name, params):
    """実際にプロセスを起動する。LOCK を持った状態で呼ぶこと。"""
    out = RUNS / name
    jd = job_dir(name)
    jd.mkdir(parents=True, exist_ok=True)
    opts = build_argv(params)
    cmd = ["apptainer", "run", "--bind", f"{RUNS}:{RUNS}", str(SIF), *opts, "-f", str(out)]
    log = open(jd / "run.log", "ab")
    try:
        proc = subprocess.Popen(cmd, cwd=jd, stdout=log, stderr=subprocess.STDOUT,
                                start_new_session=True)
    except Exception as e:
        log.close()
        job = read_json(jd / "job.json", {}) or {}
        job.update({"name": name, "cmd": cmd, "cmd_str": shlex.join(cmd),
                    "status": "failed", "error": str(e), "started": now_iso(),
                    "finished": now_iso(), "params": params})
        write_json(jd / "job.json", job)
        raise BadRequest(f"起動に失敗しました: {e}")
    job = read_json(jd / "job.json", {}) or {}
    job.update({"name": name, "cmd": cmd, "cmd_str": shlex.join(cmd), "pid": proc.pid,
                "pid_start": proc_start_id(proc.pid),
                "status": "running", "started": now_iso(), "params": params,
                "fixed_conditions": FIXED_CONDITIONS})
    job.pop("error", None)
    job.pop("finished", None)
    job.pop("exit_code", None)
    write_json(jd / "job.json", job)
    RUNNING[name] = proc
    threading.Thread(target=_wait_job, args=(name, proc, log), daemon=True).start()
    return job


def _pump_queue():
    """空きがあれば順番待ちから起動する。LOCK を持った状態で呼ぶこと。"""
    while QUEUE and len(RUNNING) < MAX_CONCURRENT:
        item = QUEUE.pop(0)
        try:
            _launch(item["name"], item["params"])
        except Exception as e:
            jd = job_dir(item["name"])
            job = read_json(jd / "job.json", {}) or {}
            job.update({"name": item["name"], "status": "failed", "error": str(e),
                        "finished": now_iso()})
            write_json(jd / "job.json", job)


def start_run(name, params, queue_if_busy=True):
    check_name(name)
    if not SIF.exists():
        raise BadRequest(f".sif が見つかりません: {SIF}")
    build_argv(params)  # 先に検証（失敗ならディレクトリを作らない）
    with LOCK:
        if name_taken(name):
            raise FileExistsError(name)
        jd = job_dir(name)
        jd.mkdir(parents=True, exist_ok=True)
        if len(RUNNING) >= MAX_CONCURRENT and queue_if_busy:
            job = {"name": name, "status": "queued", "queued": now_iso(),
                   "params": params, "fixed_conditions": FIXED_CONDITIONS}
            write_json(jd / "job.json", job)
            QUEUE.append({"name": name, "params": params})
            return job
        return _launch(name, params)


def start_batch(base, params, count, seed_start, seed_step=1):
    """F-2: 種だけ変えて count 本まとめて投入する。"""
    check_name(base)
    if not isinstance(count, int) or not (1 <= count <= 200):
        raise BadRequest("本数は 1〜200 にしてください")
    seed_start, _ = _num(seed_start, "int")
    seed_step, _ = _num(seed_step, "int")
    if seed_start < 0:
        raise BadRequest("開始の種は 0 以上にしてください")
    if seed_step == 0:
        raise BadRequest("種の刻みは 0 以外にしてください")
    width = max(3, len(str(count)))
    names = [f"{base}_{i + 1:0{width}d}" for i in range(count)]
    for n in names:
        check_name(n)
    with LOCK:
        taken = [n for n in names if name_taken(n)]
    if taken:
        raise FileExistsError(", ".join(taken[:5]) + (" ほか" if len(taken) > 5 else ""))
    jobs = []
    for i, n in enumerate(names):
        p = dict(params)
        p["seed"] = int(seed_start + i * seed_step)
        jobs.append(start_run(n, p))
    return {"ok": True, "names": names, "jobs": jobs}


def output_complete(name):
    """出力が最後まで書かれているか（終了コードが分からないときの判定に使う）。"""
    summary = load_yaml(RUNS / name / "summary.yaml")
    return isinstance(summary, dict) and bool(summary.get("end time"))


def failure_reason(name, rc=None):
    """失敗の理由を、ログを読まなくても分かる日本語にする。"""
    try:
        with open(job_dir(name) / "run.log", "rb") as f:
            f.seek(0, os.SEEK_END)
            f.seek(max(0, f.tell() - 16384))
            tail = f.read().decode("utf-8", errors="replace")
    except OSError:
        tail = ""
    if "No space left on device" in tail:
        return "ディスクの空きが無くなりました。不要な実行を削除してからやり直してください"
    what = re.findall(r"what\(\):\s*(.+)", tail)
    if what:
        return f"CORSIKA がエラーで止まりました: {what[-1].strip()[:200]}"
    fatal = re.findall(r"^FATAL:\s*(.+)$", tail, re.MULTILINE)
    if fatal:
        return f"コンテナを起動できませんでした: {fatal[-1].strip()[:200]}"
    if rc in (-9, 137):
        return "強制終了されました。メモリ不足の可能性があります（エネルギーか同時実行数を下げてください）"
    if rc is None:
        return "計算が途中で終わっています（PC や WSL の停止など）。もう一度実行してください"
    return f"終了コード {rc} で止まりました。ログの最後の行を確認してください"


def _wait_job(name, proc, log=None):
    rc = proc.wait()
    try:
        if log:
            log.close()
    except Exception:
        pass
    with LOCK:
        RUNNING.pop(name, None)
        path = job_dir(name) / "job.json"
        job = read_json(path, {}) or {"name": name}
        if job.get("status") != "cancelled":
            ok = rc == 0 if rc is not None else output_complete(name)
            job["status"] = "done" if ok else "failed"
            if not ok:
                job["error"] = failure_reason(name, rc)
        job["exit_code"] = rc
        job["finished"] = now_iso()
        write_json(path, job)
        _pump_queue()


def acquire_state_lock():
    """
    同じ runs/ を見るサーバが 2 つあると、順番待ちを二重に起動してしまう。
    復元してよいのはロックを取れた 1 つだけ。返り値は持ち続けること（閉じると外れる）。
    """
    f = open(STATE / "server.lock", "w")
    try:
        fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return f
    except OSError:
        f.close()
        return None


def restore_jobs():
    """
    前回のサーバが残したジョブを引き継ぐ。
      - 動いているもの → 見張りを付け直す（同時実行数にも数える）
      - 止まっていたもの → 出力から結末を確定する
      - 順番待ち → 元の順番で列に戻す
    """
    waiting, adopted = [], 0
    with LOCK:
        for jd in sorted(JOBS.iterdir()) if JOBS.exists() else []:
            job = read_json(jd / "job.json")
            if not isinstance(job, dict) or not NAME_RE.match(jd.name):
                continue
            name, status = jd.name, job.get("status")
            if status == "running" and job_alive(job):
                proc = AdoptedProcess(job)
                RUNNING[name] = proc
                threading.Thread(target=_wait_job, args=(name, proc), daemon=True).start()
                adopted += 1
            elif status == "running":
                ok = output_complete(name)
                job["status"] = "done" if ok else "failed"
                if not ok:
                    job["error"] = failure_reason(name)
                job["finished"] = now_iso()
                write_json(jd / "job.json", job)
            elif status == "queued":
                waiting.append((job.get("queued") or "", name, job.get("params")))
        waiting.sort(key=lambda w: w[:2])
        QUEUE.extend({"name": n, "params": p} for _, n, p in waiting)
        _pump_queue()
    return adopted, len(waiting)


def cancel_run(name):
    check_name(name)
    path = job_dir(name) / "job.json"
    with LOCK:
        job = read_json(path)
        if job is None:
            raise FileNotFoundError(name)
        if job.get("status") == "queued":
            QUEUE[:] = [q for q in QUEUE if q["name"] != name]
            job["status"] = "cancelled"
            job["finished"] = now_iso()
            write_json(path, job)
            return {"ok": True, "was": "queued"}
        proc = RUNNING.get(name)
        pid = proc.pid if proc else job.get("pid")
        if job.get("status") != "running" or not job_alive(job):
            raise BadRequest("実行中ではありません")
        job["status"] = "cancelled"
        job["cancel_requested"] = now_iso()
        write_json(path, job)
    try:
        os.killpg(int(pid), signal.SIGTERM)
    except ProcessLookupError:
        pass
    deadline = time.time() + 5
    while time.time() < deadline and job_alive(job):
        time.sleep(0.2)
    if job_alive(job):
        try:
            os.killpg(int(pid), signal.SIGKILL)
        except ProcessLookupError:
            pass
    if proc is None:
        with LOCK:
            job = read_json(path, {}) or {}
            job["finished"] = now_iso()
            write_json(path, job)
    return {"ok": True}


def delete_run(name):
    """
    F-4: 実行を消す。破壊的なので条件を厳しくする。
      - コンソールが作った run（~/corsika8/runs 配下）だけ
      - 実行中・順番待ちは不可（先に中止すること）
      - 手動実行（~/corsika8 直下の test_shower など）は触らない
    """
    check_name(name)
    out = RUNS / name
    jd = job_dir(name)
    with LOCK:
        job = read_json(jd / "job.json")
        if (name in RUNNING or any(q["name"] == name for q in QUEUE)
                or ((job or {}).get("status") == "running" and job_alive(job))):
            raise BadRequest("実行中（または順番待ち）です。先に中止してください")
        if not out.exists() and not jd.exists():
            for root in EXTRA_RUN_ROOTS:
                if (root / name).exists():
                    raise BadRequest("コンソール外の実行は消せません（手動で作ったものは手動で消してください）")
            raise FileNotFoundError(name)
        freed = 0
        for d in (out, jd):
            if d.exists():
                # 念のため RUNS の外を消さない
                if RUNS not in d.resolve().parents and d.resolve() != RUNS:
                    raise BadRequest("想定外のパスです")
                freed += dir_size(d)
                shutil.rmtree(d)
    return {"ok": True, "freed_bytes": freed}


def particle_counts(run_dir):
    ps = load_yaml(run_dir / "particles" / "summary.yaml")
    if not isinstance(ps, dict):
        return None
    tot = {"em": 0, "muon": 0, "hadron": 0, "other": 0}
    n = 0
    for sh in ps.values():
        if not isinstance(sh, dict):
            continue
        n += 1
        for k in tot:
            try:
                tot[k] += int(sh.get(k, {}).get("count", 0))
            except Exception:
                pass
    tot["total"] = sum(tot.values())
    tot["showers"] = n
    return tot


def read_progress(name):
    """F-9: ログの末尾から `Shower N / M` を拾う。"""
    p = job_dir(name) / "run.log"
    try:
        size = p.stat().st_size
    except OSError:
        return None
    with open(p, "rb") as f:
        f.seek(max(0, size - 65536))
        tail = f.read()
    m = None
    for m in PROGRESS_RE.finditer(tail):
        pass
    if not m:
        return None
    return {"current": int(m.group(1)), "total": int(m.group(2))}


def list_plots(run_dir):
    d = run_dir / "plots"
    if not d.is_dir():
        return []
    out = []
    for stem in PLOT_STEMS:
        for ext in OUTPUT_EXTS:
            if (d / f"{stem}.{ext}").exists():
                out.append(f"{stem}.{ext}")
    return out


def plots_version(run_dir):
    """図が作り直されたときだけ変わる値。画面側が画像を読み直すかどうかの目印。"""
    d = run_dir / "plots"
    times = [(d / f).stat().st_mtime_ns for f in list_plots(run_dir)]
    return str(max(times)) if times else ""


def run_info(name, run_dir, console):
    summary = load_yaml(run_dir / "summary.yaml") if run_dir.exists() else None
    config = load_yaml(run_dir / "config.yaml") if run_dir.exists() else None
    job = read_json(job_dir(name) / "job.json") if console else None

    status = (job or {}).get("status", "unknown")
    if job:
        if status == "running" and not job_alive(job):
            # F-14: サーバ再起動をまたいだジョブ。出力から実際の結末を推定する
            status = "done" if isinstance(summary, dict) and summary.get("end time") else "failed"
    elif isinstance(summary, dict):
        status = "done" if summary.get("end time") else "unknown"

    error = (job or {}).get("error")
    if status == "failed" and not error:
        error = failure_reason(name, (job or {}).get("exit_code"))

    prog = read_progress(name) if console and status == "running" else None

    return {
        "name": name,
        "path": str(run_dir),
        "console": console,
        "status": status,
        "seed": (summary or {}).get("seed") if isinstance(summary, dict) else None,
        "showers": (summary or {}).get("showers") if isinstance(summary, dict) else None,
        "started": (job or {}).get("started") or (job or {}).get("queued")
                   or ((summary or {}).get("start time") if isinstance(summary, dict) else None),
        "finished": (job or {}).get("finished")
                    or ((summary or {}).get("end time") if isinstance(summary, dict) else None),
        "runtime": (summary or {}).get("runtime") if isinstance(summary, dict) else None,
        "args": (config or {}).get("args") if isinstance(config, dict) else ((job or {}).get("cmd_str")),
        "version": (config or {}).get("version") if isinstance(config, dict) else None,
        "particles": particle_counts(run_dir) if run_dir.exists() else None,
        "plots": list_plots(run_dir),
        "plots_version": plots_version(run_dir),
        "exit_code": (job or {}).get("exit_code"),
        "error": error,
        "params": (job or {}).get("params"),
        "notes": (job or {}).get("notes", ""),
        "tags": (job or {}).get("tags", []),
        "progress": prog,
        "size_bytes": dir_size(run_dir) if run_dir.exists() else 0,
        "fixed_conditions": (job or {}).get("fixed_conditions") or FIXED_CONDITIONS,
    }


def list_runs():
    items = {}
    if RUNS.exists():
        for d in sorted(RUNS.iterdir()):
            if d.is_dir() and not d.name.startswith("."):
                items[d.name] = run_info(d.name, d, console=True)
    if JOBS.exists():
        for j in sorted(JOBS.iterdir()):
            if j.is_dir() and j.name not in items:
                items[j.name] = run_info(j.name, RUNS / j.name, console=True)
    for root in EXTRA_RUN_ROOTS:
        if not root.exists():
            continue
        for d in sorted(root.iterdir()):
            if d.is_dir() and d.name not in items and (d / "summary.yaml").exists():
                items[d.name] = run_info(d.name, d, console=False)
    runs = list(items.values())
    runs.sort(key=lambda r: (r.get("started") or ""), reverse=True)
    return runs


def set_notes(name, notes, tags):
    """F-8: メモとタグ。"""
    check_name(name)
    jd = job_dir(name)
    if not jd.exists():
        raise BadRequest("コンソール外の実行にはメモを付けられません")
    if notes is not None and not isinstance(notes, str):
        raise BadRequest("メモは文字列で送ってください")
    if notes and len(notes) > 4000:
        raise BadRequest("メモが長すぎます（4000 文字まで）")
    if tags is not None:
        if not isinstance(tags, list) or any(not isinstance(t, str) for t in tags):
            raise BadRequest("タグは文字列の配列で送ってください")
        tags = [t.strip()[:32] for t in tags if t.strip()][:12]
    with LOCK:
        job = read_json(jd / "job.json", {}) or {"name": name}
        if notes is not None:
            job["notes"] = notes
        if tags is not None:
            job["tags"] = tags
        job["notes_updated"] = now_iso()
        write_json(jd / "job.json", job)
    return {"ok": True, "notes": job.get("notes", ""), "tags": job.get("tags", [])}


def read_log(name, offset, grep=None, max_bytes=512 * 1024):
    check_name(name)
    path = job_dir(name) / "run.log"
    job = read_json(job_dir(name) / "job.json", {}) or {}
    status = job.get("status", "unknown")
    if status == "running" and not job_alive(job):
        status = "unknown"
    if not path.exists():
        return {"offset": 0, "size": 0, "data": "", "status": status}
    size = path.stat().st_size
    if grep:
        # F-12: 絞り込みは常に全体を対象にする（追記読みとは別扱い）
        try:
            pat = re.compile(grep, re.IGNORECASE)
        except re.error as e:
            raise BadRequest(f"検索パターンが不正です: {e}")
        keep = []
        with open(path, "r", encoding="utf-8", errors="replace") as f:
            for line in f:
                if pat.search(line):
                    keep.append(line)
                    if len(keep) >= 5000:
                        keep.append("… (5000 行で打ち切り)\n")
                        break
        return {"offset": size, "size": size, "data": "".join(keep),
                "status": status, "filtered": True, "matches": len(keep)}
    offset = max(0, min(int(offset), size))
    with open(path, "rb") as f:
        f.seek(offset)
        chunk = f.read(max_bytes)
    return {"offset": offset + len(chunk), "size": size,
            "data": chunk.decode("utf-8", errors="replace"), "status": status}


def plottable_dirs(names):
    """作図できる状態かを確かめて、出力ディレクトリの一覧を返す。"""
    dirs = [resolve_run_dir(n) for n in names]
    for n, d in zip(names, dirs):
        if not (d / "summary.yaml").exists():
            raise BadRequest(f"{n}: summary.yaml が無いのでまだ読めません（実行中か失敗）")
    if not VENV_PY.exists():
        raise BadRequest(f"venv の Python が見つかりません: {VENV_PY}")
    if not PLOT_SCRIPT.exists():
        raise BadRequest(f"plot_shower.py が見つかりません: {PLOT_SCRIPT}")
    return dirs


def wait_finished(name):
    """計算が終わっていることを確かめる。まだなら BadRequest。"""
    check_name(name)
    for _ in range(30):
        with LOCK:
            busy = name in RUNNING or any(q["name"] == name for q in QUEUE)
        # 出力が書き終わっていれば、終了処理が済むまでの一瞬なので待つ
        if not busy or not output_complete(name):
            break
        time.sleep(0.1)
    if busy:
        raise BadRequest(f"{name}: まだ計算が終わっていません")


def cached_report(outdir, version, plot_argv):
    """
    図と要点を作って report.json に残し、次からはそれを返す。
    画面を 2 つ開いていても 1 回しか作らないよう、出力先ごとに順番に処理する。
    """
    with LOCK:
        gate = REPORT_LOCKS.setdefault(str(outdir), threading.Lock())
    with gate:
        saved = read_json(outdir / "report.json")
        if (isinstance(saved, dict) and saved.get("version") == version
                and all((outdir / f).exists() for f in saved.get("files", []))):
            return saved
        argv = [str(VENV_PY), str(PLOT_SCRIPT), "--output-dir", str(outdir), "--json", *plot_argv]
        r = subprocess.run(argv, capture_output=True, text=True, timeout=600, cwd=str(C8))
        made = {}
        for line in r.stdout.splitlines():
            if line.startswith("{"):
                try:
                    made = json.loads(line)
                except ValueError:
                    pass
        if not made.get("files"):
            err = [l for l in r.stderr.splitlines() if l.strip() and "RadioProcess" not in l]
            raise BadRequest("図を作れませんでした: " + (err[-1] if err else "理由は不明です")[:300])
        report = {"version": version, "lang": made.get("lang", "en"), "files": made["files"],
                  "facts": made.get("facts") or [{}], "made": now_iso()}
        write_json(outdir / "report.json", report)
        return report


def easy_report(name):
    """かんたんモード用の図と要点の数値を返す。作ってあればそれを、無ければ作って返す。"""
    wait_finished(name)
    run_dir = plottable_dirs([name])[0]
    rep = cached_report(run_dir / EASY_DIR, EASY_VERSION,
                        ["--input-dir", str(run_dir), "--label", name, *build_plot_argv(EASY_PLOT_OPTIONS)])
    facts = rep["facts"]      # 以前の版が残した report.json では、一覧ではなく中身がそのまま入っている
    return {**rep, "name": name, "facts": facts[0] if isinstance(facts, list) else facts}


def mission_report(names, labels):
    """
    ミッションの比較図と、シャワー 1 本ごとの数値を返す。
    labels は図に書く条件の名前。返り値の key は図を取りに行くときに使う。
    """
    if not isinstance(names, list) or not isinstance(labels, list) or not 1 <= len(names) <= 4 \
            or len(names) != len(labels):
        raise BadRequest("比べる実行の指定が不正です")
    if any(not isinstance(t, str) or not re.fullmatch(r"[^\x00-\x1f$\\\\]{1,24}", t) for t in labels):
        raise BadRequest("条件の名前が不正です")
    if len(set(labels)) != len(labels):
        raise BadRequest("条件の名前が重なっています")
    for n in names:
        wait_finished(n)
    argv, dirs = [], plottable_dirs(names)
    for d, t in zip(dirs, labels):
        argv += ["--input-dir", str(d), f"--label={t}"]
    # 同じ名前で計算し直したときに古い図を出さないよう、出力の時刻も目印に入れる
    stamp = [(d / "summary.yaml").stat().st_mtime_ns for d in dirs]
    key = hashlib.sha256(json.dumps([names, labels, stamp]).encode()).hexdigest()[:16]
    rep = cached_report(RUNS / ".compare" / f"mission_{key}", MISSION_VERSION,
                        [*argv, "--plots", "mission", "--lang", "ja"])
    return {**rep, "key": key}


def make_plots(names, opts, outdir_name=None, labels=None):
    """
    プロット生成。names が複数なら重ね描き（E-6）。
    outdir_name を指定すると ~/corsika8/runs/.compare/<名前>/ に出す。
    """
    if isinstance(names, str):
        names = [names]
    if not names:
        raise BadRequest("run を 1 つ以上指定してください")
    dirs = plottable_dirs(names)

    if len(names) == 1 and not outdir_name:
        outdir = dirs[0] / "plots"
    else:
        outdir = RUNS / ".compare" / check_name(outdir_name or "_".join(names)[:64])
        outdir.mkdir(parents=True, exist_ok=True)

    argv = [str(VENV_PY), str(PLOT_SCRIPT)]
    for n, d in zip(names, dirs):
        argv += ["--input-dir", str(d), "--label", n]
    argv += ["--output-dir", str(outdir)]
    argv += build_plot_argv(opts)

    started = time.time_ns()
    r = subprocess.run(argv, capture_output=True, text=True, timeout=600, cwd=str(C8))
    err = "\n".join(l for l in r.stderr.splitlines() if "RadioProcess" not in l)
    files = []
    for stem in PLOT_STEMS:
        for ext in OUTPUT_EXTS:
            f = outdir / f"{stem}.{ext}"
            # 前に作った図が残っていても、今回作ったものだけを返す
            if f.exists() and f.stat().st_mtime_ns >= started - 5 * 10**7:   # ファイル時刻の粗さぶん
                files.append(f.name)
    return {"ok": r.returncode == 0, "files": files, "outdir": str(outdir),
            "compare": len(names) > 1 or bool(outdir_name),
            "cmd": shlex.join(argv),
            "stdout": r.stdout[-6000:], "stderr": err[-6000:]}


def make_tarball(name):
    """F-7: 出力を tar.gz に固めて一時ファイルのパスを返す。"""
    d = resolve_run_dir(name)
    fd, tmp = tempfile.mkstemp(prefix=f"c8_{name}_", suffix=".tar.gz")
    os.close(fd)
    with tarfile.open(tmp, "w:gz") as tf:
        tf.add(d, arcname=name)
        jd = job_dir(name)
        if (jd / "run.log").exists():
            tf.add(jd / "run.log", arcname=f"{name}/console_run.log")
        if (jd / "job.json").exists():
            tf.add(jd / "job.json", arcname=f"{name}/console_job.json")
    return tmp


# ---------------------------------------------------------------- presets

def presets_path():
    return STATE / "presets.json"


DEFAULT_PRESETS = [
    {"id": "test", "label": "1 TeV 動作確認", "note": "陽子・鉛直・1 本。十数秒",
     "params": {"pdg": 2212, "energy": "1e3", "zenith": 0, "nevent": 1}},
    {"id": "iron", "label": "鉄核 30°", "note": "Z=26 A=56, 100 TeV, 10 本。数時間",
     "params": {"Z": 26, "A": 56, "energy": "1e5", "zenith": 30, "nevent": 10}},
    {"id": "spectrum", "label": "スペクトル", "note": "1〜100 TeV を E^-2.7 で 100 本",
     "params": {"pdg": 2212, "energy_range": ["1e3", "1e5"], "eslope": -2.7, "nevent": 100}},
    {"id": "fast", "label": "軽量", "note": "100 TeV, emcut 1e-2 で 5 本",
     "params": {"pdg": 2212, "energy": "1e5", "emcut": "1e-2", "nevent": 5}},
]


def load_presets():
    saved = read_json(presets_path(), None)
    if not isinstance(saved, list):
        return list(DEFAULT_PRESETS)
    return saved


def save_presets(items):
    """F-11: プリセットの保存。params は許可リストで検証してから保存する。"""
    if not isinstance(items, list):
        raise BadRequest("プリセットは配列で送ってください")
    if len(items) > 50:
        raise BadRequest("プリセットは 50 個までにしてください")
    clean = []
    for it in items:
        if not isinstance(it, dict):
            raise BadRequest("プリセットの形式が不正です")
        label = str(it.get("label", "")).strip()[:60]
        if not label:
            raise BadRequest("プリセットには名前が要ります")
        params = it.get("params") or {}
        build_argv(params)  # 通らない設定は保存させない
        clean.append({"id": str(it.get("id") or label)[:40], "label": label,
                      "note": str(it.get("note", ""))[:120], "params": params})
    write_json(presets_path(), clean)
    return {"ok": True, "presets": clean}


# ---------------------------------------------------------------- env

def doc_path(fn):
    """マニュアル類の場所。リポジトリの中か、ひとつ上（~/corsika/ の配置）だけを見る。"""
    if fn not in DOC_FILES:
        return None
    for d in (CONSOLE_DIR, CONSOLE_DIR.parent):
        if (d / fn).is_file():
            return d / fn
    return None


# ---------------------------------------------------------------- 診断

STARTED_AT = time.time()
DIAG_LOCK = threading.Lock()
_DIAG_LAST = (0.0, None)               # (調べ終えた時刻, 結果)

# 解析用 Python の中で動かす。足りないライブラリと、使える日本語フォントを調べる
_PY_CHECK = """
import importlib, json, sys
missing = []
for m in ("numpy", "pandas", "pyarrow", "yaml", "matplotlib", "corsika"):
    try:
        importlib.import_module(m)
    except Exception as e:
        missing.append([m, f"{e.__class__.__name__}: {e}"])
font = None
if not missing:
    sys.path.insert(0, sys.argv[1])
    import plot_shower
    font = plot_shower.find_ja_font()
print(json.dumps({"missing": missing, "font": font, "python": sys.version.split()[0]}))
"""


def code_version():
    """手元のファイルの版。git で入れていなければ None。"""
    try:
        r = subprocess.run(["git", "-C", str(CONSOLE_DIR), "log", "-1", "--format=%h (%cs)"],
                           capture_output=True, text=True, timeout=5)
    except (OSError, subprocess.TimeoutExpired):
        return None
    return r.stdout.strip() or None


def code_stale():
    """起動したあとに server.py が新しくなっているか（更新したのに入れ直していない）。"""
    try:
        return Path(__file__).stat().st_mtime > STARTED_AT
    except OSError:
        return False


def _run_check(argv, timeout):
    """(終了コード, 標準出力, エラーの最後の行) を返す。動かせなければ終了コードは None。"""
    try:
        r = subprocess.run(argv, capture_output=True, text=True, timeout=timeout,
                           stdin=subprocess.DEVNULL)
    except subprocess.TimeoutExpired:
        return None, "", f"{timeout} 秒待っても終わりませんでした"
    except OSError as e:
        return None, "", str(e)
    lines = r.stderr.strip().splitlines()
    return r.returncode, r.stdout, lines[-1].strip()[:300] if lines else ""


def _diagnose():
    out = []

    def add(level, title, detail, fix=(), link=None):
        # level: ok / warn（一部が使えない）/ bad（シミュレーションができない）
        out.append({"level": level, "title": title, "detail": detail,
                    "fix": list(fix), "link": link})

    # --- コンテナを動かす仕組み
    has_apptainer = shutil.which("apptainer") is not None
    if has_apptainer:
        add("ok", "Apptainer", apptainer_version())
    else:
        add("bad", "Apptainer", "計算プログラムを動かすための Apptainer が入っていません。Ubuntu なら次の順で入ります。",
            ["sudo add-apt-repository -y ppa:apptainer/ppa",
             "sudo apt update && sudo apt install -y apptainer"],
            "https://apptainer.org/docs/admin/main/installation.html")

    # --- 計算プログラム
    get_sif = f"mkdir -p {C8} && wget -c -O {SIF} {ZENODO_FILES}/{SIF.name}"
    size = SIF.stat().st_size if SIF.is_file() else None
    if size is None:
        add("bad", "計算プログラム（.sif）",
            f"{SIF} がありません。約 2.5 GB あるので、ダウンロードには時間がかかります。",
            [get_sif], "https://zenodo.org/records/18195386")
    elif size < SIF_SIZE_EXPECTED:
        add("bad", "計算プログラム（.sif）",
            f"ファイルが小さすぎます（{size / 1e9:.2f} GB。正しくは {SIF_SIZE_EXPECTED / 1e9:.2f} GB）。"
            "ダウンロードが途中で切れたようです。同じコマンドで続きから取り直せます。",
            [get_sif], "https://zenodo.org/records/18195386")
    else:
        note = "" if size == SIF_SIZE_EXPECTED else "（動作を確認した版とは大きさが違います）"
        add("ok" if not note else "warn", "計算プログラム（.sif）", f"{size / 1e9:.2f} GB{note}")

    # --- 実際にコンテナが動くか
    if has_apptainer and size is not None and size >= SIF_SIZE_EXPECTED:
        rc, _, err = _run_check(["apptainer", "exec", str(SIF), "true"], 60)
        if rc == 0:
            add("ok", "コンテナの起動", "動きます")
        else:
            add("bad", "コンテナの起動", f"コンテナを動かせませんでした: {err or f'終了コード {rc}'}",
                link="https://apptainer.org/docs/admin/main/installation.html")

    # --- 図を作る Python
    venv = VENV_PY.parent.parent
    pip = f'{VENV_PY.parent}/pip install matplotlib "corsika @ {ZENODO_FILES}/corsika-icrc2025.tar.gz#subdirectory=python"'
    if not VENV_PY.exists():
        add("warn", "図を作る Python", f"{venv} がありません。計算はできますが、図が出ません。",
            ["sudo apt install -y python3-venv", f"python3 -m venv {venv}", pip])
    else:
        rc, text, err = _run_check([str(VENV_PY), "-B", "-c", _PY_CHECK, str(PLOT_SCRIPT.parent)], 120)
        try:
            got = json.loads(text.strip().splitlines()[-1])
        except (ValueError, IndexError):
            got = None
        if got is None:
            add("warn", "図を作る Python", f"うまく動きません。計算はできますが、図が出ません: {err or f'終了コード {rc}'}")
        elif got["missing"]:
            add("warn", "図を作る Python",
                f"ライブラリが足りないか、読み込めません（{', '.join(m for m, _ in got['missing'])}）。"
                f"計算はできますが、図が出ません。最初のエラー: {got['missing'][0][1][:200]}", [pip])
        else:
            add("ok", "図を作る Python", f"Python {got['python']}・必要なライブラリあり")
            if got["font"]:
                add("ok", "日本語のフォント", got["font"])
            else:
                add("warn", "日本語のフォント", "見つからないので、図の中の言葉は英語になります。",
                    ["sudo apt install -y fonts-noto-cjk"])

    # --- 出力の置き場所
    place = next(d for d in (RUNS, *RUNS.parents) if d.exists())
    if not os.access(place, os.W_OK | os.X_OK):
        add("bad", "出力の置き場所", f"{place} に書き込めません。フォルダの持ち主と権限を確認してください。")
    free = shutil.disk_usage(str(place)).free
    if free < 1e9:
        add("bad", "ディスクの空き", f"残り {free / 1e9:.1f} GB しかありません。不要な実行を削除してください。")
    elif free < 5e9:
        add("warn", "ディスクの空き", f"残り {free / 1e9:.1f} GB です。大きな計算の前に、不要な実行を削除してください。")
    else:
        add("ok", "ディスクの空き", f"{free / 1e9:.0f} GB")
    return out


def diagnose():
    """必要なものが揃っているかを実際に動かして調べる。続けて呼ばれたら直前の結果を返す。"""
    global _DIAG_LAST
    with DIAG_LOCK:
        when, last = _DIAG_LAST
        if last is None or time.time() - when > 5:
            last = _diagnose()
            _DIAG_LAST = (time.time(), last)
    return last


def print_diagnosis():
    """端末向けの診断。シミュレーションができない問題があれば 1 を返す。"""
    checks = diagnose()
    mark = {"ok": "[ OK ]", "warn": "[注意]", "bad": "[不足]"}
    print("CORSIKA 8 Console の診断\n")
    for c in checks:
        print(f"{mark[c['level']]} {c['title']}: {c['detail']}")
        for cmd in c["fix"]:
            print(f"         $ {cmd}")
        if c["link"]:
            print(f"         参考: {c['link']}")
    levels = {c["level"] for c in checks}
    print("\n" + ("シミュレーションができない問題があります。[不足] から直してください。" if "bad" in levels
                  else "シミュレーションはできます。[注意] の項目は一部の機能だけに関わります。" if "warn" in levels
                  else "すべて揃っています。"))
    return 1 if "bad" in levels else 0


def env_info():
    st = shutil.disk_usage(str(C8)) if C8.exists() else None
    return {
        "sif": str(SIF), "sif_exists": SIF.exists(),
        "sif_size": SIF.stat().st_size if SIF.exists() else None,
        "sif_md5_expected": SIF_MD5_EXPECTED,
        "apptainer": apptainer_version(),
        "venv_python": VENV_PY.exists(), "plot_script": PLOT_SCRIPT.exists(),
        "manual": doc_path("manual.html") is not None,
        "stale": code_stale(),
        "pid": os.getpid(),
        "runs_root": str(RUNS),
        "running": sorted(RUNNING.keys()),
        "queued": [q["name"] for q in QUEUE],
        "max_concurrent": MAX_CONCURRENT,
        "disk": ({"total": st.total, "used": st.used, "free": st.free} if st else None),
        "runs_size": dir_size(RUNS) if RUNS.exists() else 0,
        "fixed_conditions": FIXED_CONDITIONS,
        "plot_kinds": PLOT_ALLOWED["plots"]["choices"],
        "server_time": now_iso(),
    }


# ---------------------------------------------------------------- HTTP

MIME = {".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8",
        ".js": "application/javascript; charset=utf-8", ".png": "image/png",
        ".pdf": "application/pdf", ".svg": "image/svg+xml",
        ".csv": "text/csv; charset=utf-8",
        ".json": "application/json; charset=utf-8", ".md": "text/plain; charset=utf-8"}


class Handler(BaseHTTPRequestHandler):
    server_version = "c8console/2.0"

    def log_message(self, fmt, *args):
        quiet = (self.path.startswith("/assets/") or self.path == "/api/runs"
                 or "/log?" in self.path or self.path == "/api/env")
        if not quiet:
            sys.stderr.write("%s  %s %s\n" % (datetime.now().strftime("%H:%M:%S"),
                                              self.command, self.path))

    def _foreign(self):
        """
        この画面以外からの呼び出しなら理由を返す。認証が無いので、ここで止めないと
        ブラウザで開いた別のサイトから実行や削除ができてしまう。
          - Host  : localhost か IP アドレスだけ（DNS リバインディング対策）
          - Origin: ブラウザが付けてきたら、自分自身と一致すること
        """
        host = self.headers.get("Host") or ""
        try:
            name = (urlparse(f"//{host}").hostname or "").lower()
        except ValueError:
            name = ""
        if name not in ("localhost", self.server.server_address[0], self.server.bind_name):
            try:
                ipaddress.ip_address(name)
            except ValueError:
                return "このホスト名では使えません。http://localhost で開いてください"
        origin = self.headers.get("Origin")
        if origin is not None and origin != f"http://{host}":
            return "別のサイトからの操作は受け付けません"
        return None

    def send_json(self, obj, code=200):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def send_file(self, path, download_as=None):
        path = Path(path)
        if not path.is_file():
            return self.send_json({"error": "not found"}, 404)
        ctype = MIME.get(path.suffix.lower(), "application/octet-stream")
        data = path.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        if download_as:
            self.send_header("Content-Disposition",
                             f'attachment; filename="{download_as}"')
            self.send_header("Cache-Control", "no-store")
        else:
            self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(data)

    def send_text(self, text, ctype="text/plain; charset=utf-8", download_as=None):
        body = text.encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        if download_as:
            self.send_header("Content-Disposition", f'attachment; filename="{download_as}"')
        self.end_headers()
        self.wfile.write(body)

    def read_body(self):
        n = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(n) if n else b""
        if not raw:
            return {}
        try:
            return json.loads(raw.decode("utf-8"))
        except Exception:
            raise BadRequest("JSON として読めません")

    # --- routes
    def do_GET(self):
        why = self._foreign()
        if why:
            return self.send_json({"error": why}, 403)
        u = urlparse(self.path)
        p, q = u.path, parse_qs(u.query)
        try:
            if p in ("/", "/index.html"):
                return self.send_file(CONSOLE_DIR / "index.html")
            if p.lstrip("/") in DOC_FILES and doc_path(p.lstrip("/")):
                return self.send_file(doc_path(p.lstrip("/")))
            if p.startswith("/assets/"):
                target = (CONSOLE_DIR / "assets" / p[len("/assets/"):]).resolve()
                if (CONSOLE_DIR / "assets").resolve() not in target.parents:
                    return self.send_json({"error": "forbidden"}, 403)
                return self.send_file(target)
            if p == "/api/env":
                return self.send_json(env_info())
            if p == "/api/diag":
                return self.send_json({"checks": diagnose(), "version": code_version()})
            if p == "/api/presets":
                return self.send_json({"presets": load_presets()})
            if p == "/api/runs":
                return self.send_json({"runs": list_runs(),
                                       "running": sorted(RUNNING.keys()),
                                       "queued": [x["name"] for x in QUEUE]})
            m = re.match(r"^/api/runs/([^/]+)/log$", p)
            if m:
                return self.send_json(read_log(m.group(1), q.get("offset", ["0"])[0],
                                               (q.get("grep") or [None])[0]))
            m = re.match(r"^/api/runs/([^/]+)/log/download$", p)
            if m:
                name = check_name(m.group(1))
                lp = job_dir(name) / "run.log"
                if not lp.exists():
                    return self.send_json({"error": "ログがありません"}, 404)
                return self.send_file(lp, download_as=f"{name}.log")
            m = re.match(r"^/api/runs/([^/]+)/download$", p)
            if m:
                name = check_name(m.group(1))
                tmp = make_tarball(name)
                try:
                    return self.send_file(tmp, download_as=f"{name}.tar.gz")
                finally:
                    try:
                        os.unlink(tmp)
                    except OSError:
                        pass
            m = re.match(r"^/api/runs/([^/]+)/plots/([^/]+)$", p)
            if m:
                name, fn = m.group(1), m.group(2)
                stem, _, ext = fn.rpartition(".")
                if stem not in PLOT_STEMS or ext not in OUTPUT_EXTS:
                    return self.send_json({"error": "forbidden"}, 403)
                base = (RUNS / ".compare" / name) if (q.get("compare") or [""])[0] == "1" \
                    else resolve_run_dir(name) / "plots"
                if (q.get("compare") or [""])[0] == "1":
                    check_name(name)
                    return self.send_file(base / fn)
                return self.send_file(base / fn)
            m = re.match(r"^/api/missions/([0-9a-f]{16})/shower_mission\.png$", p)
            if m:
                return self.send_file(RUNS / ".compare" / f"mission_{m.group(1)}" / "shower_mission.png")
            m = re.match(r"^/api/runs/([^/]+)/easy/([^/]+)$", p)
            if m:
                name, fn = m.group(1), m.group(2)
                if fn not in [f"{stem}.png" for stem in PLOT_STEMS]:
                    return self.send_json({"error": "forbidden"}, 403)
                return self.send_file(resolve_run_dir(name) / EASY_DIR / fn)
            m = re.match(r"^/api/runs/([^/]+)$", p)
            if m:
                name = check_name(m.group(1))
                if job_dir(name).exists():
                    return self.send_json(run_info(name, RUNS / name, console=True))
                return self.send_json(run_info(name, resolve_run_dir(name), console=False))
            return self.send_json({"error": "not found"}, 404)
        except BadRequest as e:
            return self.send_json({"error": str(e)}, 400)
        except FileNotFoundError as e:
            return self.send_json({"error": f"見つかりません: {e}"}, 404)
        except Exception as e:
            return self.send_json({"error": f"{e.__class__.__name__}: {e}"}, 500)

    def do_POST(self):
        why = self._foreign()
        if why:
            return self.send_json({"error": why}, 403)
        p = urlparse(self.path).path
        try:
            body = self.read_body()
            if p == "/api/runs":
                job = start_run(body.get("name"), body.get("params"))
                return self.send_json({"ok": True, "job": job}, 201)
            if p == "/api/runs/batch":
                res = start_batch(body.get("base"), body.get("params"),
                                  body.get("count"), body.get("seed_start", 1),
                                  body.get("seed_step", 1))
                return self.send_json(res, 201)
            if p == "/api/plots":
                return self.send_json(make_plots(body.get("names"), body.get("options"),
                                                 body.get("outdir"), body.get("labels")))
            if p == "/api/presets":
                return self.send_json(save_presets(body.get("presets")))
            m = re.match(r"^/api/runs/([^/]+)/cancel$", p)
            if m:
                return self.send_json(cancel_run(m.group(1)))
            m = re.match(r"^/api/runs/([^/]+)/delete$", p)
            if m:
                name = m.group(1)
                if body.get("confirm") != name:
                    raise BadRequest("確認のため、消す実行名を confirm に入れてください")
                return self.send_json(delete_run(name))
            m = re.match(r"^/api/runs/([^/]+)/notes$", p)
            if m:
                return self.send_json(set_notes(m.group(1), body.get("notes"),
                                                body.get("tags")))
            m = re.match(r"^/api/runs/([^/]+)/plot$", p)
            if m:
                return self.send_json(make_plots([m.group(1)], body.get("options")))
            if p == "/api/missions/report":
                return self.send_json(mission_report(body.get("names"), body.get("labels")))
            m = re.match(r"^/api/runs/([^/]+)/easy$", p)
            if m:
                return self.send_json(easy_report(m.group(1)))
            return self.send_json({"error": "not found"}, 404)
        except BadRequest as e:
            return self.send_json({"error": str(e)}, 400)
        except FileExistsError as e:
            return self.send_json({"error": f"同じ名前の実行が既にあります: {e}"}, 409)
        except FileNotFoundError as e:
            return self.send_json({"error": f"見つかりません: {e}"}, 404)
        except subprocess.TimeoutExpired:
            return self.send_json({"error": "タイムアウトしました"}, 504)
        except Exception as e:
            return self.send_json({"error": f"{e.__class__.__name__}: {e}"}, 500)


def main():
    host, port = HOST_DEFAULT, PORT_DEFAULT
    args = sys.argv[1:]
    if args == ["--check"]:
        sys.exit(print_diagnosis())
    if args:
        try:
            port = int(args[0])
        except ValueError:
            print(f"ポート番号が不正です: {args[0]}", file=sys.stderr)
            sys.exit(2)
    if len(args) > 1:
        host = args[1]
        if host not in ("127.0.0.1", "localhost"):
            print(f"!! {host} で待ち受けます。認証が無いので、信頼できるネットワークだけで使ってください",
                  file=sys.stderr)
    for d in (RUNS, JOBS, STATE):
        d.mkdir(parents=True, exist_ok=True)
    try:
        srv = ThreadingHTTPServer((host, port), Handler)
    except OSError as e:
        if e.errno != errno.EADDRINUSE:
            raise
        print(f"ポート {port} は、ほかのプログラムが使っています。"
              f"別の番号で起動してください（例: ./console.sh start {port + 10}）", file=sys.stderr)
        sys.exit(1)
    srv.daemon_threads = True
    srv.bind_name = host.lower()
    lock = acquire_state_lock()     # main が終わるまで持ち続ける
    adopted, waiting = restore_jobs() if lock else (0, 0)
    print(f"CORSIKA 8 Console  →  http://{'localhost' if host == '127.0.0.1' else host}:{port}")
    print(f"  .sif       : {SIF}  ({'OK' if SIF.exists() else 'NOT FOUND'})")
    print(f"  apptainer  : {apptainer_version()}")
    print(f"  runs       : {RUNS}")
    print(f"  同時実行数 : {MAX_CONCURRENT}（環境変数 C8_MAX_CONCURRENT で変更）")
    if adopted or waiting:
        print(f"  引き継ぎ   : 実行中 {adopted} 件・順番待ち {waiting} 件")
    if not lock:
        print("!! 同じ runs/ を使うサーバが既に動いています。順番待ちの引き継ぎは行いません",
              file=sys.stderr)
    print("  Ctrl+C で停止（実行中のシミュレーションは止まらずに続き、順番待ちは次の起動で再開します）")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("\nbye")


if __name__ == "__main__":
    main()
