#!/usr/bin/env bash
# CORSIKA 8 Console の起動・停止・更新をまとめたコマンド。使い方は ./console.sh help

set -u

DIR=$(dirname -- "$(readlink -f -- "${BASH_SOURCE[0]}")")
LOG_DIR="$HOME/corsika8/runs/.console"
LOG="$LOG_DIR/server.log"
PORT_DEFAULT=8765

OPEN=1      # 起動したらブラウザで開く（--no-open で開かない）
PAUSE=0     # 失敗したら Enter を待つ（アイコンから開いた窓がすぐ閉じないように）
PID="" ARGS=() ENVS=()

usage() {
  cat <<'EOF'
使い方: ./console.sh [コマンド]

  start [ポート]   起動してブラウザで開く（コマンドを省いたときもこれ）
  stop             止める。計算中のシミュレーションは止まらない
  restart          入れ直す。ポートなどの設定は引き継ぐ
  update           GitHub から最新版を取り込み、動いていれば入れ直す
  status           動いているかどうかと、版を表示する
  doctor           必要なものが揃っているかを調べ、直し方を表示する
  log              サーバの表示を見る
  shortcut         デスクトップに起動用のアイコンを作る

  --no-open        起動してもブラウザを開かない
EOF
}

die() {
  echo "$*" >&2
  if [[ $PAUSE == 1 ]]; then read -rp "Enter キーで閉じます " _ || true; fi
  exit 1
}

is_wsl() { grep -qi microsoft /proc/version 2>/dev/null; }

# ---------------------------------------------------------------- サーバを探す

# このフォルダの server.py を動かしているプロセスを探し、PID・引数・C8_ で始まる環境変数を控える。
# 名前が同じ別のフォルダの server.py には触らない。
find_server() {
  PID="" ARGS=() ENVS=()
  local p i f a
  for p in $(pgrep -u "$(id -u)" -f '^[^ ]*python[0-9.]* .*server\.py'); do
    mapfile -d '' -t a 2>/dev/null <"/proc/$p/cmdline" || continue
    for i in "${!a[@]}"; do
      f=${a[i]}
      [[ $f == *server.py ]] || continue
      [[ $f == /* ]] || f="$(readlink "/proc/$p/cwd")/$f"
      if [[ $(readlink -f -- "$f") == "$DIR/server.py" && ${a[i+1]:-} != --* ]]; then
        PID=$p ARGS=("${a[@]:i+1}")
        mapfile -d '' -t ENVS < <(grep -z '^C8_' "/proc/$p/environ" 2>/dev/null)
        return 0
      fi
      break
    done
  done
  return 1
}

port() { echo "${ARGS[0]:-$PORT_DEFAULT}"; }

# 手元から届くアドレス。すべてのアドレスで待ち受けているときは localhost を使う
host() {
  case "${ARGS[1]:-127.0.0.1}" in
    127.0.0.1|0.0.0.0|localhost) echo localhost ;;
    *) echo "${ARGS[1]}" ;;
  esac
}

url() { echo "http://$(host):$(port)"; }

# この画面が返ってくるか（別のプログラムが同じポートで答えていないか）
responds() {
  python3 - "$(host)" "$(port)" 2>/dev/null <<'EOF'
import http.client, sys
c = http.client.HTTPConnection(sys.argv[1], int(sys.argv[2]), timeout=2)
c.request("GET", "/")
sys.exit(0 if b"CORSIKA 8 Console" in c.getresponse().read() else 1)
EOF
}

# 答えているのが、今起動したプロセスか（同じポートで先に動いている別のコンソールと取り違えない）
is_mine() {
  python3 - "$(host)" "$(port)" "$PID" 2>/dev/null <<'EOF'
import http.client, json, sys
c = http.client.HTTPConnection(sys.argv[1], int(sys.argv[2]), timeout=15)
c.request("GET", "/api/env")
sys.exit(0 if json.load(c.getresponse()).get("pid") == int(sys.argv[3]) else 1)
EOF
}

# server.py が、起動したあとに書き換わっているか
is_stale() {
  local up; up=$(ps -o etimes= -p "$PID" | tr -d ' ')
  [[ -n $up ]] && (( $(stat -c %Y "$DIR/server.py") > $(date +%s) - up ))
}

version() { git -C "$DIR" log -1 --format='%h（%cs）' 2>/dev/null || echo "不明"; }

# ---------------------------------------------------------------- 起動と停止

open_browser() {
  [[ $OPEN == 1 && -z ${SSH_CONNECTION:-} ]] || return 0
  if is_wsl; then
    local ex; ex=$(command -v explorer.exe || echo /mnt/c/Windows/explorer.exe)
    "$ex" "$(url)" >/dev/null 2>&1 || true      # explorer.exe は成功しても 1 を返す
  elif [[ -n ${DISPLAY:-}${WAYLAND_DISPLAY:-} ]] && command -v xdg-open >/dev/null; then
    xdg-open "$(url)" >/dev/null 2>&1 || true
  fi
}

# ARGS と ENVS のとおりに裏で起動し、画面が返ってくるまで待つ
launch() {
  mkdir -p "$LOG_DIR" || die "記録の置き場所を作れません: $LOG_DIR"
  [[ -f $LOG ]] && mv -f "$LOG" "$LOG.old"
  cd "$DIR" || die "フォルダに入れません: $DIR"
  env ${ENVS[@]+"${ENVS[@]}"} PYTHONUNBUFFERED=1 \
    setsid python3 server.py ${ARGS[@]+"${ARGS[@]}"} >"$LOG" 2>&1 </dev/null &
  PID=$!
  local i
  for i in $(seq 100); do
    if ! kill -0 "$PID" 2>/dev/null; then
      cat "$LOG" >&2
      die "起動できませんでした。"
    fi
    is_mine && return 0
    sleep 0.2
  done
  tail -n 20 "$LOG" >&2
  die "起動しましたが、画面が返ってきません。記録: $LOG"
}

cmd_start() {
  local want=("$@")
  if find_server; then
    echo "すでに動いています: $(url)"
    if (( ${#want[@]} )) && [[ ${want[0]} != "$(port)" ]]; then
      echo "ポートを変えるには、./console.sh stop で止めてから起動してください。"
    fi
    is_stale && echo "起動したあとに新しい版が入っています。./console.sh restart で切り替わります。"
  else
    ARGS=(${want[@]+"${want[@]}"})
    launch
    echo "起動しました: $(url)"
  fi
  open_browser
}

# 見つけたサーバを止めて、終わるまで待つ
stop_found() {
  local i
  kill "$PID" 2>/dev/null
  for i in $(seq 50); do
    kill -0 "$PID" 2>/dev/null || return 0
    sleep 0.2
  done
  die "止まりません（プロセス番号 $PID）。"
}

cmd_stop() {
  find_server || { echo "動いていません。"; return 0; }
  while find_server; do stop_found; done
  echo "止めました。計算中のシミュレーションがあれば最後まで続き、次に起動したときに引き継ぎます。"
}

cmd_restart() {
  if find_server; then
    stop_found
  fi
  launch
  echo "入れ直しました: $(url)  版 $(version)"
  echo "開いているページは、再読み込みしてください。"
}

# ---------------------------------------------------------------- 更新

cmd_update() {
  command -v git >/dev/null || die "git が入っていません。sudo apt install git で入れてください。"
  cd "$DIR" || die "フォルダに入れません: $DIR"
  git rev-parse --git-dir >/dev/null 2>&1 \
    || die "git clone で入れたフォルダではないので、更新できません: $DIR"
  local up old
  up=$(git rev-parse --abbrev-ref '@{u}' 2>/dev/null) \
    || die "今のブランチ（$(git branch --show-current)）には更新元がありません。git switch main で戻してください。"
  echo "最新版を確認しています…"
  git fetch -q || die "GitHub から取得できませんでした。ネットワークを確認してください。今のコンソールには触っていません。"

  old=$(git rev-parse HEAD)
  if git merge-base --is-ancestor "$up" HEAD; then
    echo "すでに最新です: $(version)"
  else
    git merge-base --is-ancestor HEAD "$up" \
      || die "手元だけのコミットがあるので、自動では更新できません。何も変えていません。"
    if ! git merge -q --ff-only "$up" >/dev/null 2>&1; then
      echo "手元で変えたファイルとぶつかるので、更新できませんでした。何も変えていません。" >&2
      git status --short >&2
      die "変更が要らなければ git restore <ファイル名>、残すなら git stash のあとで、もう一度実行してください。"
    fi
    echo "更新しました: $(version)"
    git log --format='  - %s' "$old..HEAD"
  fi

  if find_server; then
    # 取り込んだばかりの新しい console.sh に続きを任せる。
    # 起動した直後の更新は時刻では見分けられないので、server.py が変わったかどうかも見る
    if is_stale || ! git diff --quiet "$old" HEAD -- server.py; then exec bash "$DIR/console.sh" restart; fi
    echo "動いているコンソールも最新です: $(url)"
  else
    echo "コンソールは動いていません。./console.sh で起動できます。"
  fi
}

# ---------------------------------------------------------------- そのほか

cmd_status() {
  echo "版: $(version)"
  if find_server; then
    echo "動いています: $(url)（プロセス番号 $PID）"
    responds || echo "ただし、画面が返ってきません。./console.sh restart を試してください。"
    is_stale && echo "起動したあとに新しい版が入っています。./console.sh restart で切り替わります。"
    return 0
  fi
  echo "動いていません。./console.sh で起動できます。"
}

cmd_log() {
  [[ -f $LOG ]] || die "記録がありません。このコマンドで起動すると $LOG に残ります。"
  tail -n 50 "$LOG"
}

# デスクトップに起動用のアイコンを作る。引数でほかのフォルダも選べる
cmd_shortcut() {
  local dest=${1:-}
  if is_wsl; then
    local ps q="'"
    ps=$(command -v powershell.exe || echo /mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe)
    [[ -n $dest ]] && dest=$(wslpath -w "$dest")
    "$ps" -NoProfile -NonInteractive -Command "
      [Console]::OutputEncoding = [Text.Encoding]::UTF8
      \$ErrorActionPreference = 'Stop'
      \$dir = '${dest//$q/$q$q}'
      if (-not \$dir) { \$dir = [Environment]::GetFolderPath('Desktop') }
      \$file = Join-Path \$dir 'CORSIKA 8 Console.lnk'
      \$s = (New-Object -ComObject WScript.Shell).CreateShortcut(\$file)
      \$s.TargetPath = Join-Path \$env:SystemRoot 'System32\\wsl.exe'
      # wsl.exe は、-d と -u の名前を引用符で囲むと受け付けない
      \$s.Arguments = '-d ${WSL_DISTRO_NAME} -u $(id -un) -e bash -l \"${DIR//$q/$q$q}/console.sh\" start --pause'
      \$s.WorkingDirectory = \$env:USERPROFILE
      \$s.Description = 'CORSIKA 8 Console'
      \$s.Save()
      Write-Output ('作りました: ' + \$file)
    " </dev/null | tr -d '\r'
    [[ ${PIPESTATUS[0]} == 0 ]] || die "アイコンを作れませんでした。"
    return 0
  fi
  [[ -n $dest ]] || dest=$(xdg-user-dir DESKTOP 2>/dev/null || echo "$HOME/Desktop")
  [[ -d $dest && $dest != "$HOME" ]] || die "デスクトップのフォルダが見つかりません。画面の無い機械では ./console.sh で起動してください。"
  local file="$dest/corsika8-console.desktop"
  cat >"$file" <<EOF || die "アイコンを作れませんでした: $file"
[Desktop Entry]
Type=Application
Name=CORSIKA 8 Console
Exec=bash -l "$DIR/console.sh" start --pause
Terminal=true
Categories=Science;Education;
EOF
  chmod +x "$file"
  echo "作りました: $file"
  echo "開けないときは、アイコンを右クリックして「起動を許可する」を選んでください。"
}

# ---------------------------------------------------------------- 入り口

main() {
  local rest=() a
  for a in "$@"; do
    case $a in
      --no-open) OPEN=0 ;;
      --pause) PAUSE=1 ;;
      -h|--help) usage; exit 0 ;;
      *) rest+=("$a") ;;
    esac
  done
  local cmd=${rest[0]:-start}
  if [[ $cmd =~ ^[0-9]+$ ]]; then cmd=start; else rest=("${rest[@]:1}"); fi

  command -v python3 >/dev/null || die "Python 3 が入っていません。sudo apt install python3 で入れてください。"
  command -v pgrep >/dev/null || die "pgrep が入っていません。sudo apt install procps で入れてください。"

  case $cmd in
    start) cmd_start ${rest[@]+"${rest[@]}"} ;;
    stop) cmd_stop ;;
    restart) cmd_restart ;;
    update) cmd_update ;;
    status) cmd_status ;;
    log) cmd_log ;;
    shortcut) cmd_shortcut ${rest[@]+"${rest[@]}"} ;;
    doctor) exec python3 "$DIR/server.py" --check ;;
    help) usage ;;
    *) usage >&2; die "知らないコマンドです: $cmd" ;;
  esac
}

main "$@"
exit $?
