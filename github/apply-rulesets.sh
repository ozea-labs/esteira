#!/usr/bin/env bash
# Aplica os rulesets versionados em github/rulesets/<perfil>/ (OPS-65, D1). Idempotente.
#
# Uso: github/apply-rulesets.sh <owner/repo> [--pasta <perfil>] [--dry-run] [--enforcement evaluate|active]
#   --pasta         perfil a aplicar: o nome de uma pasta de github/rulesets/. Sem ela vale a pasta com o nome do
#                   repositório, se existir; nenhum perfil é escolhido por conta própria
#   --dry-run       só mostra o que mudaria
#   --enforcement   sobrepõe o enforcement de todos os rulesets (rodada em evaluate antes de ativar)
#
# Precisa do token do dono (administração do repositório). Nenhum app de agente tem essa permissão.
# O hook do Claude Code devolve "ask" para este script: o dono confirma no diálogo do cliente.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
repo="${1:?uso: apply-rulesets.sh <owner/repo> [--pasta <perfil>] [--dry-run] [--enforcement evaluate|active]}"; shift
# O nome vira endereço da API e caminho de pasta: "org/app/", "org/.." e "app" sem dono não passam.
[[ "$repo" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ && ! "/$repo/" =~ /\.\.?/ ]] || { echo "repositório inválido: $repo (esperado <owner/repo>)" >&2; exit 2; }
dry=false; enforcement=""; pasta=""
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) dry=true ;;
    --pasta)
      [ -z "$pasta" ] || { echo "--pasta repetida: passe um perfil só" >&2; exit 2; }
      pasta="${2:?falta valor}"; shift ;;
    --enforcement) enforcement="${2:?falta valor}"; shift ;;
    *) echo "argumento desconhecido: $1" >&2; exit 2 ;;
  esac
  shift
done
[[ -z "$enforcement" || "$enforcement" =~ ^(evaluate|active)$ ]] || { echo "enforcement inválido: $enforcement" >&2; exit 2; }

perfis() { (cd "$here/rulesets" && for d in */; do printf ' %s' "${d%/}"; done); }
if [ -n "$pasta" ]; then
  [[ "$pasta" =~ ^[A-Za-z0-9_-]+$ ]] || { echo "--pasta inválida: $pasta (só letras, números, - e _)" >&2; exit 2; }
  dir="$here/rulesets/$pasta"
  [ -d "$dir" ] || { echo "--pasta $pasta não existe. Perfis:$(perfis)" >&2; exit 2; }
else
  dir="$here/rulesets/${repo#*/}"
  [ -d "$dir" ] || { echo "não há pasta de rulesets com o nome de $repo. Use --pasta <perfil>. Perfis:$(perfis)" >&2; exit 2; }
fi
# Um link aplicaria conteúdo de fora da pasta, que o PR não mostra.
[ ! -L "$dir" ] || { echo "a pasta $dir é um link simbólico: use a pasta de verdade" >&2; exit 2; }
for file in "$dir"/*.json; do
  [ ! -L "$file" ] || { echo "$file é um link simbólico: o ruleset tem de ser um arquivo da pasta" >&2; exit 2; }
  [ -e "$file" ] || { echo "a pasta $dir não tem nenhum ruleset (.json)" >&2; exit 2; }
  [ -f "$file" ] || { echo "$file não é um arquivo: o ruleset tem de ser um arquivo da pasta" >&2; exit 2; }
done
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT

changed=0
for file in "$dir"/*.json; do
  node "$here/rulesets.mjs" render "$file" "$here/../gate/protected-paths.txt" "$enforcement" > "$tmp/desired.json"
  name="$(node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1])).name)' "$tmp/desired.json")"
  id="$(gh api "repos/$repo/rulesets" --paginate --jq ".[] | select(.name == \"$name\") | .id" | head -1)"

  if [ -z "$id" ]; then
    echo "$name: novo"
    changed=$((changed + 1))
    $dry || gh api --method POST "repos/$repo/rulesets" --input "$tmp/desired.json" --jq '"  criado: id \(.id), \(.enforcement)"'
    continue
  fi

  gh api "repos/$repo/rulesets/$id" > "$tmp/current.json"
  if node "$here/rulesets.mjs" same "$tmp/desired.json" "$tmp/current.json"; then
    echo "$name: sem mudança"
    continue
  fi
  echo "$name: muda"
  node "$here/rulesets.mjs" diff "$tmp/desired.json" "$tmp/current.json" || true
  changed=$((changed + 1))
  $dry || gh api --method PUT "repos/$repo/rulesets/$id" --input "$tmp/desired.json" --jq '"  atualizado: id \(.id), \(.enforcement)"'
done

if $dry; then echo "dry-run: $changed ruleset(s) mudariam"; else echo "aplicado: $changed ruleset(s) mudaram"; fi
