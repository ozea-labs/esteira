# esteira

Esteira de qualidade central da Ozea Labs ([OPS-64](https://ozealabs.atlassian.net/browse/OPS-64)).
Uma só definição dos portões para todos os sistemas: cada repositório de produto chama os workflows
daqui fixados por SHA e mantém só a configuração própria.

## O que tem aqui

| Caminho | O que faz |
|---|---|
| `.github/workflows/php-app.yml` | Portão de uma aplicação PHP: `config`, `security`, `integrity`, `php`, `spec`, `image` e o agregador `ci-ok` |
| `.github/workflows/publish.yml` | Publica no GHCR o arquivo OCI que o `php-app.yml` construiu e escaneou, e confere o digest |
| `.github/workflows/spec.yml` | Portão de spec leve, só Node, para quem não usa o `php-app.yml` e mede os testes de aceite fora da CI (`gate/spec-node.sh`) |
| `gate/*.sh` | Os passos do portão. O CI e o `make gate` rodam os mesmos scripts |
| `gate/versions.env` | Ferramentas fixadas por digest (actionlint, zizmor, Gitleaks, Semgrep, OSV, Hadolint, Trivy, skopeo) |
| `gate/spec/` | Checks de spec do OpenSpec (OPS-67) e o OpenSpec fixado |
| `gate/protected-paths.txt` | Caminhos do portão que um PR de produto não muda (OPS-65). Fonte do check `integrity` e da regra de push |
| `gate/checks/gate-integrity.mjs` | Check `integrity`: o PR não afrouxa o portão que o julga |
| `github/` | Rulesets versionados por perfil (`rulesets/<perfil>/`), `apply-rulesets.sh --pasta <perfil>` e `liberar-portao.sh` (liberação autorizada) |
| `docs/runbooks/liberar-portao.md` | Como um agente libera, com autorização do dono, uma mudança legítima no portão |
| `Makefile.include` | Alvo `gate` para o Makefile do consumidor |
| `fixtures/` | Consumidor de exemplo e casos envenenados do self-test (fora do tarball) |

## Portões

- **security** (raiz do repositório): artefatos de agente versionados; política de workflows (toda `uses:` por SHA
  de 40 caracteres, `permissions` no topo, nenhum `continue-on-error`, nenhum `pull_request_target`, esteira chamada
  por um só SHA); actionlint; zizmor bloqueante; `actions.lock` verificado (`gh actions-lock --verify`); Gitleaks;
  Semgrep `p/ci`; OSV.
- **integrity** (só em PR de consumidor): reprova o PR que toca um caminho de `gate/protected-paths.txt`, tem menos
  métodos de teste que a base, adiciona teste pulado ou supressão (`@phpstan-ignore`, `nosemgrep`, `gitleaks:allow`
  e afins), muda os `scripts` do `composer.json` ou aumenta uma baseline. Exceções fora do alcance do PR: o
  Dependabot trocando só linhas `uses:` e o `actions.lock`, e o commit liberado pelo dono na variável
  `PORTAO_LIBERADO_SHA` ([runbook](docs/runbooks/liberar-portao.md)).
- **php**: `composer validate --strict`, `composer audit`, estilo, análise estática, banco de teste, PHPUnit com
  cobertura. Postgres de serviço quando `POSTGRES_VERSION` existe.
- **spec** (quando `SPEC_ENABLED=true`): OpenSpec fixado, skills sem edição manual, regras do `openspec/config.yaml`
  do consumidor chegando às instruções, `validate --strict`, lint da Ozea,
  integridade e conformidade da change entregue no PR.
- **image** (quando `IMAGE_TARGET` existe): Hadolint; **um build** do stage em arquivo OCI; smoke do consumidor;
  Trivy (CRITICAL/HIGH com correção bloqueiam) e SBOM, sobre o mesmo arquivo.
- **ci-ok**: falha se qualquer portão aplicável não terminou em `success`. É o check exigido no consumidor.
- **publish** (só push na branch padrão, depois do `gate`): empurra o mesmo arquivo com `skopeo --preserve-digests`
  nas tags `sha-<40>`, `sha-<7>` e `main`, e falha se o digest publicado for diferente do escaneado.

Nada roda só como aviso, com uma exceção: o escopo das pastas de aceite do `spec.yml`, que nasce desligado e tem um
modo `warn` para o consumidor medir antes de reprovar. Os limiares moram aqui, não no consumidor.

## Como consumir

`.github/workflows/gate.yml` no consumidor:

```yaml
name: gate
on:
  pull_request:
    branches: [main]
  push:
    branches: [main]
permissions: {}
concurrency:
  group: gate-${{ github.ref }}
  cancel-in-progress: ${{ github.event_name == 'pull_request' }}
jobs:
  gate:
    permissions:
      contents: read
    uses: ozea-labs/esteira/.github/workflows/php-app.yml@<sha> # v0.1.2
  publish:
    needs: gate
    if: github.event_name == 'push' && github.ref == 'refs/heads/main'
    permissions:
      contents: read
      packages: write
    uses: ozea-labs/esteira/.github/workflows/publish.yml@<sha> # v0.1.2
    with:
      image-name: ${{ needs.gate.outputs.image-name }}
      image-digest: ${{ needs.gate.outputs.image-digest }}
```

Check exigido na `main`: `gate / ci-ok`. A esteira descobre o próprio SHA lendo a linha `uses:` do arquivo de
chamada, então a atualização só troca essa linha (é o que o Dependabot faz). A política exige que todas as chamadas
da esteira usem o mesmo SHA.

O `concurrency` só cancela run de PR. Na branch padrão cada commit roda e publica a própria `sha-<40>`; a tag `main`
só avança se o commit ainda for a cabeça da branch quando o `publish` roda.

`.github/esteira.env` (lido sem `source`; só as chaves conhecidas são aceitas):

```sh
PHP_VERSION=8.4
PHP_EXTENSIONS=pdo_pgsql, intl, bcmath, opcache, redis
POSTGRES_VERSION=16
PHP_DB_PREPARE=bin/console doctrine:database:create --if-not-exists && bin/console doctrine:migrations:migrate --no-interaction --allow-no-migration
PHP_TEST_ENV=APP_ENV=test MESSENGER_TRANSPORT_DSN=doctrine://default?auto_setup=1
SPEC_ENABLED=true
SPEC_PHPUNIT_CMD=php vendor/bin/phpunit -c phpunit.dist.xml
IMAGE_NAME=ghcr.io/ozea-labs/<app>
IMAGE_TARGET=runtime
IMAGE_SMOKE=scripts/quality/image-smoke.sh
```

Chaves: `PHP_VERSION`, `PHP_EXTENSIONS`, `PHP_COVERAGE` (`pcov`, `xdebug`, `none`), `POSTGRES_VERSION`,
`PHP_CS_CMD`, `PHP_STAN_CMD`, `PHP_TEST_CMD`, `PHP_DB_PREPARE`, `PHP_TEST_ENV`, `SPEC_ENABLED`, `SPEC_PHPUNIT_CMD`,
`SPEC_PREPARE_CMD`, `IMAGE_NAME`, `IMAGE_DOCKERFILE`, `IMAGE_CONTEXT`, `IMAGE_TARGET`, `IMAGE_SMOKE`, `IMAGE_SMOKE_REPORT` (diretório
publicado como artefato `smoke-report`, mesmo quando o smoke falha),
`GITLEAKS_CONFIG`, `SEMGREP_EXCLUDES`. No CI, `DATABASE_URL` aponta para o Postgres de serviço.

### Lockfile de actions

O consumidor mantém `.github/workflows/actions.lock`, gerado com SHA nas `uses:`:

```sh
gh extension install github/gh-actions-lock --pin v0.4.1
gh actions-lock --no-narrow
```

`--no-narrow` mantém o SHA na linha `uses:` (com o comentário de versão) e registra o mesmo SHA no lockfile.

Limite: o `gh-actions-lock` v0.4.1 não trava chamadas de workflow reutilizável entre repositórios
(`jobs.<id>.uses`); a entrada do arquivo de chamada no lockfile fica vazia. Essas chamadas são protegidas pelo SHA
de 40 caracteres na linha `uses:` (política de workflows e "Require SHA pinning") e as actions de dentro da esteira
pelo `actions.lock` deste repositório.
O repositório liga "Require actions to be pinned to a full-length commit SHA" e "Require lockfile".

### make gate

No `Makefile` do consumidor (o SHA vem do `gate.yml`, então máquina e CI rodam a mesma versão):

```make
ESTEIRA_SHA := $(shell sed -nE 's|.*ozea-labs/esteira/\.github/workflows/php-app\.yml@([0-9a-f]{40}).*|\1|p' .github/workflows/gate.yml | head -1)
ESTEIRA_DIR := .cache/esteira/$(ESTEIRA_SHA)
ESTEIRA_PHP_RUNNER := docker compose run --rm -T app
$(ESTEIRA_DIR)/Makefile.include:
	mkdir -p $(ESTEIRA_DIR) && curl -fsSL https://codeload.github.com/ozea-labs/esteira/tar.gz/$(ESTEIRA_SHA) | tar -xz --strip-components=1 -C $(ESTEIRA_DIR)
include $(ESTEIRA_DIR)/Makefile.include
```

`.cache/` vai no `.gitignore`. Precisa de Docker, `gh` com a extensão `gh-actions-lock` e, para a etapa de spec,
Node 22 onde o PHP roda.

## Projeto no OpenSpec: `openspec/ozea.json`

Os checks de spec leem do consumidor o prefixo dos cenários e as pastas dos testes de aceite. Sem o arquivo valem os
valores padrão (`RCV-`, `tests/Acceptance/<Change>`, PHPUnit), então quem não o tem não muda.

```json
{
  "scenarioPrefix": "GM",
  "acceptance": [
    { "name": "api", "dir": "api/test/Cases/Acceptance/{Change}", "runner": "phpunit" },
    { "name": "web", "dir": "web/e2e/acceptance/{change}", "runner": "playwright" }
  ],
  "private": ["api/app/**", "web/src/**"]
}
```

- `scenarioPrefix`: o lint exige `<PREFIXO>-<CAPACIDADE>-<NNN>` em todo cenário.
- `acceptance`: uma pasta por suíte e por change (`{Change}` em PascalCase, `{change}` como está). A trava cobre
  todas as pastas e o próprio `ozea.json`; a integridade reprova mudança em qualquer um deles depois da trava. Uma
  change pode testar por uma suíte só, mas precisa de pelo menos um teste.
- `runner`: `phpunit`, `playwright` ou `junit` (Java); `phpunit` e `junit` juntos no mesmo projeto são recusados. O
  vermelho na trava e a conformidade da CI (`spec.sh`, com `SPEC_PHPUNIT_CMD`) só rodam PHPUnit; um projeto com outra suíte usa o portão leve abaixo e mede os dois fora da
  CI (a fábrica faz isso antes da trava e antes do merge).
- `private`: o código de produção que o agente de testes de aceite não lê (a fábrica nega a leitura).

O arquivo está em `gate/protected-paths.txt`.

## Portão de spec leve (`spec.yml`)

Para um consumidor com CI própria (sem o `php-app.yml`), num job do mesmo workflow que o agregador exigido:

```yaml
jobs:
  spec:
    permissions:
      contents: read
    uses: ozea-labs/esteira/.github/workflows/spec.yml@<sha> # vX.Y.Z
```

Roda, sem PHP e sem banco: OpenSpec fixado, skills sem edição, regras do `openspec/config.yaml`, `validate --strict`,
lint e, no PR que entrega uma change, escopo, arquivamento e os hashes da trava (`check.mjs --no-tests`). Nenhum teste
roda aqui. O `scripts/esteira.sh` do consumidor lê o SHA desta linha `uses:`.

### Escopo das pastas de aceite (`acceptance-scope`)

Regra: o PR de uma change não mexe em teste de aceite de outra. A entrada `acceptance-scope` liga a conferência
(`gate/spec/acceptance-scope.mjs`):

| Modo | Efeito |
|---|---|
| `off` (padrão) | A conferência nova não roda. A integridade ficou mais estrita em trava recriada e em nomes com acento (abaixo) |
| `warn` | Cada violação sai no log e como anotação de aviso no PR, e o job passa |
| `enforce` | A violação reprova o job |

```yaml
    uses: ozea-labs/esteira/.github/workflows/spec.yml@<sha> # vX.Y.Z
    with:
      acceptance-scope: warn
```

Outro valor, inclusive vazio, é erro de uso e reprova. Na linha de comando:
`check.mjs --acceptance-scope off|warn|enforce`, com `--base` em SHA completo, ou o segundo argumento do
`gate/spec-node.sh`. O `php-app.yml` não tem a entrada.

**O que muda ao subir o SHA da esteira, em qualquer modo, inclusive `off`** (vale também para o `php-app.yml`, que usa a
mesma integridade e o mesmo lint):

- mais de um commit do PR criando a trava da change reprova com `LOCK_RECREATED`;
- nome de arquivo ou de change com acento passa a ser lido direito. Um teste próprio com acento no nome deixa de dar um
  `LOCK_INCOMPLETE` falso. Um PR que edita arquivo com acento dentro de uma change arquivada passa a ser tratado como
  em qualquer outro arquivo dela: reprova, como já reprovava sem acento;
- arquivo novo em `specs/` da change depois da trava reprova também quando nasce dentro de um commit de merge
  (`LOCKED_FILE_ADDED`);
- o leitor de specs segue a regra de cerca de código do OpenSpec fixado: cada cerca fecha só com o próprio tipo, com pelo
  menos o mesmo tamanho e sozinha na linha, com qualquer recuo; linha que começa com três crases e tem outra adiante não
  abre bloco. Também lê como ele seção e requisito com outra caixa ou espaçamento, BOM e fim de linha CR. Um cenário que
  antes ficava escondido passa a ser cobrado;
- a contagem de tarefas do `tasks.md` usa a mesma leitura de cerca e pode mudar: uma tarefa aberta que uma cerca escondia
  pode dar `CHANGE_INCOMPLETE`;
- cerca que não fecha até o fim do arquivo reprova (`FENCE_UNCLOSED`), em spec, proposal, design e tasks;
- dentro das seções de requisitos, título de nível 4 que não seja `#### Scenario: …` dentro de um requisito reprova
  (`SCN_BAD_HEADER`), porque para o OpenSpec qualquer `####` ali é cenário. O mesmo vale para título mais fundo logo
  abaixo do requisito, que ele lê como cenário na spec viva. `####` seguido de tab ou de espaço não separável também
  reprova, mesmo com `Scenario:` certo. Título dentro de uma cerca fechada é exemplo e passa;
- **`FENCE_UNCLOSED` e `SCN_BAD_HEADER` valem para todas as specs vivas e todas as changes ativas, em qualquer PR**, e não
  só para a change do PR. Uma cerca aberta numa spec viva reprova qualquer PR do repositório, mesmo sem change;
- em toda a pasta `openspec/` (specs, changes, `ozea.json`, `config.yaml` e o que mais houver), e no lugar dela, só entra
  arquivo comum: link simbólico e submódulo reprovam (`ENTRY_NOT_A_FILE`), no disco e no commit, **em qualquer PR do
  repositório, mesmo sem change**. O OpenSpec segue um `spec.md` que é link, e o cenário iria para a spec viva sem ninguém
  o cobrar; num `ozea.json` que é link, o git lê o texto do destino e o disco lê o arquivo apontado, e cada conferência
  poderia olhar uma pasta de aceite diferente;
- a change entregue com mais de uma pasta no head reprova (`CHANGE_FOLDER_REPEATED`): ativa e arquivada, duas datas, ou
  uma arquivada sem data. Reusar o nome de uma change já arquivada também cai aqui. Pasta arquivada com a
  data em outro formato (`2026-1-5-`, `20260105-`, `v2-`) não é reconhecida: passa em `off` e reprova em `enforce`
  (`CHANGE_FOLDER_INVALID`);
- a trava no head tem de ser idêntica à do commit que a criou, mesmo quando muda dentro de um commit de merge
  (`LOCKED_HASH_HEAD`; apagada, `LOCKED_FILE_MISSING`). Idêntica inclui o fim de linha: a mesma trava em CRLF reprova. Reabrir os testes reescrevendo a branch continua valendo;
- teste de aceite de outra change que está na trava pode mudar num caso só, a junção limpa com a base (abaixo);
- arquivo travado, de qualquer tipo, que a base mudou depois da trava e a branch recebeu por merge: ficar com o conteúdo
  da trava reprova (`LOCKED_HASH_HEAD`), também quando a base o mudou só dentro de um commit de merge;
- nome com quebra de linha sai numa linha só;
- com várias bases de merge, some da saída de erro o aviso `multiple merge bases` do git.

A integridade olha commit por commit depois da trava, e só os caminhos travados: os da própria change e os que entraram
por `lock.mjs --include`. O que muda dentro de um commit de merge ela não vê nessa leitura; nos arquivos travados, pega
pelo conteúdo no head, que tem de ser o da trava ou, só em teste de aceite de outra change, a junção limpa com a base.

**Junção limpa com a base** (`gate/spec/lib/base-join.mjs`, a mesma função na integridade e nesta conferência). Se
depois da trava a base muda outro trecho de um teste antigo que a trava cobre, e a branch recebe a base por merge, o
arquivo no head deixa de ter o hash da trava sem ninguém ter mexido nele. Ele passa quando tudo isto vale:

- está na trava e dentro da pasta de aceite de outra change **que a base já conhecia**: a lista de `openspec/changes`
  (ativas e arquivadas) e o `ozea.json` são lidos no ancestral comum entre a trava e a base juntada, e não no que o PR
  escreveu. Nada em `openspec/`, nas pastas da própria change (pelo `ozea.json` da trava), na pasta-mãe, nem código,
  documento ou `.gitattributes` incluído na trava: esses só passam com o conteúdo travado;
- a branch recebeu base nova depois da trava. A base juntada é o ancestral comum entre o head e a base do PR;
- há um só ancestral comum entre o head e a base, e um só entre a trava e a base juntada;
- na trava, nesse segundo ancestral, na base juntada e no head ele é arquivo comum, no mesmo caminho e com o mesmo modo;
- nenhum commit da base entre o ancestral e a base juntada **removeu o caminho**, mesmo que outro o tenha criado de novo.
  Mover o conteúdo e deixar um arquivo no mesmo caminho, no mesmo commit, não é remoção para o git: é o limite abaixo;
- o conteúdo no head é, byte a byte, o que `git merge-file` dá **sem conflito** entre a trava, o ancestral e a base
  juntada;
- o merge de verdade dos dois commits (`git merge-tree --write-tree`) também não tem conflito nesse arquivo e dá o mesmo
  conteúdo. Conflito em outro arquivo não conta.

Aí os commits que vieram da base podem mexer no arquivo. Os do PR continuam proibidos, inclusive o par que muda e desfaz.
**Se a base mudou um arquivo travado, o conteúdo da trava não serve mais**: jogaria fora o que a base fez, e reprova. No
teste de aceite de outra change, o head tem de ser a junção. Em qualquer outro arquivo travado não há junção que valha.
Com mais de um ancestral comum, basta uma diferença entre qualquer ancestral e qualquer ponta para contar como mudança.
Reprovam também conflito resolvido à mão e retoque dentro do commit de merge. Nesses casos, refaça a trava (a branch
reescrita sobre a base nova).

Os limites:

- A junção é de texto. Duas mudanças em trechos diferentes podem juntar sem conflito e, juntas, não fazer sentido; quem
  acusa isso são os testes, não esta conferência.
- O `git merge-file` e o merge de verdade podem alinhar as linhas de jeitos diferentes. Quando não concordam, reprova,
  mesmo que o merge tenha saído sem conflito. Git sem `merge-tree --merge-base` (antes do 2.40) reprova sempre.
- Se a base move o teste e deixa um esboço no mesmo caminho, **no mesmo commit**, para o git é uma edição comum, e a
  junção pode passar: o ajuste da change fica no esboço, e não no teste movido.
- Algumas junções boas reprovam: quando um ramo da base apagou o arquivo e o merge da base o manteve, e quando o
  `.gitattributes` tem `-merge` ou `merge=binary` para ele. A saída é refazer a trava.
- Com mais de um ancestral comum, a conferência pode acusar uma mudança que já estava na trava. Acontece quando a branch
  juntou, **antes** da trava, dois commits da base em merges separados, e um deles mudava o teste. Ao juntar a base de
  novo, mesmo que ela não tenha mudado mais nada no teste, basta ele diferir de um dos ancestrais, e sai
  "the base changed it after that". É raro, e a saída é refazer a trava.
- O `--base` tem de ser a ponta da branch base do PR; na CI é o `pull_request.base.sha`. A rodada **local**
  (`gate/run.sh`) passa no lugar dela um único ancestral comum com a `origin/main`: num histórico com mais de um, pode
  enxergar menos do que a CI. Vale o resultado da CI.
- A base é a que o PR aponta naquele momento, e quem abre o PR a escolhe. O fluxo tem de escutar `edited`, com ou sem o
  `acceptance-scope` ligado (veja "Antes de ligar o `enforce`").

Esta conferência olha a **diferença líquida** entre o ancestral comum (`git merge-base` do
SHA base do PR com o head) e o head, nas pastas de aceite de todas as changes e no que é comum a elas (a pasta-mãe).
As pastas valem pelo `ozea.json` da base, da trava e do head juntos. Só pode mudar:

1. a pasta da própria change, idêntica no head ao commit da trava (nenhum arquivo a mais, a menos ou diferente);
2. arquivo de outra change que está na trava (`lock.mjs --include`), com o hash da trava ou, se a base mudou o teste
   depois dela, com a junção limpa;
3. arquivo de outra change que está no registro de conciliação, com o hash do conteúdo no head.

Arquivo que no head é idêntico (conteúdo e modo) ao da ponta da base não é mudança do PR e passa. É o caso do PR
empilhado cujo PR de baixo entrou por squash.

O resto é violação: `ACCEPTANCE_OUT_OF_SCOPE` (arquivo, status e de qual change é a pasta),
`ACCEPTANCE_CHANGED_AFTER_LOCK`, `ACCEPTANCE_NOT_A_FILE`, `RECONCILIATION_INVALID` e `RECONCILIATION_HASH_MISMATCH`.
Também reprovam o PR com mais de um ancestral comum com a base (`MULTIPLE_MERGE_BASES`: a diferença seria ambígua;
mescle a ponta da base na branch) e pasta de change sem nome válido, como a arquivada sem data
(`CHANGE_FOLDER_INVALID`).
A trava e o registro liberam conteúdo; apagar ou mover arquivo de outra change, trocá-lo por link simbólico ou mudar o
modo dele depois da trava é sempre violação.

**Trazer a base para a branch é por merge.** O merge avança o ancestral comum, e o que veio da base sai da diferença.
Um cherry-pick de commit da base passa enquanto o arquivo for idêntico ao da ponta da base; se a base mudar o arquivo de
novo, ou se o commit vier de outra branch, é violação.

**Registro de conciliação.** `openspec/changes/<change>/acceptance-reconciliation.json`, para o passo da fábrica que
ajusta testes antigos depois do código, com um revisor independente. É escrito depois da trava, que não o protege, e
o `openspec archive` o leva junto com a pasta da change.

```json
{
  "version": 1,
  "change": "ab-123-exemplo-de-change",
  "files": [
    {
      "path": "api/test/Cases/Acceptance/Ab100OutraChange/ExemploApiTest.php",
      "reason": "A resposta agora traz um campo a mais.",
      "verdict": "approved",
      "sha256": "<sha256 do conteúdo no commit final, 64 dígitos hexadecimais minúsculos>"
    }
  ]
}
```

Os quatro campos são obrigatórios; `verdict` só aceita `approved`. Cada caminho aparece uma vez e tem de ser um arquivo
que já existia na base, dentro da pasta de aceite de uma change que a base conhece, e que continua no head. O registro não
libera arquivo novo nem o que fica na pasta-mãe, comum a todas as changes. Campos a mais são ignorados. O hash é o do conteúdo no git
(`git show HEAD:<caminho> | sha256sum`), não o da cópia de trabalho.

**Limites, com todas as letras:**

- O registro é escrito na máquina do agente. **A CI não prova quem o escreveu, nem que houve um revisor.** Um agente
  pode escrever o próprio `approved`. O que o registro dá é consistência (o que mudou é o que está declarado) e a
  mudança à vista no PR. Vale o mesmo para a lista da trava.
- **PR sem change não passa pela conferência**, e a saída diz isso. Um PR sem pasta de change pode apagar ou enfraquecer
  o teste de aceite de qualquer ticket e sair verde. Também não há ainda saída legítima, num PR de change, para apagar ou
  mover teste obsoleto. Os dois ficam para um PR seguinte.
- A integridade reprova a trava criada mais de uma vez no histórico do PR (`LOCK_RECREATED`), mesmo escondida por
  `git merge -s ours`. **Reescrever a branch com force-push, ou recomeçar com outra branch ou outro nome de change,
  continua possível**: a trava antiga some ou deixa de ser a da change entregue. Só fecha quando o SHA da trava for
  registrado fora do alcance do agente. Repetir o truque do `merge -s ours` com outro nome de change não é pego.
- **A trava libera mais que o registro.** Arquivo da pasta-mãe, arquivo novo em pasta de outro ticket e `.gitattributes`
  passam se estiverem em `lock.files`.
- O modo está no arquivo de chamada, que é o do próprio PR: quem pode mudar `.github/workflows` pode desligá-lo.
- `working-directory` diferente da raiz do repositório: os checks de PR não acham a change, e a conferência não roda.

### Antes de ligar o `enforce`

O `enforce` só vale o que o repositório do consumidor garante em volta dele. Antes de ligar:

- **A branch base exige PR e o check no GitHub.** Sem isso, o `enforce` fica vermelho e não impede o merge.
- **"Rebase merging" desligado no repositório.** Com "Rebase and merge", o GitHub descarta os commits de merge do PR. Um PR
  que enfraquece o teste de outro ticket num commit e o restaura dentro de um commit de merge passa verde, porque a
  diferença líquida é vazia, e o rebase leva só o enfraquecimento. O squash não tem esse problema.
- **Branch atualizada com a base antes do merge** ("Require branches to be up to date before merging"). Se a base muda um
  teste e depois desfaz, um PR que copiou a versão do meio passa verde contra a base daquele momento e, mesclado depois do
  revert, leva essa versão de volta.
- **O PR sem pasta de change não é conferido.** Fica para o próximo PR da esteira.
- **O fluxo do consumidor escuta a troca da base do PR** (`edited` em `pull_request.types`). Sem isso, um PR aberto contra
  outra branch e depois apontado para a base mantém o check verde, medido contra a base antiga. **Vale também para a
  integridade, em qualquer modo, inclusive `off`**: a junção limpa aceita o que veio da base do PR, e quem abre o PR
  poderia apontar primeiro para uma branch sua. Se depender da etiqueta
  `fabrica`, ele escuta também `labeled`: a etiqueta entra 1 a 2 segundos depois da criação do PR.

## Atualizar a esteira

1. PR aqui, com o `self-test` verde (consumidor de exemplo, testes dos checks de spec e casos envenenados). Para rodar
   os testes dos checks na máquina, instale antes o OpenSpec fixado; sem ele, os testes que o chamam falham:

   ```sh
   npm ci --ignore-scripts --no-audit --no-fund --prefix gate/spec/openspec
   node --test 'gate/spec/test/*.test.mjs' 'gate/checks/test/*.test.mjs'
   ```
2. Merge e tag `vX.Y.Z`.
3. O Dependabot de cada consumidor abre o PR que troca o SHA no `gate.yml` e regenera o `actions.lock`. O PR abre
   primeiro no projeto piloto; os outros sobem depois que ele fica verde.

Ferramentas: só versões com pelo menos 7 dias. Digest com `docker buildx imagetools inspect <imagem:tag>`.
