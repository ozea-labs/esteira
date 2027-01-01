#!/usr/bin/env node
// spec-integrity (OPS-67, AC7). After the lock commit, the change's proposal,
// delta specs, acceptance tests and the lock itself must not change, except
// for the identical move that `openspec archive` makes. Optionally checks
// that the acceptance tests were red at the lock commit.
//
// A lock may also cover other files (lock.mjs --include). Only for an acceptance
// test of another change there is one more exception: the branch merged the base
// after the lock, and the base had changed the file elsewhere. The file at HEAD
// must then be exactly the conflict-free join of the locked content and the
// base, for `git merge-file` and for the real merge alike (lib/base-join.mjs has
// the whole rule); with that, the commits of the base may touch it, the ones of
// the PR may not. And no locked file, of any kind, may keep the locked content
// when the base changed it after the lock: that would throw away what the base
// did. The test of another change must be the join; any other file is refused.
//
// Limits: step 2 does not see what changes inside a merge commit; steps 3 and 4
// see it only by the content at HEAD. The join is of text, not of meaning. The
// base is the one the PR names now: the workflow must listen to `edited`. Usage:
//   node scripts/spec/integrity.mjs --change <name> --base <rev> --head <rev>
//        [--root .] [--phpunit "<cmd>"] [--prepare "<cmd>"] [--json]

import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { lockHasTests, lockedFiles } from './lock.mjs';
import { baseJoin, notCleanJoin } from './lib/base-join.mjs';
import { runAcceptance } from './lib/phpunit.mjs';
import { CHANGES_DIR, LOCK_FILE, acceptanceSuitesFor, changeFolders, deltaScenarios, git, gitTree, inAcceptanceDir, loadChange, locateChange, sha256 } from './lib/repo.mjs';
import { UsageError, parseArgs, printViolations, printable, runCli, violation } from './lib/report.mjs';

/** Archived counterpart of an active-change path, or null. */
function archivedPath(path, change) {
  const prefix = `${CHANGES_DIR}/${change}/`;
  return path.startsWith(prefix) ? path.slice(prefix.length) : null;
}

/** Path inside the folder of the change, active or archived, or null. */
function changePath(path, change) {
  const active = archivedPath(path, change);
  if (active !== null) return active;
  const m = path.match(/^openspec\/changes\/archive\/\d{4}-\d{2}-\d{2}-(.+?)\/(.+)$/);
  return m && m[1] === change ? m[2] : null;
}

function isArchiveMove(from, to, change) {
  const rest = archivedPath(from, change);
  if (rest === null) return false;
  const m = to.match(/^openspec\/changes\/archive\/(\d{4}-\d{2}-\d{2})-(.+?)\/(.+)$/);
  return Boolean(m && m[2] === change && m[3] === rest);
}

/** True when `path` is something the lock protects (active or archived location). */
function protectedPath(path, change, extra, suites) {
  if (inAcceptanceDir(path, suites) || extra.has(path)) return true;
  const rel = changePath(path, change);
  if (rel === null) return false;
  return rel === 'proposal.md' || rel === LOCK_FILE || rel.startsWith('specs/');
}

/** PHPUnit suites of a change; any other runner is a usage error for the CI run. */
export function phpunitSuites(tree, change) {
  const suites = acceptanceSuitesFor(tree, change);
  const other = suites.filter((s) => s.runner !== 'phpunit');
  if (other.length) {
    throw new Error(`the CI runs only PHPUnit acceptance suites; ${other.map((s) => `${s.name} (${s.runner})`).join(', ')} must be measured outside it (pass --no-tests)`);
  }
  return suites;
}

/**
 * Commits of base..head that create the lock: [{ sha, merge }], oldest first.
 * --full-history: git would otherwise drop the side of a merge that did not
 * survive, and `merge -s ours` would hide a first lock behind a second one.
 * (git 2.43 already turns this off with -m; the option says it outright.)
 * -m also lists every merge that brings the lock from one parent (merging the
 * base after the lock); only a commit where no parent has the file creates it.
 */
export function lockCreations(root, base, head, change) {
  const path = `${CHANGES_DIR}/${change}/${LOCK_FILE}`;
  const has = (rev) => git(root, ['ls-tree', '-z', '--name-only', rev, '--', path]) !== '';
  const out = git(root, ['--literal-pathspecs', 'log', '--full-history', '-m', '--reverse', '--diff-filter=A', '--format=%H %P', `${base}..${head}`, '--', path]);
  return [...new Set(out.split('\n').filter(Boolean))]
    .map((line) => line.split(' '))
    .filter(([, ...parents]) => !parents.some(has))
    .map(([sha, ...parents]) => ({ sha, merge: parents.length > 1 }));
}

/** The lock commit: the first ordinary commit that creates the lock, or null. */
export function findLockCommit(root, base, head, change) {
  return lockCreations(root, base, head, change).find((c) => !c.merge)?.sha ?? null;
}

export function integrity(options) {
  const { lockCommit, violations } = lockedState(options);
  return { lockCommit, violations: violations.map(printable) };
}

function lockedState({ root = '.', base, head, change }) {
  const out = [];
  const lockPath = `${CHANGES_DIR}/${change}/${LOCK_FILE}`;
  const creations = lockCreations(root, base, head, change);
  const lockCommit = creations.find((c) => !c.merge)?.sha ?? null;
  if (!lockCommit) {
    return { lockCommit: null, violations: [violation('LOCK_MISSING', `no commit in ${base}..${head} adds ${lockPath}`, lockPath)] };
  }

  if (creations.length > 1) {
    out.push(violation('LOCK_RECREATED', `${creations.length} commits create ${lockPath} (${creations.map((c) => c.sha.slice(0, 8)).join(', ')}); a lock is written once`, lockPath));
  }

  const atLock = gitTree(root, lockCommit);
  let suites;
  try {
    suites = acceptanceSuitesFor(atLock, change);
  } catch (error) {
    return { lockCommit, violations: [...out, violation('PROJECT_INVALID', error.message)] };
  }
  let lock;
  try {
    lock = JSON.parse(atLock.read(lockPath).toString('utf8'));
  } catch (error) {
    return { lockCommit, violations: [...out, violation('LOCK_INVALID', `cannot parse ${lockPath}: ${error.message}`, lockPath)] };
  }
  const locked = lock.files ?? {};
  const extra = new Set(Object.keys(locked).filter((f) => !protectedPath(f, change, new Set(), suites)));

  // 1. The lock covers everything it must, and matches the lock commit.
  for (const f of lockedFiles(atLock, change)) {
    if (!(f in locked)) out.push(violation('LOCK_INCOMPLETE', `${f} exists at the lock commit but is not in the lock`, f));
  }
  if (!lockHasTests(atLock, change, locked)) {
    out.push(violation('LOCK_NO_TESTS', `the lock has no file under ${suites.map((s) => `${s.dir}/`).join(' or ')}`, lockPath));
  }
  for (const [f, hash] of Object.entries(locked)) {
    const content = atLock.read(f);
    if (content === null || sha256(content) !== hash) out.push(violation('LOCK_HASH_MISMATCH', `${f} does not match its hash at the lock commit ${lockCommit.slice(0, 8)}`, f));
  }

  // 2. Nothing protected changes after the lock commit, except the archive move
  // and, in a test of another change, what the base did and HEAD joined cleanly.
  const join = baseJoin({ root, base, head, change, lockCommit });
  const commits = git(root, ['rev-list', '--reverse', `${lockCommit}..${head}`]).split('\n').filter(Boolean);
  for (const c of commits) {
    const fields = git(root, ['diff-tree', '-r', '-M', '--name-status', '-z', '--no-commit-id', c]).split('\0');
    for (let i = 0; i + 1 < fields.length; ) {
      const [status, from] = fields.slice(i, i + 2);
      const to = /^[RC]/.test(status) ? fields[i + 2] : undefined;
      i += to === undefined ? 2 : 3;
      if (status === 'R100' && isArchiveMove(from, to, change)) continue;
      const touched = [from, to].filter(Boolean).filter((p) => protectedPath(p, change, extra, suites));
      for (const p of touched) {
        const verdict = join.commitVerdict(c, p);
        if (verdict.clean) continue;
        const why = verdict.why ? `; it came from the base, but ${p} at HEAD is not the clean merge with it (${verdict.why})` : '';
        out.push(violation('LOCKED_PATH_CHANGED', `commit ${c.slice(0, 8)} changes locked path ${p} (${status})${why}`, p));
      }
    }
  }

  // 3. HEAD still has exactly the locked content (at its active or archived path),
  // and the base did not change it; a test of another change that the base changed
  // must be the clean join of both.
  const atHead = gitTree(root, head);
  const folders = changeFolders(atHead, change);
  if (folders.length > 1) {
    out.push(violation('CHANGE_FOLDER_REPEATED', `${change} has ${folders.length} folders at HEAD (${folders.join(', ')}); a change has one, and each reader could pick a different one`, folders.at(-1)));
  }
  const located = locateChange(atHead, change);
  for (const [f, hash] of Object.entries(locked)) {
    const rel = archivedPath(f, change);
    const path = rel !== null && located?.archived ? `${located.dir}/${rel}` : f;
    const content = atHead.read(path);
    if (content === null) out.push(violation('LOCKED_FILE_MISSING', `${path} is locked but missing at HEAD`, path));
    else if (sha256(content) !== hash || join.baseTouched(f)) {
      const verdict = join.verdict(path);
      if (!verdict.clean) out.push(violation('LOCKED_HASH_HEAD', `${path} ${notCleanJoin(verdict, sha256(content) === hash, ' at HEAD')}`, path));
    }
  }
  // The lock itself: step 2 does not see it rewritten inside a merge commit.
  const headLock = `${located?.dir ?? `${CHANGES_DIR}/${change}`}/${LOCK_FILE}`;
  const lockAtHead = atHead.read(headLock);
  if (lockAtHead === null) out.push(violation('LOCKED_FILE_MISSING', `${headLock} is the lock and is missing at HEAD`, headLock));
  else if (!lockAtHead.equals(atLock.read(lockPath))) out.push(violation('LOCKED_HASH_HEAD', `${headLock} differs from the lock commit ${lockCommit.slice(0, 8)}`, headLock));

  // 4. No spec beside the locked ones: step 2 does not see a file created
  // inside a merge commit. Looks at every folder of the change, at HEAD.
  const reported = new Set(out.map((v) => v.file));
  for (const path of atHead.files(CHANGES_DIR)) {
    const rel = changePath(path, change);
    if (!rel?.startsWith('specs/') || atLock.read(path) !== null) continue;
    const active = `${CHANGES_DIR}/${change}/${rel}`;
    if (active in locked || reported.has(path) || reported.has(active)) continue;
    out.push(violation('LOCKED_FILE_ADDED', `${path} is not in the lock: it was added after the lock commit ${lockCommit.slice(0, 8)}`, path));
  }
  return { lockCommit, violations: out };
}

/**
 * Red-first check: at the lock commit, every scenario of the change has at
 * least one acceptance test that failed or errored (skipped and not-run do
 * not count). The lock commit is checked out in a temporary worktree and
 * `prepare` (e.g. `composer install`) runs there first, so dependencies and
 * the Composer autoloader resolve to the lock commit, never to HEAD.
 * Only PHPUnit suites run here (PHPUnit 13 output); a project with another
 * runner measures this outside the CI (the factory) and passes --no-tests.
 */
export function redAtLock({ root = '.', lockCommit, change, phpunit, prepare = null }) {
  const out = [];
  const repo = resolve(root);
  const work = mkdtempSync(join(tmpdir(), 'spec-lock-'));
  try {
    git(repo, ['worktree', 'add', '--detach', work, lockCommit], { stdio: 'ignore' });
    if (prepare) {
      const r = spawnSync(prepare, { cwd: work, shell: true, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
      if (r.status !== 0) throw new Error(`prepare command failed at the lock commit (exit ${r.status}): ${`${r.stdout}${r.stderr}`.trim().split('\n').slice(-5).join(' | ')}`);
    }
    const atLock = gitTree(repo, lockCommit);
    const changeAtLock = loadChange(atLock, change);
    const tests = phpunitSuites(atLock, change).flatMap((s) => runAcceptance({ cwd: work, phpunit, dir: s.dir }).tests);
    for (const s of deltaScenarios(changeAtLock).filter((x) => x.id)) {
      const mine = tests.filter((t) => t.scenarios.includes(s.id));
      if (mine.length === 0) out.push(violation('SCENARIO_UNTESTED_AT_LOCK', `${s.id} has no acceptance test at the lock commit`, s.file, s.line));
      else if (!mine.some((t) => t.status === 'failed' || t.status === 'error')) {
        out.push(violation('SCENARIO_NOT_RED_AT_LOCK', `${s.id}: no acceptance test failed before the implementation (${mine.map((t) => t.status).join(', ')})`, s.file, s.line));
      }
    }
  } finally {
    try {
      git(repo, ['worktree', 'remove', '--force', work], { stdio: 'ignore' });
    } catch {
      rmSync(work, { recursive: true, force: true });
    }
  }
  return out;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await runCli('spec-integrity', (argv) => {
    const args = parseArgs(argv, {
      root: { default: '.' }, change: {}, base: {}, head: { default: 'HEAD' }, phpunit: {}, prepare: {}, json: { flag: true },
    });
    if (!args.change || !args.base) throw new UsageError('--change and --base are required');
    const { lockCommit, violations } = integrity(args);
    if (lockCommit && args.phpunit) violations.push(...redAtLock({ root: args.root, lockCommit, change: args.change, phpunit: args.phpunit, prepare: args.prepare }));
    printViolations('spec-integrity', violations, { json: args.json });
    return violations;
  });
}
