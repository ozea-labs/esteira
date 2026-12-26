// liberar-portao.sh com `gh` falso e um origin local. O PATH dos testes só tem as ferramentas listadas em TOOLS: o `gh`
// de verdade não é alcançável, e o git só fala o protocolo de arquivo (GIT_ALLOW_PROTOCOL).
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../github/liberar-portao.sh');
const TOOLS = ['bash', 'dirname', 'head', 'sed', 'sh'];
const REPO = 'exemplo/exemplo-app';
const SSH = `git@github.com:${REPO}.git`;
const VAR = 'PORTAO_LIBERADO_SHA';
const which = (tool) => execFileSync('bash', ['-c', `type -P ${tool}`], { encoding: 'utf8' }).trim();

// Guarda o estado do repositório de mentira em FAKE_DIR/state.json e cada chamada em FAKE_DIR/calls.
// state.fail: { "<METHOD> <final do caminho>": "<mensagem de erro>" }.
const FAKE_GH = `#!${process.execPath}
const { appendFileSync, readFileSync, writeFileSync } = require('node:fs');
const file = process.env.FAKE_DIR + '/state.json';
const s = JSON.parse(readFileSync(file, 'utf8'));
const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_DIR + '/calls', 'gh ' + JSON.stringify(args) + ' regra=' + s.enforcement + '\\n');
const out = (x) => { writeFileSync(file, JSON.stringify(s)); if (x !== undefined) console.log(x); process.exit(0); };
const fail = (m) => { writeFileSync(file, JSON.stringify(s)); console.log('{"message":"erro"}'); console.error(m); process.exit(1); };
if (args[0] === 'pr') { if (args[1] === 'view') fail('no pull requests found'); out('https://exemplo.invalid/pr/1'); }
const method = args.includes('--method') ? args[args.indexOf('--method') + 1] : 'GET';
const path = args.find((a) => a.startsWith('repos/'));
const field = (k) => args.find((a) => a.startsWith(k + '='))?.slice(k.length + 1);
for (const [k, m] of Object.entries(s.fail ?? {})) { const [verb, end] = k.split(' '); if (verb === method && path.endsWith(end)) fail(m); }
if (path.endsWith('/rulesets')) out(s.ruleset ? 7 : undefined);
if (path.endsWith('/rulesets/7')) { if (method === 'PUT') s.enforcement = field('enforcement'); out(s.enforcement); }
if (path.endsWith('/variables')) { s.variable = field('value'); out(); }
if (path.includes('/variables/')) {
  if (s.variable === null) fail('gh: Not Found (HTTP 404)');
  if (method === 'DELETE') s.variable = null;
  if (method === 'PATCH') s.variable = field('value');
  out(method === 'GET' ? s.variable : undefined);
}
if (args.includes('.default_branch')) out('main');
if (args.includes('.permissions.admin')) out(String(s.admin));
fail('gh falso: chamada desconhecida');
`;

// Registra cada chamada; fetch e push para o endereço do GitHub vão para o origin local.
const FAKE_GIT = (real) => `#!${which('bash')}
printf 'git %s\\n' "$*" >> "$FAKE_DIR/calls"
case "$1" in fetch|push) exec ${real} -c "url.$FAKE_DIR/origin.git.insteadOf=$FAKE_URL" "$@" ;; esac
exec ${real} "$@"
`;

function sandbox({ url = SSH, state = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'liberar-'));
  const work = join(dir, 'work');
  const bin = join(dir, 'bin');
  const real = which('git');
  const env = { ...process.env, GIT_AUTHOR_DATE: '2026-01-02T03:04:05Z', GIT_COMMITTER_DATE: '2026-01-02T03:04:05Z', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
  const git = (...args) => execFileSync(real, ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: existsSync(work) ? work : dir, env, encoding: 'utf8' }).trim();
  git('init', '-q', '--bare', '-b', 'main', join(dir, 'origin.git'));
  mkdirSync(work);
  git('init', '-q', '-b', 'main');
  writeFileSync(join(work, 'CLAUDE.md'), 'antes\n');
  git('add', '-A');
  git('commit', '-qm', 'base');
  git('push', '-q', join(dir, 'origin.git'), 'main');
  writeFileSync(join(work, 'CLAUDE.md'), 'depois\n');
  git('commit', '-qam', 'muda o portão');
  if (url) git('remote', 'add', 'origin', url);
  mkdirSync(bin);
  symlinkSync(process.execPath, join(bin, 'node'));
  for (const tool of TOOLS) symlinkSync(which(tool), join(bin, tool));
  writeFileSync(join(bin, 'gh'), FAKE_GH, { mode: 0o755 });
  writeFileSync(join(bin, 'git'), FAKE_GIT(real), { mode: 0o755 });
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ enforcement: 'active', variable: null, ruleset: true, admin: true, ...state }));
  return { dir, work, url, sha: git('rev-parse', 'HEAD'), git };
}

function run(box, args, script = SCRIPT) {
  const env = { PATH: join(box.dir, 'bin'), HOME: box.dir, TMPDIR: tmpdir(), FAKE_DIR: box.dir, FAKE_URL: box.url ?? 'nenhum', GIT_ALLOW_PROTOCOL: 'file', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_TERMINAL_PROMPT: '0' };
  const r = spawnSync(join(box.dir, 'bin/bash'), [script, ...args], { cwd: box.work, encoding: 'utf8', env });
  const calls = existsSync(join(box.dir, 'calls')) ? readFileSync(join(box.dir, 'calls'), 'utf8').split('\n').filter(Boolean) : [];
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, calls, gh: calls.filter((c) => c.startsWith('gh ')), state: JSON.parse(readFileSync(join(box.dir, 'state.json'), 'utf8')) };
}
const branchAt = (box, branch) => spawnSync(which('git'), ['-C', join(box.dir, 'origin.git'), 'rev-parse', '--verify', '-q', branch], { encoding: 'utf8' }).stdout.trim();

test('caminho normal da liberação: variável, push com a regra em evaluate, regra de volta e PR', () => {
  const box = sandbox();
  const r = run(box, [REPO, box.sha, 'libera']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(branchAt(box, 'libera'), box.sha);
  assert.equal(r.state.variable, box.sha);
  assert.equal(r.state.enforcement, 'active');
  const at = (text) => r.calls.findIndex((c) => c.includes(text));
  const order = [at('"value=') < 0 ? at(`value=${box.sha}`) : at('"value='), at('enforcement=evaluate'), at('git push origin'), at('enforcement=active'), at('gh ["pr","create"')];
  assert.ok(order.every((x, i) => x >= 0 && (i === 0 || x > order[i - 1])), order.join(' '));
  assert.match(r.gh.at(-1), /regra=active$/, 'o PR só é aberto com a regra em active');
});

test('push recusado: a regra volta para active', () => {
  const box = sandbox();
  writeFileSync(join(box.dir, 'origin.git/hooks/pre-receive'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const r = run(box, [REPO, box.sha, 'libera']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /o push falhou; a regra já voltou para active/);
  assert.equal(r.state.enforcement, 'active');
});

test('--mostrar lista os caminhos do portão e não escreve', () => {
  const box = sandbox();
  const r = run(box, ['--mostrar', REPO, box.sha]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^ {2}CLAUDE\.md$/m);
  assert.ok(r.gh.every((c) => !c.includes('--method')));
});

test('--conferir põe a regra em active', () => {
  const r = run(sandbox({ state: { enforcement: 'evaluate' } }), ['--conferir', REPO]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.state.enforcement, 'active');
});

test('--limpar: apagada, e "já não existia" só com a administração confirmada', () => {
  const done = run(sandbox({ state: { variable: 'x', enforcement: 'evaluate' } }), ['--limpar', REPO]);
  assert.equal(done.status, 0, done.stderr);
  assert.match(done.stdout, new RegExp(`^${VAR} apagada$`, 'm'));
  assert.equal(done.state.variable, null);
  assert.equal(done.state.enforcement, 'active');
  const gone = run(sandbox(), ['--limpar', REPO]);
  assert.equal(gone.status, 0, gone.stderr);
  assert.match(gone.stdout, /já não existia/);
});

test('--limpar: qualquer outra falha avisa que a variável pode valer, sai com erro e ainda confere a regra', () => {
  const variable = `DELETE /variables/${VAR}`;
  const cases = {
    'rede fora': { fail: { [variable]: 'error connecting to api.github.com' } },
    'sem permissão': { fail: { [variable]: 'gh: Resource not accessible by integration (HTTP 403)' } },
    'erro do GitHub': { fail: { [variable]: 'gh: Server Error (HTTP 500)' } },
    '404 de quem não administra': { admin: false, fail: { [variable]: 'gh: Not Found (HTTP 404)' } },
    '404 e o repositório não responde': { fail: { [variable]: 'gh: Not Found (HTTP 404)', [`GET repos/${REPO}`]: 'gh: Not Found (HTTP 404)' } },
  };
  for (const [name, state] of Object.entries(cases)) {
    const r = run(sandbox({ state: { variable: 'x', enforcement: 'evaluate', ...state } }), ['--limpar', REPO]);
    assert.equal(r.status, 1, name);
    assert.doesNotMatch(r.stdout, /já não existia|apagada/, name);
    assert.ok(r.stderr.includes(Object.values(state.fail)[0]), name);
    assert.match(r.stderr, new RegExp(`PODE continuar valendo[\\s\\S]*gh api repos/${REPO}/actions/variables/${VAR}`), name);
    assert.equal(r.state.enforcement, 'active', `${name}: a regra é conferida mesmo assim`);
  }
});

test('--limpar: ruleset ausente ou ilegível é dito, com erro', () => {
  const absent = run(sandbox({ state: { variable: 'x', ruleset: false } }), ['--limpar', REPO]);
  assert.equal(absent.status, 1);
  assert.match(absent.stdout, /apagada/);
  assert.match(absent.stderr, /ruleset portao-do-agente não existe em exemplo\/exemplo-app/);
  const unread = run(sandbox({ state: { variable: 'x', fail: { 'GET /rulesets': 'error connecting' } } }), ['--limpar', REPO]);
  assert.equal(unread.status, 1);
  assert.match(unread.stderr, /não consegui ler os rulesets/);
});

test('repositório em formato inválido é recusado em todos os modos, sem nenhuma chamada', () => {
  const box = sandbox();
  for (const repo of ['exemplo-app', `${REPO}/`, `${REPO}/.`, 'exemplo/..', '../exemplo-app', 'exemplo/a b', `exemplo/../${REPO}`, `${REPO}\n`, `${REPO}?x=1`]) {
    for (const args of [['--mostrar', repo, box.sha], ['--limpar', repo], ['--conferir', repo], [repo, box.sha, 'libera']]) {
      const r = run(box, args);
      assert.equal(r.status, 1, JSON.stringify(args));
      assert.match(r.stderr, /repositório inválido: /);
      assert.deepEqual(r.calls, []);
    }
  }
});

test('origin igual ao argumento é aceito por SSH e por HTTPS, com e sem .git', () => {
  for (const url of [SSH, `git@github.com:${REPO}`, `apelido:${REPO}.git`, `git@github.com-trabalho:${REPO}`, `ssh://git@github.com/${REPO}.git`, `ssh://git@ssh.github.com:443/${REPO}`, `https://github.com/${REPO}.git`, `https://github.com/${REPO}`, `https://github.com/${REPO}/`, `https://alguem:segredo@github.com/${REPO}.git`, 'https://github.com/Exemplo/Exemplo-App.git']) {
    const box = sandbox({ url });
    const r = run(box, ['--mostrar', REPO, box.sha]);
    assert.equal(r.status, 0, `${url}: ${r.stderr}`);
  }
});

test('origin diferente, ausente ou só no push para a liberação e o --mostrar antes de qualquer chamada à API', () => {
  const stopped = (box, pattern) => {
    for (const args of [['--mostrar', REPO, box.sha], [REPO, box.sha, 'libera']]) {
      const r = run(box, args);
      assert.equal(r.status, 1, args.join(' '));
      assert.match(r.stderr, pattern);
      assert.deepEqual(r.gh, []);
      assert.ok(r.calls.every((c) => c.startsWith('git remote get-url')), r.calls.join('\n'));
    }
  };
  for (const url of ['git@github.com:exemplo/outro-app.git', 'https://github.com/outro/exemplo-app', `https://exemplo.invalid/${REPO}.git`, `https://github.com/${REPO}/extra`, `https://github.com.exemplo.invalid/${REPO}`, `/srv/${REPO}`, `../${REPO}`]) {
    stopped(sandbox({ url }), new RegExp(`o origin desta pasta não é ${REPO}: origin = ${url.replace(/[.+?/]/g, '\\$&')}, argumento = ${REPO}`));
  }
  stopped(sandbox({ url: null }), /não tem um remoto origin/);
  const push = sandbox();
  push.git('remote', 'set-url', '--push', 'origin', 'git@github.com:exemplo/outro-app.git');
  stopped(push, /origin = git@github\.com:exemplo\/outro-app\.git/);
  const secret = sandbox({ url: 'https://alguem:segredo@github.com/exemplo/outro-app.git' });
  assert.doesNotMatch(run(secret, ['--mostrar', REPO, secret.sha]).stderr, /segredo/);
});
