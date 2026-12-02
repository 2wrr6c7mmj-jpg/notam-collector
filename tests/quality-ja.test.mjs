// 訳の指標（A2〜A4）と、その日の判定（judge）。見本は tests/fixtures/quality/snapshot-20.json。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {compilePatterns, parseWords, wordMatcher, keepIdentifiers, droppedIdentifiers, gist} from '../quality/notam-ja.mjs';
import {loadConfig, score, judge} from '../quality/run.mjs';

const ROOT = new URL('..', import.meta.url).pathname;
const FIXTURE = JSON.parse(readFileSync(path.join(ROOT, 'tests/fixtures/quality/snapshot-20.json'), 'utf8'));
const clone = x => JSON.parse(JSON.stringify(x));
const config = loadConfig();

test('見本の 20 件：A2 は 0、A3 は 5 件（25%）、A4 は 3 件、未対応は 1 件', () => {
  const r = score(FIXTURE, config).ja;
  assert.equal(r.items, 20);
  assert.equal(r.untranslated, 1);
  assert.equal(r.A2.count, 0);
  assert.equal(r.A3.count, 5);
  assert.equal(r.A3.ratio, 0.25);
  assert.deepEqual(r.A3.items.sort(), ['D3767/26', 'P6072/26', 'R2002/26', 'R2043/26', 'U3055/26']);
  assert.equal(r.A3.words.PART, 1);
  assert.deepEqual(r.A4.items, [
    {id: 'M0540/26', dropped: ['freq:360.2']},
    {id: 'A4299/26', dropped: ['freq:111.1']},
    {id: 'B5011/26', dropped: ['rwy:02/20']},
  ]);
});

test('A2：既知の誤訳の型に当たる', () => {
  const s = clone(FIXTURE);
  s.aviation.items.find(x => x.id === 'U3587/26').detail.summary = ['航空 SURVEY 有効が行われる'];
  s.aviation.items.find(x => x.id === 'U4612/26').detail.conditions = ['沼の上空'];
  const r = score(s, config);
  assert.deepEqual(r.ja.A2.items, [{id: 'U4612/26', patterns: ['swamp']}, {id: 'U3587/26', patterns: ['act-as-effective']}]);
  const j = judge(r, []);
  assert.equal(j.state, 'warn');
  assert.deepEqual(j.reasons.map(x => x.code), ['A2_hit']);
});

test('誤訳の型と普通の英単語の表の形', () => {
  assert.throws(() => compilePatterns({}), /patterns/);
  assert.throws(() => compilePatterns({patterns: [{id: 'x'}]}), /pattern/);
  assert.throws(() => parseWords('PART\nfrom\n'), /大文字/);
  assert.deepEqual(parseWords('# 注記\nPART  # 部分\n\nPART\nAREA\n'), ['PART', 'AREA']);
  const m = wordMatcher(['PART', 'AREA']);
  assert.deepEqual(m('PART OF AREA K-1 / DEPARTURE / AREAS / RAMPART'), ['PART', 'AREA']);
  assert.deepEqual(wordMatcher([])('PART'), []);
});

test('A4：滑走路と周波数の取りこぼし（空白の違いは取りこぼしとしない）', () => {
  const text = 'A1/26 NOTAMN\nQ)RJJJ/QMRLC/IV/NBO/A/000/999/3533N13947E005\nA)RJTT B)2612010000 C)2612020000\nE)RWY 16L/34R CLSD. TWR 118.1MHZ U/S, NDB 415KHZ U/S. 351055N1380723E';
  assert.deepEqual(keepIdentifiers(text), [{kind: 'rwy', value: '16L/34R'}, {kind: 'freq', value: '118.1'}, {kind: 'freq', value: '415'}]);
  const it = {text, detail: {title: '滑走路の閉鎖', summary: ['滑走路 16L/34R が閉鎖。管制塔 118.1 MHz 使用不能'], conditions: []}};
  assert.deepEqual(droppedIdentifiers(it), [{kind: 'freq', value: '415'}]);
  assert.match(gist(it), /^滑走路の閉鎖\n/);
});

test('judge：A3 が直近 14 日の中央値より 3 ポイント以上高ければ warn（3 日未満は見ない）', () => {
  const r = score(FIXTURE, config); // A3 25%
  const day = (d, ratio) => ({date: `2026-11-${d}`, I1: '0', I2: '0', I3: '0', I4: '0', I5: '1', A3_ratio: String(ratio)});
  assert.equal(judge(r, [day(20, 0.2), day(21, 0.2)]).state, 'ok', '2 日だけ');
  assert.deepEqual(judge(r, [day(20, 0.2), day(21, 0.21), day(22, 0.3)]).reasons.map(x => x.code), ['A3_rise']);
  assert.equal(judge(r, [day(20, 0.23), day(21, 0.24), day(22, 0.2)]).state, 'ok', '中央値 23%、差 2 ポイント');
  // 15 日より前の行は使わない
  const old = Array.from({length: 14}, (_, i) => day(10 + i, 0.25));
  assert.equal(judge(r, [day(1, 0.01), day(2, 0.01), day(3, 0.01), ...old]).state, 'ok');
});
