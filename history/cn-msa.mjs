// Past navigational warnings of the China MSA local bureaus (www.msa.gov.cn,
// "航行警告" list of each bureau). Pure helpers; the network loop is
// cn-backfill.mjs. Lists and articles are read with the collector's own
// parsers (site/lib/nav-china-first-page.ts), so a stored row says what the
// live collector would have read from the same article.
//
// Checked on 2026-12-11 from GitHub Actions: no robots.txt (404); each list
// has 20 rows a page, newest first, at index_N.jhtml (index_N.html for
// jx-local); the lists go back to 2019-2020 (js to 2016-04, cj to 2019-01,
// jx-local to 2015-11); articles are static pages with the full text, the
// oldest ones too. A page past a list's last answers 200 with the list's
// count and no rows (index_N.html: 404).
import {gzipSync, gunzipSync} from 'node:zlib';
import {chinaFirstPageEntries, parseChinaFirstPageArticle, publicationEvidence} from '../site/lib/nav-china-first-page.ts';
import {navSources} from '../site/lib/nav-sources.ts';

export const BASE = 'https://www.msa.gov.cn';
export const USER_AGENT = 'notam-archive';
/** Every MSA list the collector reads: the sea bureaus, then the inland ones
 * (Changjiang, Jiangsu and Jiangxi local MSAs). */
export const BUREAU_IDS = ['ln', 'tj', 'hb', 'sd', 'lyg', 'js', 'sh', 'zj', 'fj', 'gd', 'sz', 'gx', 'hn', 'cj', 'js-local', 'jx-local'];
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

const ROW = /<li\b[^>]*\bclass\s*=\s*["'][^"']*\bmain_list_li\b[^"']*["'][^>]*>\s*<a\b[^>]*\bhref\s*=\s*["']([^"']+)["'][^>]*>\s*<span\b[^>]*\bclass\s*=\s*["']name["'][^>]*>([\s\S]*?)<\/span>\s*<span\b[^>]*\bclass\s*=\s*["']time["'][^>]*>\s*(\d{4}-\d{2}-\d{2})\s*<\/span>\s*<\/a>\s*<\/li>/gi;
const entity = (t) => t.replace(/&nbsp;/g, ' ').replace(/&ldquo;|&rdquo;/g, '"').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)));

/**
 * The rows of a list page in the site's own list template, for a page the
 * collector's parser does not take: it picks the list by warning words in the
 * titles (航警, 航行警告, …), and an old page may have none in all 20 rows.
 */
export function templateRows(html, base) {
  return [...String(html).matchAll(ROW)].map((m) => {
    const url = new URL(entity(m[1]), base).href;
    const title = entity(m[2].replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
    return {url, title, date: m[3], raw: m[3], ...(ARTICLE_PATH.test(new URL(url).pathname) && new URL(url).origin === BASE ? {} : {attachment: url})};
  });
}

/** The rows of one list page: {url, title, date (Beijing day) or null, raw, attachment}. */
export function listRows(html, base) {
  let entries;
  try {
    entries = chinaFirstPageEntries(html, base);
  } catch (e) {
    if (!/container is missing/.test(e?.message) || listSize(html) === null) throw e;
    const rows = templateRows(html, base);
    if (!rows.length) throw e;
    return rows;
  }
  return entries.map((e) => ({
    url: e.url,
    title: e.title,
    date: e.publication?.date || null,
    raw: e.publication?.raw || null,
    ...(e.status === 'unsupported-link' ? {attachment: e.detail} : {}),
  }));
}

const ARTICLE_PATH = /^\/html\/cnmsa\/hxaq\/article\/20\d{2}\/([a-f\d]{16,64})\.html$/i;

/**
 * Where to go on from an article's redirect, or null to stop: the collector's
 * rule (site/lib/nav-china-first-page.ts). Old article links redirect to
 * /<same article ID>.jhtml, sometimes as http; a redirect to another article
 * path on the site is followed too. Nothing with a query, a fragment or
 * credentials, nothing on another origin.
 */
export function articleRedirect(url, location) {
  let target;
  try { target = new URL(location, url); } catch { return null; }
  const originalId = new URL(url).pathname.match(ARTICLE_PATH)?.[1];
  const shortId = target.pathname.match(/^\/([a-f\d]{16,64})\.jhtml$/i)?.[1];
  const clean = !target.username && !target.password && !target.search && !target.hash && !target.port;
  const verifiedShort = !!(originalId && shortId === originalId);
  if (verifiedShort && clean && target.hostname === 'www.msa.gov.cn' && ['http:', 'https:'].includes(target.protocol)) target.protocol = 'https:';
  if (target.origin !== BASE || !clean || target.href === url) return null;
  return ARTICLE_PATH.test(target.pathname) || verifiedShort ? target.href : null;
}

/** A page that says access is restricted, like the live collector's check. */
export const restricted = (html) => /ACCESS DENIED|<title[^>]*>\s*(?:安全验证|Access Denied|Just a moment)|机器人验证|verify you are human/i.test(String(html));

/** The page carries the marks of an MSA article (its ArticleTitle or PubDate meta). */
export const articleMarks = (html) => [...String(html).matchAll(/<meta\b[^>]*>/gi)].some((m) => /\bname\s*=\s*["']?(?:ArticleTitle|PubDate)\b/i.test(m[0]));

/**
 * One stored row from an article page. `text` is the body as the collector
 * reads it. status: 'read'; 'no-body' (an article page whose body the parser
 * finds empty); 'parse-error' (the parser threw); 'not-article' (no body and
 * none of an article's marks, like a challenge page: stored only while the
 * bureau's first list page still reads, otherwise the backfill stops).
 */
export async function articleRow(html, listed, source, now = Date.now()) {
  const entry = {url: listed.url, title: listed.title, position: 0, status: 'pending', publication: listed.raw ? publicationEvidence(listed.raw, 'list-row') : null};
  const base = {bureau: source.id, url: listed.url, listTitle: listed.title, listDate: listed.raw};
  let n;
  try {
    n = await parseChinaFirstPageArticle(html, entry, source, now);
  } catch (e) {
    return {...base, status: 'parse-error', error: String(e?.message || e).slice(0, 300)};
  }
  if (!n) return {...base, status: articleMarks(html) ? 'no-body' : 'not-article'};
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

export const dayPath = (day) => `v1/china-msa/${day.slice(0, 4)}/${day.slice(5, 7)}/${day.slice(8, 10)}.ndjson.gz`;
export const packDay = (rows) => gzipSync(Buffer.from(rows.map((r) => JSON.stringify(r) + '\n').join(''), 'utf8'), {level: 9});
export const unpackDay = (buf) => gunzipSync(buf).toString('utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
export const addDays = (day, n) => new Date(Date.parse(day + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
