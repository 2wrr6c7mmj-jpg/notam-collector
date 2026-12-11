// The history-navwarn workflow's branch steps, run against a local bare
// repository standing in for GitHub (as in workflow-branches.test.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';

const ROOT = new URL('..', import.meta.url).pathname;
const WORKFLOW = 'history-navwarn.yml';
const tmp = () => mkdtempSync(path.join(tmpdir(), 'hn-'));
const git = (cwd, ...args) => execFileSync('git', args, {cwd, encoding: 'utf8', env: {...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid'}});
const yml = () => readFileSync(path.join(ROOT, '.github/workflows', WORKFLOW), 'utf8');

function stepScript(name) {
  const lines = yml().split('\n');
  const at = lines.findIndex((l) => l.trim() === `- name: ${name}`);
  assert.ok(at >= 0, name);
  const run = lines.findIndex((l, i) => i > at && /^\s+run: \|$/.test(l));
  const indent = lines[run + 1].match(/^\s*/)[0].length, body = [];
  for (let i = run + 1; i < lines.length && (lines[i].trim() === '' || lines[i].match(/^\s*/)[0].length >= indent); i++) body.push(lines[i].slice(indent));
  return body.join('\n');
}
function remote(branches) {
  const base = tmp(), bare = path.join(base, 'owner', 'repo.git');
  mkdirSync(path.dirname(bare), {recursive: true});
  git(base, 'init', '-q', '--bare', bare);
  for (const [branch, files] of Object.entries(branches)) {
    const work = tmp();
    git(work, 'init', '-q', '-b', 'x');
    for (const [file, content] of Object.entries(files)) { mkdirSync(path.dirname(path.join(work, file)), {recursive: true}); writeFileSync(path.join(work, file), content); }
    git(work, 'add', '-A'); git(work, 'commit', '-q', '-m', branch); git(work, 'push', '-q', bare, `HEAD:refs/heads/${branch}`);
  }
  return {base, bare};
}
function runStep(script, {base, extraEnv = {}}) {
  const temp = tmp(), envFile = path.join(temp, 'env'), summary = path.join(temp, 'summary');
  writeFileSync(envFile, ''); writeFileSync(summary, '');
  const env = {
    ...process.env, GITHUB_REPOSITORY: 'owner/repo', GITHUB_WORKSPACE: ROOT, RUNNER_TEMP: temp, GITHUB_ENV: envFile, GITHUB_STEP_SUMMARY: summary, GH_TOKEN: 'token',
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: `url.file://${base}/.insteadOf`, GIT_CONFIG_VALUE_0: 'https://github.com/',
    GIT_CONFIG_KEY_1: `url.file://${base}/.insteadOf`, GIT_CONFIG_VALUE_1: 'https://x-access-token:token@github.com/',
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid',
    ...extraEnv,
  };
  const r = spawnSync('bash', ['-e', '-c', script], {cwd: ROOT, env, encoding: 'utf8'});
  const exported = Object.fromEntries(readFileSync(envFile, 'utf8').split('\n').filter(Boolean).map((l) => l.split(/=(.*)/s).slice(0, 2)));
  return {status: r.status, stdout: r.stdout, stderr: r.stderr, env: exported};
}

test('the history-navwarn job: first run starts the branch, later runs add day files only', () => {
  // The aviation history branch is another branch: nothing is taken from it or written to it.
  const {base, bare} = remote({history: {'v1/state.json': '{"next":"aviation"}'}});
  const checkout = stepScript('Check out the history-navwarn branch');
  const stage = stepScript('Stage, and stop unless every other change is a new day file');
  const commit = stepScript('Commit and push (append only)');
  const first = runStep(checkout, {base});
  assert.equal(first.status, 0, first.stderr);
  const dir = first.env.HISTORY_DIR;
  assert.ok(!existsSync(path.join(dir, 'v1/state.json')));
  mkdirSync(path.join(dir, 'v1/china-msa/2026/12'), {recursive: true});
  writeFileSync(path.join(dir, 'v1/china-msa/2026/12/03.ndjson.gz'), 'day1');
  writeFileSync(path.join(dir, 'v1/state.json'), '{"next":"2026-12-02"}\n');
  assert.equal(runStep(stage, {base, extraEnv: {HISTORY_DIR: dir}}).status, 0);
  const pushed = runStep(commit, {base, extraEnv: {HISTORY_DIR: dir}});
  assert.equal(pushed.status, 0, pushed.stderr);
  assert.equal(git(bare, 'show', 'refs/heads/history-navwarn:v1/china-msa/2026/12/03.ndjson.gz'), 'day1');
  assert.match(git(bare, 'log', '-1', '--format=%s', 'refs/heads/history-navwarn'), /Past China MSA warnings down to 2026-12-02/);
  assert.match(git(bare, 'show', 'refs/heads/history-navwarn:README.md'), /^Written by the history-navwarn workflow/);
  assert.equal(git(bare, 'show', 'refs/heads/history:v1/state.json'), '{"next":"aviation"}');
  const second = runStep(checkout, {base});
  const dir2 = second.env.HISTORY_DIR;
  assert.ok(!existsSync(path.join(dir2, 'v1/china-msa/2026/12/03.ndjson.gz')), 'day files stay on the server');
  mkdirSync(path.join(dir2, 'v1/china-msa/2026/12'), {recursive: true});
  writeFileSync(path.join(dir2, 'v1/china-msa/2026/12/02.ndjson.gz'), 'day2');
  writeFileSync(path.join(dir2, 'v1/state.json'), '{"next":"2026-12-01"}\n');
  assert.equal(runStep(stage, {base, extraEnv: {HISTORY_DIR: dir2}}).status, 0);
  assert.equal(runStep(commit, {base, extraEnv: {HISTORY_DIR: dir2}}).status, 0);
  assert.equal(git(bare, 'rev-list', '--count', 'refs/heads/history-navwarn').trim(), '2', 'no force push');
  const third = runStep(checkout, {base});
  const dir3 = third.env.HISTORY_DIR;
  git(dir3, 'sparse-checkout', 'add', '/v1/china-msa/2026/12/03.ndjson.gz');
  writeFileSync(path.join(dir3, 'v1/china-msa/2026/12/03.ndjson.gz'), 'changed');
  const refused = runStep(stage, {base, extraEnv: {HISTORY_DIR: dir3}});
  assert.notEqual(refused.status, 0);
  assert.match(refused.stdout, /may only gain day files/);
  const fourth = runStep(checkout, {base});
  mkdirSync(path.join(fourth.env.HISTORY_DIR, 'v1/aviation/2024/06'), {recursive: true});
  writeFileSync(path.join(fourth.env.HISTORY_DIR, 'v1/aviation/2024/06/01.ndjson.gz'), 'x');
  assert.notEqual(runStep(stage, {base, extraEnv: {HISTORY_DIR: fourth.env.HISTORY_DIR}}).status, 0, 'no aviation files here');
});

test('the history-navwarn job hands over while days are left, and its timeout covers the wait and the reading', () => {
  const text = yml();
  const timeout = Number(text.match(/timeout-minutes: (\d+)/)[1]);
  const minutes = Number(text.match(/--minutes (\d+)/)[1]), waitMax = Number(text.match(/--wait-max (\d+)/)[1]);
  assert.ok(timeout >= waitMax + minutes + 20, `${timeout} < ${waitMax} + ${minutes} + 20`);
  assert.ok(timeout <= 360);
  assert.match(text, /- name: Start the next run\n\s+if: \$\{\{ success\(\) && steps\.read\.outputs\.more == 'true' && vars\.NAVWARN_HISTORY != 'off' \}\}/);
  assert.match(text, /if: github\.ref == 'refs\/heads\/main' && vars\.NAVWARN_HISTORY != 'off'/);
  assert.match(text, /- name: Commit and push \(append only\)\n\s+id: commit\n\s+if: \$\{\{ !cancelled\(\) && steps\.stage\.outcome == 'success' \}\}\n/);
  assert.match(text, /group: navwarn-history\n\s+cancel-in-progress: false/);
  assert.match(text, /actions\/workflows\/history-navwarn\.yml\/dispatches/);
  // The dispatch is tried again before the step fails.
  assert.match(text, /for i in 1 2 3 4; do\n\s+gh api -X POST "repos\/\$\{GITHUB_REPOSITORY\}\/actions\/workflows\/history-navwarn\.yml\/dispatches" -f ref=main && exit 0\n\s+sleep/);
});

test('a run whose days cannot be committed switches the workflow off', () => {
  const text = yml();
  const at = text.indexOf('- name: Switch the workflow off when its days cannot be committed');
  assert.ok(at > text.indexOf('- name: Commit and push (append only)'));
  const step = text.slice(at);
  // Not by a run the chain started: its failure reaches no one.
  assert.match(step, /if: \$\{\{ failure\(\) && \(steps\.stage\.outcome == 'failure' \|\| steps\.commit\.outcome == 'failure'\) && github\.triggering_actor != 'github-actions\[bot\]' \}\}/);
  assert.match(step, /actions\/workflows\/history-navwarn\.yml\/disable/);
  assert.match(text, /- name: Commit and push \(append only\)\n\s+id: commit\n/);
  assert.match(text, /^\s+actions: write$/m);
});

test('a backfill that needs a look fails its runs, so that someone hears of it', async () => {
  const text = yml();
  const at = text.indexOf('- name: Fail while the backfill needs a look');
  assert.ok(at > text.indexOf('- name: Switch the workflow off when its days cannot be committed'));
  const step = text.slice(at);
  assert.match(step, /if: \$\{\{ success\(\) && steps\.read\.outputs\.alert == 'true' \}\}/);
  assert.match(step, /exit 1/);
  // The reading step says alert=true, with the reason, once the stops reach
  // MAX_STOPS, a stop waits for a person, or no day was written for STALE_MS.
  const {bureaus} = await import('../history/cn-msa.mjs');
  const {writeState, MAX_STOPS, STALE_MS} = await import('../history/cn-backfill.mjs');
  const old = new Date(Date.now() - STALE_MS - 3600000).toISOString();
  for (const [count, alert, person, updatedAt, why] of [
    [MAX_STOPS, 'true', false, null, /stopped after \d+ stops in a row: failed: test/],
    [1, 'false', false, null, null],
    [1, 'true', true, null, /waits for a person \(stop 1\): failed: test/],
    [1, 'true', false, old, /no day written since .*failed: test/],
  ]) {
    const dir = tmp(), out = path.join(tmp(), 'out');
    writeFileSync(out, '');
    const ids = bureaus().map((b) => b.id);
    writeState(dir, {
      bureaus: ids, from: '2015-01-01', end: '2026-12-03', next: '2026-12-03',
      lists: Object.fromEntries(ids.map((id) => [id, {page: 0, oldest: null, finished: false, seen: []}])),
      pending: [], recent: {}, skipped: [], unread: {window: '', stops: 0}, days: {}, done: false, ...(updatedAt ? {updatedAt} : {}),
      stopped: {at: new Date().toISOString(), reason: 'failed: test', refused: false, retryNow: false, count, ...(person ? {person: true} : {})},
    });
    const r = spawnSync(process.execPath, ['--no-warnings', '--experimental-transform-types', '--import', path.join(ROOT, 'runtime/register.mjs'), path.join(ROOT, 'history/cn-backfill.mjs'), '--dir', dir, '--output', out], {cwd: ROOT, encoding: 'utf8'});
    assert.equal(r.status, 0, r.stderr);
    const o = readFileSync(out, 'utf8');
    assert.match(o, new RegExp(`^alert=${alert}$`, 'm'));
    if (alert === 'true') assert.match(r.stdout, new RegExp(`::error::Past China MSA warnings need a look: ${why.source}`));
    else assert.doesNotMatch(r.stdout, /::error::/);
  }
});

test('a backfill done switches its workflow off', () => {
  const text = yml();
  const at = text.indexOf('- name: Switch the workflow off once the backfill is done');
  assert.ok(at > text.indexOf('- name: Start the next run'));
  const step = text.slice(at, text.indexOf('- name:', at + 10));
  assert.match(step, /if: \$\{\{ success\(\) && steps\.read\.outputs\.done == 'true' && steps\.read\.outputs\.alert != 'true' \}\}/);
  assert.match(step, /actions\/workflows\/history-navwarn\.yml\/disable/);
});
