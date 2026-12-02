# NOTAM Watch の採点（quality 枝）

notam-collector の quality.yml が 1 日 1 回、公開中の snapshot を採点して書く。画面には出さない。

| ファイル | 中身 |
| --- | --- |
| latest.json | 最新の採点（state・reasons・区域 I1〜I5・訳 A2〜A4） |
| days/YYYY-MM-DD.json | その日（日本時間）の採点。同じ日に 2 回動けば後のもので置き換える |
| history.csv | 1 日 1 行の数字（I1〜I5 は検品済みの「正しい」を除いた件数） |

定義は main 枝の quality/ にある。
