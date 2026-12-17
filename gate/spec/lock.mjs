#!/usr/bin/env node
// Writes openspec/changes/<change>/.spec-lock.json (OPS-67). The acceptance-test
// agent runs this right before the lock commit. Usage:
//   node scripts/spec/lock.mjs <change> [--root .] [--include docs/adr/0018-x.md]...
// The acceptance folders come from openspec/ozea.json (one per suite; the
// Receivables default is tests/Acceptance/<Change>), and the file itself is
// locked when it exists.

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROJECT_FILE, hasProjectFile } from './lib/project.mjs';
import { CHANGES_DIR, LOCK_FILE, acceptanceSuitesFor, fsTree, inAcceptanceDir, sha256 } from './lib/repo.mjs';
import { UsageError, parseArgs, runCli, violation } from './lib/report.mjs';

/** Files a lock must cover for `change` in `tree`. */
export function lockedFiles(tree, change, include = []) {
  const dir = `${CHANGES_DIR}/${change}`;
  return [
    `${dir}/proposal.md`,
    ...tree.files(`${dir}/specs`),
    ...acceptanceSuitesFor(tree, change).flatMap((s) => tree.files(s.dir)),
    ...(hasProjectFile(tree) ? [PROJECT_FILE] : []),
    ...include,
  ].filter((f, i, all) => all.indexOf(f) === i);
}

/** True when the lock has at least one file in an acceptance folder of the change. */
export function lockHasTests(tree, change, files) {
  const suites = acceptanceSuitesFor(tree, change);
  return Object.keys(files).some((f) => inAcceptanceDir(f, suites));
}

export function buildLock(tree, change, include = []) {
  const files = {};
  const missing = [];
  for (const f of lockedFiles(tree, change, include)) {
    const content = tree.read(f);
    if (content === null) missing.push(f);
    else files[f] = sha256(content);
  }
  return { lock: { version: 1, change, files }, missing };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await runCli('spec-lock', (argv) => {
    const args = parseArgs(argv, { root: { default: '.' }, include: { multiple: true } });
    const [change] = args._;
    if (!change) throw new UsageError('usage: lock.mjs <change> [--include <path>]...');
    const tree = fsTree(args.root);
    const { lock, missing } = buildLock(tree, change, args.include);
    const problems = missing.map((f) => violation('LOCK_FILE_MISSING', `${f} does not exist`, f));
    if (!lockHasTests(tree, change, lock.files)) {
      problems.push(violation('LOCK_NO_TESTS', `no acceptance tests in ${acceptanceSuitesFor(tree, change).map((s) => `${s.dir}/`).join(' or ')}`));
    }
    if (problems.length === 0) {
      writeFileSync(join(args.root, CHANGES_DIR, change, LOCK_FILE), `${JSON.stringify(lock, null, 2)}\n`);
      process.stdout.write(`wrote ${CHANGES_DIR}/${change}/${LOCK_FILE} (${Object.keys(lock.files).length} files)\n`);
    } else {
      for (const p of problems) process.stderr.write(`${p.code}: ${p.message}\n`);
    }
    return problems;
  });
}
