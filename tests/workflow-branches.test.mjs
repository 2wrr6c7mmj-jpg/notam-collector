// The workflows' branch checks, run against a local bare repository standing
// in for GitHub (git's url.<base>.insteadOf), with and without the branches.
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, copyFileSync, chmodSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';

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
  for (const [branch, files] of Object.entries(branches)) {
    const work = tmp();
    git(work, 'init', '-q', '-b', 'x');
    for (const [file, content] of Object.entries(files)) { mkdirSync(path.dirname(path.join(work, file)), {recursive: true}); writeFileSync(path.join(work, file), content); }
    git(work, 'add', '-A'); git(work, 'commit', '-q', '-m', branch); git(work, 'push', '-q', bare, `HEAD:refs/heads/${branch}`);
  }
  return {base, bare};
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
