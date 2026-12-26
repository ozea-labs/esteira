// liberar-portao.sh com `gh` falso e um origin local. O PATH dos testes só tem as ferramentas listadas em TOOLS: o `gh`
// de verdade não é alcançável, e o git só fala o protocolo de arquivo (GIT_ALLOW_PROTOCOL).
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
// state.outage: a rede cai nas próximas <times> chamadas feitas com a regra em evaluate (999 = não volta).
// state.stuck: o PUT da regra responde bem e não muda nada. state.deaf: depois de um PUT, a regra não é mais legível.
// state.flaky: { "<METHOD> <final do caminho>": <quantas vezes falha antes de responder> }.
// state.hang: essa chamada nunca responde. state.pause: a primeira vez dela cria FAKE_DIR/pausa e não responde.
// state.slow: cada chamada à regra demora esses milissegundos.
// state.lost: o próximo PUT da regra vale, mas a resposta se perde.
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
const wait = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const is = (k) => { const [verb, end, value] = k.split(' '); return verb === method && path.endsWith(end) && (!value || field('enforcement') === value); };
if (s.slow && path.endsWith('/rulesets/7')) wait(s.slow);
for (const k of Object.keys(s.flaky ?? {})) if (is(k) && s.flaky[k] > 0) { s.flaky[k] -= 1; fail('error connecting to api.github.com'); }
if (s.hang && is(s.hang)) wait(60000);
if (s.pause && is(s.pause)) { delete s.pause; writeFileSync(file, JSON.stringify(s)); writeFileSync(process.env.FAKE_DIR + '/pausa', ''); wait(60000); }
for (const [k, m] of Object.entries(s.fail ?? {})) { const [verb, end] = k.split(' '); if (verb === method && path.endsWith(end)) fail(m); }
if (s.outage > 0 && s.enforcement === 'evaluate') { s.outage -= 1; fail('error connecting to api.github.com'); }
if (path.endsWith('/rulesets')) out(s.ruleset ? 7 : undefined);
if (path.endsWith('/rulesets/7')) { if (method === 'PUT') { if (!s.stuck) s.enforcement = field('enforcement'); s.put = true; } else if (s.deaf && s.put) fail('error connecting to api.github.com'); if (s.lost && method === 'PUT') { s.lost = false; fail('error connecting to api.github.com'); } out(s.enforcement); }
if (path.endsWith('/variables')) { s.variable = field('value'); out(); }
if (path.includes('/variables/')) {
  if (s.variable === null) fail('gh: Not Found (HTTP 404)');
  if (method === 'DELETE') s.variable = null;
  if (method === 'PATCH') s.variable = field('value');
  out(method === 'GET' ? s.variable : undefined);
}
if (args.includes('.default_branch')) out(s.default ?? 'main');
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
  // O script tem de pedir exatamente isto; o tempo do teste é outro.
  writeFileSync(join(bin, 'timeout'), `#!${which('bash')}\n[ "$1 $2" = "--foreground 20" ] || exit 99\nshift 2\nexec ${which('timeout')} --foreground "$FAKE_TIMEOUT" "$@"\n`, { mode: 0o755 });
  writeFileSync(join(bin, 'sleep'), `#!${which('bash')}\necho "sleep $1" >> "$FAKE_DIR/calls"\n`, { mode: 0o755 });
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ enforcement: 'active', variable: null, ruleset: true, admin: true, ...state }));
  return { dir, work, url, sha: git('rev-parse', 'HEAD'), git };
}

const environment = (box) => ({ PATH: join(box.dir, 'bin'), HOME: box.dir, TMPDIR: tmpdir(), FAKE_DIR: box.dir, FAKE_URL: box.url ?? 'nenhum', FAKE_TIMEOUT: box.timeout ?? '30', GIT_ALLOW_PROTOCOL: 'file', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_TERMINAL_PROMPT: '0' });

function run(box, args, script = SCRIPT) {
  return result(box, spawnSync(join(box.dir, 'bin/bash'), [script, ...args], { cwd: box.work, encoding: 'utf8', env: environment(box) }));
}

function result(box, r) {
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
  assert.match(r.stdout, /^portao-do-agente: active em exemplo\/exemplo-app$/m);
});

test('--limpar: apagada, e "já não existia" só com a administração confirmada', () => {
  const done = run(sandbox({ state: { variable: 'x', enforcement: 'evaluate' } }), ['--limpar', REPO]);
  assert.equal(done.status, 0, done.stderr);
  assert.match(done.stdout, new RegExp(`^${VAR} apagada em ${REPO}$`, 'm'));
  assert.equal(done.state.variable, null);
  assert.equal(done.state.enforcement, 'active');
  const gone = run(sandbox(), ['--limpar', REPO]);
  assert.equal(gone.status, 0, gone.stderr);
  assert.match(gone.stdout, /já não existia em exemplo\/exemplo-app/);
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
  for (const url of [SSH, `git@github.com:${REPO}`, `apelido:${REPO}.git`, `git@github.com-trabalho:${REPO}`, `ssh://git@github.com/${REPO}.git`, `ssh://git@ssh.github.com:443/${REPO}`, `https://github.com/${REPO}.git`, `https://github.com/${REPO}`, `https://github.com/${REPO}/`, `https://alguem:segredo@github.com/${REPO}.git`, 'https://github.com/Exemplo/Exemplo-App.git',
    `https://GitHub.com/${REPO}`, `HTTPS://github.com/${REPO}`, `http://github.com/${REPO}.git`, `git://github.com/${REPO}.git`, `https://github.com//${REPO}`, 'https://github.com/exemplo//exemplo-app//', `ssh://git@github.com//${REPO}.git`, `git@GITHUB.com:/${REPO}`, `https://u:SE@GREDO@github.com/${REPO}`]) {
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
  for (const url of ['git@github.com:exemplo/outro-app.git', 'https://github.com/outro/exemplo-app', `https://exemplo.invalid/${REPO}.git`, `https://github.com/${REPO}/extra`, `https://github.com.exemplo.invalid/${REPO}`, `https://githubXcom/${REPO}`, `git://exemplo.invalid/${REPO}`, `/srv/${REPO}`, `../${REPO}`]) {
    stopped(sandbox({ url }), new RegExp(`o origin desta pasta não é ${REPO}: origin = ${url.replace(/[.+?/]/g, '\\$&')}, argumento = ${REPO}`));
  }
  stopped(sandbox({ url: null }), /não tem um remoto origin/);
  const push = sandbox();
  push.git('remote', 'set-url', '--push', 'origin', 'git@github.com:exemplo/outro-app.git');
  stopped(push, /origin = git@github\.com:exemplo\/outro-app\.git/);
  // Todos os endereços contam, e não só o primeiro de cada lista.
  const urls = sandbox();
  urls.git('remote', 'set-url', '--add', 'origin', 'git@github.com:exemplo/segundo-app.git');
  urls.git('remote', 'set-url', '--push', 'origin', SSH);
  stopped(urls, /segundo-app/);
  const pushes = sandbox();
  pushes.git('remote', 'set-url', '--push', 'origin', SSH);
  pushes.git('remote', 'set-url', '--add', '--push', 'origin', 'git@github.com:exemplo/terceiro-app.git');
  stopped(pushes, /terceiro-app/);
  // Um @ no caminho não transforma outro host em github.com.
  const disguised = sandbox({ url: `https://exemplo.invalid/x@github.com/${REPO}` });
  const seen = run(disguised, ['--mostrar', REPO, disguised.sha]);
  assert.equal(seen.status, 1);
  assert.match(seen.stderr, /@github\.com\/exemplo\/exemplo-app \(há um @ depois da primeira barra: o host de verdade é outro/, 'não se passa pelo pedido');
  // Um segredo com barra, sem usuário: o pedaço antes da barra não aparece como host.
  for (const token of ['SEG/REDO', 'SEG.X/REDO', 'SEG:1/REDO']) {
    const box = sandbox({ url: `https://${token}@github.com/exemplo/outro-app` });
    assert.doesNotMatch(run(box, ['--mostrar', REPO, box.sha]).stderr, /SEG|REDO/);
  }
  for (const password of ['segredo', 'SE@GREDO', 'SE/GREDO', 'a@SE/GR@EDO']) {
    const box = sandbox({ url: `https://alguem:${password}@github.com/exemplo/outro-app.git` });
    const { stderr } = run(box, ['--mostrar', REPO, box.sha]);
    const note = password.includes('/') ? ' (há um @ depois da primeira barra: o host de verdade é outro, e está em ***)' : '';
    assert.ok(stderr.includes(`origin = https://***@github.com/exemplo/outro-app.git${note}, argumento`), stderr);
    assert.doesNotMatch(stderr, /segredo|alguem|GREDO|EDO/);
  }
});

test('o argumento pode ter outra caixa que a do origin', () => {
  const box = sandbox();
  assert.equal(run(box, ['--mostrar', 'Exemplo/EXEMPLO-app', box.sha]).status, 0);
});

test('a branch padrão, um ref completo e um SHA curto são recusados sem nenhuma chamada', () => {
  const box = sandbox();
  const cases = [[box.sha, 'main', /não a padrão/], [box.sha, 'master', /não a padrão/], [box.sha, 'refs/heads/main', /sem refs\/heads/], [box.sha, 'refs/heads/libera', /sem refs/], [box.sha, 'heads/main', /sem refs/], [box.sha.slice(0, 12), 'libera', /40 caracteres/]];
  for (const [sha, branch, pattern] of cases) {
    const r = run(box, [REPO, sha, branch]);
    assert.equal(r.status, 1, branch);
    assert.match(r.stderr, pattern);
    assert.deepEqual(r.calls, []);
  }
  for (const name of ['main-libera', 'heads-up', 'refs-novos']) {
    const other = sandbox();
    assert.equal(run(other, [REPO, other.sha, name]).status, 0, `${name} é um nome comum`);
  }
});

const UNKNOWN = /ATENÇÃO: não consegui confirmar[\s\S]*PODE estar em evaluate[\s\S]*gh api repos\/exemplo\/exemplo-app\/rulesets\/7 --jq \.enforcement[\s\S]*gh api --method PUT repos\/exemplo\/exemplo-app\/rulesets\/7 -f enforcement=active[\s\S]*--conferir exemplo\/exemplo-app/g;
const sleeps = (r) => r.calls.filter((c) => c.startsWith('sleep '));

test('a rede cai no meio do push e volta: a regra volta para active e o PR é aberto', () => {
  for (const outage of [1, 2, 4]) {
    const box = sandbox({ state: { outage } });
    const r = run(box, [REPO, box.sha, 'libera']);
    assert.equal(r.status, 0, `${outage}: ${r.stderr}`);
    assert.equal(r.state.enforcement, 'active');
    assert.match(r.gh.at(-1), /"create"/);
  }
});

test('a rede cai no meio do push e não volta: o aviso diz que a regra PODE estar em evaluate, uma vez', () => {
  const box = sandbox({ state: { outage: 999 } });
  const r = run(box, [REPO, box.sha, 'libera']);
  assert.equal(r.status, 1);
  assert.equal(r.stderr.match(UNKNOWN)?.length, 1, r.stderr);
  assert.deepEqual(sleeps(r), ['sleep 1', 'sleep 2', 'sleep 4']);
  assert.ok(!r.calls.some((c) => c.includes('"create"')), 'sem PR com a regra incerta');
});

test('a resposta de "pôr em evaluate" se perde: o trap devolve a regra para active', () => {
  const box = sandbox({ state: { lost: true } });
  const r = run(box, [REPO, box.sha, 'libera']);
  assert.notEqual(r.status, 0);
  assert.equal(r.state.enforcement, 'active');
  assert.equal(branchAt(box, 'libera'), '', 'o push não aconteceu');
});

test('--conferir e --limpar: correção recusada, ou regra ilegível, vira o mesmo aviso', () => {
  for (const mode of ['--conferir', '--limpar']) {
    for (const call of ['PUT /rulesets/7', 'GET /rulesets/7']) {
      const r = run(sandbox({ state: { variable: 'x', enforcement: 'evaluate', fail: { [call]: 'gh: Forbidden (HTTP 403)' } } }), [mode, REPO]);
      assert.equal(r.status, 1, `${mode} ${call}`);
      assert.equal(r.stderr.match(UNKNOWN)?.length, 1, r.stderr);
      assert.match(r.stderr, /HTTP 403/, 'o erro da API também aparece');
    }
  }
  for (const state of [{ stuck: true }, { deaf: true }]) {
    const r = run(sandbox({ state: { enforcement: 'evaluate', ...state } }), ['--conferir', REPO]);
    assert.equal(r.status, 1, JSON.stringify(state));
    assert.equal(r.stderr.match(UNKNOWN)?.length, 1, 'uma correção sem confirmação também avisa');
  }
  const list = run(sandbox({ state: { fail: { 'GET /rulesets': 'error connecting' } } }), ['--conferir', REPO]);
  assert.equal(list.status, 1);
  assert.match(list.stderr, /não consegui ler os rulesets de exemplo\/exemplo-app: a regra portao-do-agente PODE estar em evaluate/);
});

test('a branch padrão com outro nome é recusada antes de qualquer escrita', () => {
  const box = sandbox({ state: { default: 'principal' } });
  box.git('push', '-q', join(box.dir, 'origin.git'), 'main~1:refs/heads/principal');
  const r = run(box, [REPO, box.sha, 'principal']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /principal é a padrão de exemplo\/exemplo-app/);
  assert.ok(r.gh.every((c) => !c.includes('--method')) && !r.calls.some((c) => c.startsWith('git push')));
  assert.equal(run(box, [REPO, box.sha, 'libera']).status, 0);
});

test('uma falha passageira na lista, na leitura ou na correção da regra é tentada de novo', () => {
  for (const mode of ['--conferir', '--limpar']) {
    for (const call of ['GET /rulesets', 'GET /rulesets/7', 'PUT /rulesets/7']) {
      const r = run(sandbox({ state: { variable: 'x', enforcement: 'evaluate', flaky: { [call]: 3 } } }), [mode, REPO]);
      assert.equal(r.status, 0, `${mode} ${call}: ${r.stderr}`);
      assert.equal(r.state.enforcement, 'active');
      assert.deepEqual(sleeps(r), ['sleep 1', 'sleep 2', 'sleep 4']);
    }
  }
});

test('sem o comando timeout, nada começa', () => {
  const box = sandbox({ state: { variable: 'x' } });
  rmSync(join(box.dir, 'bin/timeout'));
  for (const args of [['--conferir', REPO], ['--limpar', REPO], [REPO, box.sha, 'libera']]) {
    const r = run(box, args);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /falta o comando timeout/);
    assert.deepEqual(r.gh, []);
  }
});

/** Roda a liberação no próprio grupo de processos; `signal` manda o sinal ao grupo todo, como o Ctrl-C. */
function start(box, args = [REPO, box.sha, 'libera']) {
  const child = spawn(join(box.dir, 'bin/bash'), [SCRIPT, ...args], { cwd: box.work, env: environment(box), detached: true, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d; });
  const closed = new Promise((done) => { child.on('close', (status) => done(result(box, { status, stderr }))); });
  return { closed, over: () => child.exitCode !== null || child.signalCode !== null, signal: (name) => { try { process.kill(-child.pid, name); } catch { /* já terminou */ } } };
}
const until = async (ready) => {
  for (const end = Date.now() + 15000; !ready();) {
    assert.ok(Date.now() < end, 'o esperado não aconteceu em 15 segundos');
    await new Promise((next) => { setTimeout(next, 10); });
  }
};
const pausedPush = (box) => {
  const mark = join(box.dir, 'no-push');
  writeFileSync(join(box.dir, 'origin.git/hooks/pre-receive'), `#!/bin/sh\n: > ${mark}\nexec ${which('sleep')} 20\n`, { mode: 0o755 });
  return () => existsSync(mark);
};

// Folga para uma máquina lenta: as chamadas que respondem têm de caber no limite. Os casos correm juntos.
const hung = (state, args) => {
  const box = sandbox({ state });
  box.timeout = '4';
  return start(box, args).closed;
};

test('uma API que não responde não prende o script: vira o mesmo aviso', { timeout: 120000 }, async () => {
  const [push, read, list] = await Promise.all([
    hung({ hang: 'PUT /rulesets/7 active' }),
    hung({ hang: 'GET /rulesets/7' }, ['--conferir', REPO]),
    hung({ hang: 'GET /rulesets' }, ['--conferir', REPO]),
  ]);
  assert.equal(push.status, 1);
  assert.equal(push.stderr.match(UNKNOWN)?.length, 1, push.stderr);
  assert.match(push.stderr, /não respondeu em 20 segundos/);
  assert.ok(!push.calls.some((c) => c.includes('"create"')));
  assert.equal(read.stderr.match(UNKNOWN)?.length, 1, read.stderr);
  assert.match(list.stderr, /não consegui ler os rulesets/);
});

const LATE = /nada foi enviado\. A regra está em active agora, mas o GitHub ainda pode\s+aplicar o pedido atrasado[\s\S]*liberar-portao\.sh --conferir exemplo\/exemplo-app/;

test('"pôr em evaluate" que falha ou estoura o limite: active é mandado de novo, e o atraso é avisado', { timeout: 120000 }, async () => {
  const cases = await Promise.all([
    hung({ hang: 'PUT /rulesets/7 evaluate' }),
    hung({ flaky: { 'PUT /rulesets/7 evaluate': 1 } }),
    hung({ lost: true }),
  ]);
  for (const r of cases) {
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, LATE);
    const last = r.gh.findIndex((c) => c.includes('enforcement=evaluate'));
    assert.ok(r.gh.slice(last + 1).some((c) => c.includes('enforcement=active')), 'active é mandado mesmo com a leitura em active');
    assert.equal(r.state.enforcement, 'active');
    assert.ok(!r.calls.some((c) => c.startsWith('git push')));
  }
});

test('"pôr em evaluate" falha e a volta também: o aviso é o de regra incerta, uma vez', () => {
  const box = sandbox({ state: { flaky: { 'PUT /rulesets/7 evaluate': 1 }, fail: { 'PUT /rulesets/7': 'error connecting' } } });
  const r = run(box, [REPO, box.sha, 'libera']);
  assert.equal(r.status, 1);
  assert.equal(r.stderr.match(UNKNOWN)?.length, 1, r.stderr);
});

for (const [signal, status] of [['SIGINT', 130], ['SIGTERM', 143]]) {
  test(`${signal} com "pôr em evaluate" em curso: active é mandado, o atraso é avisado e nada é enviado`, { timeout: 30000 }, async () => {
    const box = sandbox({ state: { pause: 'PUT /rulesets/7 evaluate' } });
    const job = start(box);
    await until(() => existsSync(join(box.dir, 'pausa')));
    job.signal(signal);
    const r = await job.closed;
    assert.equal(r.status, status, r.stderr);
    assert.match(r.stderr, LATE);
    assert.ok(r.gh.some((c) => c.includes('enforcement=active')));
    assert.ok(!r.calls.some((c) => c.startsWith('git push')));
  });

  test(`${signal} no grupo, no meio do push: a regra volta para active, sem PR`, { timeout: 30000 }, async () => {
    const box = sandbox();
    const pushing = pausedPush(box);
    const job = start(box);
    await until(pushing);
    job.signal(signal);
    const r = await job.closed;
    assert.equal(r.status, status, r.stderr);
    assert.ok(r.gh.some((c) => c.endsWith('regra=evaluate')), 'a regra estava em evaluate');
    assert.equal(r.state.enforcement, 'active');
    assert.match(r.stderr, /interrompido: a regra está em active, o push não terminou/);
    assert.ok(!r.calls.some((c) => c.includes('"create"')));
  });

  test(`${signal} repetido no meio do push: a regra nunca fica em evaluate sem aviso`, { timeout: 30000 }, async () => {
    const box = sandbox({ state: { slow: 300 } });
    const pushing = pausedPush(box);
    const job = start(box);
    await until(pushing);
    const rule = () => readFileSync(join(box.dir, 'calls'), 'utf8').split('\n').filter((c) => c.includes('/rulesets/7')).length;
    for (let i = 0; i < 3 && !job.over(); i += 1) {
      const before = rule();
      job.signal(signal);
      // O próximo sinal chega com a volta para active em curso.
      await until(() => rule() > before || job.over());
    }
    const r = await job.closed;
    assert.notEqual(r.status, 0);
    assert.ok(r.state.enforcement === 'active' || r.stderr.match(UNKNOWN), `regra em ${r.state.enforcement}, sem aviso:\n${r.stderr}`);
    assert.ok(!r.calls.some((c) => c.includes('"create"')));
  });

  test(`${signal} logo depois do push: o script para antes do PR`, { timeout: 30000 }, async () => {
    const box = sandbox({ state: { pause: 'PUT /rulesets/7 active' } });
    const job = start(box);
    await until(() => existsSync(join(box.dir, 'pausa')));
    job.signal(signal);
    const r = await job.closed;
    assert.equal(r.status, status, r.stderr);
    assert.equal(r.state.enforcement, 'active');
    assert.match(r.stderr, /interrompido: a regra está em active, a branch libera já foi enviada, e o PR não foi aberto/);
    assert.ok(!r.calls.some((c) => c.includes('"create"')));
  });
}
