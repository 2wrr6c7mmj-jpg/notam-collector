# NOTAM Watch: past points replayed

Written by the history-view workflow of notam-collector only
(history/replay-record.mjs). Each point is the aviation NOTAMs in force at an
odd UTC hour before the snapshot archive began, replayed from the Korean AIM
NOTAM search (aim.koca.go.kr, Ministry of Land, Infrastructure and Transport)
and compiled as NOTAM Watch compiles its own; its `replay` member says where
the rows come from, which days are missing, and until when the set is
partial. The layout is the archive's (README of the main branch). Commits
are only ever added.
