Written by the history-navwarn workflow of notam-collector only (history/cn-backfill.mjs).
v1/china-msa/YYYY/MM/DD.ndjson.gz: the navigational warnings that the "航行警告"
lists of the China MSA bureaus (www.msa.gov.cn) date on that day (Beijing
time), one JSON row per warning: the bureau, the article URL, the list's title
and date, and the article's title, number, publication time and full text as
the collector's parser reads them. A row whose body was not read says why in
status (no-body, parse-error, not-article, http-<code>, unreachable, attachment), with the
page kept (html) or where a redirect pointed (location). A row marked late
was listed after its day had been written. v1/state.json: the days read,
their row counts by bureau and status, and where the next run goes on.
