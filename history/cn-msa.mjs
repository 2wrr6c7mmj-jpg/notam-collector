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
/** The collector's MSA lists on www.msa.gov.cn: the sea bureaus, then the
 * inland ones (Changjiang, Jiangsu and Jiangxi local MSAs). The bureaus' own
 * sites the collector also reads (zj-web, js-web, cj-web, hlj) are not read
 * back: their lists are of other forms. */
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
  return count !== null && limit ? {count, limit, pages: Math.max(1, Math.ceil(count / limit)), curr: one('curr')} : null;
}

/** The opening tag of a row of the site's list template. */
const LIST_ROW = /<li\b[^>]*\bclass\s*=\s*["'][^"']*\bmain_list_li\b[^"']*["'][^>]*>/gi;

/** How many rows of the site's list template a page holds (0 without the template). */
export function listTemplateRows(html) {
  return (String(html).match(LIST_ROW) || []).length;
}

/** The rows of one list page: {url, title, date (Beijing day) or null, raw, attachment}. */
export function listRows(html, base) {
  let entries, structure;
  try {
    entries = chinaFirstPageEntries(html, base, (st) => { structure = st; });
  } catch (e) {
    // The collector's parser finds the list by warning words in its rows
    // (航警, 航行警告, …); an old page may have none in all 20. When no list
    // on the page qualifies, the rows of the site's own list template are
    // marked with such a word, outside their links, and the collector's
    // parser reads them as it reads any page: the same URLs, titles and
    // dates. Every row of the template must give an entry.
    if (structure?.matchingContainers !== 0 || listSize(html) === null) throw e;
    const marked = String(html).replace(LIST_ROW, (tag) => `${tag}<span>航警</span>`);
    if (marked === String(html)) throw e;
    entries = chinaFirstPageEntries(marked, base);
  }
  // Every row of the site's list template gives an entry: a parse that took
  // another list on the page, or part of it, stops the reading.
  const rowsInTemplate = (String(html).match(LIST_ROW) || []).length;
  const rowsRead = new Set(entries.map((x) => x.rowIndex)).size;
  if (rowsInTemplate && rowsRead !== rowsInTemplate) throw new Error(`${rowsInTemplate} rows in the list template, ${rowsRead} read by the parser`);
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

const BODY_START = /<(div|article)\b[^>]*(?:class|id)\s*=\s*["'](?:ch_p|zjy_main|article|article-content|article_content|TRS_Editor|TRS_UEDITOR|view|Custom_UnionStyle|content-body|art-content|zoom|zoomcon|detail-content)(?:\s[^"']*)?["'][^>]*>/gi;

/**
 * The body of an article as the collector's parser reads it: the inside of
 * the first body element (ch_p and the like), closed, without the page's foot
 * (the buttons under it). null when the page has no such element.
 */
export function articleBody(html) {
  html = String(html).replace(/<!--[\s\S]*?-->/g, '');
  const start = new RegExp(BODY_START.source, 'gi');
  let m;
  while ((m = start.exec(html))) {
    const tokens = new RegExp(`</?${m[1]}\\b[^>]*>`, 'gi');
    tokens.lastIndex = start.lastIndex;
    let depth = 1, t;
    while ((t = tokens.exec(html))) {
      depth += /^<\//.test(t[0]) ? -1 : 1;
      if (depth) continue;
      return html.slice(start.lastIndex, t.index).replace(/<div\b[^>]*class=["']foot_but["'][^>]*>[\s\S]*/i, '');
    }
  }
  return null;
}

/**
 * The links and pictures in an article's body (attachments, area charts),
 * which its text loses: the body the collector's parser reads (the first
 * such element, closed, without the page's foot), each address resolved
 * against the page, without its fragment, once.
 */
export function bodyLinks(html, url) {
  const body = articleBody(html);
  if (body === null) return [];
  const out = [];
  for (const a of body.matchAll(/<(a|img)\b[^>]*?\b(href|src)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) {
    const raw = (a[3] ?? a[4] ?? a[5] ?? '').trim();
    let u;
    try { u = new URL(raw.replace(/&amp;/g, '&'), url); } catch { continue; }
    if (!['http:', 'https:'].includes(u.protocol)) continue;
    u.hash = '';
    if (!out.some((x) => x.url === u.href)) out.push({kind: a[1].toLowerCase() === 'img' ? 'image' : 'link', url: u.href});
  }
  return out.slice(0, 50);
}

const NAMED = {amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ldquo: '\u201c', rdquo: '\u201d', lsquo: '\u2018', rsquo: '\u2019', mdash: '\u2014', hellip: '\u2026', middot: '\u00b7'};
const entities = (s) => String(s).replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (all, e) => {
  if (e[0] === '#') { const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1)); return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : all; }
  return NAMED[e.toLowerCase()] ?? all;
});
const meta = (html, name) => {
  for (const m of String(html).matchAll(/<meta\b[^>]*>/gi)) {
    if (!new RegExp(`\\bname\\s*=\\s*["']?${name}["'\\s>/]`, 'i').test(m[0])) continue;
    const c = m[0].match(/\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
    return c ? entities(c[1] ?? c[2]).trim() : null;
  }
  return null;
};

/**
 * An article page that the site serves with an empty body: its body element
 * is there and holds no text, link or picture. Older pages (2021 and before)
 * are often so; their only words are the title and a summary in the page's
 * Description meta, which the site cuts at about 200 characters.
 */
export function emptyPage(html) {
  if (!articleMarks(html)) return null;
  const body = articleBody(html);
  if (body === null || /<(?:img|a|iframe|video|embed|object|table)\b/i.test(body)) return null;
  const text = entities(body.replace(/<[^>]*>/g, ' ')).replace(/[\s\u3000\u00a0]+/g, '');
  if (text) return null;
  const own = String(html).replace(/<!--[\s\S]*?-->/g, '').match(/文号：\s*([^<]*?)\s*</);
  return {title: meta(html, 'ArticleTitle'), docNo: own?.[1] || null, published: meta(html, 'PubDate'), summary: meta(html, 'Description') || null};
}

/**
 * One stored row from an article page. `text` is the body as the collector
 * reads it. status: 'read'; 'empty' (an article page the site serves with an
 * empty body: its title, number, time and the page's summary, which the site
 * cuts at about 200 characters, are kept); 'no-body' (an article page whose body the parser
 * finds empty otherwise); 'parse-error' (the parser threw); 'not-article' (no body and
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
  if (!n) {
    const e = emptyPage(html);
    if (e) return {...base, status: 'empty', title: e.title, docNo: e.docNo, publication: e.published ? publicationEvidence(e.published, 'meta-pubdate') || {raw: e.published} : null, summary: e.summary};
    return {...base, status: articleMarks(html) ? 'no-body' : 'not-article'};
  }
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
    ...(() => { const links = bodyLinks(html, listed.url); return links.length ? {links} : {}; })(),
  };
}

export const dayPath = (day) => `v1/china-msa/${day.slice(0, 4)}/${day.slice(5, 7)}/${day.slice(8, 10)}.ndjson.gz`;
export const packDay = (rows) => gzipSync(Buffer.from(rows.map((r) => JSON.stringify(r) + '\n').join(''), 'utf8'), {level: 9});
export const unpackDay = (buf) => gunzipSync(buf).toString('utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
export const addDays = (day, n) => new Date(Date.parse(day + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
