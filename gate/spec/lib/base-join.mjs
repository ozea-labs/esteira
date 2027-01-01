// The one case where a locked file may differ from its hash: a file of ANOTHER
// change that the base changed elsewhere, brought by merging the base after the
// lock. Nobody touched the file: what is at HEAD must be, byte for byte, what
// `git merge-file` gives without conflict from three versions of it:
//   ours      at the lock commit
//   ancestor  at the only common ancestor of the lock commit and the joined base
//   theirs    at the joined base: the only common ancestor of HEAD and --base
// integrity.mjs (steps 2 and 3) and acceptance-scope.mjs all ask here. Every
// doubt is a refusal: no base joined after the lock, more than one common
// ancestor, a file that is missing, is not a regular file or has another mode
// in one of the four places, a conflict, a binary file.
// The result is text, not meaning: two edits in different places join cleanly
// even when together they make no sense. Running the tests is what tells.

import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CHANGES_DIR, LOCK_FILE, OPENSPEC_DIR, acceptanceSuitesFor, inAcceptanceDir, realGit, sha256 } from './repo.mjs';

const REGULAR = /^100(644|755)$/;

/** Every best common ancestor; none when the histories are unrelated (git exits 1). */
function commonAncestors(root, a, b) {
  try {
    return realGit(root, ['merge-base', '--all', a, b]).split('\n').filter(Boolean);
  } catch (error) {
    if (error.status === 1) return [];
    throw error;
  }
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
 * Judge of the locked files of `change` between `lockCommit` and `head`:
 *   verdict(path)          { clean, why }: `clean` when the file at HEAD is the
 *                          clean join; otherwise `why` says what failed, or is
 *                          null when the case does not apply at all (not a file
 *                          of another change, or no base joined after the lock).
 *   commitVerdict(c, path) the same for a commit that touches the file: a commit
 *                          of the PR is never clean, and one of the base is only
 *                          with the clean join at HEAD. Coming from the base is
 *                          not enough: a merge that throws away what the base did
 *                          to the file leaves HEAD equal to the lock.
 * Nothing runs until the first question.
 */
export function baseJoin({ root = '.', base, head, change, lockCommit }) {
  let lockedCache;
  let joinedCache;
  const verdicts = new Map();

  /**
   * Hash of a locked file of another change, or null. Nothing in openspec/
   * counts (proposal, specs, lock, ozea.json, config.yaml), nor the acceptance
   * folders of the change itself.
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
      const suites = acceptanceSuitesFor({ read: (p) => fileAt(root, lockCommit, p)?.content ?? null }, change);
      lockedCache = { files, suites };
    }
    const { files, suites } = lockedCache;
    if (!Object.hasOwn(files, path) || path.startsWith(`${OPENSPEC_DIR}/`) || inAcceptanceDir(path, suites)) return null;
    return files[path];
  }

  /** The base HEAD received after the lock: { tip, ancestor, commits } or { why }. */
  function joined() {
    if (joinedCache) return joinedCache;
    const tips = commonAncestors(root, head, base);
    if (tips.length !== 1) return (joinedCache = { why: `HEAD and the base have ${tips.length} merge bases` });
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
    const places = { 'the lock commit': lockCommit, 'the common ancestor': ancestor, 'the joined base': tip, HEAD: head };
    const files = [];
    for (const [name, rev] of Object.entries(places)) {
      const file = fileAt(root, rev, path);
      if (!file) return { clean: false, why: `it is not a regular file at ${name}` };
      if (files.length > 0 && file.mode !== files[0].mode) return { clean: false, why: `its mode is ${files[0].mode} at the lock commit and ${file.mode} at ${name}` };
      files.push(file);
    }
    const [ours, old, theirs, now] = files.map((f) => f.content);
    if (sha256(ours) !== hash) return { clean: false, why: 'the lock commit does not have the locked content' };
    const merged = mergeFile(ours, old, theirs);
    if (merged === null) return { clean: false, why: `git merge-file does not join it with ${tip.slice(0, 8)} without conflict` };
    if (!merged.equals(now)) return { clean: false, why: `the content is not what git merge-file gives with ${tip.slice(0, 8)}` };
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
  return { verdict, commitVerdict };
}

/** End of a refusal message: says that the difference is not the clean join, when that could apply. */
export function notCleanJoin({ why }) {
  return why ? ` and is not the clean merge with the base (${why})` : '';
}
