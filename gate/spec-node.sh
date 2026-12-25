#!/usr/bin/env bash
# Portão de spec leve, só Node, para consumidores que medem os testes de aceite fora da CI (a fábrica mede o
# vermelho na trava e a conformidade antes da trava e do merge). Roda: OpenSpec fixado, skills sem edição manual,
# regras do openspec/config.yaml chegando às instruções, validate --strict, lint da Ozea e, quando o PR entrega uma
# change, escopo, arquivamento e os hashes da trava (check.mjs --no-tests). Nenhum teste roda aqui.
# Prefixo do cenário e pastas de aceite vêm do openspec/ozea.json do consumidor.
# Uso: gate/spec-node.sh [base] [escopo]   (na raiz do repositório consumidor)
#   base: SHA base do PR. Sem base (push), compara com HEAD: só validate e lint se aplicam.
#   escopo: off (padrão), warn ou enforce. O PR de uma change não mexe em teste de aceite de outra
#   (gate/spec/acceptance-scope.mjs). Valor vazio é erro, para um typo não desligar a conferência.
source "$(dirname "$0")/lib.sh"
base="${1:-HEAD}"
acceptance_scope="${2-off}"
openspec="$ESTEIRA_DIR/gate/spec/bin/openspec"
export OPENSPEC_TELEMETRY=0

[ -f openspec/config.yaml ] || fail "openspec/config.yaml não existe: este portão é para um repositório com OpenSpec"

step "OpenSpec fixado"
if [ ! -x "$ESTEIRA_DIR/gate/spec/openspec/node_modules/.bin/openspec" ]; then
  npm ci --ignore-scripts --no-audit --no-fund --prefix "$ESTEIRA_DIR/gate/spec/openspec"
fi
"$openspec" --version
endstep

step "Skills do OpenSpec são a saída sem edição da versão fixada"
"$openspec" update
git diff --exit-code -- .agents .claude openspec
test -z "$(git status --porcelain -- .agents .claude openspec)" || fail "openspec update criou arquivos não versionados"
endstep

step "Regras do openspec/config.yaml chegam às instruções"
node "$ESTEIRA_DIR/gate/spec/config-check.mjs" --root . --openspec "$openspec"
endstep

step "Validate, lint, escopo, arquivamento e hashes da trava"
node "$ESTEIRA_DIR/gate/spec/check.mjs" --root . --base "$base" --head HEAD --openspec "$openspec" --no-tests \
  --acceptance-scope "$acceptance_scope"
endstep

echo "spec: verde (sem testes; vermelho na trava e conformidade medidos fora da CI)"
