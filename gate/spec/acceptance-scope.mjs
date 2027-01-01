// spec-acceptance-scope: the PR of a change only touches its own acceptance
// tests. integrity.mjs looks at each commit after the lock and only at the
// paths of the change; this check looks at the net difference between the
// merge base and HEAD, in the acceptance folders of every change, so nothing
// hides inside a merge commit. Called by check.mjs --acceptance-scope.
//
// In that difference a PR may change only:
//   (a) the folders of its own change, identical at HEAD to the lock commit;
//   (b) a file of another change listed in the lock, with the locked hash. If the
//       base changed it after the lock, that is not enough: an acceptance test of
//       another change must be the clean join of both, and any other file is
//       refused (lib/base-join.mjs, the answer integrity.mjs uses);
//   (c) a file of another change, already in the base, listed in the
//       reconciliation record of the change (acceptance-reconciliation.json),
//       with the hash at HEAD:
//
//   {
//     "version": 1,
//     "change": "add-demo",
//     "files": [
//       { "path": "tests/Acceptance/Other/OtherTest.php", "reason": "...",
//         "verdict": "approved", "sha256": "<64 hex, content at HEAD>" }
//     ]
//   }
//
// The record is written on the agent's machine, after the lock. The CI cannot
// prove who wrote it: it keeps the PR consistent and the change visible.
// A file identical at HEAD to the tip of the base is no change of the PR
// (stacked PR squashed below, cherry-pick of what the base already has).
// (b) and (c) cover content, never a removal, a symbolic link or a new mode.

import { baseJoin, notCleanJoin } from './lib/base-join.mjs';
import { ARCHIVE_DIR, CHANGES_DIR, LOCK_FILE, changeOfPath, inAcceptanceDir, realGit, sha256 } from './lib/repo.mjs';
import { acceptanceSuites, loadProject, suiteDir } from './lib/project.mjs';
import { UsageError, printable, violation } from './lib/report.mjs';

export const SCOPE_MODES = ['off', 'warn', 'enforce'];
export const RECONCILIATION_FILE = 'acceptance-reconciliation.json';
export const APPROVED = 'approved';

const REGULAR = /^100(644|755)$/;
const FULL_SHA = /^([0-9a-f]{40}|[0-9a-f]{64})$/;
const HASH = /^[0-9a-f]{64}$/;

/** Every entry of a revision, from the repository root: Map path -> { mode, oid }. */
function snapshot(root, rev) {
  const entries = new Map();
  for (const line of realGit(root, ['ls-tree', '-r', '-z', '--full-tree', rev]).split('\0').filter(Boolean)) {
    const tab = line.indexOf('\t');
    const [mode, , oid] = line.slice(0, tab).split(' ');
    entries.set(line.slice(tab + 1), { mode, oid });
  }
  const read = (path) => {
    const e = entries.get(path);
    return e && REGULAR.test(e.mode) ? realGit(root, ['cat-file', 'blob', e.oid], { encoding: 'buffer' }) : null;
  };
  return { entries, read, project: loadProject({ read }) };
}

/** Net difference between two revisions: [{ status, from, to }], `to` only in a rename. */
function netDiff(root, base, head) {
  const fields = realGit(root, ['diff-tree', '-r', '-M', '--raw', '-z', '--ignore-submodules=none', base, head]).split('\0');
  const out = [];
  for (let i = 0; i + 1 < fields.length; ) {
    const status = fields[i].split(' ')[4];
    const from = fields[i + 1];
    const renamed = /^[RC]/.test(status);
    out.push({ status, from, to: renamed ? fields[i + 2] : null });
    i += renamed ? 3 : 2;
  }
  return out;
}

/**
 * What must hold before any answer about the scope is worth something. `bases`
 * are the merge bases and `paths` the files of the PR.
 */
export function scopePreconditions({ base, bases, paths }) {
  // A name such as "main" is a local ref, which the PR's machine controls.
  if (!FULL_SHA.test(base)) throw new UsageError(`the acceptance scope needs the full SHA of the base, not "${base}"`);
  const out = [];
  // With two merge bases git picks one, and the branch chooses which.
  if (bases.length > 1) {
    out.push(violation('MULTIPLE_MERGE_BASES', `the branch and the base have ${bases.length} merge bases (${bases.map((b) => b.slice(0, 8)).join(', ')}), so the difference is ambiguous: merge the tip of the base (${base.slice(0, 8)}) into the branch (mescle a ponta da base)`));
  }
  // A folder the check cannot name would leave the PR looking like one without a change.
  const undated = (p) => p.startsWith(`${ARCHIVE_DIR}/`) && p.slice(ARCHIVE_DIR.length + 1).includes('/') && changeOfPath(p) === null;
  const unprintable = (p) => p.startsWith(`${CHANGES_DIR}/`) && /[\x00-\x1f\x7f]/.test(p);
  for (const p of paths.filter((x) => undated(x) || unprintable(x))) {
    out.push(violation('CHANGE_FOLDER_INVALID', `${p} is in a change folder without a valid name (an archived one is YYYY-MM-DD-<change>)`, p));
  }
  return out.map(printable);
}

const literal = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Matcher of the acceptance area of a suite, for any change. When the folder of
 * the change is the last segment, the area is its whole parent: helpers shared
 * by every change count too. The parent itself counts, as it may become a link.
 */
function suiteArea(suite) {
  const segments = suite.dir.split('/');
  const at = segments.findIndex((s) => /\{change\}/i.test(s));
  const shared = at > 0 && at === segments.length - 1;
  const pattern = (shared ? segments.slice(0, at) : segments).map((s) => s.split(/\{change\}/i).map(literal).join('[^/]*')).join('/');
  return new RegExp(`^${pattern}(/|$)`);
}

/** Which change owns an acceptance path, in words. */
function ownerOf(path, projects, changes) {
  for (const project of projects) {
    for (const suite of project.acceptance) {
      const owner = changes.find((c) => inAcceptanceDir(path, [{ dir: suiteDir(suite, c) }]));
      if (owner) return `change ${owner}`;
    }
    for (const suite of project.acceptance) {
      const at = suite.dir.split('/').findIndex((s) => /\{change\}/i.test(s));
      const segments = path.split('/');
      if (suiteArea(suite).test(path) && segments.length > at + 1) return `folder ${segments.slice(0, at + 1).join('/')}`;
    }
  }
  return 'no single change (shared acceptance folder)';
}

/** Path of a file of the change in a snapshot: active folder first, then the archived one. */
function changeFile(entries, change, file) {
  const paths = [...entries.keys()];
  const active = `${CHANGES_DIR}/${change}/`;
  if (paths.some((p) => p.startsWith(active))) return `${active}${file}`;
  const archived = paths.filter((p) => p.startsWith(`${ARCHIVE_DIR}/`) && changeOfPath(p) === change).sort().at(-1);
  return archived ? `${archived.split('/').slice(0, 4).join('/')}/${file}` : `${active}${file}`;
}

/** Reads the reconciliation record: { path, files: Map path -> sha256, violations }. */
function loadReconciliation(head, change, { isReconcilable }) {
  const path = changeFile(head.entries, change, RECONCILIATION_FILE);
  const files = new Map();
  const out = [];
  const invalid = (message) => out.push(violation('RECONCILIATION_INVALID', `${path}: ${message}`, path));
  const result = { path, files, violations: out };
  if (!head.entries.has(path)) return result;

  let data;
  try {
    data = JSON.parse(head.read(path)?.toString('utf8') ?? '');
  } catch (error) {
    invalid(`not a regular JSON file (${error.message})`);
    return result;
  }
  if (data === null || typeof data !== 'object' || data.version !== 1 || data.change !== change || !Array.isArray(data.files)) {
    invalid(`must have "version": 1, "change": "${change}" and a "files" list`);
    return result;
  }
  const seen = new Set();
  data.files.forEach((entry, i) => {
    const { path: file, reason, verdict, sha256: hash } = entry ?? {};
    const problem =
      (typeof file !== 'string' && 'path must be a string') ||
      (seen.has(file) && `${file} is repeated`) ||
      (!isReconcilable(file) && `${file} is not an acceptance file that another change already had in the base`) ||
      ((typeof reason !== 'string' || !reason.trim()) && 'reason must be a non-empty text') ||
      (verdict !== APPROVED && `verdict must be "${APPROVED}"`) ||
      ((typeof hash !== 'string' || !HASH.test(hash)) && 'sha256 must have 64 lowercase hex digits');
    seen.add(file);
    if (problem) {
      invalid(`files[${i}]: ${problem}`);
      return;
    }
    files.set(file, hash);
    const content = head.read(file);
    if (content === null) invalid(`files[${i}]: ${file} is not a regular file at HEAD`);
    else if (sha256(content) !== hash) out.push(violation('RECONCILIATION_HASH_MISMATCH', `${file} differs at HEAD from its hash in ${path}`, file));
  });
  return result;
}

const sameEntry = (a, b) => a?.mode === b?.mode && a?.oid === b?.oid;

/**
 * Violations of the acceptance scope of `change` between `mergeBase` (the only
 * one, see scopePreconditions) and `head`; `base` is the tip. `lockCommit`
 * comes from integrity(); without it integrity already fails, and only the
 * files of other changes are judged here, with no lock to allow them.
 */
export function acceptanceScope({ root = '.', base, mergeBase, head, change, lockCommit = null }) {
  const atTip = snapshot(root, base);
  const atBase = snapshot(root, mergeBase);
  const atHead = snapshot(root, head);
  const atLock = lockCommit ? snapshot(root, lockCommit) : null;

  // The PR may bring its own ozea.json: the folders of the base still count.
  const projects = [atBase, ...(atLock ? [atLock] : []), atHead].map((s) => s.project);
  const areas = projects.flatMap((p) => p.acceptance.map(suiteArea));
  const inArea = (path) => areas.some((a) => a.test(path));
  const ownSuites = acceptanceSuites((atLock ?? atHead).project, change);
  // Two names may give the same {Change} folder: what the base already had is not of this change.
  const isOwn = (path) => inAcceptanceDir(path, ownSuites) && !atBase.entries.has(path);
  const changesAt = (snapshots) => [...new Set(snapshots.flatMap((s) => [...s.entries.keys()]).map(changeOfPath).filter(Boolean))].sort();
  const changes = changesAt([atBase, atHead]);
  // The record frees an old test, not a helper shared by every change nor a new file.
  const oldSuites = changesAt([atBase]).flatMap((c) => acceptanceSuites(atBase.project, c));
  const isReconcilable = (path) => atBase.entries.has(path) && inAcceptanceDir(path, oldSuites);

  const out = [];

  // (a) The folders of the change are, at HEAD, exactly the ones of the lock commit.
  if (atLock) {
    const own = [...new Set([...atLock.entries.keys(), ...atHead.entries.keys()])].filter(isOwn).sort();
    for (const path of own) {
      const [before, after] = [atLock.entries.get(path), atHead.entries.get(path)];
      if (!sameEntry(before, after)) {
        const what = before ? (after ? 'changed' : 'removed') : 'added';
        out.push(violation('ACCEPTANCE_CHANGED_AFTER_LOCK', `${path} was ${what} after the lock commit ${lockCommit.slice(0, 8)}`, path));
      } else if (!REGULAR.test(after.mode)) {
        out.push(violation('ACCEPTANCE_NOT_A_FILE', `${path} is a symbolic link or a submodule (mode ${after.mode}); the lock does not cover what it points to`, path));
      }
    }
  }

  // (b) and (c): what may change in the folders of other changes.
  let locked = {};
  try {
    locked = JSON.parse(atLock?.read(`${CHANGES_DIR}/${change}/${LOCK_FILE}`)?.toString('utf8') ?? '{}').files ?? {};
  } catch {
    // integrity() already reports LOCK_INVALID; nothing is allowed by it.
  }
  const record = loadReconciliation(atHead, change, { isReconcilable });
  out.push(...record.violations);

  const join = atLock ? baseJoin({ root, base, head, change, lockCommit }) : null;

  /** Why the current content of `path` is not allowed, or null. */
  const refusal = (path) => {
    const entry = atHead.entries.get(path);
    if (sameEntry(entry, atTip.entries.get(path))) return null;
    if (!entry) return 'removed or moved away';
    if (!REGULAR.test(entry.mode)) return `not a regular file (mode ${entry.mode})`;
    const hash = sha256(atHead.read(path));
    if (Object.hasOwn(locked, path)) {
      const sameAsLock = hash === locked[path] && sameEntry(entry, atLock.entries.get(path));
      if (sameAsLock && !join.baseTouched(path)) return null;
      const verdict = join.verdict(path);
      return verdict.clean ? null : notCleanJoin(verdict, sameAsLock);
    }
    if (!record.files.has(path)) return `neither in the lock nor in ${record.path}`;
    if (hash !== record.files.get(path)) return `differs from its hash in ${record.path}`;
    const before = atBase.entries.get(path);
    return before && before.mode !== entry.mode ? `mode changed from ${before.mode} to ${entry.mode}` : null;
  };

  for (const { status, from, to } of netDiff(root, mergeBase, head)) {
    const refused = [from, to].filter((p) => p !== null && inArea(p) && !isOwn(p)).map((p) => [p, refusal(p)]).filter(([, why]) => why);
    if (refused.length === 0) continue;
    const [path] = refused[0];
    const reasons = refused.map(([p, why]) => `${to === null ? '' : `${p} `}belongs to ${ownerOf(p, projects, changes)}, ${why}`).join('; ');
    out.push(violation('ACCEPTANCE_OUT_OF_SCOPE', `${status} ${to === null ? from : `${from} -> ${to}`}: ${reasons}`, path));
  }
  return out.map(printable);
}
