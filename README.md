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

## 太平洋の地点（nms-pacific.json）

米国 FAA が受け持つ太平洋の地点（KZAK＝オークランド洋上、PGZU・PGUM＝グアム）の NOTAM を、収集の最後に 1 地点ずつ読み、`public/api/nms-pacific.json` に出します（`pacific.mjs`、形は `nms.json` と同じ）。打上げと再突入の落下区域のためのもので、このファイルを読むのは observatory-data だけです。

同じ記録を `nms.json` にも入れます（下の「航空 NOTAM の地点」）。FAA への問い合わせは 1 回の収集で 1 度だけです。FAA が続けて失敗した回は読まず、取得に失敗した地点は前回の内容と取得時刻を残します。

## 台湾の射撃通報の区域と期間

台湾漁業署の射撃通報は、区域と期間が添付の PDF・ODT にだけ書かれています。収集のあと、まだ読んでいない通報（新着と、添付が差し替わったもの）の添付を取得し、区域と期間を読み取って台帳に加えます（`taiwan-notice/`）。

| 項目 | 内容 |
| --- | --- |
| 台帳 | `data` ブランチの `public/api/tw-firing-ledger.json`。通報ごとに題名・掲載日・区域・期間・読んだ添付の番号と SHA-256。`taiwan-notice/ledger-seed.json` は開始時点の台帳 |
| 取得 | 1 回に通報 4 件まで、1 リクエストごとに 3.5 秒あける。robots.txt を確かめ、403・429 が出たらその回は止める |
| 読み取り | PDF の文字は pypdf、画像だけの PDF は tesseract（繁体字・英語）で 2 通りに読み、同じ区域が 2 回読めたものか、ほかの通報で確定している区域と合うものだけを採る |
| 添付と本文 | 実行中の一時ディレクトリだけに置き、保存も公開もしません（担当者の氏名・電話番号が入るため）。収集本体（`site/lib/nav-tw-fisheries.ts`）は通報のページだけを読み、添付は取得しません |
| 失敗したとき | 収集の公開は止めず、台帳は前回のまま出します。取得できなかった通報は次回もう一度試します |

## 航空 NOTAM の地点

航空 NOTAM は、標準の 80 地点（`site/lib/locations.ts`）と追加の地点（`site/lib/added-locations.ts`：周辺の FIR・グアム方面・硫黄島と、主要な民間空港）を、FAA に 2 地点ずつ聞きます。標準の地点、海の情報、追加の地点の順です。失敗した地点と聞けなかった地点は、最後に、同じ回の中で 2 度まで聞き直します。追加の地点と聞き直しは合わせて 15 分までです（`tools/collect-aviation.mjs`）。それでも 1 地点も取れなかった回は、前の記録を残して公開したうえで、実行を失敗で終えます（`tools/check-aviation.mjs`）。追加の地点を聞くのを止めるには、リポジトリの変数 `MORE_LOCATIONS` を `off` にします（太平洋の 3 地点は聞き続けます）。地点の行は最後の記録のまま残ります（一度公開した地点を外すと、組立が公開を止めます）。過去の再現（`history/`）は標準の 80 地点だけです。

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

NOTAM Watch が公開したスナップショットを、公開のたびに `archive` ブランチへ記録します（`.github/workflows/archive.yml`）。公開は奇数時（UTC）の13分ごろに始まり、3分ほどで終わります。記録は収集の時計（下記）が公開ごとに奇数時25分過ぎに起動し、その公開が記録されるまで45分おきに起動し直します（1回の公開に3回、時計の交代をはさむと4回まで）。定期実行（奇数時41分・偶数時7分）は時計が止まったときの予備です。公開中の `manifest.json` が指すスナップショット（gzip、または分割）を読み、manifest の `sha256` と一致したものだけを記録します。記録済みなら何も取得せず、何も書きません。コミットは足すだけです。時点と要素のファイルは一度だけ書き（既にあれば止まる）、コミットの前に `v1/latest.json`・日の索引・月の一覧以外の変更がすべて新しいファイルであることと、日の索引と月の一覧が前の行をそのまま残して行を足しただけであること（`archive/append-check.mjs`）を確かめます。

| パス | 中身 |
| --- | --- |
| `v1/points/YYYY/MM/DD/HHMMSSZ-<sha16>.json` | 1時点（1回の公開）。`sha256`・`buildAt`・組み立てに要る要素ファイルの一覧・要素の並び |
| `v1/entries/YYYY/MM/DD/…ndjson.gz` | 要素の本文。gzip、1行に1要素。一度書いたら変えない |
| `v1/index/YYYY/MM/DD.json` | その日（UTC、`buildAt` の日）の時点の一覧 |
| `v1/months/YYYY/MM.json` | その月（UTC）の時点の一覧。1行が `["<buildAt>","<sha256 の先頭16桁>"]`、古い順。行は末尾に足すだけ |
| `v1/latest.json` | 最新の時点と、最初の時点の `buildAt`（`firstBuildAt`） |
| `v1/site-legacy.json` | `site` を持たない時点（下記の追加より前に記録したもの）の `site`。一度だけ書く |

- 通報などの大きな配列（`aviation.items`・`maritime.items`・`maritime.integration.items`・`msil.items`・`maritime.sources`）の要素は、中身が同じなら1回だけ保存します。前の時点から変わった要素は、前の版からの差分（`~` で始まる行。`f` が差分のもとのファイル、`""` なら同じファイル。連なりは12段まで）で保存します。配列の外側（枠）も1つの要素として扱います。
- 時点ごとに、新しい要素だけの小さいファイル（`new`）を1つ足します。`new` と `merged` が24を超えると、まだ使う行の少ないもの（期限の切れた通報が多いもの）の使う行を、差分の連なりごと1つの `merged` にまとめます。使われない行が使う行より多くなったら、群（航空・海上・海しる・その他）ごとの土台（`base-*`）を書き直します。
- 画面がタブ1つ（航空、または海）を出すときは、枠とそのタブの配列の行（差分のもとを含む）を持つファイルだけを読みます。`new` と `merged` は群をまたいで行を持つので、入れ替わりの速い航空のタブは、そのままでは読むファイルが日ごとに増えます。そこで、群ごとに、その群の行を持つファイルの合計（gzip のまま）がその群の土台の2倍を超えたら、その群の土台だけを書き直します（土台が128 KB未満なら128 KBとみなし、小さい群を毎回書き直さない）。そのときは、その他（枠と `maritime.sources`）の土台も一緒に書き直します。変わっていない要素は、前の時点が使っていた行をそのまま使います（同じ本文の古い行へ戻らない）。記録の報告には、タブごとの読むファイルの数と大きさを出します。2時間ごとの記録を30日分模擬すると、航空のタブは最大 約2.8 MB（この書き直しなしでは30日目に約6.2 MBで、まだ増える）、海のタブは最大 約6.7 MB（同じく約9.0 MB）で、記録は1日 約1.3 MB増えます（同じく約0.8 MB）。
- 時点のファイルは、要素の並びを全部持つか、同じ日の全部持つ時点からの変更だけを持ちます（`delta.from`）。
- 1時点の組み立てに要るのは、時点のファイル（変更だけのときは `delta.from` の時点も）と、そこに並ぶ要素ファイルです（平均 約23個・約7 MB、最大 約30個・約13 MB）。

組み立て直しは `archive/rebuild.mjs` で行います。結果の SHA-256 がその時点の `sha256` と一致しなければ止まります。

過去の時点を画面に出すときの読み方（画面の側はこれから）：

1. `v1/latest.json` の `firstBuildAt` と `buildAt` で記録のある範囲を知る。選んだ日時が `firstBuildAt` より前なら、記録は無い。選んだ日時の月の一覧から、その日時以前で最も新しい行を選ぶ（`rowAt`）。月の一覧が無いか、`rowAt` が null（その月の最初の時点より前）なら、前の月の一覧の最後の行を選び、行が見つかるまで `firstBuildAt` の月まで遡る。時点のファイルは行から決まる（`pointPathOf`：`points/YYYY/MM/DD/HHMMSSZ-<sha16>.json`）。
2. 時点のファイルと、開くタブの行を持つ要素ファイルだけを読み、タブ1つ分の JSON を組み立てる（`archive/format.mjs` の `assembleSection`）。サイトがタブごとに配っているもの（スナップショットから、もう一方のタブの最上位の要素を除いたもの）とバイト単位で同じになる。
3. その SHA-256 と長さを、時点の `site.sections`（無ければ `v1/site-legacy.json` の同じ `sha256` の行の `site.sections`）の `decodedSha256`・`decodedByteLength` と突き合わせる。どちらにも無い時点（公開された値が記録の側の値と食い違った時点）は、確かめられないので出さない。

時点の `site` は、公開中の manifest に出ている値のうち、記録の側でスナップショットから計算した値と、記録のファイルから組み立てたタブの値の両方が一致したものだけを持ちます：`counts`（航空・海の件数）、`maritimeContract`（海の取得元の組）、`sections`（タブごとの `name`・`keys`・`decodedSha256`・`decodedByteLength`。gzip のファイルの値は持たない）。`sectionsFrom` は `sections` の出どころで、manifest に出ていて一致したものが `"manifest"`。manifest に `sections` が無いとき（タブごとの配信の前の公開や、サイトがタブを作れなかった公開）は、スナップショットからサイトと同じ規則で計算し、記録のファイルから組み立てたタブと一致した値を `"snapshot"` として持ちます（時点は後から書き換えられないので、読む側が突き合わせる値をここで必ず持たせる）。manifest の値がどれか1つでも食い違うか、計算が例外で止まれば `site` は書かず、記録の報告に出します（記録そのものは続けます）。

```json
"site": {"counts": {"aviation": 3358, "maritime": 7011},
  "maritimeContract": {"schemaVersion": 1, "profile": "regional-31"},
  "sections": [
    {"name": "aviation", "keys": ["aviation"], "decodedSha256": "0bf80b7d…", "decodedByteLength": 7074267},
    {"name": "maritime", "keys": ["maritime", "msil"], "decodedSha256": "e9a498ac…", "decodedByteLength": 37179690}],
  "sectionsFrom": "manifest"}
```

`v1/site-legacy.json` は `archive/site-legacy.mjs` で一度だけ書きます（記録の枝を全部取り出して手元で動かす）。1行が `{"buildAt", "sha256", "from", "site"}` で、`site` の形は時点のものと同じ（`site.sectionsFrom` は `from` と同じ）。対象は `site.sections` を持たない時点。`from` は、公開された manifest と突き合わせられたものが `"manifest"`、そうでないもの（manifest がもう読めない時点）が `"snapshot"`（記録した、公開時と同じ SHA-256 のスナップショットから、サイトと同じ規則で計算した値）。どちらも、記録のファイルから組み立てたタブの値と一致したものだけを書きます。

記録のジョブが取り出すのは、日の索引・最新の時点とその要素ファイルに加えて、最新の時点の月と今の月の一覧だけです（月の一覧を全部は取り出さない）。今の `rebuild.mjs` と `pointBySha` は `v1/index/` だけを読むので、月の一覧と `site-legacy.json` はその外に置いています。

```sh
git fetch origin archive && git worktree add ../archive origin/archive
node archive/rebuild.mjs --dir ../archive --at 2026-12-02T15:00:00+09:00 --out snapshot.json
node archive/rebuild.mjs --dir ../archive --all --check
```

`--at` はその時刻に表示されていた時点（その時刻以前で最新の `buildAt`）を選びます。

## 過去の NOTAM（`history` ブランチ）

公開データの記録（上記）が始まった 2026-12-02 より前の航空の NOTAM を、韓国の AIM NOTAM 検索（aim.koca.go.kr の SEARCH(ALL)、国土交通部）から読み、`history` ブランチに日ごとに置きます（`.github/workflows/history.yml`、`history/backfill.mjs`・`history/xnotam.mjs`）。一度きりの取り込みで、終わった後の実行は何もしません。FAA の NMS-API は今有効なものしか返さないので、過去分はここから取ります。

| 項目 | 内容 |
| --- | --- |
| 対象 | 収集と同じ 80 地点（`site/lib/locations.ts`）。国際の区分（`sch_inorout=I`）。発行日時（UTC）で1日ずつ、その日の 00:00 から翌日の 00:00 まで。翌日 00:00 ちょうどの発行は翌日の分に入れる |
| 範囲 | 検索に残っている最も古い日（`RJJJ` の件数で二分探索。2026-12-10 の確かめでは 2023-12-11 が最も古い）から 2026-12-03 まで、古い日から先に読む（古い分から消えていくかもしれないため）。2026-12-04 00:00 ちょうどの発行分は入らない（その時点は公開データの記録にある）。検索はおよそ 3 年で古い日から消していき、消している最中の日は件数が読む間に減る。2026-12-10 には、その時点の 3 年前より 2 日新しい日まで消していた。そのため、読む時点（UTC）の 3 年前の日から 8 日の間は読まずに飛ばし、飛ばした範囲（止まっていた後なら、その理由も）を `state.skipped` に残す。この決まりより前に読んだ日で、飛ばした範囲より古いもの（2023-12-11）は、消している最中に読んだかもしれないので `atFront` の印を付ける |
| 読み方 | 1回に 20 地点まで（相手の上限）、1ページ 100 行（ページは `ibpage` と `onepagerow` で送る。相手は `ibsheetPageNo` も行数の指定も見ない）。リクエストは1つずつ 5 秒あけ、名乗りは `notam-archive`。実行の始めに robots.txt を読み、検索が禁じられていれば読まない（`*` と `$` の書き方も見る）。地点の組ごとに、重複を除いた行数が相手の `Total` と一致しなければ止まる（新しい行の無いページが来たら、ページ送りはそこで打ち切る） |
| 欠けの検査 | `RJJJ` の組が 0 件の日は、空の日として書かずに止まる（`RJJJ` は毎日ある）。翌日 00:00 ちょうどに発行された行は、翌日の検索に入っていることを確かめる（`state.edge`）。入っていなければ止まる |
| 止まるとき | 相手が 401・403・429 や転送で答えたら、その実行は止まり、それまでの日は残す。ほかの 4xx はやり直さない。5xx や通信の失敗は 30 秒・2 分あけて2回までやり直す。RJJJ 以外の組が 0 件なら、1 分おいてもう一度聞き、それでも 0 件なら 0 件の日として書く。止まった後の実行は、3 時間（続けて止まるたびに倍、最大 24 時間。拒まれた後は 24 時間）待ってから読み直す（`--wait-max` を付けずに手元から動かしたときは、30 分の余裕を見る）。待つ間は何も書かない。8 回続けて止まったら、`v1/state.json` の `stopped` を人が消すまで読まない。直した後は、手で起動するときに `retry` を付けると待たずに読む（拒否の後の待ちも飛ばす。8 回止まった後は付けても読まない） |
| 実行 | 1回 40 分読み、コミットしてから次の実行を起動する（`workflow_dispatch`）。止まった後も、終わるか 8 回続けて止まるまでは必ず次を起動する。待ちの間にある実行は、最大 270 分その場で待ってから読む（待ちが残れば、また次に引き継ぐ。連鎖の中では所定の待ちを丸ごと待つ）。日を読んだ後に失敗した回（拒否を除く）の次は、待たずに読み直す。GitHub はこのリポジトリの定期実行の多くを落とす（2026-12-11 はこのワークフローの定期実行が1回も始まらなかった）ので、鎖が切れたときの予備に定期実行（3時間おき、17分）を置いていた。2026-12-11（UTC）に読み終えたので外した（今は手で起動したときだけ動く） |
| 止めるとき | リポジトリの変数 `NOTAM_HISTORY` を `off` にし（Settings → Secrets and variables → Actions → Variables）、動いている実行を取り消す（Actions の画面の Cancel run）。待ちの間の実行は寝ていて、起きると読むため。取り消しても、書きかけのものは push されていないので、次の回が読み直すだけ。手で `retry` を付けて起動するときも、先に寝ている実行を取り消す（保留中の実行は、動いている実行が次を起動したときに GitHub が取り消すため） |

| パス | 中身 |
| --- | --- |
| `v1/aviation/YYYY/MM/DD.ndjson.gz` | その日（UTC）に発行された NOTAM。gzip、1行に1件、`SEQ` の順。相手の項目（`SEQ`・`AIS_TYPE`・`SERIES`・`NOTAM_NO`・`LOCATION`・`FIR`・`QCODE`・`ISSUE_TIME`・`EFFECTIVESTART`・`EFFECTIVEEND`・`ECODE`・`FULL_TEXT`）を文字列のまま持つ。一度書いたら変えない |
| `v1/state.json` | 最も古い日（`firstDay`）、次に読む日（`next`）、終わりの日（`end`）、読んだ日ごとの行数・組ごとの `Total`・読んだ時刻（`at`。端の近くで読んだかもしれない日には、その印を付けた時刻 `atFront`）、前の日から回した 00:00 の行（`edge`）、止まった時刻・理由・続けて止まった回数（`stopped`）、保持の端で飛ばした範囲（`skipped`） |

コミットの前に、日のファイルが新しいファイルだけで、ほかに変わったのが `v1/state.json` と `README.md` だけであることを確かめます。確かめが通らなければコミットしません。`FULL_TEXT` は AFTN の電文（宛先行と `(` … `)` の本文）です。地点の一覧が変わったら、続きは読まずに止まります（`state.codes` と照らす）。

### 過去の時点の通報（`history/replay-src.mjs`）

日のファイルの行を、今の FAA の取得と同じ通報（`site/lib/nms-provider.ts` の `featureToNotice`）に変え、時刻 P に一覧にあった通報を選び、地点ごとの記録（P に取得したもの）として `codePayload`（`site/lib/nms-store.ts`）に通します。読むのは日のファイルだけで、書き込みも通信もしません。`site/lib` は変えません。同じ行・同じ選び方と P からは、同じ結果になります（`codePayload` の NOTAMR・NOTAMC の確かめは時計を読み、NOTAMR・NOTAMC とその対象が並んだときに印を付けます。対象が NOTAMR・NOTAMC の後6時間以内に届いた組は一覧に入れず、並んだ組があれば止めます。それより後に番号が使い回された組では、時計が NOTAMR・NOTAMC の発行より前のときだけ結果が変わります。これまでの行にそうした組はありません）。行の順序にもよりません。

- 本文：宛先行・発信行と外側の括弧を除いたもの（FAA の一覧の本文と同じ形）。中継の写しの後ろに付いた業務行（空行の後の `QSP`・`NNNN`）と、閉じ括弧の後に送り手が付けた印（`// END PART 01 OF 03 //`、`DUPE`）も除きます。
- 分けて送られた電文：`// END PART n OF m //` の印のある電文（同じ見出し）は、印の番号の順に1つの本文にします（後の電文は E) 以降を足す。各電文の F)/G) は FAA の一覧と同じく残す）。印の無い電文が同じ分に同じ見出しで2通以上来たら、送り直し（`DUPE` の写し、途中で切れた写し）とみなして1通だけ残します（括弧で閉じている方、一方が他方の頭なら長い方、それ以外は新しい方）。同じ部（`B02`）が2回来たときも同じです。
- 一覧にある間：発行時刻から、C) の時刻（PERM・UFN は無期限）まで。NOTAMR・NOTAMC が発行された時刻に、その番号の通報（同じ地点）は外れます。NOTAMR・NOTAMC の後 6 時間以内に届いたその番号の通報（相手の検索ではまれに対象の行が後に来る。Y9656/25 は取消しの 11 分後）は一覧に入れません。同じ地点・同じ番号の通報がまた発行されたら（訂正の写し、番号の一巡）、前のものは外れます。
- 変えないこと：まだ始まっていない通報も発行時刻から一覧に入れます（FAA の一覧の 902 件は B) より前だった）。行は国際の区分（`sch_inorout=I`）だけなので、FAA の一覧にありうる国内の通報は入りません。
- FAA の一覧と違いうる扱いは `RULES` の1か所にまとめ、公開データの記録の最初の時点と比べて決めます。今の選び方は次のとおり（根拠は 2026-12-11 の `data` ブランチの nms.json、3,381 件）。`buildIndex(rows, rules)` には変えたい項目だけを渡します。無い項目は `RULES` のまま、知らない名前や値は止まります。

| 項目 | 今の選び方 |
| --- | --- |
| `notamcListMs`（NOTAMC） | 始まりは B)（無ければ発行時刻）、終わりは始まりの 72 時間後。一覧には発行時刻から終わりまで（FAA の NOTAMC 231 件はすべて終わり − 始まり ＝ 72 時間。B) のある 196 件は始まり ＝ B)） |
| `estAfterEnd`（EST） | `'keep'`：見込みの時刻を過ぎても、NOTAMR・NOTAMC で外れるまで残す（FAA は見込みを 9 日〜22 年過ぎた 20 件を出していた）。`'end'` で見込みの時刻に外す |
| `multipart`（`P2436/23A02`・`B02`） | `'merge'`：1 件にまとめ、番号は `P2436/23`、本文は最初の部（その F)/G) を除く）に後の部の E) 以降を足したもの。発行の分が違っても 6 時間以内なら同じ通報。`'separate'` で部ごと |
| `letterless`（`3354/23` など） | `'drop'`：除く。すべて RJAAYNYX 発の日本の基地の分で、多くは文字のある同じ通報がある（ROAH は 6,182 件ずつ）。FAA の一覧には無い。`'keep'` で入れる |

```sh
node --no-warnings --experimental-transform-types --import ./runtime/register.mjs \
  history/replay-src.mjs --dir ../history [--rule multipart=separate] --at 2024-06-11T00:00:00Z
```

変換の件数（変えなかった行の理由ごとの数、部の文字でつないだ数 `byPart`・END PART の印でつないだ数 `byPiece`、送り直しとして落とした電文の数 `dropped`、閉じ括弧の無い本文の数 `unclosed`、同じ本文の写し・訂正の数、参照先の無い NOTAMR・NOTAMC の数、後から届いた対象の数 `lateTarget`）と、`--at` ごとの地点別の件数を出します。`--rule 名前=値` で `RULES` の項目を変えます（何度でも）。

### 記録の最初の時点と比べる（`history/replay-overlap.mjs`）

`archive` の最初の時点（実際に公開された航空のタブ）と、同じ時刻に `replayAt` で作り直した源の項目を、通報ごと（地点｜`id`。`id` は番号で、`multipart=separate` のときは部の文字まで付く。例 `B0381/24A02`）に比べます。読むだけで、何も書きません。比べるのは、組立がそのまま残す欄（`id`・`location`・`text`・`issued`・`start`・`end`・`permanent`・`cancelled`。2026-12-11 の `data` の nms.json 3,384 件は、同じ項目を記録した時点とこれらがすべて一致）と、手がかりとしての形です。`purpose` は組立が決めるので比べません。形も組立が変えますが、FAA の geometry を外した同じ源の項目は 3,384 件のうち 3,308 件で公開と同じ形になります（残りは組立の変更か、組立が残した FAA の geometry）。

- 時刻：公開の一覧は時点の組み立てより前に取ったもの（最初の時点は約 2 時間前）なので、地点ごとに `aviation.statuses` の `fetchedAt` で作り直します。`--time build` で全地点を時点の `buildAt` にします。取れなかった地点（`fetchedAt` が無い、エラー）は比べません。
- 時点：`--at` を付けなければ、`history` を読んだ範囲に入る `archive` の時点すべて（`buildAt` の 6 時間後（分けて送られた電文の窓）が、読み終えた最後の日の翌日 00:00 以前）。`--at` はその時刻に表示されていた時点で、同じ時点を指す `--at` は 1 回だけ比べます（古い順）。読んだ範囲を越える時刻は止まります。`done` は見ません。最初の日と読み終えた日の翌日 00:00 は `replay-plan.mjs` の `replayRange` と、不完全な期間（`PARTIAL_DAYS`、180 日）は `replayFacts` と同じ決め方です。
- 片方にしか無い通報の理由：当てはまる理由をすべて出します。最初のもの（主な理由）を `reasons` に、ほかを `also` に数え、例には `also` の一覧を付けます。主な理由は、時刻による理由（行ではその時刻に一覧に無い、または行が欠けている）を、形による理由（番号の付け方・地点・種類が違う）より先に決めます。
- 同じ番号の別の通報：ロシアの `Y` 系列のように年の途中で番号が一巡する系列では、同じ地点の同じ番号が数か月離れた別の通報に付きます。そのため、行の項目・行・公開の番号は、発行が相手の発行から 6 時間以内（分けて送られた電文の窓 `PART_WINDOW_MS`）のものだけを同じ通報とみなします（どちらかに発行が無ければすべて）。
  - 公開だけ（この順）：`not-notam`（NOTAM の番号・見出しでない。SNOWTAM など。これだけを出す）、`unexplained`（行では P に一覧にあるのに作り直しに無い。起きないはずで、出たら比べか作り直しの誤り。これだけを出す）、時刻：`removed`（行では NOTAMR・NOTAMC か同じ番号の再発行で外れた）、`ended`・`est-ended`・`notamc-ended`（行では終わりを過ぎた。EST は `estAfterEnd=end` のとき、NOTAMC は 72 時間）、`issued-later`（行では P より後の発行）、`before-history`（取り込みの最初の日より前の発行で、行に無い）、`missing-day`（読めなかった日か、端の近くで読んだ日（`atFront`）の発行で、行に無い）、形：`multipart`（行では同じ番号を別の `id` で持つ。部の付け方の違い。部が P に一覧にあればこれが主な理由、部が外れている・終わっているときは、その部の `removed`・`ended` などを主な理由にしてこれを `also` に出す）、`row-skipped:<理由>`（行はあるが項目にしなかった。`letterless`・`header` など、変換は通ったのに項目に無いのは `late-target`：名指しした NOTAMR・NOTAMC より後に届いた対象）、`other-location`（P までに出た別の地点の行で、その A) がこの地点も挙げる）、`qkkkk`（チェックリスト）。どれにも当たらなければ `not-in-rows`（行に無い。国内の区分か、検索に無い通報）。行にその番号が別の通報（発行が 6 時間より離れたもの）にしか無いときは、最後に `number-reused` を足します（手がかりで、主な理由にはならない）。
  - 作り直しだけ（この順）：時刻：`est-past`（EST を過ぎて残した）、`recent`（取る前 2 時間以内の発行）、`missing-day`（発行から P までに読めなかった日か `atFront` の日がある。外した NOTAMR・NOTAMC が欠けているかもしれない）、形：`multipart`（公開が同じ地点に同じ番号を別の `id` で持つ）、`notamc`（NOTAMC）、`letterless`（文字の無い番号。`letterless=keep` のとき）、`qkkkk`、`other-location`（A) が挙げる別の地点に、公開が同じ番号を持つ）、最後に `not-started`（B) がまだ来ていない。FAA の一覧は発行から載せる（`RULES`）ので、理由ではなく手がかり）。どれにも当たらなければ `other`。
  - 同じ地点に同じ本文が別の番号である組は `otherId` に数えます。
  - 公開だけの通報は、地点ごと・系列（番号の頭の文字。文字の無い番号は `-`、NOTAM の番号でないものは `?`）ごとに、主な理由ごとの数を `onlyArchive.series` に出します（`{地点: {系列: {理由: 数}}}`）。全時点を通じて（同じ通報は 1 回、最も古い時点の主な理由で）基の選び方で数えたものが `onlyArchiveSeries` です。米軍の基地（`RJTY`・`RODN` など）の `M`・`L`・`V` の系列のように、公開にあって行に無い系列は、その `not-in-rows` で確かめます。
- 両方にある通報：欄ごとの違う数（本文は空白だけの違い `text-whitespace` と `text` に分ける）と例（本文は最初に違う所の前後）。本文の違いが空白だけ（FAA の `\n` と行の `\r\n` など）の通報は `differ.whitespaceOnly` に数え、`differ.count` と違いの数には入れません。形は同じ数と、違いの理由（`archive-provider`：公開が FAA の geometry を残している、`archive-only`・`replay-only`：片方にだけ形がある、`kinds`：形の種類が違う、`points`：座標・半径が違う）。
- 選び方：`--rule 名前=値` で比べる基の選び方を、`--try 名前=値[,名前=値]` でもう一組を足します（何度でも）。`--try all` は値の決まった項目（`estAfterEnd`・`multipart`・`letterless`）のほかの値を、基から 1 項目ずつ変えて足します。項目の組み合わせと `notamcListMs` は試さないので、それらは `--try` で書きます。`ranking` は全時点を通じて違う通報の数（片方だけ＋別の番号＋本文・時刻の違い。空白だけの違いと形は入れない）の少ない順。

```sh
npm install --no-package-lock --ignore-scripts
git fetch origin history archive
git worktree add ../history origin/history && git worktree add ../archive origin/archive
node --no-warnings --experimental-transform-types --import ./runtime/register.mjs \
  history/replay-overlap.mjs --history ../history --archive ../archive --try all [--examples 5] > overlap.json
```

出すのは 1 つの JSON です。進み具合は標準エラーに出ます。手元で 24 万行を読んで選び方 4 組の索引を作るのに約 13 秒、1 時点の比較に約 6 秒でした。

- `history`：最初の日 `firstDay`、読んだ範囲 `readTo`（読み終えた日の翌日 00:00）、不完全な期間の終わり `partialUntil`、`done`、読めなかった日 `missing` と端の近くで読んだ日 `atFront`（どちらも `[始め, 終わり)`）。比べでは両方を欠けとして扱いますが、記録する点の `replay.missingDays`（下記）は読めなかった日だけで、`atFront` の日（2023-12-11）は入りません。
- `rules`：今の `RULES`。
- `points`：時点ごとに `sha256`、`buildAt`、`time`（`fetched` か `build`）、比べた時刻の幅 `from`・`to`（地点ごとの `fetchedAt` の最も早いものと遅いもの）、比べた地点の数 `locations`、取れなかった地点 `notFetched`、`partial`（`from` が不完全な期間の内。最初の日より前から有効な通報が行に無いので、公開だけの通報が多くなる）、`variants`（選び方ごとの比較。`rules` は基から変えた項目）。
- `ranking`：選び方ごとの全時点の合計。
- `onlyArchiveSeries`：上の系列。

例（1 時点。公開は部ごとの `B0381/24A02`、作り直しはまとめた `B0381/24` の 1 通報ずつ。作り直しだけの `multipart` は、公開が同じ地点に同じ番号を持つから付く。公開に無ければ `also` は `qkkkk` だけ）：

```json
{"onlyArchive": {"count": 1, "reasons": {"multipart": 1}, "also": {"qkkkk": 1},
  "examples": {"multipart": [{"location": "RPHI", "id": "B0381/24A02", "issued": "2024-02-01T01:21:00.000Z", "start": "2024-02-01T01:12:00.000Z", "end": "2024-03-01T01:12:00.000Z", "at": "2024-06-01T03:00:00.000Z", "also": ["qkkkk"]}]},
  "series": {"RPHI": {"B": {"multipart": 1}}}},
 "onlyReplay": {"count": 1, "reasons": {"est-past": 1}, "also": {"multipart": 1, "qkkkk": 1},
  "examples": {"est-past": [{"location": "RPHI", "id": "B0381/24", "...": "...", "also": ["multipart", "qkkkk"]}]}}}
```

### 過去の時点のスナップショット（`history-view` ブランチ）

公開データの記録より前の時刻を画面で開けるように、過去の時点ごとの航空の通報を、公開のスナップショットと同じ形で `history-view` ブランチに記録します。記録の形式は `archive` ブランチと同じです（上記「公開データの記録」。読み手は `base` を `…/history-view/v1/` に変えるだけ）。組立（`compileAviationNotice`）は非公開の側にしかないので、次の 3 段に分けます。

| 段 | どこで | すること |
| --- | --- | --- |
| 1 出す | 公開の Actions（`history-replay-src.yml`、手で起動） | 各時点 P で `replayAt` を動かし、源の項目を `srcHash` で初めて見たときだけ、P の日（UTC）のファイルに書く（`history/replay-emit.mjs`）。時点を 30 日ずつの組に分け、1 組 1 ジョブ（同時に 4 本まで）。どのジョブも計画のときの `history` の同じコミットを読む。最後に、全部の組がそろい同じコミットから書かれたことを確かめ、`replay-src.json`（`history` のコミット、2 時間ごと、各ファイルの sha256 と行数）を足す（`history/replay-seal.mjs`）。結果は artifact `replay-src`（`YYYY/MM/DD.ndjson`、組ごとの `emit-<日>.json`、`replay-src.json`。7 日で消える）。組ごとの artifact は 1 日で消えるので、最後の確かめだけが落ちたときは 1 日以内にそのジョブを再実行する。push はしない |
| 2 組み立てる | 手元（非公開のクローン） | `tools/history-compile.mjs` で組み立て、その出力と `replay-src.json` を `history-compiled` ブランチ（`v1/items/YYYY/MM/DD.ndjson.gz`、`v1/manifest.json`、`v1/replay-src.json`）に手元から push する。push の前に `history/compiled.mjs` で確かめる |
| 3 記録する | 公開の Actions（`history-view.yml`） | 各時点 P で `replayAt` を計算し直し、項目を `history-compiled` から `srcHash` で引き当て、合成のスナップショットを `archive/store.mjs` の `record()` で `history-view` の `v1/` に足す（`history/replay-record.mjs`）。古い順に、足すだけ |

- 時点：UTC の奇数時ちょうど、2 時間ごと（`history/replay-plan.mjs`。出す側も 2 時間だけを選べ、記録する側は `replay-src.json` の値と照らす）。範囲は `history` の最初の日（`state.firstDay`）から、「読み終えた最後の日の翌日 00:00」と `archive` の `v1/latest.json` の `firstBuildAt` の早い方より前の最後の時点まで。取り込みが終われば 2023-12-11 01:00 から 2026-12-02 11:00 までの約 13,050 時点。
- 取り込みの途中では動かない：`history` の `v1/state.json` の `done` が `true` でなければ、計画（出す側）も記録も止まります（途中では、ある時点の通報が後の日の行で変わりうる（分けて送られた電文は 6 時間後まで）し、`missingDays` も変わる）。
- 読んだ `history` を照らす：出したときの `history` のコミットが `replay-src.json` に入り、`history/compiled.mjs` はその一覧が組み立ての manifest の `inputs`（ファイル・sha256・行数）と同じであることを確かめます。記録は、取り出した `history` がそのコミットでなければ何も書かずに止まります。
- 合成のスナップショット：`{schemaVersion: 1, buildAt: P, fixedSnapshot: true, replay, aviation, maritime: {items: []}}`。`aviation` は `codePayload` が P に返すもの（`statuses`・`fetchedAt` など）の `items` を組み立てた項目に替え、`source` を `REPLAY_SOURCE` にしたもの。項目は組立の出力そのまま（公開のスナップショットを読み手が展開した後の `aviation.items` と同じ形。2026-12-11 の `data` ブランチの源の項目 3,384 件を組み立てると、`archive` の最新の時点にある 3,369 件とバイト単位で同じ。残りは記録の後に来た通報）。海の記録は無い。
- `replay`：`origin`（出典：AIM Korea の NOTAM 検索、`https://aim.koca.go.kr/`、韓国の国土交通部）、`firstDay`（取り込みの最初の日）、`missingDays`（最初の日から読み終えた最後の日までで読めなかった日の範囲。今は 2023-12-12〜12-17）、`partialUntil`（最初の日から 180 日。それより前は前から有効な通報が欠ける）、`partial`（P がそれより前か）、`compilerRevision`（`history-compiled` の manifest の値）、`historyCommit`（読んだ `history` のコミット）、`collectorCommit`（記録に使った collector のコミット）。
- `v1/` の中で組立の版と行は変えない：記録は、最新の時点の `compilerRevision`・`historyCommit` が今の `history-compiled`・`history` と違えば、何も書かずに止まります。組立（`compilerRevision`）や行（`history`）が変わったら、書いた時点は書き換えず、設計どおり `v2/` に一から記録し直し、画面の `base` と CSP を変える PR で移ります（今の道具は `v1/` だけなので、そのときに直す）。同じ版・同じ `history` のまま `history-compiled` を作り直す（collector の変換を直して出し直した、など）のは `v1/` の続きで構いません。
- manifest には `sections` を持たせず、`record()` がスナップショットから計算した値を、書いたファイルから組み立てたタブと一致したときだけ `sectionsFrom: "snapshot"` で持たせます。各時点は書いた後に組み立て直して SHA-256 を確かめます（`record()`）。
- 止まるとき：項目が `history-compiled` に無い（その時点の足りない `srcHash` と地点・番号を注釈と要約に出す。`history` か collector の変換が組み立ての後に変わった）。`recordsAt` が例外を投げた（NOTAMR・NOTAMC とその対象が同じ時点に並んだ）。時点を記録できなかった（タブが合わないなど。その時点で書いたものは取り消す）。どれも、止まる前に書き終えた時点までを確かめて push し、実行を失敗にして、次の実行は起動しません。直すまでリポジトリの変数 `NOTAM_HISTORY_VIEW` を `off` にし、直してから変数を消して手で起動します。始める前の確かめ（`done`、`history` のコミット、2 時間ごと、組立の版、manifest との照合）で止まったときは、何も書かずに失敗します。これも直すまで `off` にします。
- 実行：1 回 50 分記録し、追加だけであること（`archive.yml` と同じ確かめと `archive/append-check.mjs`）を確かめてコミットし、時点が残っていれば次の実行を起動します（`workflow_dispatch`）。鎖が切れたときの予備だった定期実行は、全部記録し終えた 2026-12-12 に外しました（今は手で起動したときだけ動く）。`history-compiled` が無いとき、全部記録し終えたとき（`history-view` の最新が最後の時点）は、`history-compiled` と `history` の行を取る前に終わります。並行制御は `notam-history-view`（`archive`・`history` とは別）。
- 止めるとき：リポジトリの変数 `NOTAM_HISTORY_VIEW` を `off` にし、動いている実行を取り消します。書きかけは push されないので、次の回がその続きから記録し直します。
- 測った値（手元、2024-06-11〜07-10 の 30 日・360 時点）：出す 1 時点 約 1.6 秒（30 日で約 10 分）、組み立てる 11,209 件で約 20 秒（gz 3.4 MB）、記録する 1 時点 約 2.6 秒（30 日で約 16 分）。`history-view` は 30 日で約 8.2 MB（1 時点 約 20 KB、最初の時点 約 0.7 MB）、1 年で約 90 MB、全体で約 0.3 GB の見込み。航空のタブを読むのは 1 時点あたり最大 25 ファイル・約 1.6 MB。出すのは全体で 37 組前後、同時 4 本で 1 時間半〜2 時間ほど。

順番（運用）：

1. `history` の取り込みが終わる（`v1/state.json` の `done` が `true`）。
2. 再現した時点と `archive` の最初の時点を比べ（上記 `history/replay-overlap.mjs`）、違いに納得する。`history-compiled` はそれまで push しない（push した時点から記録が始まる）。
3. 出す → 組み立てる → `history-compiled` を push → 記録（下の手順）。
4. 全部記録し終えたら `history.yml` と `history-view.yml` の定期実行を外す（2026-12-12 に外した）。

手元で動かす手順（`gh` は REST だけ。手元のコミットは `TZ=UTC` で）：

```sh
# 1 出す：Actions の画面で「Write the source items of past points」を Run workflow。
#   UTC の奇数時 13 分（NOTAM Watch の公開）の前後を避ける（たとえば UTC 偶数時の 20 分ごろ）。
#   取り込みが終わる前は計画の段で止まる。終わったら artifact を取り出す
repo=2wrr6c7mmj-jpg/notam-collector
run=$(gh api "repos/$repo/actions/workflows/history-replay-src.yml/runs?status=success&per_page=1" --jq '.workflow_runs[0].id')
id=$(gh api "repos/$repo/actions/runs/$run/artifacts" --jq '.artifacts[] | select(.name == "replay-src") | .id')
gh api "repos/$repo/actions/artifacts/$id/zip" > /tmp/replay-src.zip
mkdir /tmp/replay-src && unzip -q /tmp/replay-src.zip -d /tmp/replay-src
cat /tmp/replay-src/replay-src.json | head -n 12   # history のコミット、時点・項目の数

# 2 組み立てる：非公開のクローンで（Node 24.21.0、出力はリポジトリの外）
node tools/history-compile.mjs --input /tmp/replay-src --out /tmp/history-compiled-out

# 確かめて push する（初めて：新しいブランチ。ほかのブランチは取らない）
git init -q -b history-compiled /tmp/hc && cd /tmp/hc
git remote add origin https://github.com/$repo.git
mkdir v1 && cp -r /tmp/history-compiled-out/manifest.json /tmp/history-compiled-out/items /tmp/replay-src/replay-src.json v1/
node <collector のクローン>/history/compiled.mjs --dir .
git add v1 && TZ=UTC git -c user.name=notam-collector -c user.email=notam-collector@users.noreply.github.com commit -qm "Compiled past items"
git push origin history-compiled

# 作り直すとき（2 回目から：今のブランチの上に、v1/ を丸ごと入れ替えるコミットを足す。force push はしない）
git clone -q --depth 1 --single-branch --branch history-compiled https://github.com/$repo.git /tmp/hc && cd /tmp/hc
git rm -rq v1 && mkdir v1 && cp -r /tmp/history-compiled-out/manifest.json /tmp/history-compiled-out/items /tmp/replay-src/replay-src.json v1/
node <collector のクローン>/history/compiled.mjs --dir .
git add -A v1 && TZ=UTC git -c user.name=notam-collector -c user.email=notam-collector@users.noreply.github.com commit -qm "Compiled past items again"
git push origin history-compiled

# 3 記録する：Actions の画面で「Record past points into the history-view branch」を Run workflow（以後は自分で次を起動する）
```

作り直すのは、同じ `history` のコミットと同じ組立の版で出し直したときだけです（上記「`v1/` の中で組立の版と行は変えない」。違えば記録が止まります）。まだ1点も記録していないうちは、組立の版が違っても作り直して構いません。

手元で一部だけ試すときは、`history` の作業コピー（git のクローン。`done` が `true`）から出し、封をして、空のディレクトリに `--from <日> --to <日>` で記録します。

```sh
node --no-warnings --experimental-transform-types --import ./runtime/register.mjs history/replay-emit.mjs \
  --history ../history --from 2024-06-11 --to 2024-07-11 --until 2024-07-11T00:00:00Z --out /tmp/replay-src
node history/replay-seal.mjs --dir /tmp/replay-src
# 組み立てて /tmp/hc/v1/ に置く（上の 2）
node --no-warnings --experimental-transform-types --import ./runtime/register.mjs history/replay-record.mjs \
  --history ../history --compiled /tmp/hc --archive-latest ../archive/v1/latest.json --view /tmp/view --from 2024-06-11 --to 2024-07-11
node archive/rebuild.mjs --dir /tmp/view --all --check
```

## 過去の中国の航行警告（`history-navwarn` ブランチ）

中国海事局の地方局（沿海の遼寧・天津・河北・山東・連雲港・江蘇・上海・浙江・福建・広東・深圳・広西・海南と、内陸の長江・江蘇省地方・江西省地方）が「航行警告」の一覧に載せた警告を、2026-12-03 から一覧がさかのぼれる一番古い行まで読み、`history-navwarn` ブランチに日ごとに置きます（`.github/workflows/history-navwarn.yml`、`history/cn-backfill.mjs`・`history/cn-msa.mjs`）。一度きりの取り込みで、終わった後の実行は何もしません。収集（`site/lib/nav-china-first-page.ts`）は各一覧の先頭の 1〜2 ページしか読まないので、それより前はここから取ります。

| 項目 | 内容 |
| --- | --- |
| 対象 | 上の 16 局の一覧（`site/lib/nav-sources.ts` の URL）。収集が読む局の自前のサイト（zj-web・js-web・cj-web・hlj）は、一覧の形が違うのでさかのぼらない。一覧が付ける日（北京時間）で 1 日ずつ、2026-12-03 から新しい日から読み、すべての一覧を最後のページまで読んで行をすべて書いたら終わる（下限は 2010-01-01。下限より古い日付の行は読まない）。2026-12-11 の確かめで、一番古い行は 2015-11（江西省地方）・2016-04（江蘇）・2019-01（長江）で、ほかの局は 2019-12〜2020-02。古い記事も本文まで読める。日付は一覧のままで、中身と合わない行もある（江西省地方の 2015-11-09 の行は 2025 年の水位の通知） |
| 読み方 | 一覧は 1 ページ 20 行、新しい順（`index_N.jhtml`、江西省地方は `index_N.html`）。一覧の行と記事の本文は収集と同じ解析器（`chinaFirstPageEntries`・`parseChinaFirstPageArticle`）で読む。収集の解析器は題名の「航警」「航行警告」などの語で一覧を見分けるので、20 行のどれにも語の無い古いページは、サイトの一覧の型（`main_list_li` の行）の各行の外側に語を足してから、同じ解析器で読む。型の行の数と解析器が読んだ行の数が違えば止まる。すべての局の一覧で、最後に読んだページの一番新しい行がある日より前になったら、その日の行の記事を読んでその日のファイルを書く。一覧は行の日付にかかわらず最後のページまで読み、最後のページを読んだら読み終える（下限より古い日付の行だけのページは、読み終えた日の判断に入れない）。一覧のどのページも、ページ番号（`pageParam.curr`）が読んだページと同じで、行の数が 1 ページの行数（最後のページは件数の残り：件数 −（ページ数 − 1）× 1 ページの行数）と合うことを確かめ、合わなければ 2 回まで読み直してから止まる。局の一覧の URL が始めたときと変わったら止まる。読む間に新しい警告が上に足されて行が下のページへずれるので、同じ記事（URL）は 1 回だけ入れる（各一覧の直近の 100 件の URL と、書いた日の URL で照らす）。上の行が消えると、まだ読んでいない行が読んだページへ上がってくる。それを拾うため、次のページで一覧の件数（`pageParam.count`）が前のページのときより減っていたら前のページを読み直し、前回の実行で読んだページや 10 分より前に読んだページも次のページへ進む前に読み直す。一覧が短くなって、読んだページが一覧の最後より後になったら、最後のページへ戻る（最後より後のページは、一覧の件数を付けた行の無いページか、江西省地方では 404 が返る）。ただし件数 0 や、1 回の実行で戻れる 10 ページを超えて縮んだという答えは、戻らずに失敗として止まる。次のページが前のページより少ない件数を 10 回続けて返したときも止まる。読み直したページの行がどれも、それまでに読んだ行に無く、最後に読んだページの一番新しい日と同じか古いとき、または一覧の件数が前に読んだときより減っていたとき（行の日付にかかわらず）は、1 ページ前へ戻る（1 回の実行の中で続けて 10 ページまで。超えたら止まる）。10 分より短い間に上の行が消え、同じ数の行が読んでいる位置より下へ日付をさかのぼって差し込まれた分と、止まったまま 1 か月ほどたつ間に上へ足された行が 45 日分・100 件を超えた分は拾えない（2 回目が `late` として入る）。書いた日より新しい日付の行が後から初めて出てきたら、書いている日のファイルに `late` の印を付けて入れる。添付（PDF など）だけの行は本文を取らず `attachment` とする。記事の 404・410 と、ほかの 4xx・転送・記事でないページ（`http-…`・`not-article`）は、その日のほかの記事を読んだ後にもう一度読み、記事が返ればそれを入れる（ほかの答えなら最初の答えのまま。5xx・通信の失敗なら、読めない記事と同じくその日を書かずに止まり、3 回の実行・24 時間の決まりを満たしたら最初の答えのまま書く）。サイトが本文を空のまま出している記事（本文の枠はあるが、中に文字も図もリンクも無い。2021 年ごろより古い記事に多い）は `empty` とし、題名・文号・発表時刻と、ページの `Description` にある要約（サイトが 200 字ほどで切っている）を残す。`empty` は、その日に初めて出たときに最後に読めた記事（`lastRead`）を読み直し、それが全文で読めれば読めなかった数に入れない（読めなければ、読めなかった数に入る。読み直しが 5xx や通信の失敗で取れなかったときは、次の `empty` でもう一度読み直す。1 日 3 回まで）。ほかに、記事の印（`ArticleTitle`・`PubDate`）はあるのに本文が取れない記事は `no-body`、解析器が例外を出した記事は `parse-error` とし、後で読み直せるようにページ（先頭 6 万字）も残す。直近の 40 件の記事（添付を除く。404・410・`unreachable` も読めなかった数に入る）のうち 20 件の本文が読めなかったら止まり、すぐには再開せずに待つ。数えに残るのは書いた日の分で、読んでいる日の分は止まるかどうかの判断にだけ入る。止まっても数えは残るので、待った後の実行も、同じ記事が読めないままならまた同じ所で止まり、読めない日を書き足さない。止まった理由にはその日（`day YYYY-MM-DD`）が出る。サイトが本当に消した記事や、本文の無い記事・長く読めない記事が続く日で止まったときは、人が確かめてから、下の「人が直すとき」の手順で `v1/state.json` の `unread.passDay` にその日を書き、`unread.stops` を 0 にし、`stopped` を消すと、その日の読めない記事を数えずに書き、それまでに数えに残っていた読めない印も外す（書いたら `passDay` は消える。止まった日（`next`）と違う日を書くと、止まって知らせる）。この止まり方の回数（`unread.stops`）は日を書いても数え直さないので、続けば 8 回で止まったままになる。直近の 40 件のうち読めなかった記事が 2 件以下になると 0 に戻る（数えに入れなかった `empty` も、読めなかった数には入らない）。日付の無い行は読まず、`v1/state.json` の `skipped` に残し、人が見るまで知らせる（見たら `skippedSeen` を `skipped` の件数にする）。範囲の行より下に出た終わりの日より新しい日付の行と、範囲の行より上に出た下限より古い日付の行も、日付が順に合わない行として理由（`why`）を付けて `skipped` に残し、同じく知らせる（下限より古い行は、その下に範囲の行が出るまで局ごとの `below` に置き、出なければ読まない）。1 日の `late` が 50 件を超えたら、その日の記事を読む前に止まり、局ごとの件数と日付の幅を付けて人に知らせる（原因を直した後、「人が直すとき」の手順で `v1/state.json` の `pending` のうち `next` より新しい日付の行を `skipped` へ移して URL を残し、`skippedSeen` を `skipped` の件数にし、`stopped` を消す）。実行の時間が尽きたら、読みかけの日は書かずに次の実行へ回す。その日に失敗した記事があれば、止まりとして待つ（その実行で 1 日以上書いていれば、待たずに次の実行が続きを読む）|
| リクエスト | 収集も同じ相手を読むので、1 つずつ 5 秒あけ、名乗りは `notam-archive`。実行の始めに robots.txt を読み、記事か一覧が禁じられていれば読まない（2026-12-11 は robots.txt が無い）。2026-12-11 の確かめで、16 局の一覧は合わせて約 2,950 ページ、記事は約 5 万 9 千件で、多くのページは次へ進む前に一度読み直すので一覧の要求はその 2 倍ほどになり、読み終わるまでに約 95 時間（実行 25 回ほど）かかる |
| 止まるとき | 401・403・412・429 や、アクセス制限のページが返ったら、その実行は止まり、それまでの日は残す。記事の転送は、収集と同じ決まり（同じサイトの記事のパスか、同じ記事 ID の `.jhtml`、2 回まで）でたどる。それ以外の転送・404 と 410 と 408 以外の 4xx・記事でないページ（本文も記事の印も無い）が返ったら、その局の一覧の 1 ページ目を読み、読めればその記事だけの答えとして `http-302`・`not-article` などで残して続け、読めなければ拒否として止まる。記事の 404・410 は `http-404` などとして残す。記事の 5xx・408・通信の失敗は、その記事を飛ばしてその日のほかの記事を読み続け（3 件続けて失敗するたびに最後に読めた記事を読み直し、読めなければそこで止まる）、失敗した記事が残る日は書かずに止まる。こうして同じ日の失敗した記事は、実行の回数と時間を一緒に数える。同じ記事が 3 回の実行で、最初の失敗から 24 時間以上にわたって失敗し（拒否は数えない。途中で一度読めたら数えは消え、そうでなければその日を書くまで残る）、そのときその局の一覧と、最後に読めた記事（`lastRead`）をもう一度読めたときだけ、その記事を `unreachable` として残して進む。記事がまとめて読めないときや、まだ 1 件も読めていないときは、ほかの失敗と同じく止まり続ける。一覧の転送は拒否として止まる。一覧のほかの 4xx、5xx・通信の失敗（30 秒・2 分あけて 2 回までやり直した後）は止まる。止まった後は 3 時間（続けて止まるたびに倍、最大 24 時間。拒まれた後は 24 時間）待つ。ただし、その実行で 1 日以上書いた後の失敗（拒否と、本文が読めずに止まったときを除く）は、待たずに次の実行が続きを読む。8 回続けて止まったら、`v1/state.json` の `stopped` を人が消すまで読まない（「人が直すとき」の手順で消し、`unread.stops` も 0 にする）。読んだ日をコミットできなかった（枝に追記以外の変更が出た、push が 4 回失敗した）ときは、その実行は失敗になる。定期実行か人が起動した実行なら、ワークフローそのものも無効にする（Actions の画面で有効に戻す）。鎖の実行は失敗だけにして、次の定期実行に任せる（原因が残っていれば、定期実行の失敗が届いてそこで無効になる）。手で起動するときに `retry` を付けると待たずに読む |
| 人に知らせるとき | 見ていない `skipped` の行（日付の無い行、日付が順に合わない行）があるとき（読み終えた後も）、8 回続けて止まったとき、読めない記事で数えが戻る前に 2 回止まったとき、`passDay` の書き間違い、1 日の `late` が 50 件を超えたとき、48 時間日を 1 つも書いていないとき（`updatedAt` から数える。最初の実行は始めた時刻から）は、その実行を失敗（赤）にし、理由を実行の注釈と要約に出し、次の実行を起動しない。鎖の実行はワークフロー自身が起動したもので、その失敗は誰にも届かないので、続きを 3 時間おきの定期実行に任せ、その失敗で定期実行の持ち主に知らせる。待ちは変わらず、待ちが明ければ定期実行が読む。日を書けば次から鎖に戻る。直すまでは定期実行が動くたびに失敗が届く。このリポジトリでは GitHub が定期実行を多く抜かすので（3 時間おきの予定に 1 日 1〜3 回のことがある）、届くまで、鎖が戻るまでに 1 日近くかかることがある。届く先は定期実行の持ち主で、ワークフローを無効から有効に戻すと、戻した人に変わる |
| 人が直すとき | 止まりの途中でも、次の実行が古い `v1/state.json` を持って待っていることがある。ぶつからないように、変数 `NAVWARN_HISTORY` を `off` にし、動いている実行を取り消してから、`history-navwarn` 枝の `v1/state.json` を直してコミットする。その後 `NAVWARN_HISTORY` を消すか `on` にして（`off` のままだと実行は飛ばされ、何も知らせない）、`retry` を付けて手で起動する。実行が動いている間に手で起動すると、待っている手の実行が鎖の次の実行に入れ替わって取り消されることがあるので、先に止める。最後に読めた記事がサイトから消えて止まり続けるときは、`lastRead` を読める記事（同じ形の `bureau`・`url`・`title`・`date`・`raw`）に書き換える |
| 実行 | 1 回 215 分読み、コミットしてから次の実行を起動する。待ちの間にある実行は最大 90 分その場で待ってから読む。定期実行（3 時間おき、47 分）は鎖が切れたときと、人に知らせるときに続きを読む。読み終えたらワークフローを無効にする（知らせることが残っていれば、それが済むまで無効にしない） |
| 止めるとき | リポジトリの変数 `NAVWARN_HISTORY` を `off` にし、動いている実行を取り消す |

| パス | 中身 |
| --- | --- |
| `v1/china-msa/YYYY/MM/DD.ndjson.gz` | 一覧がその日（北京時間）とした警告。gzip、1 行に 1 件。局（`bureau`）、記事の URL、一覧の題名と日付（`listTitle`・`listDate`）、記事の題名・通報番号（`ownId`）・種類（`kind`：notice・cancellation・bulletin）・参照する番号（`references`）・発表時刻（`publication`）・本文（`text`）、本文の中の添付や図のリンク（`links`、あれば）、読んだ時刻（`readAt`）。本文の読めない行には状態（`status`）と、転送先（`location`、問い合わせ部分は残さない）やページ（`html`）。一度書いたら変えないので、`http-…`・`unreachable` の行は後から埋まらない。`no-body`・`parse-error`・`not-article` の行は残したページから読み直せる |
| `v1/state.json` | 範囲（`from`・`end`）、局ごとの一覧の URL（`urls`）、次に読む日（`next`）、局ごとの読んだページ・そのときの件数・最も古い日・最後に読んだページの一番新しい日（`past`）・その下に範囲の行を待つ下限より古い行（`below`）・直近の URL（`lists`）、日の決まっていない一覧の行（`pending`）、日付の無い行と日付が順に合わない行（`skipped`、理由は `why`）と人が見た件数（`skippedSeen`）、直近の記事が読めたかと読めずに止まった回数、人が読めない記事を通す日（`unread`）、続けて失敗している記事の回数と最初の失敗の時刻（`failing`）、最後に読めた記事（`lastRead`）、書いた日の URL（新しいほう 45 日、`recent`）、日ごとの行数と局・状態ごとの内訳と読んだコードのコミット（`days`）、止まった時刻・理由・回数（`stopped`）、最後に日を書いた時刻（`updatedAt`） |

コミットの前に、日のファイルが新しいファイルだけで、ほかに変わったのが `v1/state.json` と `README.md` だけであることを確かめます。画面に出す形への変換は notam-auto-update の側で行います。局の一覧が変わったら、続きは読まずに止まります（`state.bureaus` と照らす）。

## 似た過去の警告の索引（`similar` ブランチ）

NOTAM Watch で警告を開いたときに、同じ区域・同じ種類の過去の警告を並べるための索引です（`.github/workflows/similar.yml`、`history/similar-build.mjs`・`history/similar.mjs`）。地図に区域のある過去の警告を 1 件 1 行の小さな行にし、区域が掛かる格子のマスごとに置きます。画面は開いた警告のマスだけを読み、そこで区域の重なりと種類を比べます。

| 項目 | 内容 |
| --- | --- |
| 元 | `history-compiled`（過去の航空の通報）、`history-navwarn`（過去の中国海事局の航行警告。本文から区域を読む）、`archive`（公開データの記録。航空と海の警告）。無い枝はその分を抜いて作る |
| 行 | 番号・出た時刻（`a`、秒）・有効の始めと終わり・目的・Q コード（航空）・置き換えた番号（NOTAMR）・題名・本文の始め 240 字・元のページ（海）・区域（0.001 度に丸め、多角形は 40 点まで）・区域の外枠。目的が「その他」の航空の通報、取り消し、NOTAMC、区域の無いもの、外枠が 20 度を超えるもの、180 度をまたぐものは入れない。発表時刻の無い海の警告（台湾など）は、記録に初めて載った時刻（有効の始めのほうが早ければそれ）を出た時刻にする。中国の航行警告の英語の写し（SH28/26 など）は、同じ局が 3 日以内に同じ区域で出した中国語の警告があれば除く |
| マス | 外枠が 3 度以下は 1 度のマス（`fine`）、1.5 度以上は 5 度のマス（`wide`）。マスの名は南西の角（`緯度_経度`、整数）。外枠が北や東の辺で触れるだけのマスには入れない |
| 実行 | 1 日 1 回。GitHub がこのリポジトリの定期実行を多く落とすので、定期実行は 4 時間おき（29 分）に置き、前の作成から 20 時間たっていなければ何もせずに終わる。手で起動すると必ず作る。行が変わらなければコミットしない。枝は前のコミットの上に足していく（force push しない） |
| 止めるとき | リポジトリの変数 `NOTAM_SIMILAR` を `off` にする |

| パス | 中身 |
| --- | --- |
| `v1/manifest.json` | 形式（`schema`・`rowVersion`）、作った時刻、マスと今月の境（`frozenBefore`、UTC の月の初め）、マスの大きさ、パスの形、元の枝の状態、種類ごとの行数・マスの数・最も古い行と新しい行 |
| `v1/{aviation,maritime}/{fine,wide}/緯度_経度.json.gz` | 今月より前に出た警告の行（`{v, rows}`、新しい順）。月が変わるか、過去の元に行が増えたときだけ変わる |
| `v1/{aviation,maritime}/live/{fine,wide}/緯度_経度.json.gz` | 今月に出た警告の行。新しい警告の入ったマスだけが毎日書き換わる |
| `v1/src/archive/YYYY-MM.ndjson.gz` | 終わった月の `archive` の時点から作った行。月が終わってから一度だけ作り、次からは組み立て直さない（行の形 `rowVersion` が変われば作り直す） |

```sh
# 手元で作る（各枝のクローンを渡す）
node --no-warnings --experimental-transform-types --import ./runtime/register.mjs history/similar-build.mjs \
  --out ../similar --compiled ../history-compiled --navwarn ../history-navwarn --archive ../archive
```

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
| 公開データの記録 | NOTAM Watch の公開（UTC の奇数時 13 分）から 12 分たつと、`archive` ブランチの最新の時点（`v1/latest.json` の `buildAt`）を GitHub から読み、その公開より前なら `archive.yml` を起動します。45 分後にもう一度読み、まだ記録されていなければ起動し直します（1 回の公開に 3 回、時計の交代をはさむと 4 回まで）。時計は NOTAM Watch を読みません。GitHub API への要求は、通常 1 回の公開に 3 回（読み取り 2・起動 1）です |
| 記録の失敗 | 記録の読み取りや起動が、待っても変わらない答え（422・404 などの 4xx）で、成功をはさまずに 3 回失敗したら、成功するまで 45 分おきに 1 回だけ試します。5xx・タイムアウト・レート制限はこの回数に数えず、次の回（レート制限は明けた後）にまた試します。記録の失敗は収集・写しの失敗とは別に数え、時計の実行を失敗にしません。GitHub のレート制限は、収集・写し・記録のどこで受けても、明けるまで（長くて 1 時間）3 つとも待ちます（トークンが同じため） |
| 二重にしない | 時計は同じ並行制御のグループで 1 本だけ動き、待っている時計があれば次の回を起動しません。時計が切れても 3 時間ごとの定期実行と、収集の終わりの起動（`collect.yml` の clock ジョブ）が拾い直します。時計が時間いっぱい回った回だけが次の回を起動し、開始の段で落ちた回（GitHub の障害など）は起動しません。収集と写しのジョブ自身の定期実行も予備として残します |
| 止めるとき | リポジトリの変数 `COLLECT_RELAY` を `off` にし、動いている「Collection clock」の実行を取り消します（Actions の画面の Cancel run）。以後、時計は起動せず、収集は定期実行だけで動きます。変数を消すと、次の定期実行（3 時間以内）から時計が戻ります |
| 記録の起動だけを止めるとき | リポジトリの変数 `ARCHIVE_CLOCK` を `off` にします（Settings → Secrets and variables → Actions → Variables）。時計が起動した記録の実行はすぐに飛ばされ（skipped）、時計は次の回（5 時間半以内）から起動しません。収集と一覧の写しはそのまま動き、記録は定期実行と手動の起動だけになります。変数を消すと、時計の次の回から戻ります |

## 開発

```sh
npm install
npm test
npm run collect -- --db state/notam.sqlite --out public --codes RJJJ --sources ln
```

Node.js 22.13以上が必要です（`node:sqlite` とTypeScriptの直接実行を使います）。
