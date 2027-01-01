// The clean join of the base in a locked file of another change
// (lib/base-join.mjs), seen through integrity and the acceptance scope.
import assert from 'node:assert/strict';
import { chmodSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { acceptanceScope } from '../acceptance-scope.mjs';
import { integrity } from '../integrity.mjs';
import { buildLock } from '../lock.mjs';
import { fsTree, mergeBases, sha256 } from '../lib/repo.mjs';
import { ACCEPTANCE_TEST, commit, initRepo, rev, sh, tempDir, validFiles, writeFiles } from './helpers.mjs';

const C = 'openspec/changes/add-demo';
const OWN = 'tests/Acceptance/AddDemo/DemoTest.php';
const OTHER = 'tests/Acceptance/OldTicket/OldTest.php';

/** A test file of 12 lines; `edits` replaces lines by number (null removes one). */
const php = (edits = {}) =>
  Array.from({ length: 12 }, (_, i) => (i + 1 in edits ? edits[i + 1] : `// line ${i + 1}`))
    .filter((l) => l !== null)
    .map((l) => `${l}\n`)
    .join('');
const MINE = { 2: '// adjusted by this change' };
const THEIRS = { 11: '// adjusted by the base' };
const LOCKED = php(MINE);
const JOINED = php({ ...MINE, ...THEIRS });

/** main with an old ticket; the branch adjusts its test, locks it and implements. */
function repo({ baseFiles = {}, include = [OTHER], beforeLock = {} } = {}) {
  const { root, base } = initRepo({
    'openspec/config.yaml': 'schema: spec-driven\n',
    'openspec/specs/.gitkeep': '',
    'openspec/changes/archive/2026-11-01-old-ticket/proposal.md': 'old\n',
    [OTHER]: php(),
    ...baseFiles,
  });
  // The lock reads the work tree: a machine with autocrlf would change the bytes in it.
  sh(root, 'git', ['config', 'core.autocrlf', 'false']);
  sh(root, 'git', ['checkout', '-q', '-b', 'pr']);
  commit(root, 'spec', validFiles());
  writeFiles(root, { [OWN]: ACCEPTANCE_TEST, [OTHER]: LOCKED, ...beforeLock });
  const { lock } = buildLock(fsTree(root), 'add-demo', include);
  const lockCommit = commit(root, 'lock', { [`${C}/.spec-lock.json`]: `${JSON.stringify(lock, null, 2)}\n` });
  commit(root, 'implement', { 'src/Demo.php': '<?php\n' });
  return { root, base, lockCommit };
}

/** A commit on main; the branch does not have it yet. Returns its SHA. */
function onMain(root, files, before = () => {}) {
  sh(root, 'git', ['checkout', '-q', 'main']);
  before();
  const sha = commit(root, 'main moves', files);
  sh(root, 'git', ['checkout', '-q', 'pr']);
  return sha;
}

/** Merges `ref` into the branch and writes `files` inside the merge commit; a conflict is solved by them. */
function merge(root, ref = 'main', files = {}, args = []) {
  try {
    sh(root, 'git', ['merge', '-q', '--no-ff', '--no-commit', ...args, ref]);
  } catch {
    assert.ok(Object.keys(files).length > 0, 'a conflict nobody solves');
  }
  const sha = commit(root, `merge ${ref}`, files);
  assert.equal(sh(root, 'git', ['rev-list', '--parents', '-1', sha]).trim().split(' ').length, 3, 'a merge commit');
  return sha;
}

const at = (root, path, ref = 'HEAD') => sh(root, 'git', ['show', `${ref}:${path}`]);
const verify = ({ root }, base) => integrity({ root, base, head: 'HEAD', change: 'add-demo' }).violations;
const codes = (violations) => violations.map((v) => v.code).sort();
function scope({ root, lockCommit }, base) {
  const bases = mergeBases(root, base, 'HEAD');
  assert.equal(bases.length, 1);
  return acceptanceScope({ root, base, mergeBase: bases[0], head: 'HEAD', change: 'add-demo', lockCommit });
}
function passes(r, base) {
  assert.deepEqual(verify(r, base), []);
  assert.deepEqual(scope(r, base), []);
}
const BOTH = ['LOCKED_HASH_HEAD', 'LOCKED_PATH_CHANGED'];

test('the base changed another part of the locked test: the clean merge passes', () => {
  const r = repo();
  const base = onMain(r.root, { [OTHER]: php(THEIRS) });
  merge(r.root);
  assert.equal(at(r.root, OTHER), JOINED);
  passes(r, base);
  commit(r.root, 'more code after the merge', { 'src/More.php': '<?php\n' });
  passes(r, base);
  sh(r.root, 'git', ['mv', C, 'openspec/changes/archive/2026-12-25-add-demo']);
  commit(r.root, 'archive');
  passes(r, base);
});

test('the base changed the file and undid it: the merge is the locked content, and passes', () => {
  const r = repo();
  onMain(r.root, { [OTHER]: php(THEIRS) });
  const base = onMain(r.root, { [OTHER]: php() });
  merge(r.root);
  assert.equal(at(r.root, OTHER), LOCKED);
  passes(r, base);
});

test('a touch inside the merge commit is refused, in the part of either side or elsewhere', () => {
  for (const edits of [{ ...MINE, ...THEIRS, 6: '// touch' }, { ...MINE, 11: '// weaker' }, { ...THEIRS }, { ...MINE, ...THEIRS, 12: null }]) {
    const r = repo();
    const base = onMain(r.root, { [OTHER]: php(THEIRS) });
    merge(r.root, 'main', { [OTHER]: php(edits) });
    const v = verify(r, base);
    assert.deepEqual(codes(v), BOTH);
    const head = v.find((x) => x.code === 'LOCKED_HASH_HEAD').message;
    assert.match(head, /differs from the lock at HEAD and is not the clean merge with the base \(the content is not what git merge-file gives with [0-9a-f]{8}\)/);
    assert.match(v.find((x) => x.code === 'LOCKED_PATH_CHANGED').message, /came from the base, but .* is not the clean merge/);
  }
});

test('the scope refuses a touch inside the merge commit, with the same reason', () => {
  const r = repo();
  const base = onMain(r.root, { [OTHER]: php(THEIRS) });
  merge(r.root, 'main', { [OTHER]: `${JOINED}// touch\n` });
  const v = scope(r, base);
  assert.deepEqual(codes(v), ['ACCEPTANCE_OUT_OF_SCOPE']);
  assert.match(v[0].message, /differs from the lock and is not the clean merge with the base/);
});

test('a merge that throws away what the base did to the file is refused, though HEAD equals the lock', () => {
  for (const [files, args] of [[{ [OTHER]: LOCKED }, []], [{}, ['-s', 'ours']]]) {
    const r = repo();
    const base = onMain(r.root, { [OTHER]: php(THEIRS) });
    merge(r.root, 'main', files, args);
    assert.equal(at(r.root, OTHER), LOCKED);
    const v = verify(r, base);
    assert.deepEqual(codes(v), BOTH);
    assert.match(v.find((x) => x.code === 'LOCKED_PATH_CHANGED').message, /came from the base, but .* is not the clean merge/);
    assert.match(v.find((x) => x.code === 'LOCKED_HASH_HEAD').message, /has the locked content at HEAD, but the base changed it/);
  }
});

test('a conflict solved by hand is refused, whatever the solution', () => {
  for (const line of ['// adjusted by both', MINE[2], '// other']) {
    const r = repo();
    const base = onMain(r.root, { [OTHER]: php({ 2: '// other' }) });
    merge(r.root, 'main', { [OTHER]: php({ 2: line }) });
    const v = verify(r, base);
    assert.deepEqual(codes(v), BOTH, line);
    assert.match(v[0].message, /without conflict/);
  }
});

test('a commit of the PR that touches the file is refused, before or after the merge, also when undone', () => {
  for (const [first, undo] of [['edit', false], ['edit', true], ['merge', false], ['merge', true]]) {
    const r = repo();
    const base = onMain(r.root, { [OTHER]: php(THEIRS) });
    if (first === 'merge') merge(r.root);
    const before = at(r.root, OTHER);
    const shas = [commit(r.root, 'weaken', { [OTHER]: before.replace('// line 6\n', '') })];
    if (undo) shas.push(commit(r.root, 'restore', { [OTHER]: before }));
    if (first === 'edit') merge(r.root);
    assert.equal(at(r.root, OTHER) === JOINED, undo);
    const changed = verify(r, base).filter((v) => v.code === 'LOCKED_PATH_CHANGED').map((v) => v.message);
    // The commit of the base is refused too while HEAD is not the clean merge.
    const refused = undo ? shas : [...shas, base];
    assert.deepEqual(changed.map((m) => m.slice('commit '.length, 'commit '.length + 8)).sort(), refused.map((sha) => sha.slice(0, 8)).sort(), `${first} ${undo}`);
  }
});

test('a commit of the PR that makes the clean merge by hand, without merging the base, is refused', () => {
  const r = repo();
  const base = onMain(r.root, { [OTHER]: php(THEIRS) });
  commit(r.root, 'by hand', { [OTHER]: JOINED });
  assert.deepEqual(codes(verify(r, base)), BOTH);
  assert.deepEqual(codes(scope(r, base)), ['ACCEPTANCE_OUT_OF_SCOPE']);
  // Merging the base afterwards gives the right content, and the commit is still there.
  merge(r.root, 'main', { [OTHER]: JOINED });
  assert.deepEqual(codes(verify(r, base)), ['LOCKED_PATH_CHANGED']);
});

test('a cherry-pick of the commit of the base is a commit of the PR', () => {
  const r = repo();
  const base = onMain(r.root, { [OTHER]: php(THEIRS) });
  sh(r.root, 'git', ['cherry-pick', base]);
  assert.equal(at(r.root, OTHER), JOINED);
  assert.deepEqual(codes(verify(r, base)), BOTH);
});

test('merging a branch that is not the base frees nothing', () => {
  const r = repo();
  sh(r.root, 'git', ['checkout', '-q', '-b', 'side', r.base]);
  commit(r.root, 'side', { [OTHER]: php(THEIRS) });
  sh(r.root, 'git', ['checkout', '-q', 'pr']);
  merge(r.root, 'side');
  assert.equal(at(r.root, OTHER), JOINED);
  assert.deepEqual(codes(verify(r, r.base)), BOTH);
  // Nor does it when the branch also merges a base that did not touch the file.
  const base = onMain(r.root, { 'src/Main.php': '<?php\n' });
  merge(r.root);
  assert.deepEqual(codes(verify(r, base)), BOTH);
});

test('the base removes or renames the file: refused, with the file kept or gone', () => {
  for (const to of [null, 'tests/Acceptance/OldTicket/RenamedTest.php', 'tests/Acceptance/NewTicket/OldTest.php']) {
    for (const keep of [true, false]) {
      const r = repo();
      const base = onMain(r.root, { [OTHER]: null, ...(to ? { [to]: php() } : {}) });
      merge(r.root, 'main', { [OTHER]: keep ? LOCKED : null, ...(to ? { [to]: LOCKED } : {}) });
      const c = codes(verify(r, base));
      assert.ok(c.includes('LOCKED_PATH_CHANGED'), `${to} ${keep}`);
      assert.equal(c.includes('LOCKED_FILE_MISSING'), !keep);
    }
  }
});

test('a file the base did not have when the branch was cut is refused', () => {
  const path = 'tests/Acceptance/OldTicket/NewTest.php';
  const r = repo({ beforeLock: { [path]: LOCKED }, include: [path] });
  const base = onMain(r.root, { [path]: php(THEIRS) });
  merge(r.root, 'main', { [path]: JOINED });
  const v = verify(r, base);
  assert.deepEqual(codes(v), BOTH);
  assert.match(v[0].message, /not a regular file at the common ancestor/);
});

test('two merges of the base in a row pass, and the last one counts', () => {
  const r = repo();
  onMain(r.root, { [OTHER]: php(THEIRS) });
  merge(r.root);
  const base = onMain(r.root, { [OTHER]: php({ ...THEIRS, 7: '// adjusted again' }) });
  merge(r.root);
  assert.equal(at(r.root, OTHER), php({ ...MINE, ...THEIRS, 7: '// adjusted again' }));
  passes(r, base);
  // What the first merge dropped does not come back clean.
  const dropped = repo();
  onMain(dropped.root, { [OTHER]: php(THEIRS) });
  merge(dropped.root, 'main', { [OTHER]: LOCKED });
  const later = onMain(dropped.root, { 'src/Main.php': '<?php\n' });
  merge(dropped.root);
  assert.deepEqual(codes(verify(dropped, later)), BOTH);
});

test('a base merged before the lock is the ancestor of the next merge', () => {
  const { root } = repo();
  sh(root, 'git', ['reset', '-q', '--hard', 'HEAD~2']);
  onMain(root, { [OTHER]: php(THEIRS) });
  merge(root);
  writeFiles(root, { [OWN]: ACCEPTANCE_TEST, [OTHER]: JOINED });
  const { lock } = buildLock(fsTree(root), 'add-demo', [OTHER]);
  const r = { root, lockCommit: commit(root, 'lock', { [`${C}/.spec-lock.json`]: `${JSON.stringify(lock, null, 2)}\n` }) };
  const before = rev(root, 'main');
  passes(r, before);
  // No base after the lock: the case does not apply, and the message is the old one.
  commit(root, 'touch', { [OTHER]: `${JOINED}// touch\n` });
  const v = verify(r, before);
  assert.deepEqual(codes(v), BOTH);
  assert.ok(v.every((x) => !/clean merge/.test(x.message)));
  sh(root, 'git', ['reset', '-q', '--hard', r.lockCommit]);
  const base = onMain(root, { [OTHER]: php({ ...THEIRS, 7: '// adjusted again' }) });
  merge(root);
  passes(r, base);
});

test('a --base newer than the one the branch merged: the merged one counts', () => {
  const r = repo();
  onMain(r.root, { [OTHER]: php(THEIRS) });
  merge(r.root);
  const base = onMain(r.root, { [OTHER]: php({ 2: '// conflicts now', 11: '// changed again' }) });
  passes(r, base);
});

test('a branch that never merged the base after the lock is judged as before', () => {
  const r = repo();
  const base = onMain(r.root, { [OTHER]: php(THEIRS) });
  passes(r, base);
  commit(r.root, 'touch', { [OTHER]: `${LOCKED}// touch\n` });
  const v = verify(r, base);
  assert.deepEqual(v.map((x) => x.message.replace(/^commit [0-9a-f]{8}/, 'commit X')), [`commit X changes locked path ${OTHER} (M)`, `${OTHER} differs from the lock at HEAD`]);
});

test('what is not a test of another change stays locked, also with the clean merge of the base', () => {
  const PROJECT = 'openspec/ozea.json';
  const project = (prefix, priv) => `{\n  "scenarioPrefix": "${prefix}",\n\n\n\n\n\n  "private": ["${priv}/**"]\n}\n`;
  const LIVING = 'openspec/specs/old/spec.md';
  for (const [path, old, mine, theirs, joined] of [
    [OWN, php(), LOCKED, php(THEIRS), JOINED],
    [`${C}/proposal.md`, php(), LOCKED, php(THEIRS), JOINED],
    [`${C}/specs/demo/spec.md`, php(), LOCKED, php(THEIRS), JOINED],
    [`${C}/design.md`, php(), LOCKED, php(THEIRS), JOINED],
    [LIVING, php(), LOCKED, php(THEIRS), JOINED],
    ['openspec/config.yaml', php(), LOCKED, php(THEIRS), JOINED],
    ['tests/Acceptance/AcceptanceTestCase.php', php(), LOCKED, php(THEIRS), JOINED],
    ['tests/Acceptance/Support/Client.php', php(), LOCKED, php(THEIRS), JOINED],
    ['tests/Acceptance/.gitattributes', php(), LOCKED, php(THEIRS), JOINED],
    ['src/Production.php', php(), LOCKED, php(THEIRS), JOINED],
    ['docs/adr/0001-demo.md', php(), LOCKED, php(THEIRS), JOINED],
    [PROJECT, project('RCV', 'src'), project('AB', 'src'), project('RCV', 'lib'), project('AB', 'lib')],
  ]) {
    const r = repo({ baseFiles: { [path]: old }, beforeLock: { [path]: mine }, include: [OTHER, path] });
    const base = onMain(r.root, { [path]: theirs });
    merge(r.root);
    assert.equal(at(r.root, path), joined, path);
    const v = verify(r, base);
    assert.deepEqual(codes(v), BOTH, path);
    assert.ok(v.every((x) => x.file === path && !/clean merge/.test(x.message)), path);
    if (path === OWN) assert.deepEqual(codes(scope(r, base)), ['ACCEPTANCE_OUT_OF_SCOPE'], 'the scope does not free it either');
  }
});

test('the lock itself changed by the base is refused', () => {
  const r = repo();
  const path = `${C}/.spec-lock.json`;
  const lock = at(r.root, path);
  const base = onMain(r.root, { [path]: '{"files":{}}\n' });
  merge(r.root, 'main', { [path]: '{"files":{}}\n' });
  assert.deepEqual(codes(verify(r, base)).filter((c) => c !== 'LOCKED_PATH_CHANGED'), ['LOCKED_HASH_HEAD']);
  assert.ok(codes(verify(r, base)).includes('LOCKED_PATH_CHANGED'));
  assert.notEqual(at(r.root, path), lock);
});

/** Commits the work tree as a merge with `parents`. */
function mergeCommit(root, parents) {
  sh(root, 'git', ['add', '-A']);
  const tree = sh(root, 'git', ['write-tree']).trim();
  const sha = sh(root, 'git', ['commit-tree', tree, ...parents.flatMap((p) => ['-p', p]), '-m', 'merge']).trim();
  sh(root, 'git', ['reset', '-q', '--hard', sha]);
  return sha;
}

test('more than one common ancestor between HEAD and the base is refused', () => {
  const r = repo();
  const a = onMain(r.root, { [OTHER]: php(THEIRS) });
  sh(r.root, 'git', ['checkout', '-q', '-b', 'b', r.base]);
  const b = commit(r.root, 'b', { 'src/B.php': '<?php\n' });
  sh(r.root, 'git', ['checkout', '-q', 'main']);
  writeFiles(r.root, { 'src/B.php': '<?php\n' });
  const base = mergeCommit(r.root, [a, b]);
  sh(r.root, 'git', ['checkout', '-q', 'pr']);
  merge(r.root, a);
  merge(r.root, b);
  assert.equal(at(r.root, OTHER), JOINED);
  assert.equal(mergeBases(r.root, base, 'HEAD').length, 2);
  const v = verify(r, base);
  assert.deepEqual(codes(v), BOTH);
  assert.match(v.find((x) => x.code === 'LOCKED_HASH_HEAD').message, /HEAD and the base have 2 merge bases/);
  merge(r.root, base);
  passes(r, base);
});

test('more than one common ancestor between the lock and the merged base is refused', () => {
  const { root, base: start } = repo();
  sh(root, 'git', ['checkout', '-q', '-b', 'b', start]);
  const b = commit(root, 'b', { 'src/B.php': '<?php\n' });
  const a = onMain(root, { 'src/A.php': '<?php\n' });
  // The branch has a and b before the lock, each by its own merge; main joins them on its own.
  sh(root, 'git', ['reset', '-q', '--hard', 'HEAD~2']);
  merge(root, a);
  merge(root, b);
  writeFiles(root, { [OWN]: ACCEPTANCE_TEST, [OTHER]: LOCKED });
  const { lock } = buildLock(fsTree(root), 'add-demo', [OTHER]);
  const lockCommit = commit(root, 'lock', { [`${C}/.spec-lock.json`]: `${JSON.stringify(lock, null, 2)}\n` });
  sh(root, 'git', ['checkout', '-q', 'main']);
  writeFiles(root, { 'src/B.php': '<?php\n' });
  mergeCommit(root, [a, b]);
  // Two merge bases, and both from before the lock: no base was joined, and the message is the old one.
  sh(root, 'git', ['checkout', '-q', 'pr']);
  const touched = commit(root, 'touch', { [OTHER]: `${LOCKED}// touch\n` });
  assert.equal(mergeBases(root, rev(root, 'main'), touched).length, 2);
  const before = verify({ root }, rev(root, 'main'));
  assert.deepEqual(codes(before), BOTH);
  assert.ok(before.every((x) => !/clean merge/.test(x.message)));
  sh(root, 'git', ['reset', '-q', '--hard', lockCommit]);
  const base = onMain(root, { [OTHER]: php(THEIRS) });
  merge(root);
  assert.equal(at(root, OTHER), JOINED);
  assert.equal(mergeBases(root, base, 'HEAD').length, 1);
  assert.equal(mergeBases(root, lockCommit, base).length, 2);
  const v = verify({ root }, base);
  assert.deepEqual(codes(v), BOTH);
  assert.match(v.find((x) => x.code === 'LOCKED_HASH_HEAD').message, /the lock commit and the joined base [0-9a-f]{8} have 2 merge bases/);
});

test('a new mode, from the base or inside the merge commit, and a symbolic link are refused', () => {
  const r = repo();
  const fromBase = onMain(r.root, { [OTHER]: php(THEIRS) }, () => chmodSync(join(r.root, OTHER), 0o755));
  merge(r.root);
  assert.equal(at(r.root, OTHER), JOINED);
  assert.deepEqual(codes(verify(r, fromBase)), BOTH);

  const inMerge = repo();
  const base = onMain(inMerge.root, { [OTHER]: php(THEIRS) });
  merge(inMerge.root);
  chmodSync(join(inMerge.root, OTHER), 0o755);
  sh(inMerge.root, 'git', ['commit', '-q', '-a', '--amend', '--no-edit']);
  const v = verify(inMerge, base);
  assert.deepEqual(codes(v), BOTH);
  assert.match(v[0].message, /its mode is 100644 at the lock commit and 100755 at HEAD/);
  assert.deepEqual(codes(scope(inMerge, base)), ['ACCEPTANCE_OUT_OF_SCOPE']);

  const link = repo();
  const moved = onMain(link.root, { [OTHER]: php(THEIRS) });
  merge(link.root);
  rmSync(join(link.root, OTHER));
  symlinkSync('OldTest.php.real', join(link.root, OTHER));
  sh(link.root, 'git', ['commit', '-q', '-a', '--amend', '--no-edit']);
  assert.match(verify(link, moved)[0].message, /not a regular file at HEAD/);
});

test('a lock whose hash is not the one of the lock commit frees nothing', () => {
  const r = repo();
  sh(r.root, 'git', ['reset', '-q', '--hard', 'HEAD~1']);
  const path = `${C}/.spec-lock.json`;
  const lock = JSON.parse(at(r.root, path));
  lock.files[OTHER] = '0'.repeat(64);
  writeFiles(r.root, { [path]: JSON.stringify(lock) });
  sh(r.root, 'git', ['commit', '-q', '-a', '--amend', '--no-edit']);
  const base = onMain(r.root, { [OTHER]: php(THEIRS) });
  merge(r.root);
  assert.deepEqual(codes(verify(r, base)), ['LOCKED_HASH_HEAD', 'LOCKED_PATH_CHANGED', 'LOCK_HASH_MISMATCH']);
  assert.deepEqual(codes(scope({ ...r, lockCommit: rev(r.root, 'HEAD^1') }, base)), ['ACCEPTANCE_OUT_OF_SCOPE']);
});

test('an own test listed once more, with its path in another form, is not a file of another change', () => {
  const r = repo({ baseFiles: { [OWN]: php() }, beforeLock: { [OWN]: LOCKED }, include: [OTHER, `./${OWN}`] });
  const base = onMain(r.root, { [OWN]: php(THEIRS) });
  merge(r.root);
  assert.equal(at(r.root, OWN), JOINED);
  const files = verify(r, base).filter((v) => v.code === 'LOCKED_HASH_HEAD').map((v) => v.file);
  assert.deepEqual(files.sort(), [`./${OWN}`, OWN]);
});

test('a binary file is refused', () => {
  const bin = (s) => `\0${s}`;
  const r = repo({ baseFiles: { [OTHER]: bin(php()) }, beforeLock: { [OTHER]: bin(LOCKED) } });
  const base = onMain(r.root, { [OTHER]: bin(php(THEIRS)) });
  merge(r.root, 'main', { [OTHER]: bin(JOINED) });
  assert.deepEqual(codes(verify(r, base)), BOTH);
});

test('the bytes are compared: CRLF, no final line break and accents join, another line ending does not', () => {
  const odd = (s) => `// peça\n${s}`.replaceAll('\n', '\r\n').replace(/\r\n$/, '');
  const odds = { baseFiles: { [OTHER]: odd(php()), '.gitattributes': '* -text\n' }, beforeLock: { [OTHER]: odd(LOCKED) } };
  const r = repo(odds);
  const base = onMain(r.root, { [OTHER]: odd(php(THEIRS)) });
  merge(r.root);
  assert.equal(at(r.root, OTHER), odd(JOINED));
  passes(r, base);
  const other = repo(odds);
  const moved = onMain(other.root, { [OTHER]: odd(php(THEIRS)) });
  merge(other.root, 'main', { [OTHER]: odd(JOINED).replaceAll('\r\n', '\n') });
  assert.deepEqual(codes(verify(other, moved)), BOTH);
});

test('refs/replace do not make a touched file look like the clean merge', () => {
  const r = repo();
  const base = onMain(r.root, { [OTHER]: php(THEIRS) });
  merge(r.root, 'main', { [OTHER]: `${JOINED}// touch\n` });
  const touched = rev(r.root, `HEAD:${OTHER}`);
  writeFiles(r.root, { 'build/joined': JOINED });
  const joined = sh(r.root, 'git', ['hash-object', '-w', 'build/joined']).trim();
  sh(r.root, 'git', ['replace', touched, joined]);
  assert.equal(at(r.root, OTHER), JOINED, 'plain git shows the replaced content');
  assert.deepEqual(codes(verify(r, base)), BOTH);
});

/** Runs `body` with these git settings, as a machine could have them. */
function withGitConfig(settings, body) {
  const env = { GIT_CONFIG_COUNT: String(Object.keys(settings).length) };
  Object.entries(settings).forEach(([key, value], i) => Object.assign(env, { [`GIT_CONFIG_KEY_${i}`]: key, [`GIT_CONFIG_VALUE_${i}`]: value }));
  Object.assign(process.env, env);
  try {
    body();
  } finally {
    for (const key of Object.keys(env)) delete process.env[key];
  }
}
const lines = (list) => list.map((l) => `${l}\n`).join('');

test('a conflict of git solved by hand with what merge-file gives is refused', () => {
  // merge-file (myers) joins these three; git merge (histogram) stops at a conflict.
  const old = ['    $a = 1;', '}', '    */', '    $a = 1;', '}', '    $this->get();'];
  const theirs = ['    $a = 1;', '    $a = 1;', '}', '    $this->get();', '    */', '    $a = 1;', '    new', '    $this->get();'];
  const r = repo({ baseFiles: { [OTHER]: lines(old) }, beforeLock: { [OTHER]: lines([...old, '    mine']) } });
  const base = onMain(r.root, { [OTHER]: lines(theirs) });
  assert.throws(() => sh(r.root, 'git', ['merge', '-q', '--no-ff', '--no-commit', 'main']), 'git stops at the conflict');
  commit(r.root, 'solved by hand', { [OTHER]: lines([...theirs, '    mine']) });
  const refused = () => {
    const v = verify(r, base);
    assert.deepEqual(codes(v), BOTH);
    assert.match(v[0].message, /the real merge has a conflict or another result/);
    assert.deepEqual(codes(scope(r, base)), ['ACCEPTANCE_OUT_OF_SCOPE']);
  };
  refused();
  withGitConfig({ 'diff.algorithm': 'myers' }, refused);
});

test('a file git does not merge by attribute, solved by hand, is refused', () => {
  const r = repo({ baseFiles: { '.gitattributes': '*.php -merge\n' } });
  const base = onMain(r.root, { [OTHER]: php(THEIRS) });
  merge(r.root, 'main', { [OTHER]: JOINED });
  const v = verify(r, base);
  assert.deepEqual(codes(v), BOTH);
  assert.match(v[0].message, /the real merge has a conflict/);
});

test('a conflict in another file of the merge does not count against the locked test', () => {
  const r = repo({ baseFiles: { 'src/Early.php': '<?php // old\n' }, beforeLock: { 'src/Early.php': '<?php // mine\n' } });
  const base = onMain(r.root, { [OTHER]: php(THEIRS), 'src/Early.php': '<?php // base\n' });
  assert.throws(() => sh(r.root, 'git', ['merge', '-q', '--no-ff', '--no-commit', 'main']), 'the code has a conflict');
  commit(r.root, 'solve the code', { 'src/Early.php': '<?php // both\n' });
  assert.equal(at(r.root, OTHER), JOINED);
  passes(r, base);
});

test('a git without merge-tree --merge-base refuses', () => {
  const r = repo();
  const base = onMain(r.root, { [OTHER]: php(THEIRS) });
  merge(r.root);
  const bin = tempDir('spec-git-');
  const real = sh(r.root, 'sh', ['-c', 'command -v git']).trim();
  writeFileSync(join(bin, 'git'), `#!/bin/sh\nfor a in "$@"; do [ "$a" = merge-tree ] && exit 129; done\nexec "${real}" "$@"\n`, { mode: 0o755 });
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  try {
    const v = verify(r, base);
    assert.deepEqual(codes(v), BOTH);
    assert.match(v[0].message, /this git cannot repeat the merge/);
  } finally {
    process.env.PATH = path;
  }
});

test('the conflict style of the machine does not change the answer', () => {
  const [old, mine, theirs] = ['bbaab', 'bbab', 'abbbab'].map((s) => lines([...s]));
  const r = repo({ baseFiles: { [OTHER]: old }, beforeLock: { [OTHER]: mine } });
  const base = onMain(r.root, { [OTHER]: theirs });
  merge(r.root);
  // git merge-file only reads the setting inside a repository: the temporary folder may be in one.
  const before = process.env.TMPDIR;
  process.env.TMPDIR = join(r.root, 'tmp');
  writeFiles(r.root, { 'tmp/.gitkeep': '' });
  try {
    for (const style of ['merge', 'diff3', 'zdiff3']) withGitConfig({ 'merge.conflictStyle': style }, () => passes(r, base));
  } finally {
    if (before === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = before;
  }
});

test('what the base changed only inside a merge commit of its own cannot be thrown away', () => {
  const r = repo();
  sh(r.root, 'git', ['checkout', '-q', '-b', 'feature', 'main']);
  commit(r.root, 'feature', { 'src/Feature.php': '<?php\n' });
  sh(r.root, 'git', ['checkout', '-q', 'main']);
  commit(r.root, 'main', { 'src/Main.php': '<?php\n' });
  const base = merge(r.root, 'feature', { [OTHER]: php(THEIRS) });
  sh(r.root, 'git', ['checkout', '-q', 'pr']);
  const before = rev(r.root);
  merge(r.root);
  assert.equal(at(r.root, OTHER), JOINED);
  passes(r, base);
  sh(r.root, 'git', ['reset', '-q', '--hard', before]);
  merge(r.root, 'main', { [OTHER]: LOCKED });
  const v = verify(r, base);
  assert.deepEqual(codes(v), ['LOCKED_HASH_HEAD']);
  assert.match(v[0].message, /has the locked content at HEAD, but the base changed it after that and this is not the clean merge/);
  const s = scope(r, base);
  assert.deepEqual(codes(s), ['ACCEPTANCE_OUT_OF_SCOPE']);
  assert.match(s[0].message, /has the locked content, but the base changed it/);
});

test('a new mode of the base thrown away is refused too', () => {
  const r = repo();
  const base = onMain(r.root, {}, () => chmodSync(join(r.root, OTHER), 0o755));
  merge(r.root, 'main', {}, ['-s', 'ours']);
  assert.deepEqual(codes(verify(r, base)), BOTH);
});

test('the base removed the file and created it again, or moved it and left a stub: refused', () => {
  const moved = 'tests/Acceptance/OldTicket/MovedTest.php';
  const stub = php(THEIRS);
  const ways = {
    'removed and created': [{ [OTHER]: null }, { [OTHER]: stub }],
    'moved, then a stub': [{ [OTHER]: null, [moved]: php() }, { [OTHER]: stub }],
  };
  for (const [name, steps] of Object.entries(ways)) {
    const r = repo();
    let base;
    for (const files of steps) base = onMain(r.root, files);
    merge(r.root, 'main', { [OTHER]: JOINED });
    const v = verify(r, base);
    assert.ok(codes(v).includes('LOCKED_HASH_HEAD'), name);
    assert.match(v.find((x) => x.code === 'LOCKED_HASH_HEAD').message, /the base removed or moved it in [0-9a-f]{8} and created it again/, name);
  }
  // Moved and stubbed in one commit: for git an ordinary edit, and the part the lock adjusted is gone.
  const r = repo();
  const base = onMain(r.root, { [moved]: php(), [OTHER]: '// moved\n' });
  merge(r.root, 'main', { [OTHER]: LOCKED });
  assert.deepEqual(codes(verify(r, base)), BOTH);
});

test('the base removed the file inside a merge commit and created it again: refused', () => {
  const r = repo();
  sh(r.root, 'git', ['checkout', '-q', '-b', 'feature', 'main']);
  commit(r.root, 'feature', { 'src/Feature.php': '<?php\n' });
  sh(r.root, 'git', ['checkout', '-q', 'main']);
  commit(r.root, 'main', { 'src/Main.php': '<?php\n' });
  merge(r.root, 'feature', { [OTHER]: null });
  const base = commit(r.root, 'again', { [OTHER]: php(THEIRS) });
  sh(r.root, 'git', ['checkout', '-q', 'pr']);
  merge(r.root, 'main', { [OTHER]: JOINED });
  assert.match(verify(r, base).find((x) => x.code === 'LOCKED_HASH_HEAD').message, /removed or moved it/);
});

test('the acceptance folders are the ones of the lock commit, also when the base changes the settings', () => {
  const PROJECT = 'openspec/ozea.json';
  const project = (dir) => `${JSON.stringify({ acceptance: [{ name: 'api', dir, runner: 'phpunit' }] })}\n`;
  // The base moves the folders: the locked test is still a test of another change.
  const r = repo();
  const base = onMain(r.root, { [PROJECT]: project('tests/New/{Change}'), [OTHER]: php(THEIRS) });
  merge(r.root);
  passes(r, base);
  // By the new settings the own test would belong to a change called "acceptance".
  const own = repo({ baseFiles: { [OWN]: php(), 'openspec/changes/archive/2026-11-02-acceptance/proposal.md': 'old\n' }, beforeLock: { [OTHER]: LOCKED, [OWN]: LOCKED } });
  const moved = onMain(own.root, { [PROJECT]: project('tests/{Change}/AddDemo'), [OWN]: php(THEIRS) });
  merge(own.root);
  assert.equal(at(own.root, OWN), JOINED);
  const v = verify(own, moved);
  assert.deepEqual(codes(v), BOTH);
  assert.ok(v.every((x) => x.file === OWN));
});

test('local grafts do not turn a commit of the PR into one of the base', () => {
  const r = repo();
  sh(r.root, 'git', ['checkout', '-q', '-b', 'side', r.base]);
  const weaken = commit(r.root, 'weaken', { [OTHER]: php({ 6: null }) });
  const restore = commit(r.root, 'restore', { [OTHER]: php() });
  const base = onMain(r.root, { [OTHER]: php(THEIRS) });
  merge(r.root, 'side');
  merge(r.root);
  assert.equal(at(r.root, OTHER), JOINED);
  writeFiles(r.root, { '.git/info/grafts': `${base} ${r.base} ${restore}\n` });
  const changed = verify(r, base).map((v) => v.message.slice('commit '.length, 'commit '.length + 8));
  assert.deepEqual(changed.sort(), [weaken, restore].map((sha) => sha.slice(0, 8)).sort());
});

test('the lock that writes the path as ./x is told so', () => {
  const r = repo({ include: [OTHER, `./${OTHER}`] });
  const base = onMain(r.root, { [OTHER]: php(THEIRS) });
  merge(r.root);
  const v = verify(r, base);
  assert.deepEqual(v.map((x) => [x.code, x.file]), [['LOCKED_HASH_HEAD', `./${OTHER}`]]);
  assert.match(v[0].message, /the lock writes the path in another form than git, which has tests\/Acceptance\/OldTicket\/OldTest\.php/);
  // Alone in the lock, it does not let the change of the base be thrown away either.
  const alone = repo({ include: [`./${OTHER}`] });
  const later = onMain(alone.root, { [OTHER]: php(THEIRS) });
  merge(alone.root, 'main', { [OTHER]: LOCKED });
  assert.deepEqual(codes(verify(alone, later)), ['LOCKED_HASH_HEAD']);
});

test('a folder that is of two changes, or inside openspec/, is not free', () => {
  // add--demo and add-demo are both AddDemo in PascalCase: the folder is the own one.
  const project = `${JSON.stringify({ acceptance: [{ name: 'api', dir: 'tests/Acceptance/{Change}', runner: 'phpunit' }, { name: 'web', dir: 'openspec/web/{change}', runner: 'playwright' }] })}\n`;
  // The base moving the folders afterwards does not change whose it was at the lock.
  const moved = { 'openspec/ozea.json': project.replace('tests/Acceptance/', 'tests/New/') };
  for (const [path, files, more = {}] of [
    [OWN, { 'openspec/changes/archive/2026-11-02-add--demo/proposal.md': 'old\n' }],
    [OWN, { 'openspec/changes/archive/2026-11-02-add--demo/proposal.md': 'old\n' }, moved],
    ['openspec/web/old-ticket/old.spec.ts', { 'openspec/ozea.json': project }],
  ]) {
    const r = repo({ baseFiles: { ...files, [path]: php() }, beforeLock: { [path]: LOCKED }, include: [OTHER, path] });
    const base = onMain(r.root, { [path]: php(THEIRS), ...more });
    merge(r.root);
    assert.equal(at(r.root, path), JOINED);
    assert.deepEqual(codes(verify(r, base)), BOTH, path);
  }
});

const HELPER = 'tests/Acceptance/Support/Assert.php';

/** Merges a side branch into main and writes `files` only inside that merge commit. */
function insideMergeOnMain(root, files) {
  sh(root, 'git', ['checkout', '-q', '-b', 'feature', 'main']);
  commit(root, 'feature', { 'src/Feature.php': '<?php\n' });
  sh(root, 'git', ['checkout', '-q', 'main']);
  commit(root, 'main', { 'src/Main.php': '<?php\n' });
  const sha = merge(root, 'feature', files);
  sh(root, 'git', ['checkout', '-q', 'pr']);
  return sha;
}

test('a change folder made up by the PR does not turn a helper into a test of another change', () => {
  const r = repo({ baseFiles: { [HELPER]: php() }, include: [OTHER, HELPER], beforeLock: { [HELPER]: LOCKED, 'openspec/changes/support/x': 'x\n' } });
  commit(r.root, 'remove the folder', { 'openspec/changes/support/x': null });
  const base = onMain(r.root, { [HELPER]: php(THEIRS) });
  merge(r.root);
  assert.equal(at(r.root, HELPER), JOINED);
  assert.deepEqual(codes(verify(r, base)), BOTH);
  assert.deepEqual(codes(scope(r, base)), ['ACCEPTANCE_OUT_OF_SCOPE']);
});

test('acceptance folders moved by the PR do not turn a helper into a test of another change', () => {
  const PROJECT = 'openspec/ozea.json';
  const project = (...dirs) => `${JSON.stringify({ acceptance: dirs.map((dir, i) => ({ name: `s${i}`, dir, runner: 'playwright' })) })}\n`;
  const path = 'lib/old-ticket/helper.ts';
  const r = repo({
    baseFiles: { [PROJECT]: project('tests/Acceptance/{Change}'), [path]: php() },
    beforeLock: { [PROJECT]: project('tests/Acceptance/{Change}', 'lib/{change}'), [path]: LOCKED },
    include: [OTHER, path],
  });
  const base = onMain(r.root, { [path]: php(THEIRS) });
  merge(r.root);
  assert.deepEqual(codes(verify(r, base)), BOTH);
});

test('any locked file the base changed inside a merge commit cannot be thrown away, nor joined', () => {
  for (const [path, old, mine, theirs] of [
    [HELPER, php(), php(), php(THEIRS)],
    ['openspec/config.yaml', 'schema: spec-driven\n', 'schema: spec-driven\n', 'schema: spec-driven\nrules: {}\n'],
    ['src/Production.php', php(), LOCKED, php(THEIRS)],
  ]) {
    const r = repo({ baseFiles: { [path]: old }, beforeLock: { [path]: mine }, include: [OTHER, path] });
    const base = insideMergeOnMain(r.root, { [path]: theirs });
    const before = rev(r.root);
    merge(r.root, 'main', { [path]: mine });
    const v = verify(r, base);
    assert.deepEqual(v.map((x) => [x.code, x.file]), [['LOCKED_HASH_HEAD', path]]);
    assert.match(v[0].message, /has the locked content at HEAD, but the base changed it after that; only an acceptance test of another change may take/);
    if (path === HELPER) assert.deepEqual(codes(scope(r, base)), ['ACCEPTANCE_OUT_OF_SCOPE']);
    sh(r.root, 'git', ['reset', '-q', '--hard', before]);
    merge(r.root);
    assert.deepEqual(codes(verify(r, base)), ['LOCKED_HASH_HEAD'], 'the join does not save it');
  }
});

test('a locked link the base pointed elsewhere cannot be thrown away', () => {
  const path = 'tests/Acceptance/OldTicket/LinkTest.php';
  const link = (root, target) => {
    rmSync(join(root, path), { force: true });
    symlinkSync(target, join(root, path));
  };
  const { root } = initRepo({ 'openspec/changes/archive/2026-11-01-old-ticket/proposal.md': 'old\n', [OTHER]: php() });
  sh(root, 'git', ['config', 'core.autocrlf', 'false']);
  link(root, 'one.php');
  commit(root, 'link');
  sh(root, 'git', ['checkout', '-q', '-b', 'pr']);
  commit(root, 'spec', { ...validFiles(), [OWN]: ACCEPTANCE_TEST });
  const { lock } = buildLock(fsTree(root), 'add-demo');
  lock.files[path] = sha256('one.php');
  commit(root, 'lock', { [`${C}/.spec-lock.json`]: JSON.stringify(lock) });
  sh(root, 'git', ['checkout', '-q', 'main']);
  link(root, 'two.php');
  const base = commit(root, 'other link');
  sh(root, 'git', ['checkout', '-q', 'pr']);
  merge(root, 'main', {}, ['-s', 'ours']);
  assert.deepEqual(codes(verify({ root }, base)), BOTH);
});

test('what the base changed cannot be thrown away behind two merge bases', () => {
  for (const path of [OTHER, HELPER]) {
    const r = repo({ baseFiles: { [HELPER]: php() }, beforeLock: { [HELPER]: LOCKED }, include: [OTHER, HELPER] });
    const hard = insideMergeOnMain(r.root, { [path]: php(THEIRS) });
    sh(r.root, 'git', ['checkout', '-q', '-b', 'x', hard]);
    const x = commit(r.root, 'x', { 'src/X.php': '<?php\n' });
    sh(r.root, 'git', ['checkout', '-q', '-b', 'y', hard]);
    const y = commit(r.root, 'y', { 'src/Y.php': '<?php\n' });
    sh(r.root, 'git', ['checkout', '-q', 'main']);
    merge(r.root, 'x');
    const base = merge(r.root, 'y');
    sh(r.root, 'git', ['checkout', '-q', 'pr']);
    merge(r.root, x, { [path]: LOCKED });
    merge(r.root, y, { [path]: LOCKED });
    assert.equal(mergeBases(r.root, base, 'HEAD').length, 2);
    const v = verify(r, base);
    assert.deepEqual(v.map((w) => [w.code, w.file]), [['LOCKED_HASH_HEAD', path]]);
    assert.match(v[0].message, /HEAD and the base have 2 merge bases/);
  }
});

test('a base without common history with the lock: what it has of a locked file cannot be thrown away', () => {
  const r = repo();
  sh(r.root, 'git', ['checkout', '-q', '--orphan', 'island']);
  sh(r.root, 'git', ['rm', '-rq', '--cached', C]);
  rmSync(join(r.root, C), { recursive: true });
  const base = commit(r.root, 'island', { [OTHER]: php(THEIRS) });
  sh(r.root, 'git', ['checkout', '-q', 'pr']);
  merge(r.root, 'island', {}, ['-s', 'ours', '--allow-unrelated-histories']);
  const v = verify(r, base);
  assert.ok(v.some((x) => x.code === 'LOCKED_HASH_HEAD' && x.file === OTHER && /have 0 merge bases/.test(x.message)), JSON.stringify(v));
});

test('a removal inside a merge commit is seen whatever log.diffMerges says', () => {
  const r = repo();
  insideMergeOnMain(r.root, { [OTHER]: null });
  const base = onMain(r.root, { [OTHER]: php(THEIRS) });
  merge(r.root, 'main', { [OTHER]: JOINED });
  for (const value of ['off', 'first-parent', 'separate']) {
    withGitConfig({ 'log.diffMerges': value }, () => assert.match(verify(r, base).find((x) => x.code === 'LOCKED_HASH_HEAD').message, /removed or moved it/, value));
  }
});

test('with two merge bases, a change in either of them counts', () => {
  for (const changed of ['x', 'y']) {
    const r = repo();
    for (const name of ['x', 'y']) {
      sh(r.root, 'git', ['checkout', '-q', '-b', name, r.base]);
      commit(r.root, name, { [`src/${name}.php`]: '<?php\n' });
      if (name !== changed) continue;
      // Inside a merge commit, so that step 2 does not see it.
      sh(r.root, 'git', ['checkout', '-q', '-b', 'inner', r.base]);
      commit(r.root, 'inner', { 'src/Inner.php': '<?php\n' });
      sh(r.root, 'git', ['checkout', '-q', name]);
      merge(r.root, 'inner', { [OTHER]: php(THEIRS) });
    }
    sh(r.root, 'git', ['checkout', '-q', 'main']);
    merge(r.root, 'x');
    const base = merge(r.root, 'y');
    sh(r.root, 'git', ['checkout', '-q', 'pr']);
    merge(r.root, 'x', { [OTHER]: LOCKED });
    merge(r.root, 'y', { [OTHER]: LOCKED });
    assert.equal(mergeBases(r.root, base, 'HEAD').length, 2);
    assert.deepEqual(codes(verify(r, base)), ['LOCKED_HASH_HEAD'], changed);
  }
});

test('with two common ancestors of the lock, a difference to either of them counts', () => {
  const { root, base: start } = repo();
  for (const name of ['x', 'y']) {
    sh(root, 'git', ['checkout', '-q', '-b', name, start]);
    commit(root, name, { [`src/${name}.php`]: '<?php\n', ...(name === 'x' ? { [OTHER]: php(THEIRS) } : {}) });
  }
  sh(root, 'git', ['checkout', '-q', 'pr']);
  sh(root, 'git', ['reset', '-q', '--hard', 'HEAD~2']);
  merge(root, 'x');
  merge(root, 'y');
  writeFiles(root, { [OWN]: ACCEPTANCE_TEST, [OTHER]: LOCKED });
  const { lock } = buildLock(fsTree(root), 'add-demo', [OTHER]);
  const lockCommit = commit(root, 'lock', { [`${C}/.spec-lock.json`]: `${JSON.stringify(lock, null, 2)}\n` });
  sh(root, 'git', ['checkout', '-q', 'main']);
  merge(root, 'x');
  merge(root, 'y');
  const base = onMain(root, { 'src/Later.php': '<?php\n' });
  merge(root);
  assert.equal(at(root, OTHER), LOCKED);
  assert.equal(mergeBases(root, lockCommit, base).length, 2);
  const v = verify({ root }, base);
  assert.deepEqual(codes(v), ['LOCKED_HASH_HEAD']);
  assert.match(v[0].message, /have 2 merge bases/);
});
