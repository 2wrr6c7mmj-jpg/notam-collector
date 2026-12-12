// The workflows' branch checks, run against a local bare repository standing
// in for GitHub (git's url.<base>.insteadOf), with and without the branches.
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, copyFileSync, chmodSync, readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {gzipSync} from 'node:zlib';

const ROOT = new URL('..', import.meta.url).pathname;
const tmp = () => mkdtempSync(path.join(tmpdir(), 'wb-'));
const git = (cwd, ...args) => execFileSync('git', args, {cwd, encoding: 'utf8', env: {...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid'}});

/** The `run: |` block of a named step, as Actions passes it to bash. */
function stepScript(workflow, name, {event = 'workflow_dispatch', ifDue = 'false'} = {}) {
  const lines = readFileSync(path.join(ROOT, '.github/workflows', workflow), 'utf8').split('\n');
  const at = lines.findIndex(l => l.trim() === `- name: ${name}`);
  assert.ok(at >= 0, name);
  const run = lines.findIndex((l, i) => i > at && /^\s+run: \|$/.test(l));
  const indent = lines[run + 1].match(/^\s*/)[0].length, body = [];
  for (let i = run + 1; i < lines.length && (lines[i].trim() === '' || lines[i].match(/^\s*/)[0].length >= indent); i++) body.push(lines[i].slice(indent));
  return body.join('\n').replace(/\$\{\{ github\.event_name \}\}/g, event).replace(/\$\{\{ inputs\.if_due \}\}/g, ifDue);
}
/** A bare repository at <dir>/owner/repo.git with the given branches, each holding the given files. */
function remote(branches) {
  const base = tmp(), bare = path.join(base, 'owner', 'repo.git');
  mkdirSync(path.dirname(bare), {recursive: true});
  git(base, 'init', '-q', '--bare', bare);
  for (const [branch, files] of Object.entries(branches)) pushBranch(bare, branch, files);
  return {base, bare};
}
/** Push a branch holding the given files to a bare repository; returns its commit. */
function pushBranch(bare, branch, files) {
  const work = tmp();
  git(work, 'init', '-q', '-b', 'x');
  for (const [file, content] of Object.entries(files)) { mkdirSync(path.dirname(path.join(work, file)), {recursive: true}); writeFileSync(path.join(work, file), content); }
  git(work, 'add', '-A'); git(work, 'commit', '-q', '-m', branch); git(work, 'push', '-q', bare, `HEAD:refs/heads/${branch}`);
  return git(work, 'rev-parse', 'HEAD').trim();
}
function runStep(script, {base, cwd, extraEnv = {}}) {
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
  const r = spawnSync('bash', ['-e', '-c', script], {cwd, env, encoding: 'utf8'});
  const exported = Object.fromEntries(readFileSync(envFile, 'utf8').split('\n').filter(Boolean).map(l => l.split(/=(.*)/s).slice(0, 2)));
  return {status: r.status, stdout: r.stdout, stderr: r.stderr, env: exported, temp};
}

test('has-branch matches the whole branch name only', () => {
  const {base, bare} = remote({'claude/hydropac-mirror': {a: '1'}, data: {a: '1'}, 'claude/data': {a: '1'}});
  const has = name => spawnSync(path.join(ROOT, 'tools/has-branch.sh'), [bare, name]).status;
  assert.equal(has('hydropac-mirror'), 1, 'claude/hydropac-mirror is not hydropac-mirror');
  assert.equal(has('data'), 0);
  assert.equal(has('archive'), 1);
  assert.equal(spawnSync(path.join(ROOT, 'tools/has-branch.sh'), [path.join(base, 'missing.git'), 'data']).status, 2, 'a remote that cannot be listed');
  // The tail match this replaces would have found it.
  assert.equal(spawnSync('git', ['ls-remote', '--exit-code', '--heads', bare, 'hydropac-mirror']).status, 0);
});

test('the mirror job: first run without the branch, second run with it', () => {
  const {base, bare} = remote({'claude/hydropac-mirror': {'README.md': 'not the copy'}});
  const checkout = stepScript('hydropac-mirror.yml', 'Check out the copy');
  const commit = stepScript('hydropac-mirror.yml', 'Commit a changed copy or attempt count');
  // First run: no hydropac-mirror branch yet (only claude/hydropac-mirror).
  const first = runStep(checkout, {base, cwd: ROOT});
  assert.equal(first.status, 0, first.stderr);
  const dir = first.env.MIRROR_DIR;
  assert.ok(!existsSync(path.join(dir, 'README.md')), 'nothing was taken from claude/hydropac-mirror');
  writeFileSync(path.join(dir, 'meta.json'), '{"n":1}\n');
  const pushed = runStep(commit, {base, cwd: ROOT, extraEnv: {MIRROR_DIR: dir}});
  assert.equal(pushed.status, 0, pushed.stderr);
  assert.match(git(bare, 'show', 'refs/heads/hydropac-mirror:meta.json'), /"n":1/);
  // Second run: the branch exists and is checked out; a change is a new commit on it.
  const second = runStep(checkout, {base, cwd: ROOT});
  assert.equal(second.status, 0, second.stderr);
  const dir2 = second.env.MIRROR_DIR;
  assert.equal(readFileSync(path.join(dir2, 'meta.json'), 'utf8'), '{"n":1}\n');
  writeFileSync(path.join(dir2, 'meta.json'), '{"n":2}\n');
  const again = runStep(commit, {base, cwd: ROOT, extraEnv: {MIRROR_DIR: dir2}});
  assert.equal(again.status, 0, again.stderr);
  assert.equal(git(bare, 'rev-list', '--count', 'refs/heads/hydropac-mirror').trim(), '2', 'no force push: history grows');
  // Unchanged: nothing is committed.
  const third = runStep(checkout, {base, cwd: ROOT});
  assert.match(runStep(commit, {base, cwd: ROOT, extraEnv: {MIRROR_DIR: third.env.MIRROR_DIR}}).stdout, /Nothing changed/);
  // A remote that cannot be listed stops the job.
  assert.notEqual(runStep(checkout, {base: path.join(base, 'nowhere'), cwd: ROOT}).status, 0);
});

test('the collector: data and the copy are taken by their exact names', () => {
  // Actions runs the step in the repository's checkout.
  const work = tmp();
  git(work, 'init', '-q');
  mkdirSync(path.join(work, 'tools')); mkdirSync(path.join(work, 'taiwan-notice'));
  copyFileSync(path.join(ROOT, 'tools/has-branch.sh'), path.join(work, 'tools/has-branch.sh')); chmodSync(path.join(work, 'tools/has-branch.sh'), 0o755);
  copyFileSync(path.join(ROOT, 'taiwan-notice/ledger-seed.json'), path.join(work, 'taiwan-notice/ledger-seed.json'));
  const restore = stepScript('collect.yml', 'Restore saved state from the data branch');
  const data = {'state/notam.sqlite': 'saved state', 'public/api/tw-firing-ledger.json': JSON.stringify({notices: []})};
  // Only claude/hydropac-mirror and claude/data: neither is taken.
  let r = remote({'claude/hydropac-mirror': {'DailyMemPAC.txt': 'x', 'meta.json': '{}'}, 'claude/data': data});
  let out = runStep(restore, {base: r.base, cwd: work});
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /No data branch yet/);
  assert.ok(!existsSync(path.join(work, 'state/notam.sqlite')));
  assert.ok(!existsSync(path.join(work, 'state/hydropac-mirror')));
  // Both present.
  r = remote({data, 'hydropac-mirror': {'DailyMemPAC.txt': 'HYDROPAC IN FORCE', 'meta.json': '{"schemaVersion":1}'}});
  out = runStep(restore, {base: r.base, cwd: work});
  assert.equal(out.status, 0, out.stderr);
  assert.equal(readFileSync(path.join(work, 'state/notam.sqlite'), 'utf8'), 'saved state');
  assert.equal(readFileSync(path.join(work, 'state/hydropac-mirror/DailyMemPAC.txt'), 'utf8'), 'HYDROPAC IN FORCE');
  // Branches that cannot be listed: stop rather than start from an empty store.
  const empty = tmp(); git(empty, 'init', '-q');
  out = runStep(restore, {base: path.join(r.base, 'nowhere'), cwd: empty});
  assert.notEqual(out.status, 0);
});

test('the collection skips a covered slot when the clock started it (if_due), not when started by hand', () => {
  const work = tmp();
  git(work, 'init', '-q');
  mkdirSync(path.join(work, 'tools')); mkdirSync(path.join(work, 'taiwan-notice'));
  copyFileSync(path.join(ROOT, 'tools/has-branch.sh'), path.join(work, 'tools/has-branch.sh')); chmodSync(path.join(work, 'tools/has-branch.sh'), 0o755);
  copyFileSync(path.join(ROOT, 'taiwan-notice/ledger-seed.json'), path.join(work, 'taiwan-notice/ledger-seed.json'));
  const r = remote({data: {'state/notam.sqlite': 'saved state'}}); // committed just now
  const skipped = runStep(stepScript('collect.yml', 'Restore saved state from the data branch', {ifDue: 'true'}), {base: r.base, cwd: work});
  assert.equal(skipped.status, 0, skipped.stderr);
  assert.equal(skipped.env.SKIP, '1');
  const scheduled = runStep(stepScript('collect.yml', 'Restore saved state from the data branch', {event: 'schedule', ifDue: ''}), {base: r.base, cwd: work});
  assert.equal(scheduled.env.SKIP, '1');
  const byHand = runStep(stepScript('collect.yml', 'Restore saved state from the data branch'), {base: r.base, cwd: work});
  assert.equal(byHand.status, 0, byHand.stderr);
  assert.equal(byHand.env.SKIP, undefined);
});

test('the Russian AIP job: first run without the aip-ru branch, then on it; never claude/aip-ru', () => {
  const {base, bare} = remote({'claude/aip-ru': {'ru-aip.json': 'not the extract'}});
  const checkout = stepScript('aip-ru.yml', 'Check out the saved extract');
  const commit = stepScript('aip-ru.yml', 'Commit a changed extract or cycle');
  const first = runStep(checkout, {base, cwd: ROOT});
  assert.equal(first.status, 0, first.stderr);
  const dir = first.env.AIP_DIR;
  assert.ok(!existsSync(path.join(dir, 'ru-aip.json')), 'nothing was taken from claude/aip-ru');
  writeFileSync(path.join(dir, 'ru-aip.json'), '{"n":1}\n');
  assert.equal(runStep(commit, {base, cwd: ROOT, extraEnv: {AIP_DIR: dir}}).status, 0);
  assert.match(git(bare, 'show', 'refs/heads/aip-ru:ru-aip.json'), /"n":1/);
  assert.match(git(bare, 'show', 'refs/heads/aip-ru:README.md'), /^Written by the aip-ru workflow only/);
  const second = runStep(checkout, {base, cwd: ROOT});
  assert.equal(readFileSync(path.join(second.env.AIP_DIR, 'ru-aip.json'), 'utf8'), '{"n":1}\n');
  assert.match(runStep(commit, {base, cwd: ROOT, extraEnv: {AIP_DIR: second.env.AIP_DIR}}).stdout, /Nothing changed/);
  assert.notEqual(runStep(checkout, {base: path.join(base, 'nowhere'), cwd: ROOT}).status, 0);
});

test('the Russian AIP job: a failed read fails its step despite the tee, and the commit step still runs', () => {
  const read = stepScript('aip-ru.yml', 'Read and check the documents');
  assert.match(read, /^# A failed read must fail the step/m);
  const env = {AIP_DIR: tmp(), FORCE: '', ACCEPT_DROP: ''};
  const as = cmd => runStep(read.replace('python3 aip-ru/update.py', cmd), {base: tmp(), cwd: ROOT, extraEnv: env});
  assert.notEqual(as('false').status, 0, 'update.py exiting 1 fails the step');
  assert.equal(as('true').status, 0);
  const yml = readFileSync(path.join(ROOT, '.github/workflows/aip-ru.yml'), 'utf8');
  assert.match(yml, /- name: Commit a changed extract or cycle\n(?:\s+#.*\n)*\s+if: always\(\) && steps\.due\.outputs\.due == 'true'/);
});

test('the history job: first run starts the branch, later runs add day files only', () => {
  const {base, bare} = remote({'claude/history': {'v1/state.json': '{"next":"x"}'}});
  const checkout = stepScript('history.yml', 'Check out the history branch');
  const stage = stepScript('history.yml', 'Stage, and stop unless every other change is a new day file');
  const commit = stepScript('history.yml', 'Commit and push (append only)');
  const first = runStep(checkout, {base, cwd: ROOT});
  assert.equal(first.status, 0, first.stderr);
  const dir = first.env.HISTORY_DIR;
  assert.ok(!existsSync(path.join(dir, 'v1/state.json')), 'nothing was taken from claude/history');
  mkdirSync(path.join(dir, 'v1/aviation/2024/06'), {recursive: true});
  writeFileSync(path.join(dir, 'v1/aviation/2024/06/01.ndjson.gz'), 'day1');
  writeFileSync(path.join(dir, 'v1/state.json'), '{"next":"2024-06-02"}\n');
  const env = {HISTORY_DIR: dir};
  assert.equal(runStep(stage, {base, cwd: ROOT, extraEnv: env}).status, 0);
  const pushed = runStep(commit, {base, cwd: ROOT, extraEnv: env});
  assert.equal(pushed.status, 0, pushed.stderr);
  assert.equal(git(bare, 'show', 'refs/heads/history:v1/aviation/2024/06/01.ndjson.gz'), 'day1');
  assert.match(git(bare, 'log', '-1', '--format=%s', 'refs/heads/history'), /Past NOTAMs up to 2024-06-02/);
  assert.match(git(bare, 'show', 'refs/heads/history:README.md'), /^Written by the history workflow/);
  // Second run: only the state and README are checked out; a new day is added.
  const second = runStep(checkout, {base, cwd: ROOT});
  assert.equal(second.status, 0, second.stderr);
  const dir2 = second.env.HISTORY_DIR;
  assert.ok(!existsSync(path.join(dir2, 'v1/aviation/2024/06/01.ndjson.gz')), 'day files stay on the server');
  assert.match(readFileSync(path.join(dir2, 'v1/state.json'), 'utf8'), /2024-06-02/);
  mkdirSync(path.join(dir2, 'v1/aviation/2024/06'), {recursive: true});
  writeFileSync(path.join(dir2, 'v1/aviation/2024/06/02.ndjson.gz'), 'day2');
  writeFileSync(path.join(dir2, 'v1/state.json'), '{"next":"2024-06-03"}\n');
  assert.equal(runStep(stage, {base, cwd: ROOT, extraEnv: {HISTORY_DIR: dir2}}).status, 0);
  assert.equal(runStep(commit, {base, cwd: ROOT, extraEnv: {HISTORY_DIR: dir2}}).status, 0);
  assert.equal(git(bare, 'rev-list', '--count', 'refs/heads/history').trim(), '2', 'no force push: history grows');
  assert.equal(git(bare, 'show', 'refs/heads/history:v1/aviation/2024/06/01.ndjson.gz'), 'day1', 'the first day is kept');
  // A run that would rewrite a day file, or add anything else, is refused.
  const third = runStep(checkout, {base, cwd: ROOT});
  const dir3 = third.env.HISTORY_DIR;
  git(dir3, 'sparse-checkout', 'add', '/v1/aviation/2024/06/01.ndjson.gz');
  writeFileSync(path.join(dir3, 'v1/aviation/2024/06/01.ndjson.gz'), 'changed');
  const refused = runStep(stage, {base, cwd: ROOT, extraEnv: {HISTORY_DIR: dir3}});
  assert.notEqual(refused.status, 0);
  assert.match(refused.stdout, /may only gain day files/);
  const fourth = runStep(checkout, {base, cwd: ROOT});
  writeFileSync(path.join(fourth.env.HISTORY_DIR, 'other.txt'), 'x');
  assert.notEqual(runStep(stage, {base, cwd: ROOT, extraEnv: {HISTORY_DIR: fourth.env.HISTORY_DIR}}).status, 0);
  // Nothing new: nothing is committed.
  const fifth = runStep(checkout, {base, cwd: ROOT});
  assert.equal(runStep(stage, {base, cwd: ROOT, extraEnv: {HISTORY_DIR: fifth.env.HISTORY_DIR}}).status, 0);
  assert.match(runStep(commit, {base, cwd: ROOT, extraEnv: {HISTORY_DIR: fifth.env.HISTORY_DIR}}).stdout, /Nothing changed/);
  assert.notEqual(runStep(checkout, {base: path.join(base, 'nowhere'), cwd: ROOT}).status, 0);
});

test('the history job hands over while days are left, and its timeout covers the wait and the reading', () => {
  const yml = readFileSync(path.join(ROOT, '.github/workflows/history.yml'), 'utf8');
  const timeout = Number(yml.match(/timeout-minutes: (\d+)/)[1]);
  const minutes = Number(yml.match(/--minutes (\d+)/)[1]), waitMax = Number(yml.match(/--wait-max (\d+)/)[1]);
  assert.ok(timeout >= waitMax + minutes + 20, `${timeout} < ${waitMax} + ${minutes} + 20`);
  assert.ok(timeout <= 360, 'the job limit is 6 hours');
  assert.match(yml, /- name: Start the next run\n(?:\s+#.*\n)*\s+if: \$\{\{ success\(\) && steps\.read\.outputs\.more == 'true' && vars\.NOTAM_HISTORY != 'off' \}\}/);
  assert.match(yml, /if: github\.ref == 'refs\/heads\/main' && vars\.NOTAM_HISTORY != 'off'/);
  // A change the check refused is staged already: the commit runs only after the check passed.
  assert.match(yml, /- name: Stage, and stop unless every other change is a new day file\n\s+id: stage\n/);
  assert.match(yml, /- name: Commit and push \(append only\)\n\s+if: \$\{\{ !cancelled\(\) && steps\.stage\.outcome == 'success' \}\}\n/);
  assert.match(yml, /group: notam-history\n\s+cancel-in-progress: false/);
});

// The past points as snapshots: history-replay-src.yml plans the chunks from
// the history state and the archive's first point; history-view.yml records
// into history-view (first run without the branch, then on it, only adding).
const replayWorld = () => import('./history-replay-world.mjs');
const outputs = file => Object.fromEntries(readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => l.split(/=(.*)/s).slice(0, 2)));
/** The files of a directory, by relative path, for a branch of the stand-in remote. */
function filesOf(dir) {
  const out = {};
  for (const f of readdirSync(dir, {recursive: true, withFileTypes: true}))
    if (f.isFile()) out[path.relative(dir, path.join(f.parentPath ?? f.path, f.name))] = readFileSync(path.join(f.parentPath ?? f.path, f.name));
  return out;
}

test('the source items job: the chunks are planned from the history state and the archive', async () => {
  const w = (await replayWorld()).world();
  const {base} = remote({history: filesOf(w.history), archive: {'v1/latest.json': JSON.stringify({firstBuildAt: '2024-06-02T11:14:34.483Z'})}});
  const temp = tmp(), output = path.join(temp, 'output');
  writeFileSync(output, '');
  const read = runStep(stepScript('history-replay-src.yml', 'Read the history state and the archive\'s first point'), {base, cwd: ROOT, extraEnv: {RUNNER_TEMP: temp, GITHUB_OUTPUT: output}});
  assert.equal(read.status, 0, read.stderr);
  assert.match(outputs(output).history, /^[a-f0-9]{40}$/);
  const plan = runStep(stepScript('history-replay-src.yml', 'Plan the chunks'), {base, cwd: ROOT, extraEnv: {RUNNER_TEMP: temp, GITHUB_OUTPUT: output, EVERY: '2', CHUNK_DAYS: '2'}});
  assert.equal(plan.status, 0, plan.stderr);
  const out = outputs(output);
  assert.equal(out.until, '2024-06-02T11:14:34.483Z');
  assert.deepEqual(JSON.parse(out.chunks).map(c => [c.from, c.to, c.points]), [['2024-05-30', '2024-06-01', 24], ['2024-06-01', '2024-06-03', 18]]);
  // The chunks written (as the matrix would) are sealed against the plan and the history commit read.
  const {emit} = await import('../history/replay-emit.mjs');
  const {buildIndex} = await import('../history/replay-src.mjs');
  const {rows} = await replayWorld();
  const index = buildIndex(rows), merged = path.join(temp, 'replay-src');
  for (const c of JSON.parse(out.chunks))
    emit({index, from: Date.parse(`${c.from}T00:00:00Z`), until: Math.min(Date.parse(`${c.to}T00:00:00Z`), Date.parse(out.until)), out: merged, extra: {collector: 'a'.repeat(40), history: out.history}});
  const seal = runStep(stepScript('history-replay-src.yml', 'Check the chunks and write replay-src.json'), {base, cwd: ROOT, extraEnv: {RUNNER_TEMP: temp, HISTORY: out.history, CHUNKS: out.chunks, EVERY: '2'}});
  assert.equal(seal.status, 0, seal.stdout + seal.stderr);
  assert.equal(JSON.parse(readFileSync(path.join(merged, 'replay-src.json'), 'utf8')).history, out.history);
  // A chunk missing: the seal stops.
  const partial = path.join(tmp(), 'replay-src');
  const first = JSON.parse(out.chunks)[0];
  emit({index, from: Date.parse(`${first.from}T00:00:00Z`), until: Date.parse(`${first.to}T00:00:00Z`), out: partial, extra: {collector: 'a'.repeat(40), history: out.history}});
  const short = runStep(stepScript('history-replay-src.yml', 'Check the chunks and write replay-src.json'), {base, cwd: ROOT, extraEnv: {RUNNER_TEMP: path.dirname(partial), HISTORY: out.history, CHUNKS: out.chunks, EVERY: '2'}});
  assert.notEqual(short.status, 0);
  assert.match(short.stdout, /::error::The source items cannot be sealed/);
  // A chunk size that plans nothing: the plan stops (0 or more than 256 chunks too: history-replay-record.test.mjs).
  const many = runStep(stepScript('history-replay-src.yml', 'Plan the chunks'), {base, cwd: ROOT, extraEnv: {RUNNER_TEMP: temp, GITHUB_OUTPUT: path.join(temp, 'o2'), EVERY: '2', CHUNK_DAYS: '0'}});
  assert.notEqual(many.status, 0);
  // Without the archive branch the run stops.
  const none = remote({history: filesOf(w.history)});
  assert.notEqual(runStep(stepScript('history-replay-src.yml', 'Read the history state and the archive\'s first point'), {base: none.base, cwd: ROOT, extraEnv: {RUNNER_TEMP: tmp(), GITHUB_OUTPUT: output}}).status, 0);
  // While the history branch is being read: the plan stops.
  const reading = {...filesOf(w.history), 'v1/state.json': JSON.stringify({...w.state, done: false})};
  const r2 = remote({history: reading, archive: {'v1/latest.json': JSON.stringify({firstBuildAt: '2024-06-02T11:14:34.483Z'})}});
  const temp2 = tmp(), output2 = path.join(temp2, 'output');
  writeFileSync(output2, '');
  assert.equal(runStep(stepScript('history-replay-src.yml', 'Read the history state and the archive\'s first point'), {base: r2.base, cwd: ROOT, extraEnv: {RUNNER_TEMP: temp2, GITHUB_OUTPUT: output2}}).status, 0);
  const stopped = runStep(stepScript('history-replay-src.yml', 'Plan the chunks'), {base: r2.base, cwd: ROOT, extraEnv: {RUNNER_TEMP: temp2, GITHUB_OUTPUT: output2, EVERY: '2', CHUNK_DAYS: '2'}});
  assert.notEqual(stopped.status, 0);
  assert.match(stopped.stdout, /::error::The history branch is not read to its end yet/);
  assert.doesNotMatch(readFileSync(output2, 'utf8'), /chunks=/);
  const yml = readFileSync(path.join(ROOT, '.github/workflows/history-replay-src.yml'), 'utf8');
  assert.match(yml, /group: notam-history-replay-src\n/);
  assert.match(yml, /fail-fast: true/);
  assert.match(yml, /max-parallel: 4\n/);
  assert.match(yml, /options: \['2'\]\n/);
  assert.doesNotMatch(yml, /約8分|about 8 minutes/);
  assert.match(yml, /seal:\n\s+needs: \[plan, emit\]/);
  assert.doesNotMatch(yml, /contents: write|git push/, 'nothing is pushed');
  for (const file of ['history-replay-src.yml', 'history-view.yml'])
    for (const line of readFileSync(path.join(ROOT, '.github/workflows', file), 'utf8').split('\n').filter(l => /npm install/.test(l)))
      assert.match(line, /--ignore-scripts/, `${file}: ${line.trim()}`);
});

/** The remote of the history-view job: history, archive, and history-compiled sealed from the history commit there. */
async function viewRemote(w, compiled = w.compiled) {
  const {writeSource} = await replayWorld();
  const r = remote({history: filesOf(w.history), archive: {'v1/latest.json': JSON.stringify({firstBuildAt: '2024-06-02T11:14:34.483Z'})}, 'claude/history-view': {'v1/latest.json': '{}'}});
  const history = git(r.bare, 'rev-parse', 'refs/heads/history').trim();
  writeSource(compiled, {history});
  pushBranch(r.bare, 'history-compiled', filesOf(compiled));
  return {...r, history};
}
const VIEW_STEPS = {
  inputs: 'Check out the branches read',
  checkout: 'Check out the history-view branch',
  left: 'Count the points left',
  take: 'Check out history-compiled and the history rows',
  record: 'Record past points',
  stage: 'Stage, and stop unless every other change is a new file',
  commit: 'Commit and push (append only)',
  fail: 'Fail the run where the recording stopped',
};
/** The steps of one history-view run up to the recording; returns what they gave. */
function viewRun(base) {
  const temp = tmp(), output = path.join(temp, 'output');
  writeFileSync(output, '');
  const run = (name, env = {}) => runStep(stepScript('history-view.yml', VIEW_STEPS[name]), {base, cwd: ROOT, extraEnv: {RUNNER_TEMP: temp, GITHUB_OUTPUT: output, ...env}});
  const a = run('inputs');
  assert.equal(a.status, 0, a.stderr);
  if (outputs(output).ready !== 'true') return {temp, output, run, ready: false};
  const b = run('checkout');
  assert.equal(b.status, 0, b.stderr);
  const view = b.env.VIEW_DIR;
  const c = run('left', {VIEW_DIR: view});
  assert.equal(c.status, 0, c.stdout + c.stderr);
  const go = outputs(output).go === 'true';
  if (go) {
    const d = run('take');
    assert.equal(d.status, 0, d.stderr);
  }
  return {temp, output, run, ready: true, view, go, left: c};
}

test('the history-view job: nothing without history-compiled, then the first run starts the branch, later runs only add, and nothing is taken once all is recorded', async () => {
  const {world} = await replayWorld();
  const {recordPoints} = await import('../history/replay-record.mjs');
  const {commitOf} = await import('../history/replay-emit.mjs');
  const {latest, rebuild} = await import('../archive/store.mjs');
  const w = world();
  // No history-compiled yet: the run does nothing.
  let r = remote({history: filesOf(w.history), archive: {'v1/latest.json': JSON.stringify({firstBuildAt: '2024-06-02T11:14:34.483Z'})}});
  let one = viewRun(r.base);
  assert.equal(one.ready, false);
  assert.equal(outputs(one.output).ready, 'false');
  // With it: the branches are checked out, and the first run starts history-view.
  r = await viewRemote(w);
  const pass = (to) => {
    const run = viewRun(r.base);
    assert.ok(run.ready && run.go);
    assert.ok(existsSync(path.join(run.temp, 'compiled', 'v1', 'replay-src.json')));
    assert.ok(existsSync(path.join(run.temp, 'history', 'v1', 'aviation')), 'the rows are checked out');
    const historyCommit = commitOf(path.join(run.temp, 'history'));
    assert.equal(historyCommit, r.history);
    const out = recordPoints({view: run.view, index: w.index, state: JSON.parse(readFileSync(path.join(run.temp, 'history', 'v1', 'state.json'), 'utf8')),
      archiveFirstBuildAt: JSON.parse(readFileSync(path.join(run.temp, 'archive', 'v1', 'latest.json'), 'utf8')).firstBuildAt,
      compiledDir: path.join(run.temp, 'compiled'), collector: 'a'.repeat(40), historyCommit, to});
    const c = run.run('stage', {VIEW_DIR: run.view});
    assert.equal(c.status, 0, c.stdout + c.stderr);
    assert.match(c.stdout, /The indexes only gained rows/);
    const d = run.run('commit', {VIEW_DIR: run.view, LAST: out.last});
    assert.equal(d.status, 0, d.stderr);
    return {view: run.view, out, temp: run.temp};
  };
  const first = pass(Date.parse('2024-05-31T00:00:00Z'));
  assert.equal(first.out.recorded, 12);
  assert.match(git(r.bare, 'log', '-1', '--format=%s', 'refs/heads/history-view'), /^Past points up to 2024-05-30T23:00:00.000Z\n$/);
  assert.match(git(r.bare, 'show', 'refs/heads/history-view:README.md'), /^# NOTAM Watch: past points replayed/);
  // The second run: only the indexes, the newest point and its files are checked out; it goes on from there.
  const second = pass(Infinity);
  assert.equal(second.out.left, 0);
  assert.equal(git(r.bare, 'rev-list', '--count', 'refs/heads/history-view').trim(), '2', 'no force push: history grows');
  // Every point rebuilds from a whole clone of the branch.
  const whole = tmp();
  git(whole, 'clone', '-q', '--branch', 'history-view', r.bare, 'v');
  const dir = path.join(whole, 'v');
  assert.equal(latest(dir).buildAt, '2024-06-02T11:00:00.000Z');
  assert.equal(latest(dir).firstBuildAt, '2024-05-30T01:00:00.000Z');
  for (const f of readdirSync(path.join(dir, 'v1', 'index'), {recursive: true}).filter(f => f.endsWith('.json')))
    for (const p of JSON.parse(readFileSync(path.join(dir, 'v1', 'index', f), 'utf8')).points) rebuild(dir, p.point);
  // All recorded: the run ends before taking history-compiled and the rows.
  const done = viewRun(r.base);
  assert.equal(done.go, false);
  assert.match(done.left.stdout, /::notice::Every past point is recorded/);
  assert.ok(!existsSync(path.join(done.temp, 'compiled')), 'history-compiled is not taken');
  assert.ok(!existsSync(path.join(done.temp, 'history', 'v1', 'aviation')), 'the rows are not taken');
  // A run that would change a written point is refused.
  const pointFiles = readdirSync(path.join(done.view, 'v1', 'points'), {recursive: true}).filter(f => f.endsWith('.json'));
  assert.ok(pointFiles.length <= 2, 'only the newest point and its full point are checked out');
  const top = JSON.parse(readFileSync(path.join(done.view, 'v1', 'latest.json'), 'utf8')).point;
  writeFileSync(path.join(done.view, 'v1', top), '{}');
  const refused = done.run('stage', {VIEW_DIR: done.view});
  assert.notEqual(refused.status, 0);
  assert.match(refused.stdout, /may only gain files/);
  // While the history branch is being read: the run stops before taking anything.
  const reading = remote({history: {...filesOf(w.history), 'v1/state.json': JSON.stringify({...w.state, done: false})}, archive: {'v1/latest.json': JSON.stringify({firstBuildAt: '2024-06-02T11:14:34.483Z'})}, 'history-compiled': filesOf(w.compiled)});
  const temp = tmp(), output = path.join(temp, 'output');
  writeFileSync(output, '');
  const step = name => runStep(stepScript('history-view.yml', VIEW_STEPS[name]), {base: reading.base, cwd: ROOT, extraEnv: {RUNNER_TEMP: temp, GITHUB_OUTPUT: output, VIEW_DIR: path.join(temp, 'view')}});
  assert.equal(step('inputs').status, 0);
  assert.equal(step('checkout').status, 0);
  const notRead = step('left');
  assert.notEqual(notRead.status, 0);
  assert.match(notRead.stdout, /::error::The history branch is not read to its end yet/);
});

test('the history-view job: a stop pushes the points recorded before it, fails the run and starts no next run', async () => {
  const {world, compile, tmp: wtmp} = await replayWorld();
  const {latest} = await import('../archive/store.mjs');
  const {gunzipSync, gzipSync} = await import('node:zlib');
  const {createHash} = await import('node:crypto');
  const w = world();
  // history-compiled lacking one item of a later day.
  const lacking = wtmp('wb-lacking-');
  compile(w.src, lacking);
  const m = JSON.parse(readFileSync(path.join(lacking, 'v1', 'manifest.json'), 'utf8'));
  const row = m.outputs.findLast(o => o.lines > 0);
  const file = path.join(lacking, 'v1', row.path);
  const kept = gunzipSync(readFileSync(file)).toString().split('\n').filter(Boolean).slice(1).map(l => l + '\n').join('');
  writeFileSync(file, gzipSync(kept));
  const hash = d => createHash('sha256').update(d).digest('hex');
  Object.assign(row, {sha256: hash(readFileSync(file)), ndjsonSha256: hash(kept), lines: row.lines - 1});
  m.items--;
  writeFileSync(path.join(lacking, 'v1', 'manifest.json'), JSON.stringify(m));
  const r = await viewRemote(w, lacking);
  const run = viewRun(r.base);
  assert.ok(run.go);
  const rec = run.run('record', {VIEW_DIR: run.view, GITHUB_SHA: 'a'.repeat(40)});
  assert.equal(rec.status, 0, rec.stdout + rec.stderr);
  assert.match(rec.stdout, /^::error::2024-06-0\dT\d\d:00:00\.000Z: 1 source items are not in history-compiled%0A/m);
  const out = outputs(run.output);
  assert.equal(out.stopped, 'true');
  assert.equal(out.more, 'false');
  assert.ok(Number(out.recorded) > 0);
  // The points before the stop are checked and pushed.
  const c = run.run('stage', {VIEW_DIR: run.view});
  assert.equal(c.status, 0, c.stdout + c.stderr);
  const d = run.run('commit', {VIEW_DIR: run.view, LAST: out.last});
  assert.equal(d.status, 0, d.stderr);
  const pushed = tmp();
  git(pushed, 'clone', '-q', '--branch', 'history-view', r.bare, 'v');
  assert.equal(latest(path.join(pushed, 'v')).buildAt, out.last);
  // Then the run fails, and no next run is started.
  const fail = run.run('fail', {REASON: out.reason, LAST: out.last});
  assert.equal(fail.status, 1);
  assert.match(fail.stdout, new RegExp(`^::error::Recording stopped \\(.*not in history-compiled\\)\\. Points up to ${out.last.replaceAll('.', '\\.')} are on history-view; no next run\\. Set NOTAM_HISTORY_VIEW to off`, 'm'));
  const yml = readFileSync(path.join(ROOT, '.github/workflows/history-view.yml'), 'utf8');
  assert.match(yml, /- name: Fail the run where the recording stopped\n\s+if: steps\.record\.outputs\.stopped == 'true'\n/);
  assert.ok(yml.indexOf('- name: Fail the run where the recording stopped') > yml.indexOf('- name: Commit and push (append only)'), 'after the push');
  // Refused before anything (the history checkout at another commit): exit 1, nothing to push.
  const moved = await viewRemote(w);
  const work = tmp();
  git(work, 'clone', '-q', '--branch', 'history', moved.bare, 'h');
  writeFileSync(path.join(work, 'h', 'note'), 'x');
  git(path.join(work, 'h'), 'add', '-A');
  git(path.join(work, 'h'), 'commit', '-qm', 'another');
  git(path.join(work, 'h'), 'push', '-q', 'origin', 'history');
  const run2 = viewRun(moved.base);
  const rec2 = run2.run('record', {VIEW_DIR: run2.view, GITHUB_SHA: 'a'.repeat(40)});
  assert.equal(rec2.status, 1);
  assert.match(rec2.stdout, /::error::history-compiled was made from history [a-f0-9]{40}, this checkout is at [a-f0-9]{40}/);
  assert.equal(outputs(run2.output).recorded, undefined);
});

test('the history-view job hands over while points are left, can be stopped, and has its own concurrency group', () => {
  const yml = readFileSync(path.join(ROOT, '.github/workflows/history-view.yml'), 'utf8');
  const timeout = Number(yml.match(/timeout-minutes: (\d+)/)[1]), minutes = Number(yml.match(/--minutes (\d+)/)[1]);
  assert.ok(timeout >= minutes + 20 && timeout <= 360, `${timeout} vs ${minutes}`);
  assert.match(yml, /if: github\.ref == 'refs\/heads\/main' && vars\.NOTAM_HISTORY_VIEW != 'off'/);
  assert.match(yml, /- name: Start the next run\n(?:\s+#.*\n)*\s+if: \$\{\{ success\(\) && steps\.record\.outputs\.more == 'true' && steps\.record\.outputs\.stopped != 'true' && vars\.NOTAM_HISTORY_VIEW != 'off' \}\}/);
  assert.match(yml, /- name: Check out history-compiled and the history rows\n\s+if: steps\.left\.outputs\.go == 'true'\n/);
  assert.match(yml, /workflows\/history-view\.yml\/dispatches/);
  assert.match(yml, /- name: Commit and push \(append only\)\n\s+if: steps\.stage\.outcome == 'success'\n/);
  assert.match(yml, /group: notam-history-view\n\s+cancel-in-progress: false/);
  for (const other of ['archive.yml', 'history.yml']) {
    const group = readFileSync(path.join(ROOT, '.github/workflows', other), 'utf8').match(/group: (\S+)/)[1];
    assert.notEqual(group, 'notam-history-view');
  }
  assert.match(yml, /--collector "\$GITHUB_SHA"/);
});

// similar.yml builds the similar-warnings index into the similar branch:
// the first run starts it, a scheduled run soon after does nothing, and a
// run that changes no row commits nothing.
test('the similar job: first run starts the branch, a scheduled run within 20 hours ends at once, an unchanged build commits nothing', () => {
  const day = JSON.stringify({status: 'read', kind: 'notice', bureau: '上海海事局', url: 'https://www.msa.gov.cn/x/1.html', title: '实弹射击 — 沪航警1/26', publication: {date: '2026-03-01'}, text: '在30-30.00N 122-30.00E、30-30.00N 123-00.00E、31-00.00N 123-00.00E连线范围内实弹射击。'}) + '\n';
  const {base, bare} = remote({'history-navwarn': {'v1/state.json': '{"next":"2026-02-28","done":false}', 'v1/china-msa/2026/03/01.ndjson.gz': gzipSync(day)}, 'claude/similar': {'README.md': 'not it'}});
  const steps = ['Check out the similar branch', 'Check out the branches read', 'Build the index', 'Commit and push'].map(n => stepScript('similar.yml', n));
  const runAll = (event) => {
    const temp = tmp(), output = path.join(temp, 'output');
    writeFileSync(output, '');
    const out = {};
    let env = {};
    for (const [i, script] of steps.entries()) {
      const r = runStep(script, {base, cwd: ROOT, extraEnv: {RUNNER_TEMP: temp, GITHUB_OUTPUT: output, GITHUB_SHA: 'abc', EVENT: event, ARGS: out.args || '', ...env}});
      assert.equal(r.status, 0, `${i}: ${r.stderr}${r.stdout}`);
      env = {...env, ...r.env};
      Object.assign(out, Object.fromEntries(readFileSync(output, 'utf8').split('\n').filter(Boolean).map(l => l.split(/=(.*)/s).slice(0, 2))));
      if (i === 0 && out.go === 'false') return {out, stdout: r.stdout};
      if (i === 3) out.stdout = r.stdout;
    }
    return {out};
  };
  const first = runAll('workflow_dispatch');
  assert.match(first.out.args, /--navwarn /);
  assert.doesNotMatch(first.out.args, /--compiled|--archive/);
  const manifest = JSON.parse(git(bare, 'show', 'refs/heads/similar:v1/manifest.json'));
  assert.equal(manifest.domains.maritime.rows, 1);
  assert.match(git(bare, 'show', 'refs/heads/similar:README.md'), /similar-warnings index/);
  assert.equal(git(bare, 'ls-tree', '-r', '--name-only', 'refs/heads/similar').split('\n').filter(f => f.startsWith('v1/maritime/fine/')).length, 1);
  const head = git(bare, 'rev-parse', 'refs/heads/similar').trim();
  const soon = runAll('schedule');
  assert.equal(soon.out.go, 'false');
  const again = runAll('workflow_dispatch');
  assert.match(again.out.stdout, /nothing to commit/);
  assert.equal(git(bare, 'rev-parse', 'refs/heads/similar').trim(), head);
});
