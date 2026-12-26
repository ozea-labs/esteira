// Parsers for the OpenSpec artifacts the Ozea checks read (OPS-67).
// Header syntax follows OpenSpec 2.0.0: "### Requirement:" and "#### Scenario:".
// `openspec validate --strict` remains the authority on structure; these
// parsers only extract what the Ozea rules need.

import { DEFAULT_PROJECT, scenarioIdPattern } from './project.mjs';

/** Scenario ID of the default project (Receivables); other prefixes come from openspec/ozea.json. */
export const SCENARIO_ID = scenarioIdPattern(DEFAULT_PROJECT.scenarioPrefix);
// What OpenSpec reads as structure, with the leniency of its delta reader
// (core/parsers/requirement-blocks.js): a header it accepts and this file
// ignores would carry scenarios nobody checks.
const SECTION = /^##\s+(.+)$/;
const SECTION_END = /^##\s+/;
const DELTA_SECTION = /^(ADDED|MODIFIED|REMOVED|RENAMED) Requirements$/i;
const REQUIREMENT = /^###\s*Requirement:\s*(.+)\s*$/i;
// For OpenSpec any "####" is a scenario; the lint accepts only this spelling.
const SCENARIO = /^#### Scenario:\s*(.+?)\s*#*\s*$/;
const LEVEL_4 = /^####\s/;
// In a living spec a deeper header right under the requirement is one too.
const LEVEL_4_OR_DEEPER = /^#{4,6}\s/;
const ORIGIN = /^\s*-\s+\*\*Origin\*\*:\s*(.*)$/;
const SECURITY_NEGATIVE = /^\s*-\s+\*\*Security\*\*:\s*negative\b/i;
const EX_REF = /\bEX-\d+\b/g;

const title = (header) => header.replace(/[ \t]+#+[ \t]*$/, '').trim();

/** The fence a line opens, or null. A backtick fence has no other backtick on its line: that is inline code. */
function fenceOf(line) {
  const m = line.match(/^\s*(`{3,}|~{3,})(.*)/);
  if (!m || (m[1][0] === '`' && m[2].includes('`'))) return null;
  return { marker: m[1][0], length: m[1].length };
}

/** A fence closes only with its own marker, at least as long, alone on the line. */
function closes(line, fence) {
  const m = line.match(/^\s*(`{3,}|~{3,})\s*$/);
  return Boolean(m) && m[1][0] === fence.marker && m[1].length >= fence.length;
}

/**
 * The lines outside code fences, and the line of a fence that never closes (or
 * null). Same rule as the pinned OpenSpec (core/parsers/code-fence.js, any
 * indentation included), with its BOM and line endings.
 */
function readLines(text) {
  const out = [];
  let fence = null;
  text.replace(/^\ufeff/, '').split(/\r\n|\r|\n/).forEach((raw, index) => {
    if (fence) {
      if (closes(raw, fence)) fence = null;
      return;
    }
    const opened = fenceOf(raw);
    if (opened) fence = { ...opened, line: index + 1 };
    else out.push({ text: raw, line: index + 1 });
  });
  return { lines: out, openFence: fence?.line ?? null };
}

/**
 * Parses a delta spec (changes/<c>/specs/**) or a living spec (openspec/specs/**).
 * Living-spec requirements get op "SPEC". `prefix` is the project's scenario prefix.
 * `badHeaders`: headers OpenSpec may count as a scenario and that are not
 * "#### Scenario: <name>" inside a requirement.
 */
export function parseSpec(text, { prefix = DEFAULT_PROJECT.scenarioPrefix } = {}) {
  const scenarioId = prefix === DEFAULT_PROJECT.scenarioPrefix ? SCENARIO_ID : scenarioIdPattern(prefix);
  const { lines, openFence } = readLines(text);
  const requirements = [];
  const badHeaders = [];
  let op = null;
  let requirement = null;
  let scenario = null;

  for (const { text: l, line } of lines) {
    if (SECTION_END.test(l)) {
      const name = title(l.match(SECTION)?.[1] ?? '');
      const delta = name.match(DELTA_SECTION);
      // A bare "## " ends the requirement but not the section.
      if (SECTION.test(l)) op = delta ? delta[1].toUpperCase() : /^Requirements$/i.test(name) ? 'SPEC' : null;
      requirement = scenario = null;
      continue;
    }
    const reqMatch = l.match(REQUIREMENT);
    if (reqMatch && op) {
      requirement = { op, name: title(reqMatch[1]), line, scenarios: [] };
      requirements.push(requirement);
      scenario = null;
      continue;
    }
    // In a living spec any "### " starts a requirement for OpenSpec.
    if (op === 'SPEC' && /^###\s/.test(l)) scenario = null;
    const scnMatch = l.match(SCENARIO);
    if (scnMatch && requirement) {
      const name = scnMatch[1];
      const id = name.match(scenarioId);
      scenario = {
        name,
        line,
        id: id ? id[1] : null,
        origins: [],
        hasOrigin: false,
        securityNegative: false,
      };
      requirement.scenarios.push(scenario);
      continue;
    }
    if ((op === 'ADDED' || op === 'MODIFIED' || op === 'SPEC') && (scenario ? LEVEL_4 : LEVEL_4_OR_DEEPER).test(l)) {
      badHeaders.push({ text: l.trim(), line });
      continue;
    }
    if (scenario) {
      const origin = l.match(ORIGIN);
      if (origin) {
        scenario.hasOrigin = true;
        scenario.origins.push(...(origin[1].match(EX_REF) ?? []));
      }
      if (SECURITY_NEGATIVE.test(l)) scenario.securityNegative = true;
    }
  }
  return { requirements, badHeaders, openFence };
}

/** Examples ("- EX-n: ...") listed under "## Examples" in proposal.md. */
export function parseProposal(text) {
  const { lines, openFence } = readLines(text);
  const examples = [];
  let inExamples = false;
  let hasExamplesSection = false;
  for (const { text: l, line } of lines) {
    if (/^## /.test(l)) {
      inExamples = /^## Examples\s*$/.test(l);
      hasExamplesSection ||= inExamples;
      continue;
    }
    if (!inExamples) continue;
    const m = l.match(/^\s*-\s+\*{0,2}(EX-\d+)\*{0,2}\s*:/);
    if (m) examples.push({ id: m[1], line });
  }
  return { hasExamplesSection, examples, openFence };
}

/** design.md "## Security" section and its "- **Applies**: yes|no" bullet. */
export function parseDesign(text) {
  const { lines, openFence } = readLines(text);
  let inSecurity = false;
  let hasSecurity = false;
  let applies = null;
  let line = null;
  for (const { text: l, line: n } of lines) {
    if (/^## /.test(l)) {
      inSecurity = /^## Security\s*$/.test(l);
      if (inSecurity) {
        hasSecurity = true;
        line = n;
      }
      continue;
    }
    if (!inSecurity || applies !== null) continue;
    const m = l.match(/^\s*-\s+\*\*Applies\*\*:\s*(yes|no)\b/i);
    if (m) applies = m[1].toLowerCase() === 'yes';
  }
  return { hasSecurity, applies, line, openFence };
}

/** Counts "- [ ]" / "- [x]" items in tasks.md. */
export function parseTasks(text) {
  const { lines, openFence } = readLines(text);
  let total = 0;
  let done = 0;
  for (const { text: l } of lines) {
    const m = l.match(/^\s*-\s+\[( |x|X)\]/);
    if (!m) continue;
    total += 1;
    if (m[1] !== ' ') done += 1;
  }
  return { total, done, openFence };
}
