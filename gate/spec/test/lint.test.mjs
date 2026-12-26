// AC5-AC6: Ozea scenario lint.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lint } from '../lint.mjs';
import { DESIGN, PROPOSAL, SPEC, tempDir, validFiles, writeFiles } from './helpers.mjs';

const C = 'openspec/changes/add-demo';

function run(overrides = {}) {
  const root = tempDir();
  writeFiles(root, validFiles(overrides));
  return lint({ root });
}
const codes = (violations) => violations.map((v) => v.code).sort();

test('a valid change passes', () => {
  assert.deepEqual(run(), []);
});

test('requirement without scenario', () => {
  const spec = SPEC.replace('### Requirement: Demo access', '### Requirement: Empty\nThe system SHALL do nothing.\n\n### Requirement: Demo access');
  assert.deepEqual(codes(run({ [`${C}/specs/demo/spec.md`]: spec })), ['REQ_NO_SCENARIO']);
});

test('scenario without an ID', () => {
  const v = run({ [`${C}/specs/demo/spec.md`]: SPEC.replace('RCV-DEMO-001 authenticated', 'authenticated') });
  assert.deepEqual(codes(v), ['SCN_NO_ID']);
  assert.equal(v[0].line, 9);
});

test('ID outside the format', () => {
  assert.deepEqual(codes(run({ [`${C}/specs/demo/spec.md`]: SPEC.replace('RCV-DEMO-001', 'RCV-demo-1') })), ['SCN_BAD_ID']);
});

test('ID repeated inside the change', () => {
  assert.deepEqual(codes(run({ [`${C}/specs/demo/spec.md`]: SPEC.replace('RCV-DEMO-002', 'RCV-DEMO-001') })), ['SCN_DUP_ID']);
});

test('ADDED ID that already exists in the living spec', () => {
  const living = `## Purpose\nLiving demo spec used by the duplicate-ID test.\n\n## Requirements\n\n### Requirement: Old\nThe system SHALL keep the old behaviour.\n\n#### Scenario: RCV-DEMO-001 old\n- **Origin**: EX-9\n- **WHEN** x\n- **THEN** y\n`;
  assert.deepEqual(codes(run({ 'openspec/specs/demo/spec.md': living })), ['SCN_DUP_ID']);
});

test('MODIFIED keeps the ID of the same requirement', () => {
  const living = `## Purpose\nLiving demo spec used by the MODIFIED test.\n\n## Requirements\n\n### Requirement: Demo access\nThe system SHALL show the demo.\n\n#### Scenario: RCV-DEMO-001 old\n- **WHEN** x\n- **THEN** y\n`;
  const delta = SPEC.replace('## ADDED Requirements', '## MODIFIED Requirements').replace(/## Purpose\n.*\n\n/, '');
  assert.deepEqual(run({ 'openspec/specs/demo/spec.md': living, [`${C}/specs/demo/spec.md`]: delta }), []);
});

test('same ID in two active changes', () => {
  const other = 'openspec/changes/add-other';
  const v = run({
    [`${other}/proposal.md`]: PROPOSAL,
    [`${other}/design.md`]: DESIGN,
    [`${other}/specs/other/spec.md`]: SPEC,
  });
  assert.ok(codes(v).includes('SCN_DUP_ID'));
});

test('scenario without Origin', () => {
  assert.deepEqual(codes(run({ [`${C}/specs/demo/spec.md`]: SPEC.replace('- **Origin**: EX-1\n', '') })), ['EX_NO_SCENARIO', 'SCN_NO_ORIGIN']);
});

test('Origin citing an EX that is not in the proposal', () => {
  assert.deepEqual(codes(run({ [`${C}/specs/demo/spec.md`]: SPEC.replace('- **Origin**: EX-1', '- **Origin**: EX-1, EX-7') })), ['SCN_UNKNOWN_EX']);
});

test('EX in the proposal without scenario', () => {
  const proposal = PROPOSAL.replace('- EX-2:', '- EX-3: an extra example.\n- EX-2:');
  assert.deepEqual(codes(run({ [`${C}/proposal.md`]: proposal })), ['EX_NO_SCENARIO']);
});

test('proposal without Examples', () => {
  const proposal = PROPOSAL.replace(/## Examples\n(- .*\n)+\n/, '');
  assert.ok(codes(run({ [`${C}/proposal.md`]: proposal })).includes('PROPOSAL_NO_EXAMPLES'));
});

test('AC6: design without Security section', () => {
  assert.deepEqual(codes(run({ [`${C}/design.md`]: '## Context\nDemo.\n' })), ['DESIGN_NO_SECURITY']);
});

test('AC6: design missing', () => {
  assert.deepEqual(codes(run({ [`${C}/design.md`]: null })), ['DESIGN_MISSING']);
});

test('AC6: security applies but no negative scenario', () => {
  assert.deepEqual(codes(run({ [`${C}/specs/demo/spec.md`]: SPEC.replace('- **Security**: negative\n', '') })), ['SECURITY_NO_NEGATIVE']);
});

test('AC6: security does not apply, no negative scenario needed', () => {
  const design = DESIGN.replace('- **Applies**: yes', '- **Applies**: no - internal batch job');
  assert.deepEqual(run({ [`${C}/design.md`]: design, [`${C}/specs/demo/spec.md`]: SPEC.replace('- **Security**: negative\n', '') }), []);
});

test('headers inside code fences are ignored', () => {
  const spec = SPEC.replace('### Requirement: Demo access', '```\n### Requirement: fenced\n#### Scenario: no id\n```\n\n### Requirement: Demo access');
  assert.deepEqual(run({ [`${C}/specs/demo/spec.md`]: spec }), []);
});

const F = '```';
const TAIL = `
#### Scenario: RCV-DEMO-003 hidden
- **WHEN** x
- **THEN** y
`;
const withSpec = (spec) => run({ [`${C}/specs/demo/spec.md`]: spec });

test('a scenario after a closed fence is read, whatever the fence', () => {
  for (const [name, block] of Object.entries({
    'backticks inside tildes': `~~~text\n${F}\n~~~\n`,
    'a shorter fence inside': `${F}${F}\n${F}\n${F}${F}\n`,
    'a longer closing fence': `${F}\n${F}${F}\n`,
    'an info string does not close': `${F}\n${F}js\n${F}\n`,
    'inline code is not a fence': `${F}npm test${F}\n`,
    'an indented fence': `      ${F}\nx\n      ${F}\n`,
  })) {
    // The hidden scenario has no Origin: seeing it is reporting that.
    const v = withSpec(`${SPEC}\n${block}${TAIL}`);
    assert.deepEqual(codes(v), ['SCN_NO_ORIGIN'], name);
  }
});

test('a fence that never closes is refused, in any document of the change and in a living spec', () => {
  const living = '## Purpose\nLiving demo.\n\n## Requirements\n\n### Requirement: Old\nThe system SHALL x.\n\n#### Scenario: RCV-OLD-001 old\n- x\n';
  for (const [path, content] of Object.entries({
    [`${C}/specs/demo/spec.md`]: SPEC,
    [`${C}/proposal.md`]: PROPOSAL,
    [`${C}/design.md`]: DESIGN,
    [`${C}/tasks.md`]: '- [x] 1.1 a\n',
    'openspec/specs/old/spec.md': living,
  })) {
    const v = run({ [path]: `${content}\n${F}js\n~~~\n` });
    assert.deepEqual(v.map((x) => [x.code, x.file, x.line]), [['FENCE_UNCLOSED', path, content.split('\n').length + 1]]);
  }
});

test('any other level-4 header in a requirement is refused', () => {
  for (const header of ['#### Cenário: X', '#### RCV-DEMO-003 X', '#### Scenario RCV-DEMO-003 X', '#### scenario: RCV-DEMO-003 X', '####  Scenario: RCV-DEMO-003 X', '####\tScenario: RCV-DEMO-003 X', '#### Scenario:', '#### Notes']) {
    const v = withSpec(`${SPEC}\n${header}\n- **WHEN** x\n- **THEN** y\n`);
    assert.deepEqual(codes(v), ['SCN_BAD_HEADER'], header);
    assert.equal(v[0].line, SPEC.split('\n').length + 1);
  }
  assert.deepEqual(withSpec(`${SPEC}\n##### Detail\ntext\n`), [], 'a deeper header inside a scenario is text');
  assert.deepEqual(withSpec(`${SPEC}\n${F}\n#### Notes\n${F}\n`), [], 'a header inside a closed fence is an example');
});

test('a scenario header outside a requirement, or a deeper one right under it, is refused', () => {
  const orphan = SPEC.replace('### Requirement: Demo access', '#### Scenario: RCV-DEMO-009 orphan\n\n### Requirement: Demo access');
  assert.deepEqual(codes(withSpec(orphan)), ['SCN_BAD_HEADER']);
  const deeper = SPEC.replace('#### Scenario: RCV-DEMO-001', '##### Scenario: RCV-DEMO-009 deeper\n\n#### Scenario: RCV-DEMO-001');
  assert.deepEqual(codes(withSpec(deeper)), ['SCN_BAD_HEADER']);
  const removed = `${SPEC}\n## REMOVED Requirements\n\n### Requirement: Gone\n\n#### Reason\nold\n`;
  assert.deepEqual(withSpec(removed), [], 'a removed requirement has no scenario to test');
});

test('in a living spec a deeper header under any "### " is refused: OpenSpec takes it as a scenario', () => {
  const living = '## Purpose\nLiving demo.\n\n## Requirements\n\n### Requirement: Old\nThe system SHALL x.\n\n#### Scenario: RCV-OLD-001 old\n- x\n\n### Notes\n\n##### Scenario: hidden\n- x\n';
  assert.deepEqual(codes(run({ 'openspec/specs/old/spec.md': living })), ['SCN_BAD_HEADER']);
});

test('sections and requirements are read with the leniency of OpenSpec', () => {
  for (const [name, spec] of Object.entries({
    'section in lower case': SPEC.replace('ADDED', 'added'),
    'section with two spaces and closing marks': SPEC.replace('## ADDED Requirements', '##  ADDED Requirements ##'),
    'requirement in lower case': SPEC.replace('### Requirement:', '###requirement:'),
    'BOM': `\ufeff${SPEC.replace(/## Purpose\n.*\n\n/, '')}`,
    'CR line endings': SPEC.replaceAll('\n', '\r'),
  })) {
    assert.deepEqual(withSpec(spec), [], name);
    assert.deepEqual(codes(withSpec(spec.replace('RCV-DEMO-001 ', ''))), ['SCN_NO_ID'], name);
  }
});
