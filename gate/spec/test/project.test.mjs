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

const JAVA = { scenarioPrefix: 'EXP', acceptance: [{ name: 'app', dir: 'src/test/java/acceptance/{Change}', runner: 'junit' }], private: ['src/main/**'] };
const JAVA_TEST = 'src/test/java/acceptance/AddDemo/DemoTest.java';

test('junit is a runner, alone or beside playwright; an unknown name is refused', () => {
  assert.deepEqual(acceptanceSuites(normalizeProject(JAVA), 'add-demo'), [{ name: 'app', runner: 'junit', dir: 'src/test/java/acceptance/AddDemo' }]);
  assert.deepEqual(normalizeProject({ ...JAVA, acceptance: [GM.acceptance[1], ...JAVA.acceptance] }).acceptance.map((s) => s.runner), ['playwright', 'junit']);
  for (const runner of ['JUnit', 'junit5', 'surefire', '', undefined]) {
    assert.throws(() => normalizeProject({ ...JAVA, acceptance: [{ ...JAVA.acceptance[0], runner }] }), /runner must be one of phpunit, playwright, junit/);
  }
});

test('phpunit and junit in the same project are refused, in any order and with a third suite', () => {
  const [php, web] = GM.acceptance;
  const [java] = JAVA.acceptance;
  for (const acceptance of [[php, java], [java, php], [java, web, php]]) {
    assert.throws(() => normalizeProject({ ...JAVA, acceptance }), /ozea\.json: acceptance cannot have phpunit and junit suites together/);
  }
  assert.equal(normalizeProject(GM).acceptance.length, 2, 'phpunit beside playwright is still accepted');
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

/** base -> spec -> lock -> implementation of a Java project, with `project` as its ozea.json. */
function lockedJavaRepo(project = JAVA) {
  const old = 'src/test/java/acceptance/OldTicket/OldTest.java';
  const { root, base } = initRepo({ 'openspec/config.yaml': 'schema: spec-driven\n', 'openspec/changes/archive/.gitkeep': '', 'openspec/specs/.gitkeep': '', 'openspec/ozea.json': `${JSON.stringify(project)}\n`, [old]: 'class OldTest {}\n' });
  const files = Object.fromEntries(Object.entries(gmFiles()).map(([k, v]) => [k, v.replaceAll('GM-DEMO-', 'EXP-DEMO-')]));
  commit(root, 'spec', { ...files, 'openspec/ozea.json': `${JSON.stringify(project)}\n`, [JAVA_TEST]: 'class DemoTest {}\n' });
  const { lock } = buildLock(fsTree(root), 'add-demo');
  commit(root, 'lock', { [`${C}/.spec-lock.json`]: `${JSON.stringify(lock, null, 2)}\n` });
  commit(root, 'implement', { 'src/main/java/Demo.java': 'class Demo {}\n', [`${C}/tasks.md`]: '## 1. Demo\n\n- [x] 1.1 Build the demo\n' });
  return { root, base, old };
}

test('a junit project goes through the light gate, which protects its tests like the others', () => {
  const run = ({ root, base }) => check({ root, base, head: 'HEAD', noTests: true, openspec: OPENSPEC, acceptanceScopeMode: 'enforce' });
  const good = lockedJavaRepo();
  archived(good.root);
  assert.deepEqual(Object.values(run(good)).flat(), []);
  const own = lockedJavaRepo();
  commit(own.root, 'weaken', { [JAVA_TEST]: '@Disabled class DemoTest {}\n' });
  archived(own.root);
  assert.deepEqual(codes(run(own)['spec-integrity']), ['LOCKED_HASH_HEAD', 'LOCKED_PATH_CHANGED']);
  const other = lockedJavaRepo();
  commit(other.root, 'weaken another ticket', { [other.old]: '@Disabled class OldTest {}\n' });
  archived(other.root);
  assert.deepEqual(codes(run(other)['spec-acceptance-scope']), ['ACCEPTANCE_OUT_OF_SCOPE']);
});

test('--phpunit with a junit suite is refused, also beside a playwright one', () => {
  const mixed = { ...JAVA, acceptance: [...JAVA.acceptance, { name: 'web', dir: 'web/e2e/acceptance/{change}', runner: 'playwright' }] };
  for (const project of [JAVA, mixed]) {
    const { root, base } = lockedJavaRepo(project);
    archived(root);
    assert.throws(() => check({ root, base, head: 'HEAD', phpunit: FAKE_PHPUNIT, openspec: OPENSPEC }), /only PHPUnit acceptance suites; app \(junit\).*--no-tests/);
    const r = spawnSync(process.execPath, [join(import.meta.dirname, '..', 'conformance.mjs'), '--change', 'add-demo', '--root', root, '--phpunit', FAKE_PHPUNIT], { encoding: 'utf8' });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /app \(junit\).*--no-tests/);
    assert.deepEqual(codes(check({ root, base, head: 'HEAD', openspec: OPENSPEC })['spec-conformance']), ['CONFORMANCE_NOT_RUN']);
  }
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
