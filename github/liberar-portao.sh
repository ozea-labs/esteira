#!/usr/bin/env bash
# Liberação autorizada de um commit que muda caminhos do portão (OPS-65, D3).
# Runbook: docs/runbooks/liberar-portao.md. Rode na raiz do checkout do consumidor.
#
#   liberar-portao.sh --mostrar <owner/repo> <sha>                 só leitura: o que o commit muda no portão
#   liberar-portao.sh <owner/repo> <sha> <branch>                  libera, envia a branch e abre o PR
#   liberar-portao.sh --limpar <owner/repo>                        apaga a variável depois do merge
#   liberar-portao.sh --conferir <owner/repo>                      põe a regra de push em active se não estiver
#
# --mostrar e a liberação param se o `origin` desta pasta não for <owner/repo>: o commit sai daqui e a regra muda lá.
# --limpar só diz que a variável não existe quando a API confirma; em qualquer outra falha sai com código diferente de 0.
#
# Precisa do `timeout` do GNU coreutils e do token do dono (administração do repositório). O hook do Claude Code devolve "ask" para
# este script fora do --mostrar: quem autoriza é o dono, no diálogo do cliente, vendo o SHA no comando.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
RULESET=portao-do-agente
VAR=PORTAO_LIBERADO_SHA

say() { printf '\033[1;36m==> %s\033[0m\n' "$*"; }
warn() { printf '\033[1;31mERRO:\033[0m %s\n' "$*" >&2; }
die() { warn "$@"; exit 1; }

# O nome vira endereço da API, inclusive em chamadas que escrevem. Mesma regra do apply-rulesets.sh.
check_repo() {
  [[ "$1" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ && ! "/$1/" =~ /\.\.?/ ]] || die "repositório inválido: $1 (esperado <owner/repo>)"
}

# <owner/repo> de um endereço do GitHub, em minúsculas; vazio se não for um. No SSH o host pode ser um apelido.
repo_of_url() {
  local url="${1,,}" path=""
  if [[ "$url" =~ ^(https?|git)://([^/]*@)?(www\.)?github\.com(:[0-9]+)?/(.+)$ ]]; then path="${BASH_REMATCH[5]}"
  elif [[ "$url" =~ ^ssh://[^/]+/(.+)$ ]]; then path="${BASH_REMATCH[1]}"
  elif [[ "$url" =~ ^[^/:]+:([^/].*|/[^/].*)$ ]]; then path="${BASH_REMATCH[1]}"
  fi
  while [[ "$path" == *//* ]]; do path="${path//\/\//\/}"; done
  path="${path#/}"; path="${path%/}"; path="${path%.git}"
  [[ "$path" =~ ^[^/]+/[^/]+$ ]] && printf '%s' "$path"
  return 0
}

# Endereço para mostrar: tudo entre :// e o último @ vira ***, porque pode ser credencial. Com um @ depois da primeira
# barra, o que sobra não é o host de verdade: isso é dito, sem mostrar o que foi escondido.
mask_url() {
  local url="$1" rest
  [[ "$url" == *://*@* ]] || { printf '%s' "$url"; return 0; }
  rest="${url#*://}"
  printf '%s://***@%s' "${url%%://*}" "${rest##*@}"
  [[ "$rest" != */*@* ]] || printf ' (há um @ depois da primeira barra: o host de verdade é outro, e está em ***)'
}

# O fetch e o push usam o origin desta pasta; a variável e a regra, o argumento. Os dois têm de ser o mesmo repositório.
check_origin() {
  local repo="$1" urls url
  urls="$(git remote get-url --all origin 2>/dev/null && git remote get-url --push --all origin 2>/dev/null)" \
    || die "esta pasta não tem um remoto origin: rode na raiz do checkout de $repo"
  while IFS= read -r url; do
    [ "$(repo_of_url "$url")" = "${repo,,}" ] \
      || die "o origin desta pasta não é $repo: origin = $(mask_url "$url"), argumento = $repo. Nada foi mudado; rode na raiz do checkout de $repo"
  done <<<"$urls"
}

# As chamadas da regra não esperam para sempre uma API que aceita a conexão e não responde. --foreground: sem ele o
# Ctrl-C não chega ao gh.
rule_api() {
  local status=0
  timeout --foreground 20 gh api "$@" || status=$?
  [ "$status" != 124 ] || echo "a API do GitHub não respondeu em 20 segundos" >&2
  return "$status"
}
check_timeout() { command -v timeout >/dev/null || die "falta o comando timeout (GNU coreutils): sem ele uma API pendurada deixaria a regra aberta sem aviso"; }

ruleset_id() { rule_api "repos/$1/rulesets" --paginate --jq ".[] | select(.name == \"$RULESET\") | .id" | head -1; }
enforcement() { rule_api "repos/$1/rulesets/$2" --jq .enforcement; }
set_enforcement() { rule_api --method PUT "repos/$1/rulesets/$2" -f enforcement="$3" --jq .enforcement >/dev/null; }

# Repete uma chamada que falhou, com espera curta. Só a saída da que deu certo e o erro da última aparecem.
retry() {
  local out wait
  for wait in 1 2 4; do
    if out="$("$@" 2>/dev/null)"; then printf '%s' "$out"; return 0; fi
    sleep "$wait" || true
  done
  out="$("$@")" || return 1
  printf '%s' "$out"
}

# Sem confirmação, o pior caso é o que se diz. O trap sai antes: ele só repetiria as mesmas tentativas.
rule_unknown() {
  local repo="$1" id="$2"
  trap - EXIT INT TERM
  die "ATENÇÃO: não consegui confirmar que a regra de push $RULESET de $repo está em active.
      Ela PODE estar em evaluate, e nesse estado não barra push nenhum.
      Confira com:  gh api repos/$repo/rulesets/$id --jq .enforcement
      Corrija com:  gh api --method PUT repos/$repo/rulesets/$id -f enforcement=active
      Ou, quando a API responder:  liberar-portao.sh --conferir $repo"
}

# A regra nunca fica fora de active: conferida antes de qualquer coisa, no fim, e no trap.
ensure_active() {
  local repo="$1" id="$2" now
  now="$(retry enforcement "$repo" "$id")" || rule_unknown "$repo" "$id"
  if [ "$now" != active ]; then
    echo "AVISO: $RULESET estava em '$now'. Voltando para active." >&2
    retry set_enforcement "$repo" "$id" active || rule_unknown "$repo" "$id"
  fi
  now="$(retry enforcement "$repo" "$id")" || rule_unknown "$repo" "$id"
  [ "$now" = active ] || rule_unknown "$repo" "$id"
}

default_branch() { gh api "repos/$1" --jq .default_branch; }

protected_in() {
  local base="$1" sha="$2"
  node "$here/../gate/checks/gate-integrity.mjs" --root . --base "$base" --head "$sha" --list-protected
}

mostrar() {
  local repo="$1" sha="$2" main base
  main="$(default_branch "$repo")"
  padrao="$main"
  git fetch -q origin "$main"
  git cat-file -e "$sha^{commit}" 2>/dev/null || die "commit $sha não existe neste checkout"
  sha="$(git rev-parse "$sha")"
  base="origin/$main"
  say "Commit $sha sobre $base"
  git log --format='  %h %s (%an)' "$(git merge-base "$base" "$sha")..$sha"
  local files; files="$(protected_in "$base" "$sha")"
  [ -n "$files" ] || die "o commit não toca caminho do portão: não precisa de liberação"
  say "Caminhos do portão que mudam"
  sed 's/^/  /' <<<"$files"
  say "Diff desses caminhos"
  # shellcheck disable=SC2086
  git --no-pager diff --stat "$(git merge-base "$base" "$sha")" "$sha"
  mapfile -t list <<<"$files"
  git --no-pager diff "$(git merge-base "$base" "$sha")" "$sha" -- "${list[@]}"
}

limpar() {
  local repo="$1" id err failed=0
  if err="$(gh api --method DELETE "repos/$repo/actions/variables/$VAR" 2>&1 >/dev/null)"; then
    echo "$VAR apagada em $repo"
  # O GitHub também responde 404 a quem não enxerga o repositório ou a variável: só vale com administração confirmada.
  elif [[ "$err" == *"(HTTP 404)"* ]] && [ "$(gh api "repos/$repo" --jq .permissions.admin 2>/dev/null)" = true ]; then
    echo "$VAR já não existia em $repo"
  else
    failed=1
    warn "não consegui apagar $VAR em $repo: ${err:-sem mensagem do gh}
      A variável PODE continuar valendo, e o commit liberado continua passando.
      Confira com: gh api repos/$repo/actions/variables/$VAR"
  fi
  # A regra é conferida mesmo quando a variável falhou.
  if ! id="$(retry ruleset_id "$repo")"; then
    failed=1
    warn "não consegui ler os rulesets de $repo: a regra $RULESET PODE estar em evaluate. Confira com: liberar-portao.sh --conferir $repo"
  elif [ -z "$id" ]; then
    failed=1
    warn "ruleset $RULESET não existe em $repo: não há regra de push para conferir. Aplique com github/apply-rulesets.sh $repo --pasta <perfil>"
  else
    ensure_active "$repo" "$id"
  fi
  return "$failed"
}

case "${1:-}" in
  --mostrar)
    : "${2:?uso: --mostrar <owner/repo> <sha>}" "${3:?uso: --mostrar <owner/repo> <sha>}"
    check_repo "$2"; check_origin "$2"
    mostrar "$2" "$3"
    exit 0 ;;
  --limpar)
    repo="${2:?uso: --limpar <owner/repo>}"
    check_repo "$repo"; check_timeout
    limpar "$repo"
    exit ;;
  --conferir)
    repo="${2:?uso: --conferir <owner/repo>}"
    check_repo "$repo"; check_timeout
    id="$(retry ruleset_id "$repo")" || die "não consegui ler os rulesets de $repo: a regra $RULESET PODE estar em evaluate. Repita o --conferir quando a API responder"
    [ -n "$id" ] || die "ruleset $RULESET não existe em $repo"
    ensure_active "$repo" "$id"; echo "$RULESET: active em $repo"
    exit 0 ;;
esac

repo="${1:?uso: liberar-portao.sh <owner/repo> <sha> <branch>}"
sha_arg="${2:?uso: liberar-portao.sh <owner/repo> <sha> <branch>}"
branch="${3:?uso: liberar-portao.sh <owner/repo> <sha> <branch>}"
[[ "$sha_arg" =~ ^[0-9a-f]{40}$ ]] || die "passe o SHA completo de 40 caracteres (é o que o dono autoriza)"
[[ "$branch" != "main" && "$branch" != "master" ]] || die "a branch precisa ser de PR, não a padrão"
[[ ! "$branch" =~ ^(refs|heads)/ ]] || die "passe só o nome da branch, sem refs/heads/: $branch"
check_repo "$repo"; check_origin "$repo"; check_timeout

id="$(ruleset_id "$repo")"
[ -n "$id" ] || die "ruleset $RULESET não existe em $repo: aplique com github/apply-rulesets.sh $repo --pasta <perfil>"
ensure_active "$repo" "$id"

mostrar "$repo" "$sha_arg"
[ "$branch" != "$padrao" ] || die "a branch precisa ser de PR, e $branch é a padrão de $repo"
sha="$sha_arg"

say "1/4 Variável $VAR=$sha"
if gh api "repos/$repo/actions/variables/$VAR" >/dev/null 2>&1; then
  gh api --method PATCH "repos/$repo/actions/variables/$VAR" -f name="$VAR" -f value="$sha" >/dev/null
else
  gh api --method POST "repos/$repo/actions/variables" -f name="$VAR" -f value="$sha" >/dev/null
fi

say "2/4 Regra de push em evaluate só durante o push"
# Os três: só com EXIT, um segundo Ctrl-C mataria a volta para active, sem aviso. O sinal devolve a regra e fica
# anotado; quem para o script é a conferência logo depois do push.
interrupted=0
trap 'ensure_active "$repo" "$id"' EXIT
trap 'interrupted=130; ensure_active "$repo" "$id"' INT
trap 'interrupted=143; ensure_active "$repo" "$id"' TERM
if ! set_enforcement "$repo" "$id" evaluate; then
  # O GitHub ainda pode aplicar um pedido que daqui pareceu falhar. Manda active mesmo que a leitura já diga active.
  retry set_enforcement "$repo" "$id" active || rule_unknown "$repo" "$id"
  ensure_active "$repo" "$id"
  trap - EXIT INT TERM
  warn "não consegui pôr a regra em evaluate, e nada foi enviado. A regra está em active agora, mas o GitHub ainda pode
      aplicar o pedido atrasado e deixá-la em evaluate. Em um minuto, rode:  liberar-portao.sh --conferir $repo"
  [ "$interrupted" = 0 ] || exit "$interrupted"
  exit 1
fi
push_ok=true
git push origin "$sha:refs/heads/$branch" || push_ok=false
# Se esta falhar, o ensure_active vê a regra em evaluate e tenta de novo.
set_enforcement "$repo" "$id" active || true
ensure_active "$repo" "$id"
trap - EXIT INT TERM
if [ "$interrupted" != 0 ]; then
  if $push_ok; then sent="a branch $branch já foi enviada"; else sent="o push não terminou"; fi
  warn "interrompido: a regra está em active, $sent, e o PR não foi aberto. A variável continua com $sha"
  exit "$interrupted"
fi
$push_ok || die "o push falhou; a regra já voltou para active e a variável continua com $sha"
echo "  $RULESET: active de novo"

say "3/4 PR"
main="$(default_branch "$repo")"
if gh pr view "$branch" --repo "$repo" --json url --jq .url 2>/dev/null; then
  echo "  PR já existia"
else
  gh pr create --repo "$repo" --base "$main" --head "$branch" \
    --title "$(git log -1 --format=%s "$sha")" \
    --body "$(git log -1 --format=%b "$sha")

---
Commit \`$sha\` liberado pelo dono (\`$VAR\`, OPS-65). O check \`integrity\` aceita só este SHA; um commit novo no PR precisa de nova liberação."
fi

say "4/4 Depois do merge: github/liberar-portao.sh --limpar $repo"
