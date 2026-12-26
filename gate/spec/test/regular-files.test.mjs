// In openspec/ only regular files: OpenSpec follows a linked spec.md, and the
// checks read what the commit has.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { check } from '../check.mjs';
import { lint } from '../lint.mjs';
import { buildLock } from '../lock.mjs';
import { acceptanceSuitesFor, fsTree, gitTree, sha256 } from '../lib/repo.mjs';
import { ACCEPTANCE_TEST, OPENSPEC, commit, initRepo, sh, tempDir, validFiles, writeFiles } from './helpers.mjs';

const C = 'openspec/changes/add-demo';
const BASE = { 'openspec/config.yaml': 'schema: spec-driven\n', 'openspec/specs/.gitkeep': '', 'openspec/changes/archive/.gitkeep': '' };
const REQUIREMENT = `### Requirement: Hidden
The system SHALL hide.

#### Scenario: RCV-HID-001 hidden
- **Origin**: EX-1
- **WHEN** x
- **THEN** y
`;
const PURPOSE = '## Purpose\nHidden capability used by the tests of the regular-file rule.\n\n';
const DELTA = `${PURPOSE}## ADDED Requirements\n\n${REQUIREMENT}`;
const LIVING = `${PURPOSE}## Requirements\n\n${REQUIREMENT}`;

function link(root, path, target) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  symlinkSync(target, join(root, path));
}
const run = (root, base) => check({ root, base, head: 'HEAD', noTests: true, openspec: OPENSPEC });
const found = (results) => Object.values(results).flat().map((v) => [v.code, v.file]);

test('a linked spec.md in the change: OpenSpec archives its scenario, and the lint refuses the link', () => {
  const { root, base } = initRepo(BASE);
  const dir = `${C}/specs/hidden`;
  writeFiles(root, { ...validFiles(), [`${dir}/real.txt`]: DELTA, 'tests/Acceptance/AddDemo/DemoTest.php': ACCEPTANCE_TEST });
  link(root, `${dir}/spec.md`, 'real.txt');
  const { lock } = buildLock(fsTree(root), 'add-demo');
  lock.files[`${dir}/spec.md`] = sha256('real.txt');
  commit(root, 'lock', { [`${C}/.spec-lock.json`]: JSON.stringify(lock) });
  assert.deepEqual(lint({ root }).map((v) => [v.code, v.file]), [['ENTRY_NOT_A_FILE', `${dir}/spec.md`]]);
  commit(root, 'implement', { [`${C}/tasks.md`]: '- [x] 1.1 a\n' });
  const r = spawnSync(OPENSPEC, ['archive', 'add-demo', '--yes', '--json'], { cwd: root, encoding: 'utf8', env: { ...process.env, OPENSPEC_TELEMETRY: '0' } });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  commit(root, 'archive');
  assert.match(readFileSync(join(root, 'openspec/specs/hidden/spec.md'), 'utf8'), /RCV-HID-001/);
  const v = found(run(root, base));
  assert.equal(v.length, 1);
  assert.equal(v[0][0], 'ENTRY_NOT_A_FILE');
  assert.match(v[0][1], /archive\/.*-add-demo\/specs\/hidden\/spec\.md$/);
});

test('a link anywhere in the spec trees, or in place of them, is refused, also without a change in the PR', () => {
  const outside = tempDir();
  writeFileSync(join(outside, 'spec.md'), LIVING);
  const docs = { 'docs/hidden/spec.md': LIVING, 'docs/config.yaml': 'schema: spec-driven\n', 'docs/ozea.json': '{}\n' };
  const swap = (root, path, target) => {
    rmSync(join(root, path), { recursive: true });
    link(root, path, target);
  };
  const cases = {
    [C]: (root, path) => link(root, path, '../../docs/hidden'),
    'openspec/changes/archive/2026-01-01-old': (root, path) => link(root, path, '../../../docs/hidden'),
    'openspec/changes/archive': (root, path) => swap(root, path, '../../docs'),
    'openspec/specs/hidden/spec.md': (root, path) => link(root, path, '../../../docs/hidden/spec.md'),
    'openspec/specs/hidden': (root, path) => link(root, path, '../../docs/hidden'),
    'openspec/specs/outside/spec.md': (root, path) => link(root, path, join(outside, 'spec.md')),
    'openspec/specs/dangling/spec.md': (root, path) => link(root, path, 'nowhere'),
    'openspec/config.yaml': (root, path) => swap(root, path, '../docs/config.yaml'),
    'openspec/ozea.json': (root, path) => link(root, path, '../docs/ozea.json'),
    'openspec/schemas/own.yaml': (root, path) => link(root, path, '../../docs/config.yaml'),
    'openspec/specs': (root, path) => swap(root, path, '../docs'),
    openspec: (root, path) => {
      renameSync(join(root, path), join(root, 'real'));
      link(root, path, 'real');
    },
  };
  for (const [path, make] of Object.entries(cases)) {
    const { root } = initRepo({ ...BASE, ...docs });
    make(root, path);
    commit(root, 'link');
    assert.deepEqual(fsTree(root).irregular(), [path], `disk: ${path}`);
    assert.deepEqual(gitTree(root, 'HEAD').irregular(), [path], `commit: ${path}`);
    assert.ok(lint({ root }).some((v) => v.code === 'ENTRY_NOT_A_FILE' && v.file === path), path);
  }
});

test('a linked ozea.json that Git and the disk read as different acceptance folders is refused', () => {
  const settings = (dir) => JSON.stringify({ acceptance: [{ name: 'a', dir, runner: 'phpunit' }] });
  const target = settings('tests/Decoy/{Change}'); // the text of the link, read by Git
  const { root, base } = initRepo(BASE);
  writeFiles(root, { ...validFiles(), [`openspec/${target}`]: settings('tests/Acceptance/{Change}'), 'tests/Acceptance/AddDemo/DemoTest.php': ACCEPTANCE_TEST, 'tests/Decoy/AddDemo/X.php': '<?php\n' });
  link(root, 'openspec/ozea.json', target);
  const files = Object.fromEntries([`${C}/proposal.md`, `${C}/specs/demo/spec.md`, 'tests/Decoy/AddDemo/X.php'].map((f) => [f, sha256(readFileSync(join(root, f)))]));
  files['openspec/ozea.json'] = sha256(target);
  commit(root, 'lock', { [`${C}/.spec-lock.json`]: JSON.stringify({ version: 1, change: 'add-demo', files }) });
  commit(root, 'weaken', { [`${C}/tasks.md`]: '- [x] 1.1 a\n', 'tests/Acceptance/AddDemo/DemoTest.php': '<?php // weaker\n' });
  const r = spawnSync(OPENSPEC, ['archive', 'add-demo', '--yes', '--json'], { cwd: root, encoding: 'utf8', env: { ...process.env, OPENSPEC_TELEMETRY: '0' } });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  commit(root, 'archive');
  assert.deepEqual(acceptanceSuitesFor(fsTree(root), 'add-demo')[0].dir, 'tests/Acceptance/AddDemo');
  assert.deepEqual(acceptanceSuitesFor(gitTree(root, 'HEAD'), 'add-demo')[0].dir, 'tests/Decoy/AddDemo');
  assert.deepEqual(found(run(root, base)), [['ENTRY_NOT_A_FILE', 'openspec/ozea.json']]);
});

test('a submodule, or a link the disk shows as a plain file, is seen in the commit', () => {
  const { root, base } = initRepo(BASE);
  const oid = sh(root, 'git', ['rev-parse', 'HEAD']).trim();
  sh(root, 'git', ['update-index', '--add', '--cacheinfo', `160000,${oid},openspec/specs/module`]);
  writeFiles(root, { 'openspec/specs/plain/spec.md': LIVING });
  const blob = sh(root, 'git', ['hash-object', '-w', 'README.md']).trim();
  sh(root, 'git', ['update-index', '--add', '--cacheinfo', `120000,${blob},openspec/specs/plain/spec.md`]);
  sh(root, 'git', ['commit', '-q', '-m', 'odd entries']);
  assert.deepEqual(fsTree(root).irregular(), []);
  assert.deepEqual(found(run(root, base)), [['ENTRY_NOT_A_FILE', 'openspec/specs/module'], ['ENTRY_NOT_A_FILE', 'openspec/specs/plain/spec.md']]);
});

test('a link elsewhere in the repository is not of this check', () => {
  const { root, base } = initRepo(BASE);
  link(root, 'docs/link.md', '../README.md');
  link(root, 'openspec-notes/x.md', '../README.md');
  commit(root, 'links');
  assert.deepEqual(found(run(root, base)), []);
});

test('capabilities that differ only in case are two, and both are checked', () => {
  const root = tempDir();
  writeFiles(root, validFiles({ [`${C}/specs/Demo/spec.md`]: DELTA.replace('RCV-HID-001 ', '') }));
  assert.deepEqual(lint({ root }).map((v) => [v.code, v.file]), [['SCN_NO_ID', `${C}/specs/Demo/spec.md`]]);
});
