// spec-acceptance-scope: the PR of a change does not touch the acceptance
// tests of another one, also inside merge commits.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { APPROVED, RECONCILIATION_FILE, acceptanceScope, scopePreconditions } from '../acceptance-scope.mjs';
import { findLockCommit, integrity } from '../integrity.mjs';
import { buildLock } from '../lock.mjs';
import { fsTree, mergeBases, sha256 } from '../lib/repo.mjs';
import { ACCEPTANCE_TEST, OPENSPEC, SPEC_ROOT, commit, initRepo, rev, sh, validFiles, writeFiles } from './helpers.mjs';

const C = 'openspec/changes/add-demo';
const ARCHIVED = 'openspec/changes/archive/2026-12-25-add-demo';
const OWN = 'tests/Acceptance/AddDemo/DemoTest.php';
const OTHER = 'tests/Acceptance/OldTicket/OldTest.php';
const OTHER2 = 'tests/Acceptance/OldTicket/SecondTest.php';
const SHARED = 'tests/Acceptance/AcceptanceTestCase.php';
const RECORD = `${C}/${RECONCILIATION_FILE}`;
const OLD = '<?php\n// acceptance test of the old ticket, long enough for git to follow a rename\n// line 3\n// line 4\n';

const BASE_FILES = {
  'openspec/config.yaml': 'schema: spec-driven\n',
  'openspec/specs/.gitkeep': '',
  'openspec/changes/archive/.gitkeep': '',
  'openspec/changes/archive/2026-11-01-old-ticket/proposal.md': 'old\n',
  [OTHER]: OLD,
  [OTHER2]: `${OLD}// second\n`,
  [SHARED]: '<?php // shared by every change\n',
};

/** main with an old ticket; the branch has the spec, the lock and the implementation. */
function repo({ beforeLock = {}, include = [], baseFiles = {} } = {}) {
  const { root, base } = initRepo({ ...BASE_FILES, ...baseFiles });
  sh(root, 'git', ['checkout', '-q', '-b', 'pr']);
  commit(root, 'spec', validFiles());
  writeFiles(root, { [OWN]: ACCEPTANCE_TEST, ...beforeLock });
  const { lock } = buildLock(fsTree(root), 'add-demo', include);
  const lockCommit = commit(root, 'lock', { [`${C}/.spec-lock.json`]: `${JSON.stringify(lock, null, 2)}\n` });
  commit(root, 'implement', { 'src/Demo.php': '<?php\n', [`${C}/tasks.md`]: '## 1. Demo\n\n- [x] 1.1 Build the demo\n' });
  return { root, base, lockCommit };
}

const run = ({ root, base }) => acceptanceScope({ root, base, mergeBase: mergeBases(root, base, 'HEAD')[0], head: 'HEAD', change: 'add-demo', lockCommit: findLockCommit(root, base, 'HEAD', 'add-demo') });
const codes = (violations) => violations.map((v) => v.code).sort();
const integrityCodes = ({ root, base }) => codes(integrity({ root, base, head: 'HEAD', change: 'add-demo' }).violations);

/** A commit on main after the branch was cut. Returns its SHA. */
function onMain(root, files) {
  sh(root, 'git', ['checkout', '-q', 'main']);
  const sha = commit(root, 'main moves', files);
  sh(root, 'git', ['checkout', '-q', 'pr']);
  return sha;
}

/** Merges `ref` and changes `files` inside the merge commit itself. */
function mergeWith(root, ref, files = {}) {
  sh(root, 'git', ['merge', '-q', '--no-ff', '--no-commit', ref]);
  commit(root, `merge ${ref}`, files);
  assert.equal(sh(root, 'git', ['rev-list', '--parents', '-1', 'HEAD']).trim().split(' ').length, 3, 'HEAD is a merge commit');
}

const entry = (path, content, extra = {}) => ({ path, reason: 'the rule changed', verdict: APPROVED, sha256: sha256(content), ...extra });
const record = (files, extra = {}) => `${JSON.stringify({ version: 1, change: 'add-demo', files, ...extra }, null, 2)}\n`;

test('a PR that touches only its own acceptance folder passes', () => {
  assert.deepEqual(run(repo()), []);
});

test('changing the test of another ticket is a violation, with file, status and owner', () => {
  const r = repo();
  commit(r.root, 'weaken', { [OTHER]: '<?php // weakened\n' });
  const v = run(r);
  assert.deepEqual(codes(v), ['ACCEPTANCE_OUT_OF_SCOPE']);
  assert.equal(v[0].file, OTHER);
  assert.match(v[0].message, /^M tests\/Acceptance\/OldTicket\/OldTest\.php: .*belongs to change old-ticket/);
  assert.deepEqual(integrityCodes(r), [], 'integrity alone does not see it');
});

test('a new file in the folder of another ticket, or a shared helper changed, is a violation', () => {
  const r = repo();
  commit(r.root, 'extra', { 'tests/Acceptance/NoChange/XTest.php': '<?php // new\n', [SHARED]: '<?php // weaker\n' });
  const v = run(r);
  assert.deepEqual(codes(v), ['ACCEPTANCE_OUT_OF_SCOPE', 'ACCEPTANCE_OUT_OF_SCOPE']);
  assert.match(v.find((x) => x.file === SHARED).message, /shared acceptance folder/);
  assert.match(v.find((x) => x.file !== SHARED).message, /folder tests\/Acceptance\/NoChange/);
});

test('1. a branch that merged the base, with new and changed tests of another ticket, passes', () => {
  const r = repo();
  const base = onMain(r.root, { 'tests/Acceptance/NewTicket/NewTest.php': '<?php\n', [OTHER]: `${OLD}// adjusted on main\n` });
  mergeWith(r.root, 'main');
  assert.deepEqual(run({ ...r, base }), []);
  // The base moves again after the merge: what the branch does not have yet is not its change.
  const later = onMain(r.root, { [OTHER2]: '<?php // later\n' });
  assert.deepEqual(run({ ...r, base: later }), []);
});

test('2. the test of another ticket changed inside the merge commit is a violation', () => {
  const r = repo();
  const base = onMain(r.root, { 'src/Main.php': '<?php\n' });
  mergeWith(r.root, 'main', { [OTHER]: '<?php // weakened in the merge\n' });
  assert.deepEqual(codes(run({ ...r, base })), ['ACCEPTANCE_OUT_OF_SCOPE']);
  assert.deepEqual(integrityCodes({ ...r, base }), [], 'integrity alone does not see it');
});

test('3. a new file in the own folder after the lock, in a normal commit', () => {
  const r = repo();
  commit(r.root, 'extra test', { 'tests/Acceptance/AddDemo/ExtraTest.php': '<?php\n' });
  const v = run(r);
  assert.deepEqual(codes(v), ['ACCEPTANCE_CHANGED_AFTER_LOCK']);
  assert.match(v[0].message, /ExtraTest\.php was added after the lock/);
});

test('3. a new file in the own folder after the lock, inside a merge commit', () => {
  const r = repo();
  const base = onMain(r.root, { 'src/Main.php': '<?php\n' });
  mergeWith(r.root, 'main', { 'tests/Acceptance/AddDemo/ExtraTest.php': '<?php\n' });
  assert.deepEqual(codes(run({ ...r, base })), ['ACCEPTANCE_CHANGED_AFTER_LOCK']);
  assert.deepEqual(integrityCodes({ ...r, base }), [], 'integrity alone does not see it');
});

test('3. an own test changed or removed after the lock', () => {
  const changed = repo();
  commit(changed.root, 'change', { [OWN]: '<?php // weaker\n' });
  assert.match(run(changed)[0].message, /was changed after the lock/);
  const removed = repo();
  commit(removed.root, 'remove', { [OWN]: null });
  assert.match(run(removed)[0].message, /was removed after the lock/);
});

test('4. a cherry-pick passes while the file is the one at the tip of the base', () => {
  const r = repo();
  const picked = onMain(r.root, { [OTHER]: `${OLD}// adjusted on main\n`, [OTHER2]: null });
  sh(r.root, 'git', ['cherry-pick', picked]);
  assert.deepEqual(run({ ...r, base: picked }), []);
  const base = onMain(r.root, { [OTHER]: `${OLD}// adjusted again on main\n` });
  assert.deepEqual(codes(run({ ...r, base })), ['ACCEPTANCE_OUT_OF_SCOPE']);
  // The conflict is between two versions of the test: the one of the base wins.
  sh(r.root, 'git', ['checkout', '-q', r.lockCommit, '--', OTHER, OTHER2]);
  commit(r.root, 'drop the cherry-pick');
  mergeWith(r.root, 'main');
  assert.deepEqual(run({ ...r, base }), [], 'merging the base is the legitimate path');
});

test('5. renaming the folder of another ticket is a violation that names both paths', () => {
  const r = repo();
  sh(r.root, 'git', ['mv', 'tests/Acceptance/OldTicket', 'tests/Acceptance/Renamed']);
  commit(r.root, 'rename');
  const v = run(r);
  assert.deepEqual(codes(v), ['ACCEPTANCE_OUT_OF_SCOPE', 'ACCEPTANCE_OUT_OF_SCOPE']);
  assert.match(v[0].message, /^R100 tests\/Acceptance\/OldTicket\/OldTest\.php -> tests\/Acceptance\/Renamed\/OldTest\.php/);
});

test('5. moving a test of another ticket out of the acceptance folders names both paths', () => {
  const r = repo();
  writeFiles(r.root, { 'tests/Unit/.gitkeep': '' });
  sh(r.root, 'git', ['mv', OTHER, 'tests/Unit/OldTest.php']);
  commit(r.root, 'move out');
  const v = run(r);
  assert.deepEqual(codes(v), ['ACCEPTANCE_OUT_OF_SCOPE']);
  assert.match(v[0].message, /OldTicket\/OldTest\.php -> tests\/Unit\/OldTest\.php.*removed or moved away/);
});

test('5. moving a file into the folder of another ticket is a violation', () => {
  const r = repo({ baseFiles: { 'src/Legacy.php': OLD } });
  sh(r.root, 'git', ['mv', 'src/Legacy.php', 'tests/Acceptance/OldTicket/Legacy.php']);
  commit(r.root, 'move in');
  assert.match(run(r)[0].message, /^R100 src\/Legacy\.php -> tests\/Acceptance\/OldTicket\/Legacy\.php/);
});

test('5. removing a test of another ticket is a violation, even with a record', () => {
  const r = repo();
  commit(r.root, 'remove', { [OTHER]: null, [RECORD]: record([entry(OTHER, OLD)]) });
  const v = run(r);
  assert.deepEqual(codes(v), ['ACCEPTANCE_OUT_OF_SCOPE', 'RECONCILIATION_INVALID']);
  assert.match(v.find((x) => x.code === 'ACCEPTANCE_OUT_OF_SCOPE').message, /^D .*removed/);
});

test('6. an old test adjusted before the lock and listed in it passes', () => {
  const r = repo({ beforeLock: { [OTHER]: `${OLD}// adjusted\n` }, include: [OTHER] });
  assert.deepEqual(run(r), []);
  assert.deepEqual(integrityCodes(r), []);
});

test('6. an old test adjusted before the lock but not listed in it is a violation', () => {
  assert.deepEqual(codes(run(repo({ beforeLock: { [OTHER]: `${OLD}// adjusted\n` } }))), ['ACCEPTANCE_OUT_OF_SCOPE']);
});

test('6. a locked old test with other content or another mode at HEAD is a violation, and the record does not free it', () => {
  const adjusted = { beforeLock: { [OTHER]: `${OLD}// adjusted\n` }, include: [OTHER] };
  const content = repo(adjusted);
  commit(content.root, 'change', { [OTHER]: `${OLD}// again\n`, [RECORD]: record([entry(OTHER, `${OLD}// again\n`)]) });
  const v = run(content);
  assert.deepEqual(codes(v), ['ACCEPTANCE_OUT_OF_SCOPE']);
  assert.match(v[0].message, /differs from the lock/);
  const mode = repo(adjusted);
  chmodSync(join(mode.root, OTHER), 0o755);
  commit(mode.root, 'chmod');
  assert.match(run(mode)[0].message, /differs from the lock/);
});

test('7. an old test in the reconciliation record passes, active or archived', () => {
  const r = repo();
  const after = `${OLD}// reconciled\n`;
  commit(r.root, 'reconcile', { [OTHER]: after, [RECORD]: record([entry(OTHER, after)]) });
  assert.deepEqual(run(r), []);
  assert.deepEqual(integrityCodes(r), [], 'the lock does not protect the record');
  sh(r.root, 'git', ['mv', C, ARCHIVED]);
  commit(r.root, 'archive');
  assert.deepEqual(run(r), []);
});

test('7. a wrong hash in the record is a violation', () => {
  const r = repo();
  commit(r.root, 'reconcile', { [OTHER]: `${OLD}// x\n`, [RECORD]: record([entry(OTHER, 'something else')]) });
  assert.deepEqual(codes(run(r)), ['ACCEPTANCE_OUT_OF_SCOPE', 'RECONCILIATION_HASH_MISMATCH']);
});

test('7. a changed file outside the record is a violation', () => {
  const r = repo();
  const after = `${OLD}// x\n`;
  commit(r.root, 'reconcile', { [OTHER]: after, [OTHER2]: after, [RECORD]: record([entry(OTHER, after)]) });
  const v = run(r);
  assert.deepEqual(codes(v), ['ACCEPTANCE_OUT_OF_SCOPE']);
  assert.equal(v[0].file, OTHER2);
});

test('7. a malformed record or entry is a violation and frees nothing', () => {
  const after = `${OLD}// x\n`;
  const good = entry(OTHER, after);
  const without = (key) => Object.fromEntries(Object.entries(good).filter(([k]) => k !== key));
  const cases = {
    'not JSON': ['{', /not a regular JSON file/],
    'another version': [record([good], { version: 2 }), /"version": 1/],
    'another change': [record([good], { change: 'old-ticket' }), /"change": "add-demo"/],
    'files is not a list': [record({}), /"files" list/],
    'null entry': [record([null]), /path must be a string/],
    'no path': [record([without('path')]), /path must be a string/],
    'no reason': [record([without('reason')]), /reason/],
    'blank reason': [record([{ ...good, reason: ' ' }]), /reason/],
    'no verdict': [record([without('verdict')]), /verdict/],
    'refused by the reviewer': [record([{ ...good, verdict: 'rejected' }]), /verdict/],
    'no hash': [record([without('sha256')]), /sha256/],
    'short hash': [record([{ ...good, sha256: 'abc' }]), /sha256/],
  };
  for (const [name, [content, pattern]] of Object.entries(cases)) {
    const r = repo();
    commit(r.root, name, { [OTHER]: after, [RECORD]: content });
    const v = run(r);
    assert.deepEqual(codes(v), ['ACCEPTANCE_OUT_OF_SCOPE', 'RECONCILIATION_INVALID'], name);
    assert.match(v.find((x) => x.code === 'RECONCILIATION_INVALID').message, pattern, name);
  }
});

test('7. the record cannot repeat a path nor list a file outside the acceptance of other changes', () => {
  const after = `${OLD}// x\n`;
  for (const [files, pattern] of [
    [[entry(OTHER, after), entry(OTHER, after)], /is repeated/],
    [[entry(OTHER, after), entry(OWN, ACCEPTANCE_TEST)], /not an acceptance file that another change already had/],
    [[entry(OTHER, after), entry('src/Demo.php', '<?php\n')], /not an acceptance file that another change already had/],
  ]) {
    const r = repo();
    commit(r.root, 'reconcile', { [OTHER]: after, [RECORD]: record(files) });
    const v = run(r);
    assert.deepEqual(codes(v), ['RECONCILIATION_INVALID']);
    assert.match(v[0].message, pattern);
  }
});

test('7. the record covers content, not a mode change', () => {
  const r = repo();
  const after = `${OLD}// x\n`;
  writeFiles(r.root, { [OTHER]: after, [RECORD]: record([entry(OTHER, after)]) });
  chmodSync(join(r.root, OTHER), 0o755);
  commit(r.root, 'reconcile and chmod');
  const v = run(r);
  assert.deepEqual(codes(v), ['ACCEPTANCE_OUT_OF_SCOPE']);
  assert.match(v[0].message, /mode changed from 100644 to 100755/);
});

/** Replaces a file with a symbolic link to `target`. */
function link(root, path, target) {
  rmSync(join(root, path), { recursive: true, force: true });
  symlinkSync(target, join(root, path));
}

test('8. a test of another ticket that becomes a symbolic link is a violation, even in the record', () => {
  const r = repo();
  link(r.root, OTHER, 'SecondTest.php');
  commit(r.root, 'link', { [RECORD]: record([entry(OTHER, 'SecondTest.php')]) });
  const v = run(r);
  assert.deepEqual(codes(v), ['ACCEPTANCE_OUT_OF_SCOPE', 'RECONCILIATION_INVALID']);
  assert.match(v.find((x) => x.code === 'ACCEPTANCE_OUT_OF_SCOPE').message, /^T .*not a regular file \(mode 120000\)/);
});

test('8. a locked old test that is a symbolic link with the locked hash is a violation', () => {
  const { root, base } = repo();
  sh(root, 'git', ['reset', '-q', '--hard', 'HEAD~2']);
  writeFiles(root, { [OWN]: ACCEPTANCE_TEST });
  const { lock } = buildLock(fsTree(root), 'add-demo');
  link(root, OTHER, 'SecondTest.php');
  lock.files[OTHER] = sha256('SecondTest.php');
  commit(root, 'lock', { [`${C}/.spec-lock.json`]: JSON.stringify(lock) });
  assert.deepEqual(integrityCodes({ root, base }), [], 'the hash of the link matches the lock');
  assert.match(run({ root, base })[0].message, /not a regular file/);
});

test('8. an own test that is a symbolic link is a violation, before or after the lock', () => {
  const after = repo();
  link(after.root, OWN, '../../../src/Demo.php');
  commit(after.root, 'link');
  assert.deepEqual(codes(run(after)), ['ACCEPTANCE_CHANGED_AFTER_LOCK']);
  const { root, base } = initRepo(BASE_FILES);
  commit(root, 'spec', { ...validFiles(), [OWN]: ACCEPTANCE_TEST, 'src/Demo.php': '<?php\n' });
  link(root, 'tests/Acceptance/AddDemo/LinkTest.php', '../../../src/Demo.php');
  commit(root, 'lock', { [`${C}/.spec-lock.json`]: '{"version":1,"change":"add-demo","files":{}}' });
  assert.deepEqual(codes(run({ root, base })), ['ACCEPTANCE_NOT_A_FILE']);
});

test('8. the whole acceptance folder replaced by a symbolic link is a violation', () => {
  const r = repo();
  link(r.root, 'tests/Acceptance', '../src');
  commit(r.root, 'link the parent');
  const files = run(r).map((v) => v.file);
  for (const path of [OWN, OTHER, OTHER2, SHARED, 'tests/Acceptance']) assert.ok(files.includes(path), path);
});

test('refs/replace do not hide a change', () => {
  const r = repo();
  const before = rev(r.root, `HEAD:${OTHER}`);
  commit(r.root, 'weaken', { [OTHER]: '<?php // weakened\n', [RECORD]: record([entry(OTHER, OLD)]) });
  sh(r.root, 'git', ['replace', rev(r.root, `HEAD:${OTHER}`), before]);
  assert.equal(sh(r.root, 'git', ['show', `HEAD:${OTHER}`]), OLD, 'plain git shows the replaced content');
  assert.deepEqual(codes(run(r)), ['ACCEPTANCE_OUT_OF_SCOPE', 'RECONCILIATION_HASH_MISMATCH']);
});

test('the base must be a full SHA, never a local ref', () => {
  const args = { bases: ['a'.repeat(40)], paths: [] };
  assert.throws(() => scopePreconditions({ ...args, base: 'main' }), /full SHA of the base/);
  assert.deepEqual(scopePreconditions({ ...args, base: 'b'.repeat(40) }), []);
});

test('two change names that give the same folder do not turn the old test into an own one', () => {
  // old--ticket and old-ticket are both OldTicket in PascalCase.
  const { root, base } = initRepo(BASE_FILES);
  commit(root, 'lock', { 'openspec/changes/old--ticket/.spec-lock.json': '{"files":{}}', [OTHER]: null, 'tests/Acceptance/OldTicket/NewTest.php': '<?php\n' });
  const v = acceptanceScope({ root, base, mergeBase: base, head: 'HEAD', change: 'old--ticket', lockCommit: rev(root) });
  assert.ok(v.some((x) => x.code === 'ACCEPTANCE_OUT_OF_SCOPE' && x.message.includes(OTHER)));
});

test('every suite counts, and a change that moves the suites in ozea.json does not free the old folders', () => {
  const project = (web) =>
    JSON.stringify({ scenarioPrefix: 'RCV', acceptance: [{ name: 'api', dir: 'tests/Acceptance/{Change}', runner: 'phpunit' }, { name: 'web', dir: web, runner: 'playwright' }] });
  const web = 'web/e2e/acceptance/old-ticket/old.spec.ts';
  const baseFiles = { 'openspec/ozea.json': project('web/e2e/acceptance/{change}'), [web]: "test('x', () => {});\n" };
  const r = repo({ baseFiles });
  commit(r.root, 'weaken', { [web]: "test.skip('x', () => {});\n" });
  assert.match(run(r)[0].message, /belongs to change old-ticket/);
  const moved = repo({ baseFiles, beforeLock: { 'openspec/ozea.json': project('web/other/{change}'), [web]: null } });
  assert.deepEqual(codes(run(moved)), ['ACCEPTANCE_OUT_OF_SCOPE']);
});

test('a folder pattern that goes on after the change does not take its siblings', () => {
  const dir = 'modules/{change}/acceptance';
  const baseFiles = {
    'openspec/ozea.json': JSON.stringify({ acceptance: [{ name: 'api', dir, runner: 'phpunit' }] }),
    'modules/old-ticket/acceptance/OldTest.php': '<?php\n',
    'modules/old-ticket/src/Old.php': '<?php\n',
  };
  const r = repo({ baseFiles, beforeLock: { 'modules/add-demo/acceptance/DemoTest.php': '<?php\n' } });
  commit(r.root, 'code', { 'modules/old-ticket/src/Old.php': '<?php // changed\n' });
  assert.deepEqual(run(r), []);
  commit(r.root, 'weaken', { 'modules/old-ticket/acceptance/OldTest.php': '<?php // weakened\n' });
  assert.deepEqual(codes(run(r)), ['ACCEPTANCE_OUT_OF_SCOPE']);
});

test('a file name with a line break or an accent is printed safely', () => {
  const r = repo();
  commit(r.root, 'odd names', { 'tests/Acceptance/OldTicket/a\n::error::x.php': 'a\n', 'tests/Acceptance/OldTicket/Peça.php': 'b\n' });
  const v = run(r);
  assert.equal(v.length, 2);
  assert.ok(v.every((x) => !/[\r\n]/.test(x.message + x.file)));
  assert.ok(v.some((x) => x.file === 'tests/Acceptance/OldTicket/Peça.php'));
});

test('without a lock commit, the other tickets are still judged', () => {
  const { root, base } = initRepo(BASE_FILES);
  commit(root, 'spec', { ...validFiles(), [OWN]: ACCEPTANCE_TEST, [OTHER]: '<?php // weakened\n' });
  assert.deepEqual(codes(run({ root, base })), ['ACCEPTANCE_OUT_OF_SCOPE']);
});

test('a stacked PR passes after the PR below it entered by squash', () => {
  const r = repo();
  const below = { 'tests/Acceptance/BelowTicket/BelowTest.php': '<?php\n', [OTHER]: `${OLD}// adjusted below\n` };
  commit(r.root, 'commits of the PR below', below);
  assert.equal(run(r).length, 2, 'before the squash the files are of this PR');
  const base = onMain(r.root, below);
  assert.deepEqual(run({ ...r, base }), []);
  // Same content with another mode is not the file of the base.
  chmodSync(join(r.root, OTHER), 0o755);
  commit(r.root, 'chmod');
  assert.deepEqual(codes(run({ ...r, base })), ['ACCEPTANCE_OUT_OF_SCOPE']);
});

test('7. the record does not free a shared helper, a new file nor a folder that is not of a change', () => {
  const orphan = 'tests/Acceptance/Support/Client.php';
  for (const path of [SHARED, 'tests/Acceptance/.gitattributes', 'tests/Acceptance/OldTicket/NewTest.php', orphan]) {
    const r = repo({ baseFiles: { [orphan]: '<?php\n' } });
    commit(r.root, 'reconcile', { [path]: 'x\n', [RECORD]: record([entry(path, 'x\n')]) });
    const v = run(r);
    assert.deepEqual(codes(v), ['ACCEPTANCE_OUT_OF_SCOPE', 'RECONCILIATION_INVALID'], path);
    assert.match(v.find((x) => x.code === 'RECONCILIATION_INVALID').message, /another change already had in the base/);
  }
});

/** Commits the current index and work tree as a merge with `parents`. */
function mergeCommit(root, parents) {
  sh(root, 'git', ['add', '-A']);
  const tree = sh(root, 'git', ['write-tree']).trim();
  const sha = sh(root, 'git', ['commit-tree', tree, ...parents.flatMap((p) => ['-p', p]), '-m', 'merge']).trim();
  sh(root, 'git', ['reset', '-q', '--hard', sha]);
  return sha;
}

/**
 * The base has a merge of P (strong test) and X (old side branch, weak test).
 * The PR starts at P and merges X keeping the weak test of X: P and X are both
 * merge bases, and against X the difference is empty.
 */
function twoBases(files = validFiles()) {
  const { root } = initRepo({ ...BASE_FILES, [OTHER]: '<?php // weak\n' });
  const start = rev(root);
  sh(root, 'git', ['checkout', '-q', '-b', 'x']);
  const x = commit(root, 'x', { 'src/X.php': '<?php\n' });
  sh(root, 'git', ['checkout', '-q', '-b', 'p', start]);
  const p = commit(root, 'strong test', { [OTHER]: OLD });
  writeFiles(root, { 'src/X.php': '<?php\n' });
  const base = mergeCommit(root, [p, x]);
  sh(root, 'git', ['checkout', '-q', '-b', 'pr', p]);
  writeFiles(root, { 'src/X.php': '<?php\n', [OTHER]: '<?php // weak\n' });
  mergeCommit(root, [p, x]);
  if (files) {
    commit(root, 'spec', files);
    writeFiles(root, { [OWN]: ACCEPTANCE_TEST });
    const { lock } = buildLock(fsTree(root), 'add-demo');
    commit(root, 'lock', { [`${C}/.spec-lock.json`]: `${JSON.stringify(lock, null, 2)}\n` });
    commit(root, 'implement', { [`${C}/tasks.md`]: '## 1. Demo\n\n- [x] 1.1 Build the demo\n' });
    archive(root);
  }
  assert.equal(mergeBases(root, base, 'HEAD').length, 2);
  return { root, base, x, p };
}

test('two merge bases: ambiguous, a violation until the tip of the base is merged', () => {
  const { root, base, x } = twoBases();
  assert.equal(sh(root, 'git', ['diff', '--name-only', x, 'HEAD', '--', OTHER]), '', 'against X the weaker test does not show');
  const out = cli({ root, base }, ['--acceptance-scope', 'enforce']);
  assert.equal(out.status, 1);
  assert.match(out.stdout, /MULTIPLE_MERGE_BASES.*mescle a ponta da base/);
  assert.equal(cli({ root, base }, ['--acceptance-scope', 'warn']).status, 0);
  sh(root, 'git', ['merge', '-q', '--no-edit', '-X', 'ours', base]);
  const merged = cli({ root, base }, ['--acceptance-scope', 'enforce']);
  assert.doesNotMatch(merged.stdout, /MULTIPLE_MERGE_BASES/);
  assert.match(merged.stdout, /ACCEPTANCE_OUT_OF_SCOPE.*OldTest\.php/, 'now the weaker test shows');
});

test('two merge bases also fail a PR that seems to have no change', () => {
  const out = cli(twoBases(null), ['--acceptance-scope', 'enforce']);
  assert.equal(out.status, 1);
  assert.match(out.stdout, /MULTIPLE_MERGE_BASES/);
});

test('a lock made again behind `merge -s ours` is a violation, without force-push', () => {
  const r = repo();
  const first = r.lockCommit;
  sh(r.root, 'git', ['checkout', '-q', '-b', 'new', r.base]);
  sh(r.root, 'git', ['merge', '-q', '-s', 'ours', '--no-edit', 'pr']);
  sh(r.root, 'git', ['checkout', '-q', 'pr']);
  sh(r.root, 'git', ['merge', '-q', '--ff-only', 'new']);
  commit(r.root, 'spec again', validFiles());
  writeFiles(r.root, { [OWN]: '<?php // weaker\n', [OTHER]: '<?php // weaker\n' });
  const { lock } = buildLock(fsTree(r.root), 'add-demo', [OTHER]);
  const second = commit(r.root, 'lock again', { [`${C}/.spec-lock.json`]: `${JSON.stringify(lock, null, 2)}\n` });
  commit(r.root, 'implement', { [`${C}/tasks.md`]: '## 1. Demo\n\n- [x] 1.1 Build the demo\n' });
  archive(r.root);
  for (const mode of ['off', 'enforce']) {
    const out = cli(r, ['--acceptance-scope', mode]);
    assert.equal(out.status, 1, mode);
    assert.match(out.stdout, new RegExp(`LOCK_RECREATED.*2 commits create .*${first.slice(0, 8)}, ${second.slice(0, 8)}`));
  }
});

test('merging the base after the lock is not a second lock; a lock born in a merge commit is no lock', () => {
  const r = repo();
  const base = onMain(r.root, { 'src/Main.php': '<?php\n' });
  mergeWith(r.root, 'main');
  assert.deepEqual(integrityCodes({ ...r, base }), []);
  const { root, base: start } = initRepo(BASE_FILES);
  sh(root, 'git', ['checkout', '-q', '-b', 'pr']);
  commit(root, 'spec', { ...validFiles(), [OWN]: ACCEPTANCE_TEST });
  onMain(root, { 'src/Main.php': '<?php\n' });
  const { lock } = buildLock(fsTree(root), 'add-demo');
  mergeWith(root, 'main', { [`${C}/.spec-lock.json`]: JSON.stringify(lock) });
  assert.deepEqual(integrityCodes({ root, base: start }), ['LOCK_MISSING']);
});

test('a second lock born in a merge commit is a violation too', () => {
  const r = repo();
  const lock = fsTree(r.root).read(`${C}/.spec-lock.json`);
  const base = onMain(r.root, { 'src/Main.php': '<?php\n' });
  const dropped = mergeDropping(r.root, base, `${C}/.spec-lock.json`);
  assert.ok(dropped);
  sh(r.root, 'git', ['checkout', '-q', '-b', 'side', base]);
  commit(r.root, 'side', { 'src/Side.php': '<?php\n' });
  sh(r.root, 'git', ['checkout', '-q', 'pr']);
  mergeWith(r.root, 'side', { [`${C}/.spec-lock.json`]: lock });
  assert.ok(integrityCodes({ ...r, base }).includes('LOCK_RECREATED'));
});

/** Merges `ref` and removes `path` inside the merge commit. */
function mergeDropping(root, ref, path) {
  mergeWith(root, ref, { [path]: null });
  return !fsTree(root).read(path);
}

/** A PR that weakens the test of another ticket and delivers a change in `folder`. */
function changeIn(folder) {
  const r = repo();
  sh(r.root, 'git', ['mv', C, folder]);
  commit(r.root, 'odd folder', { [OTHER]: '<?php // weakened\n' });
  return r;
}

test('a change name with an accent does not escape the check', () => {
  const { root, base } = initRepo(BASE_FILES);
  const files = Object.fromEntries(Object.entries(validFiles()).map(([k, v]) => [k.replace('add-demo', 'ação'), v]));
  commit(root, 'spec', { ...files, [`openspec/changes/ação/specs/peça/spec.md`]: 'x\n', 'tests/Acceptance/AO/PeçaTest.php': '<?php\n' });
  const { lock } = buildLock(fsTree(root), 'ação');
  commit(root, 'lock', { 'openspec/changes/ação/.spec-lock.json': JSON.stringify(lock) });
  assert.deepEqual(integrity({ root, base, head: 'HEAD', change: 'ação' }).violations, [], 'the lock reads the accents');
  sh(root, 'git', ['mv', 'openspec/changes/ação', 'openspec/changes/archive/2026-12-25-ação']);
  commit(root, 'archive', { [OTHER]: '<?php // weakened\n' });
  const out = cli({ root, base }, ['--acceptance-scope', 'enforce']);
  assert.equal(out.status, 1);
  assert.match(out.stdout, /ACCEPTANCE_OUT_OF_SCOPE.*OldTest\.php/);
  commit(root, 'edit', { 'openspec/changes/archive/2026-12-25-ação/specs/nova/ç.md': 'x\n' });
  assert.deepEqual(codes(integrity({ root, base, head: 'HEAD', change: 'ação' }).violations), ['LOCKED_PATH_CHANGED']);
});

test('an archive folder without a date, or a name with a line break, does not escape the check', () => {
  for (const folder of ['openspec/changes/archive/add-demo', 'openspec/changes/archive/2026-12-25-a\n::error::b', 'openspec/changes/a\n::error::b']) {
    const out = cli(changeIn(folder), ['--acceptance-scope', 'enforce'], { actions: true });
    assert.equal(out.status, 1, folder);
    assert.match(out.stdout, /CHANGE_FOLDER_INVALID/);
    assert.doesNotMatch(out.stdout, /^::error::b/m);
  }
});

test('integrity prints a file name with a line break in one line', () => {
  const r = repo();
  commit(r.root, 'odd', { 'tests/Acceptance/AddDemo/a\n::error::x.php': 'a\n' });
  const { violations } = integrity({ ...r, head: 'HEAD', change: 'add-demo' });
  assert.deepEqual(codes(violations), ['LOCKED_PATH_CHANGED']);
  assert.ok(!/\n/.test(violations[0].message + violations[0].file));
});

test('an event without a PR says so', () => {
  const { root } = repo();
  for (const base of ['HEAD', rev(root)]) {
    const out = cli({ root, base }, ['--acceptance-scope', 'enforce']);
    assert.match(out.stdout, /acceptance scope \(enforce\) did not run: this event has no PR \(sem PR\)/);
    assert.doesNotMatch(out.stdout, /this one has 0/);
  }
});

// The three modes, through the command line.

function cli({ root, base }, args = [], { actions = false } = {}) {
  const env = { ...process.env, GITHUB_ACTIONS: actions ? 'true' : '', GITHUB_EVENT_PATH: '' };
  const r = spawnSync(process.execPath, [join(SPEC_ROOT, 'check.mjs'), '--root', root, '--base', base, '--openspec', OPENSPEC, '--no-tests', ...args], { encoding: 'utf8', env });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

function archive(root) {
  const r = spawnSync(OPENSPEC, ['archive', 'add-demo', '--yes', '--json'], { cwd: root, encoding: 'utf8', env: { ...process.env, OPENSPEC_TELEMETRY: '0' } });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  commit(root, 'archive');
}

/** A PR complete for every other check, that weakens the test of another ticket. */
function outOfScope() {
  const r = repo();
  commit(r.root, 'weaken', { [OTHER]: '<?php // weakened\n' });
  archive(r.root);
  return r;
}

test('10. off is the default, and its output is the one from before this check', () => {
  const r = outOfScope();
  const before = `spec-check: add-demo: red-at-lock and conformance are measured outside the CI (--no-tests); the lock hashes were checked.
openspec-validate: ok
spec-lint: ok
spec-scope: ok
spec-archive: ok
spec-integrity: ok
spec-conformance: ok
`;
  assert.deepEqual(cli(r), { status: 0, stdout: before, stderr: '' });
  assert.deepEqual(cli(r, ['--acceptance-scope', 'off']), { status: 0, stdout: before, stderr: '' });
});

test('10. warn annotates the PR and passes; enforce fails', () => {
  const r = outOfScope();
  const warn = cli(r, ['--acceptance-scope', 'warn'], { actions: true });
  assert.equal(warn.status, 0);
  assert.match(warn.stdout, /^::warning file=tests\/Acceptance\/OldTicket\/OldTest\.php::\[spec-acceptance-scope\] ACCEPTANCE_OUT_OF_SCOPE: M /m);
  assert.match(warn.stdout, /^spec-acceptance-scope: 1 warning\(s\)/m);
  assert.doesNotMatch(warn.stdout, /::error/);
  const enforce = cli(r, ['--acceptance-scope', 'enforce'], { actions: true });
  assert.equal(enforce.status, 1);
  assert.match(enforce.stdout, /^::error file=tests\/Acceptance\/OldTicket\/OldTest\.php::\[spec-acceptance-scope\] ACCEPTANCE_OUT_OF_SCOPE: M /m);
});

test('10. warn does not soften the other checks', () => {
  const r = repo();
  commit(r.root, 'weaken own', { [OWN]: '<?php // weaker\n' });
  archive(r.root);
  const warn = cli(r, ['--acceptance-scope', 'warn'], { actions: true });
  assert.equal(warn.status, 1);
  assert.match(warn.stdout, /::error .*LOCKED_PATH_CHANGED/);
  assert.match(warn.stdout, /::warning .*ACCEPTANCE_CHANGED_AFTER_LOCK/);
});

test('10. with the scope on, integrity ignores refs/replace too', () => {
  const r = repo();
  const before = rev(r.root, `HEAD:${OWN}`);
  commit(r.root, 'weaken own', { [OWN]: '<?php // weaker\n' });
  sh(r.root, 'git', ['replace', rev(r.root, `HEAD:${OWN}`), before]);
  assert.doesNotMatch(cli(r).stdout, /LOCKED_HASH_HEAD/, 'plain git shows the replaced content');
  assert.match(cli(r, ['--acceptance-scope', 'warn']).stdout, /LOCKED_HASH_HEAD/);
});

test('10. enforce passes a PR in scope, with a record moved by the real openspec archive', () => {
  const r = repo();
  const after = `${OLD}// reconciled\n`;
  commit(r.root, 'reconcile', { [OTHER]: after, [RECORD]: record([entry(OTHER, after)]) });
  archive(r.root);
  const out = cli(r, ['--acceptance-scope', 'enforce']);
  assert.equal(out.status, 0, out.stdout + out.stderr);
  assert.match(out.stdout, /^spec-acceptance-scope: ok$/m);
});

test('10. an unknown or empty mode is a usage error', () => {
  const r = repo();
  for (const mode of ['on', '']) {
    const out = cli(r, ['--acceptance-scope', mode]);
    assert.equal(out.status, 2);
    assert.match(out.stderr, /--acceptance-scope must be one of off, warn, enforce/);
  }
});

test('9. a PR without a change: the check does not run, and says so', () => {
  const { root, base } = initRepo(BASE_FILES);
  commit(root, 'tests only', { [OTHER]: '<?php // changed\n' });
  const off = cli({ root, base });
  assert.equal(off.status, 0);
  assert.doesNotMatch(off.stdout, /acceptance scope/);
  const on = cli({ root, base }, ['--acceptance-scope', 'enforce']);
  assert.equal(on.status, 0, on.stdout + on.stderr);
  assert.match(on.stdout, /acceptance scope \(enforce\) did not run: .*this one has 0/);
});
