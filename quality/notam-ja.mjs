// NOTAM Watch の要点の日本語化の指標（A2〜A4）。正解の要らない確かめ。
// 設計：2部「正解と採点」（2026-12-03）§2。対象は snapshot の aviation.items の detail（要点）。
//
//   A2  既知の誤訳の型（bad-patterns.json の正規表現）に当たる項目
//   A3  要点に普通の英単語（common-words.txt）が残る項目の割合
//   A4  本文の識別子（滑走路・周波数）のうち、要点に出ていないもの
//
// 要点＝ detail の title・summary・conditions。訳のコード（notam-plain-ja.mjs）は使わない。
// A4 の対象は滑走路（RWY 16L/34R）と周波数（123.45MHZ・415KHZ）だけ。座標は地図が示すので要点に求めない。
// 「本文の日本語説明は未対応です」の項目は訳が無いので A4 から外し、件数だけ数える。

import {eField} from './notam-area.mjs';

export const UNTRANSLATED = /本文の日本語説明は未対応/;

/** 要点の文（title・summary・conditions を改行でつないだもの）。 */
export function gist(item) {
  const d = item.detail || {};
  const list = x => (Array.isArray(x) ? x : x ? [x] : []);
  return [...list(d.title), ...list(d.summary), ...list(d.conditions)].filter(s => typeof s === 'string').join('\n');
}

/** bad-patterns.json の中身を確かめて正規表現にする。 */
export function compilePatterns(spec) {
  if (!spec || !Array.isArray(spec.patterns)) throw new Error('bad-patterns: patterns がありません');
  return spec.patterns.map(p => {
    if (!p || typeof p.id !== 'string' || typeof p.pattern !== 'string') throw new Error('bad-patterns: id と pattern が要ります');
    return {id: p.id, re: new RegExp(p.pattern, 'u')};
  });
}

/** common-words.txt（1 行 1 語、# から後は注記）を語の一覧にする。 */
export function parseWords(text) {
  const words = [];
  for (const line of String(text).split(/\r?\n/)) {
    const w = line.replace(/#.*/, '').trim();
    if (!w) continue;
    if (!/^[A-Z][A-Z-]*$/.test(w)) throw new Error(`common-words: 大文字の英単語ではありません: ${w}`);
    words.push(w);
  }
  return [...new Set(words)];
}
export function wordMatcher(words) {
  if (!words.length) return () => [];
  const re = new RegExp(`(?<![A-Za-z])(${words.join('|')})(?![A-Za-z])`, 'g');
  return text => [...new Set([...text.matchAll(re)].map(m => m[1]))];
}

// 滑走路：RWY 16L/34R・RWY16・RWY 02/20。周波数：123.45MHZ・123.45 MHZ・415KHZ。
const RWY = /\bRWY\s*(\d{2}[LRC]?(?:\/\d{2}[LRC]?)?)(?![\dA-Z])/g;
const FREQ = /(?<![\d.])(\d{2,4}(?:\.\d{1,3})?)\s?(MHZ|KHZ)\b/g;

/** 本文の E 欄から、要点に残すべき識別子（滑走路・周波数）。 */
export function keepIdentifiers(text) {
  const e = eField(text);
  const ids = [];
  for (const m of e.matchAll(RWY)) ids.push({kind: 'rwy', value: m[1]});
  for (const m of e.matchAll(FREQ)) ids.push({kind: 'freq', value: m[1]});
  const seen = new Set();
  return ids.filter(x => !seen.has(x.kind + x.value) && seen.add(x.kind + x.value));
}
/** 要点に出ていない識別子。空白を除いて探す（「滑走路 16L/34R」「340.2 MHz」も出ているとみなす）。 */
export function droppedIdentifiers(item) {
  const g = gist(item).replace(/\s+/g, '');
  return keepIdentifiers(item.text).filter(x => !g.includes(x.value));
}

/** 1 件の項目の当たり。 */
export function checkItem(item, {patterns, words}) {
  const g = gist(item);
  const out = {bad: [], words: [], dropped: [], untranslated: UNTRANSLATED.test(g)};
  for (const p of patterns) if (p.re.test(g)) out.bad.push(p.id);
  out.words = words(g);
  if (!out.untranslated) out.dropped = droppedIdentifiers(item);
  return out;
}

export const JA_CHECKS = ['A2', 'A3', 'A4'];
