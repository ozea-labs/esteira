# Imagem mínima do self-test: só prova o caminho build → smoke → scan → digest.
FROM alpine:3.22@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f AS runtime
# A imagem oficial do alpine demora a ser reconstruída depois de uma correção (busybox e openssl em 12/2026);
# o Trivy bloqueia CVE com correção, então o fixture leva os pacotes corrigidos do próprio repositório do alpine.
RUN apk upgrade --no-cache
COPY src/ /app/src/
RUN adduser -D -H app
USER app
CMD ["cat", "/app/src/Greeter.php"]
