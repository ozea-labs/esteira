// apply-rulesets.sh: qual pasta de github/rulesets/ ele aplica, e o que manda para a API. O `gh` é falso, e o PATH
// dos testes só tem as ferramentas listadas em TOOLS: o `gh` de verdade não é alcançável.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ESTEIRA = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const PROFILE = 'portao-padrao';
const TOOLS = ['bash', 'dirname', 'head', 'mktemp', 'rm'];
const REPO = 'exemplo/exemplo-app';

// Grava cada chamada (argumentos e corpo) e responde com o estado de FAKE_STATE: { <nome do ruleset>: <corpo atual> }.
const FAKE_GH = `#!${process.execPath}
const { appendFileSync, readFileSync } = require('node:fs');
const args = process.argv.slice(2);
const at = args.indexOf('--input');
const input = at < 0 ? null : readFileSync(args[at + 1], 'utf8');
if (at >= 0) args[at + 1] = '<arquivo>';
appendFileSync(process.env.FAKE_LOG, JSON.stringify({ args, input }) + '\\n');
const state = Object.entries(JSON.parse(process.env.FAKE_STATE));
const path = args.find((a) => a.startsWith('repos/'));
const id = path.match(/rulesets\\/(\\d+)$/);
const name = args.join(' ').match(/select\\(\\.name == "([^"]+)"\\)/);
if (args.includes('--method')) console.log('  feito');
else if (id) console.log(JSON.stringify(state[id[1] - 1][1]));
else state.forEach(([n], i) => { if (n === name[1]) console.log(i + 1); });
`;

/** Cópia do que o script usa, com pastas a mais em github/rulesets/. */
function sandbox(folders = [], checkout = 'raiz') {
  const root = join(mkdtempSync(join(tmpdir(), 'rulesets-')), checkout);
  mkdirSync(root);
  for (const path of ['github', 'gate/checks/gate-integrity.mjs', 'gate/protected-paths.txt']) cpSync(join(ESTEIRA, path), join(root, path), { recursive: true });
  for (const name of folders) cpSync(join(root, 'github/rulesets', PROFILE), join(root, 'github/rulesets', name), { recursive: true });
  const bin = join(root, 'bin');
  mkdirSync(bin);
  symlinkSync(process.execPath, join(bin, 'node'));
  for (const tool of TOOLS) symlinkSync(execFileSync('bash', ['-c', `type -P ${tool}`], { encoding: 'utf8' }).trim(), join(bin, tool));
  writeFileSync(join(bin, 'gh'), FAKE_GH);
  chmodSync(join(bin, 'gh'), 0o755);
  return root;
}

function apply(root, args, state = {}) {
  const log = join(mkdtempSync(join(tmpdir(), 'gh-')), 'log');
  const env = { PATH: join(root, 'bin'), TMPDIR: tmpdir(), FAKE_LOG: log, FAKE_STATE: JSON.stringify(state) };
  const r = spawnSync(join(root, 'bin/bash'), [join(root, 'github/apply-rulesets.sh'), ...args], { encoding: 'utf8', env });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, calls: existsSync(log) ? readFileSync(log, 'utf8') : '' };
}
const bodies = (r) => r.calls.split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((c) => c.input).map((c) => JSON.parse(c.input).name);
const names = readdirSync(join(ESTEIRA, 'github/rulesets', PROFILE)).map((f) => f.replace(/\.json$/, '')).sort();

test('--pasta aplica os rulesets do perfil', () => {
  const r = apply(sandbox(), [REPO, '--pasta', PROFILE]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(bodies(r).sort(), names);
  assert.match(r.stdout, /aplicado: 2 ruleset\(s\) mudaram/);
});

test('--pasta com --dry-run não escreve nada', () => {
  const r = apply(sandbox(), [REPO, '--pasta', PROFILE, '--dry-run']);
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.calls, /--method/);
  assert.match(r.stdout, /dry-run: 2 ruleset\(s\) mudariam/);
});

test('sem --pasta vale a pasta com o nome do repositório, com os mesmos pedidos à API', () => {
  const root = sandbox(['exemplo-app']);
  const current = { [names[0]]: { name: names[0], enforcement: 'disabled' } };
  for (const extra of [[], ['--dry-run'], ['--enforcement', 'evaluate']]) {
    const byName = apply(root, [REPO, ...extra], current);
    assert.equal(byName.status, 0, byName.stderr);
    assert.ok(byName.calls.includes(`repos/${REPO}/rulesets`));
    assert.deepEqual(byName, apply(root, [REPO, '--pasta', PROFILE, ...extra], current));
  }
});

test('--pasta vence a pasta com o nome do repositório', () => {
  const root = sandbox(['exemplo-app']);
  writeFileSync(join(root, 'github/rulesets/exemplo-app/so-daqui.json'), '{"name":"so-daqui"}');
  assert.ok(bodies(apply(root, [REPO])).includes('so-daqui'));
  assert.deepEqual(bodies(apply(root, [REPO, '--pasta', PROFILE])).sort(), names);
});

test('sem --pasta e sem pasta do repositório: erro que lista os perfis, sem chamar a API', () => {
  const r = apply(sandbox(['outro-perfil']), [REPO]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /Use --pasta <perfil>\. Perfis: outro-perfil portao-padrao\n$/);
  assert.equal(r.calls, '');
});

test('--pasta inválida ou inexistente é recusada, sem chamar a API', () => {
  const root = sandbox(['exemplo-app']);
  for (const value of ['..', '.', '../rulesets', `./${PROFILE}`, `${PROFILE}/`, '/tmp', 'a..b', `${PROFILE}\n`]) {
    const r = apply(root, [REPO, '--pasta', value]);
    assert.equal(r.status, 2, JSON.stringify(value));
    assert.match(r.stderr, /--pasta inválida/);
    assert.equal(r.calls, '');
  }
  const missing = apply(root, [REPO, '--pasta', 'nao-existe']);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /nao-existe não existe\. Perfis: exemplo-app portao-padrao/);
  for (const args of [['--pasta'], ['--pasta', '']]) {
    const r = apply(root, [REPO, ...args]);
    assert.notEqual(r.status, 0);
    assert.equal(r.calls, '');
  }
});

/** O script recusa antes de chamar a API. */
function refused(root, args, pattern) {
  const r = apply(root, [REPO, ...args]);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, pattern);
  assert.equal(r.calls, '');
}

test('--pasta que é link simbólico é recusada, para fora ou para dentro de rulesets/', () => {
  const root = sandbox();
  const outside = mkdtempSync(join(tmpdir(), 'fora-'));
  cpSync(join(root, 'github/rulesets', PROFILE), outside, { recursive: true });
  symlinkSync(outside, join(root, 'github/rulesets/para-fora'));
  symlinkSync(PROFILE, join(root, 'github/rulesets/para-dentro'));
  for (const name of ['para-fora', 'para-dentro']) refused(root, ['--pasta', name], /é um link simbólico/);
});

test('--pasta repetida é recusada, mesmo com o mesmo valor', () => {
  const root = sandbox(['outro-perfil']);
  for (const second of ['outro-perfil', PROFILE]) refused(root, ['--pasta', PROFILE, '--dry-run', '--pasta', second], /--pasta repetida/);
});

test('pasta sem nenhum .json é recusada com mensagem clara, com ou sem --pasta', () => {
  const root = sandbox();
  mkdirSync(join(root, 'github/rulesets/exemplo-app'));
  writeFileSync(join(root, 'github/rulesets/exemplo-app/LEIAME.md'), 'x');
  for (const args of [['--pasta', 'exemplo-app'], []]) refused(root, args, /exemplo-app não tem nenhum ruleset \(\.json\)\n$/);
});

test('sem --pasta, a pasta com o nome do repositório que é link simbólico é recusada', () => {
  const root = sandbox();
  symlinkSync(PROFILE, join(root, 'github/rulesets/exemplo-app'));
  refused(root, [], /exemplo-app é um link simbólico/);
});

test('um .json que é link simbólico é recusado, ao lado de arquivos comuns, com ou sem --pasta', () => {
  const root = sandbox(['exemplo-app']);
  symlinkSync(join(root, 'github/rulesets', PROFILE, `${names[0]}.json`), join(root, 'github/rulesets/exemplo-app/z-link.json'));
  for (const args of [['--pasta', 'exemplo-app'], []]) refused(root, args, /z-link\.json é um link simbólico/);
});

test('o primeiro argumento tem de ser <owner/repo>', () => {
  const root = sandbox(['exemplo-app']);
  symlinkSync(PROFILE, join(root, 'github/rulesets/atalho'));
  const bad = ['org/atalho/', 'org/atalho/.', PROFILE, `org/../rulesets/${PROFILE}`, 'org/..', 'org/.', '../exemplo-app', './exemplo-app', '/exemplo-app', 'org/', 'org//exemplo-app', 'org/exemplo app', 'org/exemplo-app\n', '--dry-run'];
  for (const repo of bad) {
    for (const extra of [[], ['--pasta', PROFILE]]) {
      const r = apply(root, [repo, ...extra]);
      assert.equal(r.status, 2, JSON.stringify(repo));
      assert.match(r.stderr, /^repositório inválido: /);
      assert.equal(r.calls, '');
    }
  }
  for (const repo of ['org/exemplo-app', 'Org-1/a.b_c-d', 'org/.github', 'org/a..b']) {
    assert.equal(apply(root, [repo, '--pasta', PROFILE]).status, 0, repo);
  }
});

test('um checkout numa pasta com colchetes no nome funciona igual', () => {
  const args = [REPO, '--pasta', PROFILE];
  const r = apply(sandbox([], 'raiz[1]'), args);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r, apply(sandbox(), args));
});

test('uma pasta com nome terminado em .json é recusada com mensagem clara', () => {
  const root = sandbox();
  mkdirSync(join(root, 'github/rulesets', PROFILE, 'z.json'));
  refused(root, ['--pasta', PROFILE], /z\.json não é um arquivo/);
});
