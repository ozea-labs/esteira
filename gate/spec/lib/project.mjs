// Per-project settings of the spec checks: openspec/ozea.json in the consumer.
//
//   {
//     "scenarioPrefix": "GM",
//     "acceptance": [
//       { "name": "api", "dir": "api/test/Cases/Acceptance/{Change}", "runner": "phpunit" },
//       { "name": "web", "dir": "web/e2e/acceptance/{change}", "runner": "playwright" }
//     ],
//     "private": ["api/app/**", "web/src/**"]
//   }
//
// `{Change}` is the change name in PascalCase, `{change}` the change name as is.
// `private` is the production code the acceptance-test agent never reads (the
// factory denies it). Without the file the defaults are the Receivables ones,
// so a consumer that never had the file keeps its behavior.
//
// The file is part of the lock when it exists: a change cannot move its own
// acceptance folders after the tests were locked.

export const PROJECT_FILE = 'openspec/ozea.json';
// The CI runs only phpunit; the factory measures the others (see phpunitSuites).
export const RUNNERS = ['phpunit', 'playwright', 'junit'];

export const DEFAULT_PROJECT = Object.freeze({
  scenarioPrefix: 'RCV',
  acceptance: Object.freeze([Object.freeze({ name: 'acceptance', dir: 'tests/Acceptance/{Change}', runner: 'phpunit' })]),
  private: Object.freeze(['src/**']),
});

export function pascalCase(changeName) {
  return changeName
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((p) => p[0].toUpperCase() + p.slice(1))
    .join('');
}

const bad = (message) => new Error(`${PROJECT_FILE}: ${message}`);
const SAFE_PATH = /^(?!\/)(?!.*(^|\/)\.\.(\/|$))[A-Za-z0-9_.{}*/-]+$/;

/** Validates a parsed ozea.json and fills the defaults. Throws on a malformed file. */
export function normalizeProject(data) {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) throw bad('must be a JSON object');
  const prefix = data.scenarioPrefix ?? DEFAULT_PROJECT.scenarioPrefix;
  if (typeof prefix !== 'string' || !/^[A-Z][A-Z0-9]{1,9}$/.test(prefix)) {
    throw bad('scenarioPrefix must be 2-10 uppercase letters or digits, starting with a letter (e.g. "GM")');
  }
  const acceptance = data.acceptance ?? DEFAULT_PROJECT.acceptance;
  if (!Array.isArray(acceptance) || acceptance.length === 0) throw bad('acceptance must be a non-empty list of suites');
  const names = new Set();
  const suites = acceptance.map((s, i) => {
    if (!s || typeof s !== 'object') throw bad(`acceptance[${i}] must be an object`);
    const { name, dir, runner } = s;
    if (typeof name !== 'string' || !/^[a-z][a-z0-9-]*$/.test(name)) throw bad(`acceptance[${i}].name must be lowercase (e.g. "api")`);
    if (names.has(name)) throw bad(`acceptance suite "${name}" is repeated`);
    names.add(name);
    if (typeof dir !== 'string' || !SAFE_PATH.test(dir) || dir.includes('*')) throw bad(`acceptance[${i}].dir must be a relative path without ".." or "*"`);
    if (!/\{change\}|\{Change\}/.test(dir)) throw bad(`acceptance[${i}].dir must contain {Change} or {change}, so each change has its own folder`);
    if (!RUNNERS.includes(runner)) throw bad(`acceptance[${i}].runner must be one of ${RUNNERS.join(', ')}`);
    return Object.freeze({ name, dir: dir.replace(/\/+$/, ''), runner });
  });
  // Both are backend runners, and a project has one.
  const runners = new Set(suites.map((s) => s.runner));
  if (runners.has('phpunit') && runners.has('junit')) throw bad('acceptance cannot have phpunit and junit suites together: a project has one backend runner');
  const priv = data.private ?? DEFAULT_PROJECT.private;
  if (!Array.isArray(priv) || priv.some((p) => typeof p !== 'string' || !SAFE_PATH.test(p))) {
    throw bad('private must be a list of relative path globs');
  }
  return Object.freeze({ scenarioPrefix: prefix, acceptance: Object.freeze(suites), private: Object.freeze([...priv]) });
}

/** Project settings of a tree (working tree or Git revision, see repo.mjs). */
export function loadProject(tree) {
  const buf = tree.read(PROJECT_FILE);
  if (buf === null) return DEFAULT_PROJECT;
  let data;
  try {
    data = JSON.parse(buf.toString('utf8'));
  } catch (error) {
    throw bad(`invalid JSON (${error.message})`);
  }
  return normalizeProject(data);
}

export function hasProjectFile(tree) {
  return tree.read(PROJECT_FILE) !== null;
}

/** Folder of one suite for a change. */
export function suiteDir(suite, changeName) {
  return suite.dir.replaceAll('{Change}', pascalCase(changeName)).replaceAll('{change}', changeName);
}

/** Acceptance folders of a change, one per suite: [{ name, runner, dir }]. */
export function acceptanceSuites(project, changeName) {
  return project.acceptance.map((s) => ({ name: s.name, runner: s.runner, dir: suiteDir(s, changeName) }));
}

/** `^(<PREFIX>-<CAPABILITY>-<NNN>)` for scenario titles. */
export function scenarioIdPattern(prefix) {
  return new RegExp(`^(${prefix}-[A-Z0-9]{2,12}-\\d{3})(?:\\s|$)`);
}
