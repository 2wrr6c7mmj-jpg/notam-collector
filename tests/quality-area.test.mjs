// 区域の不変条件（I1〜I5）、検品済みの表、取得と書き出し（quality/run.mjs）、quality.yml の枝の扱い。
// 見本は tests/fixtures/quality/snapshot-20.json（公開の snapshot から選んだ固定の 20 件）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {gzipSync} from 'node:zlib';
import {sha256, siteReader} from '../archive/snapshot.mjs';
import {checkItem, coordinates, eField, qCircle, numberedAreas, selfIntersects} from '../quality/notam-area.mjs';
import {loadConfig, score, runQuality, textSha, parseHistory} from '../quality/run.mjs';

const ROOT = new URL('..', import.meta.url).pathname;
const FIXTURE = JSON.parse(readFileSync(path.join(ROOT, 'tests/fixtures/quality/snapshot-20.json'), 'utf8'));
const tmp = () => mkdtempSync(path.join(tmpdir(), 'q-'));
const clone = x => JSON.parse(JSON.stringify(x));
const item = id => clone(FIXTURE.aviation.items.find(x => x.id === id));
const checksOf = it => checkItem(it).map(h => h.check);
const config = loadConfig();

test('座標・E 欄・Q 行の読み取り', () => {
  assert.deepEqual(coordinates('351055N1380723E - 484324N 1353230E - 3505N13806E'), [
    [35 + 10 / 60 + 55 / 3600, 138 + 7 / 60 + 23 / 3600],
    [48 + 43 / 60 + 24 / 3600, 135 + 32 / 60 + 30 / 3600],
    [35 + 5 / 60, 138 + 6 / 60],
  ]);
  assert.equal(coordinates('1.484324N 1353230E').length, 1, '番号「1.」の直後の座標');
  assert.equal(coordinates('123.45MHZ RWY 16L/34R 2612010000').length, 0);
  assert.match(eField('Q)RJJJ/QWULW\nE)ABC DEF\nF)SFC G)UNL'), /^ABC DEF$/);
  assert.match(eField('E) TWY E2 (ABM TWY G), RWY 02/20\nF)1500FT AMSL G)FL070'), /RWY 02\/20$/);
  assert.deepEqual(qCircle('Q)RJJJ/QWULW/IV/BO/W/000/033/3505N13806E009'), {center: [35 + 5 / 60, 138 + 6 / 60], radiusNm: 9, radiusKm: 9 * 1.852});
  assert.equal(qCircle('Q)ZXXX/QXXXX/IV/NBO/E/000/999/'), null);
});

test('見本の 20 件：I1・I2 は検品済みで数えず、I5 は D3767/26 だけ', () => {
  const r = score(FIXTURE, config).area.checks;
  assert.deepEqual(Object.fromEntries(Object.entries(r).map(([k, v]) => [k, [v.count, v.candidates]])),
    {I1: [0, 1], I2: [0, 2], I3: [0, 0], I4: [0, 0], I5: [1, 1]});
  assert.deepEqual(r.I1.items.map(x => [x.id, x.review]), [['A8323/26', 'correct']]);
  assert.deepEqual(r.I2.items.map(x => x.id).sort(), ['G0055/26', 'M2356/26']);
  assert.equal(r.I5.items[0].id, 'D3767/26');
  assert.match(r.I5.items[0].detail, /番号付きの区域 2.*描いた区域 1/);
});

test('検品済みは同じ本文のときだけ外す（本文が変われば stale として数える）', () => {
  const s = clone(FIXTURE);
  const a = s.aviation.items.find(x => x.id === 'A8323/26');
  a.text = a.text.replace('KHABAROVSK/NOVY CTA', 'KHABAROVSK/NOVY CTR');
  const r = score(s, config).area.checks.I1;
  assert.equal(r.count, 1);
  assert.equal(r.items[0].review, 'stale');
  assert.equal(r.items[0].sha256, textSha(a.text));
  // 検品で「誤り」としたものは数え続ける
  const wrong = {...config, reviewed: config.reviewed.map(x => (x.id === 'M2356/26' ? {...x, verdict: 'wrong'} : x))};
  assert.equal(score(FIXTURE, wrong).area.checks.I2.count, 1);
});

test('個々の不変条件：正しく描いたものは外れない', () => {
  for (const id of ['P4831/26', 'V4730/26', 'Y1348/26', 'Y0129/26', 'R2043/26', 'R2002/26', 'P6024/26', 'D3678/26', 'U4612/26', 'U3587/26'])
    assert.deepEqual(checksOf(item(id)), [], id);
  assert.deepEqual(checksOf(item('A8323/26')), ['I1']);
  assert.deepEqual(checksOf(item('M2356/26')), ['I2']);
  assert.deepEqual(checksOf({...item('A8323/26'), cancelled: true}), [], '取消は見ない');
});

test('I1：本文に座標があるのに何も描かない', () => {
  const it = item('U4612/26');
  it.shapes = [];
  assert.deepEqual(checksOf(it), ['I1']);
});

test('I2・I3：空域名の区域を取り違えて遠くに描いた', () => {
  const it = item('P6024/26');
  const q = qCircle(it.text);
  // 区域全体を北へ（Q 行の半径の 2 倍＋1 度）ずらす
  const shift = 2 * q.radiusKm / 111 + 1;
  it.shapes = it.shapes.map(s => ({...s, points: s.points.map(([a, b]) => [a + shift, b])}));
  assert.deepEqual(checksOf(it).sort(), ['I2', 'I3']);
  // 少しだけ円の外（I2 の閾値には届かない）なら I3 だけ
  const near = item('P6024/26');
  const d = q.radiusKm / 111 + 0.3;
  near.shapes = near.shapes.map(s => ({...s, points: s.points.map(([a, b]) => [a + d, b])}));
  assert.deepEqual(checksOf(near), ['I3']);
  // Q 行の半径が 999 のものは見ない
  const wide = clone(it);
  wide.text = wide.text.replace(/\/(\d{4}[NS]\d{5}[EW])\d{3}/, '/$1999');
  assert.deepEqual(checksOf(wide), []);
});

test('I4：自己交差・頂点 2 個以下・面積 0', () => {
  const bow = [[35, 135], [36, 136], [35, 136], [36, 135], [35, 135]];
  assert.equal(selfIntersects(bow), true);
  assert.equal(selfIntersects([[35, 135], [35, 136], [36, 136], [36, 135], [35, 135]]), false);
  const it = item('U4612/26');
  it.shapes = [{kind: 'polygon', points: bow, provenance: 'text'}];
  assert.ok(checksOf(it).includes('I4'));
  it.shapes = [{kind: 'polygon', points: [[35, 135], [35.1, 135.1], [35, 135]], provenance: 'text'}];
  assert.match(checkItem(it).find(h => h.check === 'I4').detail, /頂点 2 個/);
  it.shapes = [{kind: 'polygon', points: [[35, 135], [35.1, 135.1], [35.2, 135.2], [35, 135]], provenance: 'text'}];
  assert.match(checkItem(it).find(h => h.check === 'I4').detail, /面積 0/);
});

test('I5：番号付きの区域を 1 つ描き落とした', () => {
  assert.deepEqual(numberedAreas(eField(item('Y0129/26').text)), ['1', '2', '3']);
  const it = item('Y0129/26');
  it.shapes = it.shapes.slice(0, 2);
  assert.deepEqual(checksOf(it), ['I5']);
  // 入れ子の番号（高度別の小区域）で描いた区域が多いのは数えない
  assert.deepEqual(checksOf(item('R2043/26')), []);
});

// ---- 取得と書き出し ----

function site(snapshot, {breakGzip = false, missing = false} = {}) {
  const bytes = Buffer.from(JSON.stringify(snapshot));
  const hash = sha256(bytes), packed = gzipSync(bytes), h = sha256(packed);
  const manifest = {
    schemaVersion: 1, file: `snapshot-${hash.slice(0, 16)}.json`, sha256: hash, buildAt: '2026-12-02T15:16:45.501Z',
    compressed: {schemaVersion: 1, kind: 'gzip', file: `snapshot-${hash.slice(0, 16)}.gzip-${h.slice(0, 16)}.bin`,
                 sha256: h, byteLength: packed.byteLength, decodedByteLength: bytes.byteLength},
  };
  const files = new Map([['manifest.json', Buffer.from(JSON.stringify(manifest))],
                         [manifest.file, bytes], [manifest.compressed.file, packed]]);
  if (breakGzip) { // gzip も素の JSON も manifest の sha256 と合わない
    const bad = Buffer.from(packed); bad[bad.length - 9] ^= 1;
    files.set(manifest.compressed.file, bad);
    files.set(manifest.file, Buffer.from(JSON.stringify({...snapshot, buildAt: 'x'})));
  }
  if (missing) files.clear();
  return siteReader({fetcher: async url => {
    const name = url.replace('https://notam-watch.pages.dev/data/', '');
    return files.has(name) ? new Response(files.get(name), {status: 200}) : new Response('missing', {status: 404});
  }});
}
const NOW = Date.parse('2026-12-03T02:29:00Z'); // 日本時間 12-03
const quiet = () => {};

test('採点を書き出す：latest・その日・履歴（同じ日は置き換え）', async () => {
  const dir = tmp(), out = path.join(dir, '..', path.basename(dir) + '.out');
  writeFileSync(out, '');
  const body = await runQuality({dir, read: site(FIXTURE), now: NOW, config, log: quiet, output: out});
  assert.equal(body.date, '2026-12-03');
  assert.equal(body.state, 'ok');
  assert.equal(body.snapshot.aviationItems, 20);
  assert.deepEqual(readdirSync(dir).sort(), ['README.md', 'days', 'history.csv', 'latest.json']);
  assert.deepEqual(JSON.parse(readFileSync(path.join(dir, 'days/2026-12-03.json'))), JSON.parse(readFileSync(path.join(dir, 'latest.json'))));
  assert.match(readFileSync(out, 'utf8'), /scored=true\nstate=ok\ndate=2026-12-03/);
  await runQuality({dir, read: site(FIXTURE), now: NOW + 3600e3, config, log: quiet});
  const rows = parseHistory(readFileSync(path.join(dir, 'history.csv'), 'utf8'));
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].I1, rows[0].I2, rows[0].I5, rows[0].A3_ratio], ['0', '0', '1', '0.25']);
  // 翌日は 1 行増える
  await runQuality({dir, read: site(FIXTURE), now: NOW + 86400e3, config, log: quiet});
  assert.deepEqual(parseHistory(readFileSync(path.join(dir, 'history.csv'), 'utf8')).map(r => r.date), ['2026-12-03', '2026-12-04']);
});

test('未検品の I1 は warn、I5 が前日より 5 件増えたら warn', async () => {
  const dir = tmp();
  const s = clone(FIXTURE);
  s.aviation.items.find(x => x.id === 'U4612/26').shapes = [];
  const body = await runQuality({dir, read: site(s), now: NOW, config, log: quiet});
  assert.equal(body.state, 'warn');
  assert.deepEqual(body.reasons.map(r => r.code), ['I1_open']);
  assert.match(body.reasons[0].text, /U4612\/26/);
  // 翌日：Y0129/26 の区域を 1 つ落とした項目が 5 件増える（id を変えて複製）
  const more = clone(FIXTURE);
  for (let i = 0; i < 5; i++) {
    const it = item('Y0129/26');
    it.id = `Y90${i}0/26`; it.shapes = it.shapes.slice(0, 2);
    more.aviation.items.push(it);
  }
  const next = await runQuality({dir, read: site(more), now: NOW + 86400e3, config, log: quiet});
  assert.deepEqual(next.reasons.map(r => r.code), ['I5_rise']);
});

test('取得や確かめに失敗したら何も書かない', async () => {
  for (const opts of [{missing: true}, {breakGzip: true}]) {
    const dir = tmp();
    await assert.rejects(runQuality({dir, read: site(FIXTURE, opts), now: NOW, config, log: quiet}));
    assert.deepEqual(readdirSync(dir), [], JSON.stringify(opts));
  }
  // snapshot に航空の項目が無い
  const dir = tmp();
  await assert.rejects(runQuality({dir, read: site({schemaVersion: 1}), now: NOW, config, log: quiet}), /aviation\.items/);
  assert.deepEqual(readdirSync(dir), []);
});

test('検品済みの表の形を確かめる', () => {
  assert.equal(config.reviewed.length, 3);
  for (const r of config.reviewed) assert.equal(r.verdict, 'correct');
});

// ---- quality.yml ----

const git = (cwd, ...args) => execFileSync('git', args, {cwd, encoding: 'utf8', env: {...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid'}});
const WORKFLOW = readFileSync(path.join(ROOT, '.github/workflows/quality.yml'), 'utf8');
function stepScript(name) {
  const lines = WORKFLOW.split('\n');
  const at = lines.findIndex(l => l.trim() === `- name: ${name}`);
  assert.ok(at >= 0, name);
  const run = lines.findIndex((l, i) => i > at && /^\s+run: \|$/.test(l));
  const indent = lines[run + 1].match(/^\s*/)[0].length, body = [];
  for (let i = run + 1; i < lines.length && (lines[i].trim() === '' || lines[i].match(/^\s*/)[0].length >= indent); i++) body.push(lines[i].slice(indent));
  return body.join('\n');
}
function runStep(script, {base, env = {}}) {
  const temp = tmp(), envFile = path.join(temp, 'env');
  writeFileSync(envFile, '');
  const r = spawnSync('bash', ['-e', '-c', script], {cwd: ROOT, encoding: 'utf8', env: {
    ...process.env, GITHUB_REPOSITORY: 'owner/repo', GITHUB_WORKSPACE: ROOT, RUNNER_TEMP: temp, GITHUB_ENV: envFile, GH_TOKEN: 'token',
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: `url.file://${base}/.insteadOf`, GIT_CONFIG_VALUE_0: 'https://github.com/',
    GIT_CONFIG_KEY_1: `url.file://${base}/.insteadOf`, GIT_CONFIG_VALUE_1: 'https://x-access-token:token@github.com/',
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid',
    ...env,
  }});
  const exported = Object.fromEntries(readFileSync(envFile, 'utf8').split('\n').filter(Boolean).map(l => l.split(/=(.*)/s).slice(0, 2)));
  return {...r, env: exported};
}

test('quality.yml：収集と別の concurrency、10 分、schedule と手動だけ、採点に失敗したら書かない', () => {
  assert.match(WORKFLOW, /^name: Score NOTAM Watch quality$/m);
  assert.match(WORKFLOW, /- cron: '29 2 \* \* \*'/);
  assert.match(WORKFLOW, /concurrency:\n  group: notam-quality\n  cancel-in-progress: false/);
  assert.match(WORKFLOW, /timeout-minutes: 10/);
  assert.doesNotMatch(WORKFLOW, /workflow_run|repository_dispatch|group: notam-collect\b/);
  assert.match(WORKFLOW, /- name: Commit and push the scores\n\s+if: steps\.score\.outputs\.scored == 'true'/);
  assert.match(WORKFLOW, /HEAD:quality\n/);
});

test('quality.yml：初回は quality 枝を作り、2 回目はその上に足す（claude/quality は使わない）', async () => {
  const base = tmp(), bare = path.join(base, 'owner', 'repo.git');
  mkdirSync(path.dirname(bare), {recursive: true});
  git(base, 'init', '-q', '--bare', bare);
  const work = tmp();
  git(work, 'init', '-q', '-b', 'x'); writeFileSync(path.join(work, 'README.md'), 'not quality');
  git(work, 'add', '-A'); git(work, 'commit', '-q', '-m', 'x'); git(work, 'push', '-q', bare, 'HEAD:refs/heads/claude/quality');

  const checkout = stepScript('Check out the quality branch'), commit = stepScript('Commit and push the scores');
  const first = runStep(checkout, {base});
  assert.equal(first.status, 0, first.stderr);
  const dir = first.env.QUALITY_DIR;
  assert.ok(!existsSync(path.join(dir, 'README.md')), 'claude/quality から何も取らない');
  await runQuality({dir, read: site(FIXTURE), now: NOW, config, log: quiet});
  const pushed = runStep(commit, {base, env: {QUALITY_DIR: dir, SCORE_DATE: '2026-12-03', SCORE_STATE: 'ok'}});
  assert.equal(pushed.status, 0, pushed.stderr);
  assert.match(git(bare, 'show', 'refs/heads/quality:history.csv'), /^2026-12-03,/m);

  const second = runStep(checkout, {base});
  assert.equal(second.status, 0, second.stderr);
  await runQuality({dir: second.env.QUALITY_DIR, read: site(FIXTURE), now: NOW + 86400e3, config, log: quiet});
  const again = runStep(commit, {base, env: {QUALITY_DIR: second.env.QUALITY_DIR, SCORE_DATE: '2026-12-04', SCORE_STATE: 'ok'}});
  assert.equal(again.status, 0, again.stderr);
  assert.equal(git(bare, 'rev-list', '--count', 'refs/heads/quality').trim(), '2');
  // 変わりが無ければコミットしない
  const none = runStep(commit, {base, env: {QUALITY_DIR: second.env.QUALITY_DIR, SCORE_DATE: '2026-12-04', SCORE_STATE: 'ok'}});
  assert.match(none.stdout, /No change/);
  assert.equal(git(bare, 'rev-list', '--count', 'refs/heads/quality').trim(), '2');
});
