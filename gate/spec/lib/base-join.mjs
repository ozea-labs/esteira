// The one case where a locked file may differ from its hash: an acceptance test
// of ANOTHER change that the base changed elsewhere, brought by merging the base
// after the lock. Nobody touched the file. With
//   ours      the file at the lock commit
//   ancestor  at the only common ancestor of the lock commit and the joined base
//   theirs    at the joined base: the only common ancestor of HEAD and --base
// the file at HEAD must be, byte for byte, what `git merge-file` gives without
// conflict, and also what the real merge of the two commits gives for that path
// (`git merge-tree`). The two align lines with different algorithms: where they
// disagree, git stopped at a conflict and somebody solved it.
//
// integrity.mjs (steps 2 and 3) and acceptance-scope.mjs all ask here. Every
// doubt is a refusal: no base joined after the lock, more than one common
// ancestor, a file that is missing, is not a regular file or has another mode
// in one of the four places, a file the base removed on the way (also when it
// came back), a conflict, a binary file, a git without `merge-tree --merge-base`.
// And the other way round: when the base changed the file, HEAD must be the
// join. The locked content alone would throw away what the base did.
//
// Limits: the result is text, not meaning. Two edits in different places join
// cleanly even when together they make no sense; running the tests is what
// tells. And the base is whatever --base says: the workflow of the consumer must
// run again when the base branch of the PR changes (`edited`, see the README).

import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { acceptanceSuites, loadProject } from './project.mjs';
import { CHANGES_DIR, LOCK_FILE, OPENSPEC_DIR, changeOfPath, inAcceptanceDir, realGit, sha256, tryRealGit } from './repo.mjs';

const REGULAR = /^100(644|755)$/;

/** Every best common ancestor; none when the histories are unrelated (git exits 1). */
function commonAncestors(root, a, b) {
  const { status, stdout, stderr } = tryRealGit(root, ['merge-base', '--all', a, b]);
  if (status > 1) throw new Error(`git merge-base failed: ${stderr.trim()}`);
  return stdout.split('\n').filter(Boolean);
}

/** Regular file of a revision, { mode, content }, or null. */
function fileAt(root, rev, path) {
  const lines = realGit(root, ['--literal-pathspecs', 'ls-tree', '-z', '--full-tree', rev, '--', path]).split('\0').filter(Boolean);
  if (lines.length !== 1) return null;
  const tab = lines[0].indexOf('\t');
  const [mode, , oid] = lines[0].slice(0, tab).split(' ');
  // A path the lock writes in another form ("./x") is not the file git tracks.
  if (lines[0].slice(tab + 1) !== path || !REGULAR.test(mode)) return null;
  return { mode, content: realGit(root, ['cat-file', 'blob', oid], { encoding: 'buffer' }) };
}

/** What `git merge-file` gives for three contents, or null on a conflict or a binary file. */
function mergeFile(ours, ancestor, theirs) {
  const dir = mkdtempSync(join(tmpdir(), 'spec-join-'));
  try {
    const files = Object.entries({ ours, ancestor, theirs }).map(([name, content]) => {
      writeFileSync(join(dir, name), content);
      return join(dir, name);
    });
    // The answer must not depend on the git config of the machine.
    const r = spawnSync('git', ['-c', 'merge.conflictStyle=merge', 'merge-file', '-p', '-q', ...files], { cwd: dir, maxBuffer: 64 * 1024 * 1024 });
    if (r.error || r.status === null) throw new Error(`cannot run git merge-file: ${r.error?.message ?? r.signal}`);
    return r.status === 0 ? r.stdout : null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * The real merge of two commits: { tree, conflicts: Set of paths }, or null when
 * git cannot do it. A conflict in another file does not matter to the caller.
 */
function mergeTree(root, ancestor, ours, theirs) {
  const config = ['-c', 'merge.conflictStyle=merge', '-c', 'diff.algorithm=histogram'];
  const { status, stdout } = tryRealGit(root, [...config, 'merge-tree', '--write-tree', '-z', '--name-only', '--no-messages', `--merge-base=${ancestor}`, ours, theirs]);
  if (status > 1) return null;
  const [tree, ...conflicts] = stdout.split('\0').filter(Boolean);
  return { tree, conflicts: new Set(conflicts) };
}

/**
 * Judge of the locked files of `change` between `lockCommit` and `head`:
 *   verdict(path)          { clean, why }: `clean` when the file at HEAD is the
 *                          clean join; otherwise `why` says what failed, or is
 *                          null when the case does not apply at all (not a test
 *                          of another change, or no base joined after the lock).
 *   commitVerdict(c, path) the same for a commit that touches the file: a commit
 *                          of the PR is never clean, and one of the base is only
 *                          with the clean join at HEAD. Coming from the base is
 *                          not enough: a merge that throws away what the base did
 *                          to the file leaves HEAD equal to the lock.
 *   baseTouched(path)      the joined base has another version of this locked test
 *                          of another change: HEAD must be the join. Step 2 alone
 *                          misses a change the base made inside a merge commit.
 * Nothing runs until the first question.
 */
export function baseJoin({ root = '.', base, head, change, lockCommit }) {
  let lockedCache;
  let joinedCache;
  let mergeCache;
  const verdicts = new Map();

  /**
   * Hash of a locked acceptance test of another change, or null. It must be in
   * the acceptance folder of a change that exists in openspec/changes, by the
   * settings of the lock commit. So these never count: anything in openspec/
   * (proposal, specs, lock, ozea.json, config.yaml), the folders of the change
   * itself, helpers shared by every change, and product code, documents or
   * .gitattributes that were locked with --include.
   */
  function lockedHash(path) {
    if (!lockedCache) {
      const text = fileAt(root, lockCommit, `${CHANGES_DIR}/${change}/${LOCK_FILE}`)?.content.toString('utf8');
      let files = {};
      try {
        files = JSON.parse(text ?? '{}')?.files ?? {};
      } catch {
        // integrity() reports LOCK_INVALID; no file is free by this lock.
      }
      const project = loadProject({ read: (p) => fileAt(root, lockCommit, p)?.content ?? null });
      const inChanges = realGit(root, ['ls-tree', '-r', '-z', '--name-only', '--full-tree', lockCommit, '--', `${CHANGES_DIR}/`]).split('\0');
      const others = new Set(inChanges.map(changeOfPath).filter((name) => name && name !== change));
      lockedCache = { files, own: acceptanceSuites(project, change), others: [...others].flatMap((name) => acceptanceSuites(project, name)) };
    }
    const { files, own, others } = lockedCache;
    const file = posix.normalize(path);
    if (!Object.hasOwn(files, path) || file.startsWith(`${OPENSPEC_DIR}/`) || inAcceptanceDir(file, own) || !inAcceptanceDir(file, others)) return null;
    return files[path];
  }

  /** The base HEAD received after the lock: { tip, ancestor, commits } or { why }. */
  function joined() {
    if (joinedCache) return joinedCache;
    const tips = commonAncestors(root, head, base);
    if (tips.length !== 1) {
      const received = tips.some((t) => !commonAncestors(root, lockCommit, t).includes(t));
      return (joinedCache = { why: received ? `HEAD and the base have ${tips.length} merge bases` : null });
    }
    const [tip] = tips;
    const ancestors = commonAncestors(root, lockCommit, tip);
    if (ancestors.includes(tip)) return (joinedCache = { why: null });
    if (ancestors.length !== 1) return (joinedCache = { why: `the lock commit and the joined base ${tip.slice(0, 8)} have ${ancestors.length} merge bases` });
    const commits = new Set(realGit(root, ['rev-list', `${lockCommit}..${tip}`]).split('\n').filter(Boolean));
    return (joinedCache = { tip, ancestor: ancestors[0], commits });
  }

  function judge(path) {
    const hash = lockedHash(path);
    if (hash === null) return { clean: false, why: null };
    const { tip, ancestor, why } = joined();
    if (!tip) return { clean: false, why };
    if (posix.normalize(path) !== path) return { clean: false, why: `the lock writes the path in another form than git, which has ${posix.normalize(path)}` };
    const places = { 'the lock commit': lockCommit, 'the common ancestor': ancestor, 'the joined base': tip, HEAD: head };
    const files = [];
    for (const [name, rev] of Object.entries(places)) {
      const file = fileAt(root, rev, path);
      if (!file) return { clean: false, why: `it is not a regular file at ${name}` };
      if (files.length > 0 && file.mode !== files[0].mode) return { clean: false, why: `its mode is ${files[0].mode} at the lock commit and ${file.mode} at ${name}` };
      files.push(file);
    }
    // --no-renames and -m: a move, or a removal inside a merge commit, is a removal too.
    const removals = realGit(root, ['--literal-pathspecs', 'log', '--full-history', '-m', '--no-renames', '--diff-filter=D', '--format=%H', `${ancestor}..${tip}`, '--', path]).split('\n');
    if (removals[0]) return { clean: false, why: `the base removed or moved it in ${removals[0].slice(0, 8)} and created it again` };
    const [ours, old, theirs, now] = files.map((f) => f.content);
    if (sha256(ours) !== hash) return { clean: false, why: 'the lock commit does not have the locked content' };
    const merged = mergeFile(ours, old, theirs);
    if (merged === null) return { clean: false, why: `git merge-file does not join it with ${tip.slice(0, 8)} without conflict` };
    if (!merged.equals(now)) return { clean: false, why: `the content is not what git merge-file gives with ${tip.slice(0, 8)}` };
    mergeCache ??= { result: mergeTree(root, ancestor, lockCommit, tip) };
    const real = mergeCache.result;
    if (!real) return { clean: false, why: 'this git cannot repeat the merge (git merge-tree --merge-base)' };
    const joinedFile = real.conflicts.has(path) ? null : fileAt(root, real.tree, path);
    if (!joinedFile || joinedFile.mode !== files[0].mode || !joinedFile.content.equals(merged)) {
      return { clean: false, why: `git merge-file joins it with ${tip.slice(0, 8)}, but the real merge has a conflict or another result` };
    }
    return { clean: true, why: null };
  }

  function verdict(path) {
    if (!verdicts.has(path)) verdicts.set(path, judge(path));
    return verdicts.get(path);
  }

  function commitVerdict(commit, path) {
    const v = verdict(path);
    if (!v.clean && v.why === null) return v;
    return joined().commits?.has(commit) ? v : { clean: false, why: null };
  }

  function baseTouched(path) {
    if (lockedHash(path) === null) return false;
    const { tip, ancestor } = joined();
    if (!tip) return false;
    const [before, after] = [ancestor, tip].map((rev) => fileAt(root, rev, posix.normalize(path)));
    return before?.mode !== after?.mode || (before !== null && !before.content.equals(after.content));
  }
  return { verdict, commitVerdict, baseTouched };
}

/** Refusal of a file that is not the clean join; `sameAsLock`: HEAD has the locked content. */
export function notCleanJoin({ why }, sameAsLock, where = '') {
  if (sameAsLock) return `has the locked content${where}, but the base changed it after that and this is not the clean merge with the base (${why})`;
  return `differs from the lock${where}${why ? ` and is not the clean merge with the base (${why})` : ''}`;
}
