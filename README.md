# CORSIKA 8 Simulation Console

[CORSIKA 8](https://gitlab.iap.kit.edu/AirShowerPhysics/corsika) の空気シャワーシミュレーションを、
ブラウザのフォームから回すためのローカルコンソールです。公式が Zenodo で配布している
Apptainer コンテナ（`.sif`）を対象にしています。

設定を入れて「実行」を押すとシミュレーションが走り、ログがリアルタイムで流れ、
終わったらそのままプロットまで見られます。Windows + WSL2 を想定していますが、
Linux 単体でも動きます。

```
設定を入れる → 実行 → ログを見る → プロット生成 → 履歴に残る
                ↑                                    │
                └──── 「再実行」で設定を戻して種だけ変える ────┘
```

## 2 つの画面

画面の上の「かんたん / くわしい」で切り替えます。最後に選んだ方をブラウザが覚えています。

- **かんたん** — 粒子・エネルギー・角度・本数だけを選びます。終わると、日本語の説明が付いた図が自動で出ます。
  鉄の原子核は 10 TeV から選べます（理由は下の「注意」を参照）
- **くわしい** — 全オプション・ログ・履歴・比較・プロット設定。以下の説明はこちらの画面です

## できること

- **フォームで全オプションを設定** — `c8_air_shower` のコマンドライン引数 31 個すべてに対応
- **コマンドのプレビュー** — 入力に応じて `apptainer run ...` が常に組み上がる。コピーしてターミナルに貼ってもよい
- **実行・中止・リアルタイムログ** — 同時実行数の上限を超えた分は自動で順番待ち
- **バッチ投入** — 種だけ変えた複数本をまとめて流す
- **実行履歴** — 種・所要時間・地表の粒子数・サイズ・メモ・タグ。過去の設定を読み込んで再実行、tar.gz でダウンロード、不要な実行の削除
- **プロット 8 種類** — 縦方向発達 / 地表の足跡 / 横方向分布 / エネルギー損失 / 生成点プロファイル / 最初の相互作用 / 3D（発達部分）/ 3D 全体図
- **複数実行の比較** — 陽子 vs 鉄核のように重ね描き
- **CSV 書き出し** — 図に使った数値をそのまま

## 必要なもの

| | |
|---|---|
| Python 3 | サーバは**標準ライブラリのみ**。追加インストール不要 |
| [Apptainer](https://apptainer.org/) | コンテナ実行基盤（1.5.3 で確認） |
| `corsika8-icrc2025.sif` | [Zenodo record 18195386](https://zenodo.org/records/18195386) から。既定の置き場所は `~/corsika8/corsika8-icrc2025.sif` |
| Python venv（作図する場合のみ） | `corsika` / numpy / pandas / matplotlib / pyarrow。既定は `~/venv/corsika8` |

作図を使わないなら venv は無くても、実行・ログ・履歴までは動きます。

## 使い方

```bash
git clone https://github.com/accel-kitchen/corsika-simulation-console.git
cd corsika-simulation-console
./console.sh
```

裏で起動して、ブラウザで <http://localhost:8765> を開きます。WSL2 ならポート転送が効くので、
**Windows 側のブラウザから `localhost` でそのまま届きます**。

| コマンド | 内容 |
|---|---|
| `./console.sh` | 起動してブラウザで開く。ポートを変えるなら `./console.sh start 8080` |
| `./console.sh stop` | 止める |
| `./console.sh restart` | 入れ直す。ポートと `C8_` で始まる環境変数は引き継ぐ |
| `./console.sh update` | GitHub から最新版を取り込み、必要なら入れ直す |
| `./console.sh status` | 動いているかどうかと、版 |
| `./console.sh doctor` | 必要なものが揃っているかを調べ、直し方を表示する |
| `./console.sh log` | サーバの表示（`~/corsika8/runs/.console/server.log`） |
| `./console.sh shortcut` | デスクトップに、ダブルクリックで起動できるアイコンを作る |

うまく動かないときは、画面の右上の「診断」か `./console.sh doctor` を見てください。

`python3 server.py [ポート] [アドレス]` で、ターミナルの前面で動かすこともできます。

サーバを起動せずに `index.html` を直接開いた場合は、**コマンド生成器**として動きます
（フォームとコマンドのプレビューは使え、実行ボタンだけ無効になります）。

サーバを止めても実行中のシミュレーションは続き、次に起動したときに引き継ぎます。順番待ちも自動で再開します。

画面右上のマニュアルは、`manual.html` をこのフォルダかひとつ上のフォルダに置くと開けます
（無ければこの README へのリンクになります）。

### 作図だけ単体で使う

`plot_shower.py` はコンソールから独立して使えます。

```bash
source ~/venv/corsika8/bin/activate
python plot_shower.py --input-dir ~/corsika8/runs/myrun --output-dir ~/corsika8/runs/myrun/plots
python plot_shower.py --input-dir A --input-dir B --plots long,ldf --output-dir cmp   # 比較
python plot_shower.py --input-dir A --output-dir out --lang ja   # 図の中の言葉を日本語に
python plot_shower.py --help
```

`--lang ja` は日本語フォントを探して使います（Noto Sans CJK JP、IPA など。WSL では Windows の游ゴシックやメイリオも）。
見つからなければ英語で描きます。

## 置き場所

| もの | 既定のパス |
|---|---|
| コンテナ | `~/corsika8/corsika8-icrc2025.sif` |
| 実行の出力 | `~/corsika8/runs/<実行名>/` |
| ログ・メタ・FLUKA の副産物 | `~/corsika8/runs/.jobs/<実行名>/` |
| プロット | `~/corsika8/runs/<実行名>/plots/` |
| かんたんモードの図 | `~/corsika8/runs/<実行名>/plots_easy/` |
| 比較プロット | `~/corsika8/runs/.compare/<名前>/` |
| プリセット | `~/corsika8/runs/.console/presets.json` |
| 解析用 venv | `~/venv/corsika8` |

パスは `server.py` 冒頭の定数にまとまっています。

## 設定

| 環境変数 | 既定 | 内容 |
|---|---|---|
| `C8_MAX_CONCURRENT` | `2` | 同時に走らせるシミュレーションの上限。超えた分は順番待ち |

## セキュリティ

- サーバは **`127.0.0.1` にしか待ち受けを作りません**。同じ PC のブラウザからは見えますが、LAN の他のマシンからは見えません
- **認証はありません。** これは localhost 前提の設計です。`server.py` の第 2 引数で待ち受けアドレスを変えられますが、
  そうすると同じネットワークの誰でも操作できてしまいます。信頼できる環境以外では使わないでください
- **別のサイトからの呼び出しは拒否します。** `Origin` がこの画面と違うリクエストと、`localhost` か IP アドレス以外の
  ホスト名でのアクセスは 403 になります
- クライアントから受け取るのは「オプション名 → 値」の辞書だけで、**サーバ側の許可リストで型と範囲を検証してから
  引数を組み立てます**（`shell=False`）。任意のコマンドは通りません
- 削除はコンソールが作った実行（`~/corsika8/runs/` 配下）に限られ、実行名の一致確認を要求します。
  手で作った実行ディレクトリは対象外です

## 構成

```
.
├── console.sh       起動・停止・更新・診断・アイコン作成
├── server.py        API サーバ（apptainer の起動・ログ・中止・削除・プロット生成）
├── index.html       画面
├── plot_shower.py   作図（CORSIKA 8 の Parquet を読んで図と CSV にする）
└── assets/
    ├── app.css
    ├── app.js       くわしい画面。フォーム / コマンド生成 / API 呼び出し / ログ・履歴・プロット表示
    ├── easy.js      かんたんモード。選択肢・図の説明文・待ち時間の表示
    └── options.js   c8_air_shower のオプション定義
```

`assets/options.js` と `server.py` の `ALLOWED` は**同じオプション表を二重に持っています**。
どちらかを変えたらもう一方も変えてください。正は配布 `.sif` の `--help` 実出力です。

## 動作確認した環境

WSL2 / Ubuntu 24.04.2 · Python 3.12.3 · Apptainer 1.5.3 ·
CORSIKA 8 `icrc2025-beta2`（[DOI 10.5281/zenodo.18195386](https://doi.org/10.5281/zenodo.18195386)）

## 図の数え方

- 横方向分布・最初の相互作用は**シャワー 1 本あたり**の値です。縦方向発達とエネルギー損失も 1 本あたりの平均です
- 間引き（`--emthin`）をかけた実行では、**重みを足した粒子数**で密度を出します。凡例の `≈` は重みから推定した数です
- X<sub>max</sub> は**荷電粒子数**が最大になる深さです
- 履歴の「地表の粒子」は出力に記録された数で、本数ぶんの合計です（重みは含みません）

## 注意

CORSIKA 8 は開発が続いている beta です。**バージョンによって結果が変わりうる**ので、
解析結果には使ったコンテナ（ファイル名と MD5、DOI）と乱数種を必ず記録してください。
コンソールは実行のたびに `runs/.jobs/<名前>/job.json` へコマンド全文・種・
この `.sif` で固定されている条件（大気モデル・地磁気など）を残します。

**原子核は、1 核子あたり約 80 GeV より低いエネルギーでは空気と反応しません。** 鉄（A=56）なら約 4.5 TeV が境目です。
この `.sif` の低エネルギー側のモデルが原子核を扱わないためで、エラーにはならず「完了」になります
（シャワーが起きず、地表の粒子はほぼ 0 個）。境目は `-T`（モデルの切り替え、既定 79.4 GeV）× A で決まり、
`-T` を上げると境目も上がります。くわしい画面では該当する条件のときに警告が出ます（実行は止めません）。

`-s` を省略すると種は毎回ランダムに決まります（`0` は固定種ではなく「自動」の意味）。
コンソールは事故防止のため、開いた時点で種を自動採番してフォームに入れています。

## ライセンス

このリポジトリのコードは [MIT License](LICENSE) です（© 2026 Accel Kitchen LLC）。
CORSIKA 8 本体（BSD 3-Clause）と、コンテナに同梱の FLUKA（独自ライセンス）は含みません。それぞれの条件に従ってください。
