// The reader against the pinned OpenSpec: in a spec the lint accepts, both see
// the same scenarios. Random specs from a fixed seed, so a failure repeats.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { lint } from '../lint.mjs';
import { parseSpec } from '../lib/markdown.mjs';
import { OPENSPEC, SPEC, SPEC_ROOT, tempDir, validFiles, writeFiles } from './helpers.mjs';

const PARSERS = join(SPEC_ROOT, 'openspec/node_modules/@fission-ai/openspec/dist/core/parsers');
const { parseDeltaSpec, parseScenarioBlocks, extractRequirementsSection } = await import(join(PARSERS, 'requirement-blocks.js'));
const { MarkdownParser } = await import(join(PARSERS, 'markdown-parser.js'));

const SEED = Number(process.env.PARITY_SEED ?? 20261226);
const ROUNDS = Number(process.env.PARITY_ROUNDS ?? 6000);

/** mulberry32 */
function random(seed) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function generator(seed) {
  const next = random(seed);
  const pick = (list) => list[Math.floor(next() * list.length)];
  let n = 0;
  const id = () => `RCV-GEN-${String((n += 1)).padStart(3, '0')}`;
  const good = () => `#### Scenario: ${id()} x\n- **WHEN** a\n- **THEN** b`;
  const fenceLine = () => `${pick(['', '', ' ', '   ', '      ', '\t'])}${pick(['`', '~']).repeat(pick([3, 3, 3, 4, 5]))}${pick(['', '', '', ' ', 'js', ' js`x`', '~~~', '\u00a0'])}`;
  const closed = () => {
    const fence = pick(['```', '~~~', '````', '~~~~~']);
    const inner = Array.from({ length: Math.floor(next() * 4) }, () => pick([fenceLine(), good(), '<!--', '## ADDED Requirements', 'text']));
    return [`${fence}${pick(['', 'text'])}`, ...inner, fence].join('\n');
  };
  const parts = [
    [8, good],
    [4, () => `### Requirement: R${(n += 1)}\nThe system SHALL x.`],
    [4, closed],
    [2, fenceLine],
    [2, () => pick(['<!--', '-->', `<!-- ${good()} -->`, '<!-- ``` -->'])],
    [2, () => pick(['text', '', '    #### Scenario: indented', '`#### Scenario: inline`', '> #### Scenario: quoted', '####', '#####x'])],
    [1, () => pick([`#### ${id()} x`, `#### Cenário: ${id()}`, `####  Scenario: ${id()}`, `#### scenario: ${id()}`, `##### Scenario: ${id()}`, `### ${id()}`, '#### '])],
    [1, () => pick(['## ADDED Requirements', '## Modified requirements ##', '##\tADDED Requirements', '## Notes', '## ', '# Title', '### Notes', '###Requirement: tight', '### requirement: lower', '## REMOVED Requirements'])],
  ];
  const bag = parts.flatMap(([weight, make]) => Array(weight).fill(make));
  return (head) => {
    const body = Array.from({ length: 2 + Math.floor(next() * 10) }, () => pick(bag)());
    return [...head, ...body, ''].join('\n').replaceAll('\n', pick(['\n', '\n', '\n', '\r\n', '\r']));
  };
}

const accepted = (parsed) => parsed.openFence === null && parsed.badHeaders.length === 0;
const ids = (names) => names.map((name) => name.match(/RCV-GEN-\d+/)?.[0] ?? name).sort();
const ours = (parsed, ops) => ids(parsed.requirements.filter((r) => ops.includes(r.op)).flatMap((r) => r.scenarios.map((s) => s.name)));

test('delta specs: the scenarios are the ones OpenSpec validates and archives', () => {
  const make = generator(SEED);
  let compared = 0;
  let scenarios = 0;
  for (let i = 0; i < ROUNDS; i += 1) {
    const text = make(['## ADDED Requirements', '', '### Requirement: First', 'The system SHALL x.', '']);
    const parsed = parseSpec(text);
    if (!accepted(parsed)) continue;
    const plan = parseDeltaSpec(text);
    const theirs = ids([...plan.added, ...plan.modified].flatMap((b) => parseScenarioBlocks(b.raw).map((s) => s.name)));
    assert.deepEqual(ours(parsed, ['ADDED', 'MODIFIED']), theirs, `round ${i}, seed ${SEED}:\n${JSON.stringify(text)}`);
    compared += 1;
    scenarios += theirs.length;
  }
  assert.ok(compared > ROUNDS / 4 && scenarios > compared, `only ${compared} specs compared, ${scenarios} scenarios`);
});

test('living specs: no scenario OpenSpec reads is left out', () => {
  const make = generator(SEED + 1);
  let compared = 0;
  for (let i = 0; i < ROUNDS; i += 1) {
    const text = make(['## Purpose', 'Generated living spec.', '', '## Requirements', '', '### Requirement: First', 'The system SHALL x.', '']);
    const parsed = parseSpec(text);
    if (!accepted(parsed)) continue;
    const mine = ours(parsed, ['ADDED', 'MODIFIED', 'SPEC']);
    const archive = ids(extractRequirementsSection(text).bodyBlocks.flatMap((b) => parseScenarioBlocks(b.raw).map((s) => s.name)));
    const validate = ids(new MarkdownParser(text).parseSpec('x').requirements.flatMap((r) => r.scenarios.map((s) => s.name)));
    for (const theirs of [archive, validate]) {
      assert.deepEqual(theirs.filter((s) => !mine.includes(s)), [], `round ${i}, seed ${SEED}:\n${JSON.stringify(text)}`);
    }
    compared += 1;
  }
  assert.ok(compared > ROUNDS / 4, `only ${compared} specs compared`);
});

test('the scenario after a mixed fence: OpenSpec accepts and archives it, and the lint asks for its ID', () => {
  const root = tempDir();
  const spec = `${SPEC}\n~~~text\n\`\`\`\n~~~\n\n#### Scenario: hidden\n- **WHEN** x\n- **THEN** y\n`;
  writeFiles(root, { ...validFiles({ 'openspec/changes/add-demo/specs/demo/spec.md': spec }), 'openspec/changes/add-demo/tasks.md': '- [x] 1.1 a\n' });
  assert.ok(lint({ root }).some((v) => v.code === 'SCN_NO_ID' && v.message.includes('"hidden"')));
  const run = (...args) => spawnSync(OPENSPEC, args, { cwd: root, encoding: 'utf8', env: { ...process.env, OPENSPEC_TELEMETRY: '0' } });
  const valid = run('validate', '--all', '--strict', '--json');
  assert.equal(valid.status, 0, valid.stdout + valid.stderr);
  assert.equal(run('archive', 'add-demo', '--yes', '--json').status, 0);
  assert.match(readFileSync(join(root, 'openspec/specs/demo/spec.md'), 'utf8'), /^#### Scenario: hidden$/m);
});
