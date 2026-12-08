# NOTAM Collector

[NOTAM Watch](https://notam-watch.pages.dev/) のデータ取得処理です。航空NOTAM（FAA NMS-API）と、各国・地域の公開航行警告を2時間ごとに取得し、公開JSONとして出力します。

ChatGPT Sites上で動いていた取得処理（`site/lib/`）を変更せずにそのまま使い、実行環境だけをGitHub Actionsに移しています。

## 仕組み

| 項目 | 内容 |
| --- | --- |
| 実行 | GitHub Actions、2時間ごと（日本時間の奇数時35分）。起動は収集の時計（下記）が行い、定期実行は予備 |
| 航空 | FAA NMS-APIへ自分の認証情報で直接接続（Cloudflare経由ではFAAに接続できないため） |
| 海上 | 中国海事局・韓国・台湾・フィリピン・海上保安庁などの公開ページ |
| 保存 | SQLite（Sitesと同じD1の表定義）。取得に失敗した発表元は前回の成功分を保持 |
| 出力 | `data` ブランチの `public/api/nms.json`・`nav-warnings.json`・`update.json`（Sitesの同名APIと同じ形式） |

`data` ブランチは毎回1コミットで上書きします。

## 初期設定

GitHubのこのリポジトリで **Settings → Secrets and variables → Actions → New repository secret** から、次の2つを登録します。値はFAAから届いた認証情報ファイルにあります。

| 名前 | 値 |
| --- | --- |
| `FAA_NMS_CLIENT_ID` | NMS-APIのClient ID |
| `FAA_NMS_CLIENT_SECRET` | NMS-APIのClient Secret |

登録後、**Actions → Collect NOTAM and navigational warnings → Run workflow** で初回を実行できます。

## 台湾の射撃通報の区域と期間

台湾漁業署の射撃通報は、区域と期間が添付の PDF・ODT にだけ書かれています。収集のあと、まだ読んでいない通報（新着と、添付が差し替わったもの）の添付を取得し、区域と期間を読み取って台帳に加えます（`taiwan-notice/`）。

| 項目 | 内容 |
| --- | --- |
| 台帳 | `data` ブランチの `public/api/tw-firing-ledger.json`。通報ごとに題名・掲載日・区域・期間・読んだ添付の番号と SHA-256。`taiwan-notice/ledger-seed.json` は開始時点の台帳 |
| 取得 | 1 回に通報 4 件まで、1 リクエストごとに 3.5 秒あける。robots.txt を確かめ、403・429 が出たらその回は止める |
| 読み取り | PDF の文字は pypdf、画像だけの PDF は tesseract（繁体字・英語）で 2 通りに読み、同じ区域が 2 回読めたものか、ほかの通報で確定している区域と合うものだけを採る |
| 添付と本文 | 実行中の一時ディレクトリだけに置き、保存も公開もしません（担当者の氏名・電話番号が入るため）。収集本体（`site/lib/nav-tw-fisheries.ts`）は通報のページだけを読み、添付は取得しません |
| 失敗したとき | 収集の公開は止めず、台帳は前回のまま出します。取得できなかった通報は次回もう一度試します |

## NGA HYDROPAC（nga-hydropac）

米国 NGA の西太平洋・インド洋の航行警報の在効一覧（1 つのテキスト）を 2 時間に 1 回まで読み、南緯5度〜北緯66度・東経99〜180度に座標がある警報だけを出します（`site/lib/nga-hydropac.ts`）。取得元の組は `regional-30`（`regional-29` に HYDROPAC を足したもの）です。

| 項目 | 内容 |
| --- | --- |
| 取得 | 前回答えた URL（初めは通常の一覧の URL）を取り、失敗したら、ほかの取得元がすべて終わった後（最初から 5 分以上あけて）にもう一度取ります。2 回目は、503・保守ページなどの応答の後なら別の URL、名前解決・接続の失敗の後なら同じ URL です。1 回に最大 2 リクエストで、ほかの取得元の取得量の枠とは別に数えます |
| 失敗したとき | 2 回とも失敗したら、一覧の写し（下記）が 48 時間以内のものならそれを使います。使えなければ前回の内容を残します |
| 一覧の写し | `msi.nga.mil` の名前解決は 1 日の大半で失敗し、短い時間だけ通ります。`hydropac-mirror.yml` が 20 分おきに数分間、間を置いて名前解決を試し、通ったら一覧を 1 回取ります（第一 → 予備）。収集と同じ検査（見出し、時点が前回より新しいか同じ、保守ページでない、512 KiB まで）を通ったものだけを、原文のまま取得時刻・URL・ハッシュを付けて `hydropac-mirror` ブランチに置きます。変わっていなければ書き込みません。NGA へのリクエストは一覧の 1 日（14:35Z 起点）あたり最大 6 回の試み（1 回に最大 2 リクエスト）で、取れた日はそれ以上取りません。収集はこのブランチを git で読み（`state/hydropac-mirror/`）、自分の取得が失敗したときだけ使います |
| 止めるとき | リポジトリの変数 `NGA_HYDROPAC` を `off` にする（Settings → Secrets and variables → Actions → Variables）か、`HYDROPAC_COLLECTION_ENABLED` を `false` にします。取得をせず（一覧の写しのジョブも止まります）、HYDROPAC を 0 件として出し、次の公開で NOTAM Watch から消えます。変数を消すと再開します |

組を `regional-29` に戻して止めてはいけません。`regional-30` が一度公開されると、NOTAM Watch の組立は後退として受け付けず、公開が止まります。

## マレーシア海事局の Notice to Mariners（my-jlm）

マレー半島とサラワク州の Notice to Mariners のうち、射撃・軍事演習のものを読みます（`site/lib/nav-my-jlm.ts`）。取得元の組は `regional-31`（`regional-30` にこれを足したもの）です。

| 項目 | 内容 |
| --- | --- |
| 取得 | 2 時間に 1 回まで。サイトの直近 30 日の PDF の一覧（1 リクエスト）から題名で射撃・演習の通報を選び、まだ読んでいない PDF を 1 回に 4 件まで読みます。ほかの取得元の取得量の枠とは別に数えます |
| 読み取り | 区域の頂点と、日付・時刻（マレーシア時間）。取消と日程の変更の通報を反映します。サバ州の通報は画像の PDF なので読みません |
| 原文 | PDF の文字は担当者の氏名・電話番号を含むので、保存も公開もしません。番号・区域・日程・海域名だけを残します |
| 止めるとき | リポジトリの変数 `MY_JLM` を `off` にするか、`MY_JLM_COLLECTION_ENABLED` を `false` にします。取得をせず 0 件として出し、次の公開で NOTAM Watch から消えます |

組を `regional-30` に戻して止めてはいけません。

## ロシア AIP の抜き出し（aip-ru）

ロシアの NOTAM が座標を書かずに名前だけで示す区域（UHD406・UHR1582 など）・ATS 経路の区間・無線施設を NOTAM Watch で描くため、ロシア AIP（連邦航空運送庁、www.caica.ru の validaip）の要る部分だけを AIRAC の周期（28 日）ごとに取り直します（`aip-ru/`、`.github/workflows/aip-ru.yml`）。

| 項目 | 内容 |
| --- | --- |
| 読む文書 | ENR 3.1.1・3.1.2・3.2・3.3（航空路と経路上の点）、ENR 4.1（無線施設）、ENR 5.1・5.5（禁止・制限・危険区域と無人機区域）の 7 つ（約 42 MB）。全 PDF（約 2.1 GB）は取りません |
| いつ | 毎日 1 回起動し、新しい AIRAC の発効日を過ぎていなければ何も取りません。過ぎていれば 7 文書それぞれに、前回の ETag・Last-Modified を付けて問い合わせます（変わっていなければ 304 で中身は来ません）。変わった文書を含む組（区域＝ENR 5.1・5.5、航空路＝ENR 3.x、無線施設＝ENR 4.1）だけを全部取り（1 つずつ、3 秒あけて）、`pdftotext -layout` で文字にして `aip-ru/parse/` で表にし、`aip-ru/build.py` で東経 95 度以東・西経 160 度以西だけに絞ります。変わらない組は前の版を引き継ぎます。サイトの差し替えが遅れたときは、発効日から 7 日まで毎日問い合わせます（毎回 7 件の小さな問い合わせだけ） |
| 置き場 | `aip-ru` ブランチの `ru-aip.json`（AIRAC の版、PZ-90.11 のままの座標、円弧・楕円を点列にした印 `i`、国境に沿う辺を直線にした印 `b`）と `state.json`（読んだ周期、文書ごとの ETag・Last-Modified、その周期の失敗の回数）。このジョブだけが書きます |
| 失敗したとき | 取得・解析の失敗、どれかの表が前の版より 1 割を超えて減った、版が古くなった、図形が壊れている、のどれでも差し替えず、前の版を残し、実行を失敗（赤）にします。翌日もう一度試しますが、同じ周期で 3 回失敗したら次の周期まで取りに行きません。NOTAM Watch の組立も同じ検査をして、通らなければ同梱の写しを使います |
| 表が正しく 1 割を超えて減ったとき | AIP の組み替えなどで本当に減ったときは、`ru-aip.json` の減った表と AIP の原文を見比べて確かめてから、Actions → Re-read the Russian AIP for NOTAM Watch → Run workflow で `force` と `accept_drop` に印を付けて起動します（下限の件数の検査は残ります）。NOTAM Watch の組立は同梱の写しより 1 割を超えて減った版を使わないので、あわせて notam-auto-update の `shared/russia-aip.json` をこの版に差し替える PR を作ります |
| 3 回失敗したあと | 原因（取得元の不通、文書の形の変更など）を直してから、`force` に印を付けて起動します |
| 止めるとき | リポジトリの変数 `AIP_RU` を `off` にします |

## 公開データの記録（`archive` ブランチ）

NOTAM Watch が公開したスナップショットを、公開のたびに `archive` ブランチへ記録します（`.github/workflows/archive.yml`）。公開は奇数時（UTC）の13分ごろに始まるので、記録は奇数時41分に動き、遅れや抜けに備えて偶数時7分にも動きます。公開中の `manifest.json` が指すスナップショット（gzip、または分割）を読み、manifest の `sha256` と一致したものだけを記録します。記録済みなら何も取得せず、何も書きません。コミットは足すだけです。時点と要素のファイルは一度だけ書き（既にあれば止まる）、コミットの前に `v1/latest.json` と `v1/index/` 以外の変更がすべて新しいファイルであることを確かめます。

| パス | 中身 |
| --- | --- |
| `v1/points/YYYY/MM/DD/HHMMSSZ-<sha16>.json` | 1時点（1回の公開）。`sha256`・`buildAt`・組み立てに要る要素ファイルの一覧・要素の並び |
| `v1/entries/YYYY/MM/DD/…ndjson.gz` | 要素の本文。gzip、1行に1要素。一度書いたら変えない |
| `v1/index/YYYY/MM/DD.json` | その日（UTC、`buildAt` の日）の時点の一覧 |
| `v1/latest.json` | 最新の時点 |

- 通報などの大きな配列（`aviation.items`・`maritime.items`・`maritime.integration.items`・`msil.items`・`maritime.sources`）の要素は、中身が同じなら1回だけ保存します。前の時点から変わった要素は、前の版からの差分（`~` で始まる行。`f` が差分のもとのファイル、`""` なら同じファイル。連なりは12段まで）で保存します。配列の外側（枠）も1つの要素として扱います。
- 時点ごとに、新しい要素だけの小さいファイル（`new`）を1つ足します。`new` と `merged` が24を超えると、まだ使う行の少ないもの（期限の切れた通報が多いもの）の使う行を、差分の連なりごと1つの `merged` にまとめます。使われない行が使う行より多くなったら、群（航空・海上・海しる・その他）ごとの土台（`base-*`）を書き直します。
- 時点のファイルは、要素の並びを全部持つか、同じ日の全部持つ時点からの変更だけを持ちます（`delta.from`）。
- 1時点の組み立てに要るのは、時点のファイル（変更だけのときは `delta.from` の時点も）と、そこに並ぶ要素ファイルです（平均 約23個・約7 MB、最大 約30個・約13 MB）。

組み立て直しは `archive/rebuild.mjs` で行います。結果の SHA-256 がその時点の `sha256` と一致しなければ止まります。

```sh
git fetch origin archive && git worktree add ../archive origin/archive
node archive/rebuild.mjs --dir ../archive --at 2026-12-02T15:00:00+09:00 --out snapshot.json
node archive/rebuild.mjs --dir ../archive --all --check
```

`--at` はその時刻に表示されていた時点（その時刻以前で最新の `buildAt`）を選びます。

## 公開データの採点（`quality` ブランチ）

1 日 1 回、公開中のスナップショットを採点し、`quality` ブランチに書きます（`.github/workflows/quality.yml`、`quality/run.mjs`）。正解の要らない確かめで、外れは「候補」です。画面には出さず、採点が失敗しても公開は止まりません。

| 項目 | 内容 |
| --- | --- |
| 実行 | 毎日 UTC 2:29（日本時間 11:29）と手動。並行制御は `notam-quality`（収集とは別）、10 分で打ち切り |
| 取得 | 記録（`archive`）と同じ部品で `manifest.json` が指すスナップショットを取り、`sha256` が一致したものだけを採点します。取得・確かめに失敗した回は `quality` ブランチを書きません |
| 区域（`quality/notam-area.mjs`） | I1 E欄に3点以上の座標があるのにQ行の概略だけ／I2 描いた区域の重心がQ行の中心から（半径＋max(50 km, 半径)）以上／I3 空域名から描いた区域の重心がQ行の円の外／I4 多角形の自己交差・面積0・頂点2個以下／I5 番号付きの区域の数と描いた区域の数の食い違い |
| 訳（`quality/notam-ja.mjs`） | A2 既知の誤訳の型（`quality/bad-patterns.json`）／A3 要点に普通の英単語（`quality/common-words.txt`）が残る項目の割合／A4 本文の滑走路・周波数が要点に無いもの |
| 検品済み | `quality/reviewed-area.json`。区域の候補を見て「正しい」としたものは、本文の `sha256` が同じ間は数えません |
| 出力 | `latest.json`、`days/YYYY-MM-DD.json`（日本時間の日）、`history.csv`（1日1行） |
| 知らせる | `state` を `warn` にします：未検品の I1・I3 が1件以上、未検品の I2・I4・I5 が前日より5件以上増えた、A2 が1件以上、A3 が直近14日の中央値より3ポイント以上高い |

```sh
node quality/run.mjs --dir ../quality   # 手元で採点（../quality に書く）
```

## 安全性

- 認証情報はGitHub Secretsだけに置き、コード・ログ・出力には含めません。
- 取得失敗は0件として扱わず、前回の成功データと取得日時を保持します。
- FAAへの問い合わせは、Sites版と同じく2地点ずつ・2.1秒間隔です。3組連続で失敗したらFAAへの問い合わせを止めます。

## 収集の時計（collect-clock.yml）

GitHub はこのリポジトリの定期実行の多くを落とします（2026-12-02：収集の 3 本の定期実行が 15 時間で 3 回しか動かなかった）。そこで `collect-clock.yml` が、1 回 5 時間半動く実行の中で次のことを行い、終わりに自分の次の回を起動します（`tools/collect-clock.mjs`）。

| 項目 | 内容 |
| --- | --- |
| 収集 | UTC の偶数時 35 分（日本時間の奇数時 35 分）を過ぎ、その回の収集がまだで、前の収集から 100 分以上たっていれば `collect.yml` を起動します（`if_due`。収集の側でも 100 分以内なら飛ばします）。収集が動いているか待っている間は起動しません |
| 一覧の写し | 20 分ごとに `hydropac-mirror.yml` を起動します。NGA へのリクエストの上限はジョブの側のまま。`NGA_HYDROPAC=off` なら起動しません |
| 二重にしない | 時計は同じ並行制御のグループで 1 本だけ動き、待っている時計があれば次の回を起動しません。時計が切れても 3 時間ごとの定期実行と、収集の終わりの起動（`collect.yml` の clock ジョブ）が拾い直します。時計が時間いっぱい回った回だけが次の回を起動し、開始の段で落ちた回（GitHub の障害など）は起動しません。収集と写しのジョブ自身の定期実行も予備として残します |
| 止めるとき | リポジトリの変数 `COLLECT_RELAY` を `off` にし、動いている「Collection clock」の実行を取り消します（Actions の画面の Cancel run）。以後、時計は起動せず、収集は定期実行だけで動きます。変数を消すと、次の定期実行（3 時間以内）から時計が戻ります |

## 開発

```sh
npm install
npm test
npm run collect -- --db state/notam.sqlite --out public --codes RJJJ --sources ln
```

Node.js 22.13以上が必要です（`node:sqlite` とTypeScriptの直接実行を使います）。
