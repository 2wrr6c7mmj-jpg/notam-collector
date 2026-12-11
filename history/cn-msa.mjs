// Past navigational warnings of the China MSA local bureaus (www.msa.gov.cn,
// "航行警告" list of each bureau). Pure helpers; the network loop is
// cn-backfill.mjs. Lists and articles are read with the collector's own
// parsers (site/lib/nav-china-first-page.ts), so a stored row says what the
// live collector would have read from the same article.
//
// Checked on 2026-12-11 from GitHub Actions: no robots.txt (404); each list
// has 20 rows a page, newest first, at index_N.jhtml; the Shanghai list goes
// back to 2020-11; articles are static pages with the full text.
import {gzipSync, gunzipSync} from 'node:zlib';
import {chinaFirstPageEntries, parseChinaFirstPageArticle, publicationEvidence} from '../site/lib/nav-china-first-page.ts';
import {navSources} from '../site/lib/nav-sources.ts';

export const BASE = 'https://www.msa.gov.cn';
export const USER_AGENT = 'notam-archive';
/** The sea bureaus among the lists the collector reads (CHINA_FIRST_PAGE_IDS);
 * the inland ones (Changjiang, Jiangsu and Jiangxi local MSAs) are left out. */
export const BUREAU_IDS = ['ln', 'tj', 'hb', 'sd', 'lyg', 'js', 'sh', 'zj', 'fj', 'gd', 'sz', 'gx', 'hn'];
export const bureaus = () => BUREAU_IDS.map((id) => {
  const s = navSources.find((x) => x.id === id);
  if (!s) throw new Error(`No collector source ${id}`);
  return s;
});

export const pageUrl = (base, n) => (n === 1 ? base : base.replace(/index\.(j?html)$/, `index_${n}.$1`));

/** The list's row count and page size from its pageParam, or null. */
export function listSize(html) {
  const one = (k) => {
    const v = [...String(html).matchAll(new RegExp(`pageParam\\.${k}\\s*=\\s*(\\d+)\\s*;`, 'g'))].map((m) => Number(m[1]));
    return v.length === 1 ? v[0] : null;
  };
  const count = one('count'), limit = one('limit');
  return count !== null && limit ? {count, limit, pages: Math.max(1, Math.ceil(count / limit))} : null;
}

/** The rows of one list page: {url, title, date (Beijing day) or null, raw, attachment}. */
export function listRows(html, base) {
  return chinaFirstPageEntries(html, base).map((e) => ({
    url: e.url,
    title: e.title,
    date: e.publication?.date || null,
    raw: e.publication?.raw || null,
    ...(e.status === 'unsupported-link' ? {attachment: e.detail} : {}),
  }));
}

/** A page that says access is restricted, like the live collector's check. */
export const restricted = (html) => /ACCESS DENIED|<title[^>]*>\s*(?:安全验证|Access Denied|Just a moment)|机器人验证|verify you are human/i.test(String(html));

/** One stored row from an article page. `text` is the body as the collector reads it. */
export async function articleRow(html, listed, source, now = Date.now()) {
  const entry = {url: listed.url, title: listed.title, position: 0, status: 'pending', publication: listed.raw ? publicationEvidence(listed.raw, 'list-row') : null};
  const n = await parseChinaFirstPageArticle(html, entry, source, now);
  const base = {bureau: source.id, url: listed.url, listTitle: listed.title, listDate: listed.raw};
  if (!n) return {...base, status: 'no-body'};
  const c = n.chinaFirstPage;
  return {
    ...base,
    status: 'read',
    title: c.title,
    ownId: c.ownId,
    kind: c.kind,
    references: c.references,
    publication: c.publication && {raw: c.publication.raw, date: c.publication.date, precision: c.publication.precision, epoch: c.publication.epoch},
    text: c.originals[0].text,
  };
}

/** The Beijing day a row belongs to: the article's publication, else the list's. */
export const rowDay = (row) => row.publication?.date || (row.listDate ? row.listDate.slice(0, 10) : null);

export const dayPath = (day) => `v1/china-msa/${day.slice(0, 4)}/${day.slice(5, 7)}/${day.slice(8, 10)}.ndjson.gz`;
export const packDay = (rows) => gzipSync(Buffer.from(rows.map((r) => JSON.stringify(r) + '\n').join(''), 'utf8'), {level: 9});
export const unpackDay = (buf) => gunzipSync(buf).toString('utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
export const addDays = (day, n) => new Date(Date.parse(day + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
