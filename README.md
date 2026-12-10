Written by the history workflow of notam-collector only (history/backfill.mjs).
v1/aviation/YYYY/MM/DD.ndjson.gz: the international NOTAMs issued on that UTC
day at the collector's locations, as the Korean AIM NOTAM search
(aim.koca.go.kr, Ministry of Land, Infrastructure and Transport) returns
them, one JSON row per NOTAM with the source's own fields. v1/state.json:
the days read, their row counts, and where the next run goes on. The
source removes days older than about 3 years while they are read: a
day marked atFront in v1/state.json may lack rows, and the ranges in
skipped were not read.
