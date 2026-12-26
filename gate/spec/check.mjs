#!/usr/bin/env node
// Entry point of the `spec` CI job (OPS-67, AC9-AC11). Usage:
//   node scripts/spec/check.mjs --base <rev> [--head HEAD] [--root .]
//        [--event $GITHUB_EVENT_PATH] [--phpunit "<cmd>" | --no-tests] [--prepare "<cmd>"]
//        [--openspec bin/openspec] [--acceptance-scope off|warn|enforce]
// --prepare runs inside the lock-commit worktree before PHPUnit (CI: composer install).
// --no-tests: the project measures red-at-lock and conformance outside the CI
// (the factory, before the lock and before the merge); the CI keeps validate,
// lint, scope, archive state and the lock hashes, without running any test.
//
// Always: `openspec validate --all --strict` and the Ozea lint.
// When the PR touches a change: exactly one change, archived, integrity
// (with the red-at-lock run when --phpunit is given) and conformance.
// A PR labelled `fabrica` must touch exactly one change.
//
// --acceptance-scope (default off): the PR of a change does not touch the
// acceptance tests of another one (acceptance-scope.mjs). `warn` prints the
// violations and passes; `enforce` fails. --base must then be a full SHA.

import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SCOPE_MODES, acceptanceScope, scopePreconditions } from './acceptance-scope.mjs';
import { conformance } from './conformance.mjs';
import { integrity, phpunitSuites, redAtLock } from './integrity.mjs';
import { irregularEntries, lint } from './lint.mjs';
import { runAcceptance } from './lib/phpunit.mjs';
import { activeChangeNames, changeOfPath, fsTree, git, gitTree, loadChange, mergeBases } from './lib/repo.mjs';
import { UsageError, parseArgs, printViolations, runCli, violation } from './lib/report.mjs';

export const FACTORY_LABEL = 'fabrica';
const SCOPE_CHECK = 'spec-acceptance-scope';

/** Files that differ between the merge base and head. */
export function changedPaths(root, mergeBase, head) {
  return git(root, ['diff', '--name-only', '-z', mergeBase, head]).split('\0').filter(Boolean);
}

/** Changes the paths belong to. A path with a control character has no change (see scopePreconditions). */
export function touchedChanges(paths) {
  return [...new Set(paths.filter((p) => !/[\x00-\x1f\x7f]/.test(p)).map(changeOfPath).filter(Boolean))].sort();
}

export function prLabels(eventPath) {
  if (!eventPath) return [];
  try {
    const event = JSON.parse(readFileSync(eventPath, 'utf8'));
    return (event.pull_request?.labels ?? []).map((l) => l.name);
  } catch {
    return [];
  }
}

/** Scope rules: which change (if any) the PR delivers. */
export function scope({ touched, labels }) {
  const out = [];
  if (touched.length > 1) out.push(violation('MULTIPLE_CHANGES', `the PR touches ${touched.length} OpenSpec changes (${touched.join(', ')}); deliver one per PR`));
  if (labels.includes(FACTORY_LABEL) && touched.length === 0) out.push(violation('FACTORY_PR_WITHOUT_CHANGE', `a PR labelled "${FACTORY_LABEL}" must contain one OpenSpec change`));
  return out;
}

/** The delivered change must be complete and archived by the end of the PR. */
export function archiveState(change) {
  const out = [];
  if (change.tasks.total === 0 || change.tasks.done < change.tasks.total) {
    out.push(violation('CHANGE_INCOMPLETE', `${change.name} has ${change.tasks.done}/${change.tasks.total} tasks done`, `${change.dir}/tasks.md`));
  }
  if (!change.archived) {
    out.push(violation('CHANGE_NOT_ARCHIVED', `${change.name} is not archived; run make spec-archive CHANGE=${change.name} as the last commit`, `${change.dir}/tasks.md`));
  }
  return out;
}

function validateStrict(root, openspec) {
  const r = spawnSync(openspec, ['validate', '--all', '--strict', '--json'], { cwd: root, encoding: 'utf8', env: { ...process.env, OPENSPEC_TELEMETRY: '0' } });
  if (r.error || r.status === null) throw new Error(`cannot run ${openspec}: ${r.error?.message ?? 'killed'}`);
  if (r.status === 0) return [];
  let report;
  try {
    report = JSON.parse(r.stdout);
  } catch {
    throw new Error(`openspec validate exited ${r.status} without JSON: ${r.stderr.trim()}`);
  }
  return (report.items ?? [])
    .filter((i) => !i.valid)
    .flatMap((i) => i.issues.map((x) => violation('OPENSPEC_INVALID', `${i.type} ${i.id}: ${x.path ? `${x.path}: ` : ''}${x.message}`)));
}

export function check({ root = '.', base, head = 'HEAD', event = null, phpunit = null, noTests = false, prepare = null, openspec = 'bin/openspec', out = 'build/spec/conformance.json', acceptanceScopeMode = 'off' }) {
  if (phpunit && noTests) throw new UsageError('--phpunit and --no-tests are mutually exclusive');
  if (!SCOPE_MODES.includes(acceptanceScopeMode)) throw new UsageError(`--acceptance-scope must be one of ${SCOPE_MODES.join(', ')}, not "${acceptanceScopeMode}"`);
  const results = {};
  results['openspec-validate'] = validateStrict(root, openspec);

  const bases = mergeBases(root, base, head);
  const paths = changedPaths(root, bases[0], head);
  const touched = touchedChanges(paths);
  const tree = fsTree(root);
  // Active changes plus the change this PR archived: an archived change is no
  // longer listed as active, but its proposal and delta must still pass.
  const archivedTouched = touched.filter((name) => loadChange(tree, name)?.archived);
  results['spec-lint'] = lint({ root, tree, changes: [...activeChangeNames(tree), ...archivedTouched] });
  // The commit tells what the disk may not: a submodule is a plain folder there,
  // and a link is a plain file where Git does not create links.
  const onDisk = new Set(results['spec-lint'].map((v) => v.file));
  results['spec-lint'].push(...irregularEntries(gitTree(root, head)).filter((v) => !onDisk.has(v.file)));
  results['spec-scope'] = scope({ touched, labels: prLabels(event) });

  // The base is the head itself in an event that is not a PR (push): there is no PR to judge.
  const scopeOn = acceptanceScopeMode !== 'off';
  const isPr = git(root, ['rev-parse', base]) !== git(root, ['rev-parse', head]);
  const unfit = scopeOn && isPr ? scopePreconditions({ base, bases, paths }) : [];
  if (unfit.length > 0) results[SCOPE_CHECK] = unfit;

  if (touched.length !== 1) {
    if (touched.length === 0) process.stdout.write('spec-check: no OpenSpec change in this PR; integrity and conformance do not apply.\n');
    if (scopeOn) process.stdout.write(`spec-check: acceptance scope (${acceptanceScopeMode}) did not run: ${isPr ? `it needs exactly one OpenSpec change in the PR, and this one has ${touched.length}` : 'this event has no PR (sem PR), the base is the head itself'}.\n`);
    return results;
  }

  const [name] = touched;
  const change = loadChange(tree, name);
  if (!change) {
    results['spec-scope'].push(violation('CHANGE_REMOVED', `the PR deletes change ${name}`));
    return results;
  }
  results['spec-archive'] = archiveState(change);

  const { lockCommit, violations } = integrity({ root, base, head, change: name });
  results['spec-integrity'] = violations;
  if (phpunit && lockCommit) results['spec-integrity'].push(...redAtLock({ root, lockCommit, change: name, phpunit, prepare }));

  if (scopeOn && bases.length === 1) results[SCOPE_CHECK] = [...unfit, ...acceptanceScope({ root, base, mergeBase: bases[0], head, change: name, lockCommit })];

  if (noTests) {
    process.stdout.write(`spec-check: ${name}: red-at-lock and conformance are measured outside the CI (--no-tests); the lock hashes were checked.\n`);
    results['spec-conformance'] = [];
  } else if (phpunit) {
    const tests = phpunitSuites(tree, name).flatMap((s) => runAcceptance({ cwd: root, phpunit, dir: s.dir }).tests);
    const conf = conformance({ change, tests });
    results['spec-conformance'] = conf.violations;
    const outPath = join(root, out);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(conf.report, null, 2)}\n`);
  } else {
    results['spec-conformance'] = [violation('CONFORMANCE_NOT_RUN', 'a change is delivered but --phpunit was not given')];
  }
  return results;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await runCli('spec-check', (argv) => {
    const args = parseArgs(argv, {
      root: { default: '.' }, base: {}, head: { default: 'HEAD' }, event: { default: process.env.GITHUB_EVENT_PATH ?? null },
      phpunit: {}, 'no-tests': { flag: true }, prepare: {}, openspec: { default: 'bin/openspec' }, out: { default: 'build/spec/conformance.json' },
      'acceptance-scope': { default: 'off' },
    });
    if (!args.base) throw new UsageError('--base is required');
    const mode = args['acceptance-scope'];
    // Every git below, integrity included, reads the objects GitHub delivered.
    if (mode !== 'off') process.env.GIT_NO_REPLACE_OBJECTS = '1';
    const results = check({ ...args, noTests: Boolean(args['no-tests']), acceptanceScopeMode: mode });
    const all = [];
    for (const [name, violations] of Object.entries(results)) {
      const warning = name === SCOPE_CHECK && mode === 'warn';
      printViolations(name, violations, { warning });
      if (!warning) all.push(...violations);
    }
    return all;
  });
}
