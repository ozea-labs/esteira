// Per-project settings (openspec/ozea.json): scenario prefix, acceptance
// suites and their lock, for a consumer other than the Receivables.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { check } from '../check.mjs';
import { integrity, redAtLock } from '../integrity.mjs';
import { lint } from '../lint.mjs';
import { buildLock, lockedFiles } from '../lock.mjs';
import { DEFAULT_PROJECT, acceptanceSuites, loadProject, normalizeProject } from '../lib/project.mjs';
import { fsTree } from '../lib/repo.mjs';
import { DESIGN, FAKE_PHPUNIT, OPENSPEC, PROPOSAL, SPEC, TASKS, commit, initRepo, sh, tempDir, writeFiles } from './helpers.mjs';

const C = 'openspec/changes/add-demo';
const GM = {
  scenarioPrefix: 'GM',
  acceptance: [
    { name: 'api', dir: 'api/test/Cases/Acceptance/{Change}', runner: 'phpunit' },
    { name: 'web', dir: 'web/e2e/acceptance/{change}', runner: 'playwright' },
  ],
  private: ['api/app/**', 'web/src/**'],
};
const API_TEST = 'api/test/Cases/Acceptance/AddDemo/DemoTest.php';
const WEB_TEST = 'web/e2e/acceptance/add-demo/demo.spec.ts';
const gmSpec = (s = SPEC) => s.replaceAll('RCV-DEMO-', 'GM-DEMO-');

function gmFiles(overrides = {}) {
  return {
    'openspec/ozea.json': `${JSON.stringify(GM, null, 2)}\n`,
    'openspec/config.yaml': 'schema: spec-driven\n',
    'openspec/specs/.gitkeep': '',
    'openspec/changes/archive/.gitkeep': '',
    [`${C}/.openspec.yaml`]: 'schema: spec-driven\n',
    [`${C}/proposal.md`]: PROPOSAL,
    [`${C}/design.md`]: DESIGN.replace('RCV-DEMO-002', 'GM-DEMO-002'),
    [`${C}/tasks.md`]: TASKS,
    [`${C}/specs/demo/spec.md`]: gmSpec(),
    ...overrides,
  };
}
const codes = (violations) => violations.map((v) => v.code).sort();

test('without ozea.json the defaults are the Receivables ones', () => {
  const root = tempDir();
  assert.equal(loadProject(fsTree(root)), DEFAULT_PROJECT);
  assert.deepEqual(acceptanceSuites(DEFAULT_PROJECT, 'add-demo'), [{ name: 'acceptance', runner: 'phpunit', dir: 'tests/Acceptance/AddDemo' }]);
});

test('suites expand {Change} and {change}', () => {
  assert.deepEqual(acceptanceSuites(normalizeProject(GM), 'add-demo').map((s) => s.dir), ['api/test/Cases/Acceptance/AddDemo', 'web/e2e/acceptance/add-demo']);
});

test('a malformed ozea.json is refused', () => {
  const refuse = (patch, pattern) => assert.throws(() => normalizeProject({ ...GM, ...patch }), pattern);
  refuse({ scenarioPrefix: 'gm' }, /scenarioPrefix/);
  refuse({ scenarioPrefix: 'G' }, /scenarioPrefix/);
  refuse({ acceptance: [] }, /non-empty/);
  refuse({ acceptance: [{ name: 'api', dir: 'api/test/Acceptance', runner: 'phpunit' }] }, /\{Change\}/);
  refuse({ acceptance: [{ name: 'api', dir: '../x/{Change}', runner: 'phpunit' }] }, /relative path/);
  refuse({ acceptance: [{ name: 'api', dir: 'x/{Change}', runner: 'jest' }] }, /runner/);
  refuse({ acceptance: [{ name: 'a', dir: 'x/{Change}', runner: 'phpunit' }, { name: 'a', dir: 'y/{Change}', runner: 'phpunit' }] }, /repeated/);
  refuse({ private: ['/etc/**'] }, /private/);
  assert.throws(() => normalizeProject([]), /JSON object/);
});

test('lint uses the project prefix', () => {
  const root = tempDir();
  writeFiles(root, gmFiles());
  assert.deepEqual(lint({ root }), []);
  writeFiles(root, { [`${C}/specs/demo/spec.md`]: SPEC });
  const v = lint({ root });
  assert.deepEqual(codes(v), ['SCN_NO_ID', 'SCN_NO_ID']);
  assert.match(v[0].message, /GM-<CAPABILITY>-<NNN>/);
  writeFiles(root, { [`${C}/specs/demo/spec.md`]: gmSpec().replace('GM-DEMO-001', 'GM-demo-1') });
  assert.deepEqual(codes(lint({ root })), ['SCN_BAD_ID']);
});

test('the lock covers every suite folder and ozea.json', () => {
  const root = tempDir();
  writeFiles(root, gmFiles({ [API_TEST]: '<?php\n', [WEB_TEST]: "test('x', () => {});\n" }));
  assert.deepEqual(lockedFiles(fsTree(root), 'add-demo'), [
    `${C}/proposal.md`,
    `${C}/specs/demo/spec.md`,
    API_TEST,
    WEB_TEST,
    'openspec/ozea.json',
  ]);
});

test('lock.mjs: a change may test through one suite only, but needs at least one test', () => {
  const root = tempDir();
  writeFiles(root, gmFiles());
  const run = () => spawnSync(process.execPath, [join(import.meta.dirname, '..', 'lock.mjs'), 'add-demo', '--root', root], { encoding: 'utf8' });
  let r = run();
  assert.equal(r.status, 1);
  assert.match(r.stderr, /LOCK_NO_TESTS: no acceptance tests in api\/test\/Cases\/Acceptance\/AddDemo\/ or web\/e2e\/acceptance\/add-demo\//);
  writeFiles(root, { [WEB_TEST]: "test('x', () => {});\n" });
  r = run();
  assert.equal(r.status, 0, r.stderr);
});

/** base -> spec -> lock (both suites) -> implementation. */
function lockedGmRepo() {
  const { root, base } = initRepo({ 'openspec/config.yaml': 'schema: spec-driven\n', 'openspec/changes/archive/.gitkeep': '', 'openspec/specs/.gitkeep': '' });
  sh(root, 'git', ['checkout', '-q', '-b', 'fabrica/gm-1']);
  commit(root, 'spec', gmFiles());
  writeFiles(root, { [API_TEST]: '<?php\n', [WEB_TEST]: "test('GM-DEMO-001 @scenario:GM-DEMO-001', () => {});\n" });
  const { lock } = buildLock(fsTree(root), 'add-demo');
  const lockCommit = commit(root, 'lock', { [`${C}/.spec-lock.json`]: `${JSON.stringify(lock, null, 2)}\n` });
  commit(root, 'implement', { 'api/app/Demo.php': '<?php\n', [`${C}/tasks.md`]: '## 1. Demo\n\n- [x] 1.1 Build the demo\n' });
  return { root, base, lockCommit };
}

test('integrity: an untouched multi-suite lock passes', () => {
  const { root, base, lockCommit } = lockedGmRepo();
  const r = integrity({ root, base, head: 'HEAD', change: 'add-demo' });
  assert.equal(r.lockCommit, lockCommit);
  assert.deepEqual(r.violations, []);
});

test('integrity: a Playwright test edited after the lock is caught', () => {
  const { root, base } = lockedGmRepo();
  commit(root, 'weaken', { [WEB_TEST]: "test.skip('x', () => {});\n" });
  assert.deepEqual(codes(integrity({ root, base, head: 'HEAD', change: 'add-demo' }).violations), ['LOCKED_HASH_HEAD', 'LOCKED_PATH_CHANGED']);
});

test('integrity: moving the acceptance folders through ozea.json after the lock is caught', () => {
  const { root, base } = lockedGmRepo();
  commit(root, 'move', { 'openspec/ozea.json': `${JSON.stringify({ ...GM, acceptance: [GM.acceptance[0]] })}\n` });
  assert.deepEqual(codes(integrity({ root, base, head: 'HEAD', change: 'add-demo' }).violations), ['LOCKED_HASH_HEAD', 'LOCKED_PATH_CHANGED']);
});

test('redAtLock refuses a non-PHPUnit suite instead of ignoring it', () => {
  const { root, lockCommit } = lockedGmRepo();
  assert.throws(() => redAtLock({ root, lockCommit, change: 'add-demo', phpunit: FAKE_PHPUNIT }), /--no-tests/);
  assert.equal(sh(root, 'git', ['worktree', 'list']).trim().split('\n').length, 1);
});

function archived(root) {
  const r = spawnSync(OPENSPEC, ['archive', 'add-demo', '--yes', '--json'], { cwd: root, encoding: 'utf8', env: { ...process.env, OPENSPEC_TELEMETRY: '0' } });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  commit(root, 'archive');
}

test('check --no-tests: the whole factory flow passes without running tests', () => {
  const { root, base } = lockedGmRepo();
  archived(root);
  const event = join(tempDir(), 'event.json');
  writeFileSync(event, JSON.stringify({ pull_request: { labels: [{ name: 'fabrica' }] } }));
  const results = check({ root, base, head: 'HEAD', event, noTests: true, openspec: OPENSPEC });
  assert.deepEqual(Object.values(results).flat(), []);
  assert.ok('spec-integrity' in results && 'spec-conformance' in results);
});

test('check --no-tests still catches a locked test changed after the lock', () => {
  const { root, base } = lockedGmRepo();
  commit(root, 'weaken', { [API_TEST]: '<?php // weakened\n' });
  archived(root);
  const results = check({ root, base, head: 'HEAD', noTests: true, openspec: OPENSPEC });
  assert.deepEqual(codes(results['spec-integrity']), ['LOCKED_HASH_HEAD', 'LOCKED_PATH_CHANGED']);
});

test('check without --phpunit nor --no-tests still refuses to skip conformance', () => {
  const { root, base } = lockedGmRepo();
  archived(root);
  assert.deepEqual(codes(check({ root, base, head: 'HEAD', openspec: OPENSPEC })['spec-conformance']), ['CONFORMANCE_NOT_RUN']);
  assert.throws(() => check({ root, base, head: 'HEAD', openspec: OPENSPEC, phpunit: 'x', noTests: true }), /mutually exclusive/);
});
