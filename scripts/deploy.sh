#!/usr/bin/env bash
# Deploy a mailmcp instance to a remote Docker host over ssh:
# write its .env, update the checkout, rebuild and restart the container.
#
# Usage: scripts/deploy.sh [--dry-run] [instance]
#
# Reads private/deploy.conf (or $MAILMCP_DEPLOY_CONF). Start from
# scripts/deploy.conf.example. `instance` defaults to "default".
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SELF="$ROOT/scripts/deploy.sh"
ARGS=("$@")

DRY_RUN=
if [[ "${1:-}" == "--dry-run" ]]; then DRY_RUN=1; shift; fi
INSTANCE="${1:-default}"

CONF="${MAILMCP_DEPLOY_CONF:-$ROOT/private/deploy.conf}"
[[ -f "$CONF" ]] || {
  echo "no deploy config at $CONF (copy scripts/deploy.conf.example there and edit it)" >&2
  exit 2
}
# shellcheck disable=SC1090
source "$CONF"

DIR='' HOST_PORT='' ENV_FILE=''
instance_config "$INSTANCE" || { echo "unknown instance: $INSTANCE" >&2; exit 2; }
: "${DEPLOY_HOST:?set DEPLOY_HOST in $CONF}" "${DEPLOY_REPO:?set DEPLOY_REPO in $CONF}"
: "${DIR:?instance_config must set DIR}" "${HOST_PORT:?instance_config must set HOST_PORT}"
BRANCH="${DEPLOY_BRANCH:-main}"
VARS=(PUBLIC_URL OWNER_EMAILS GOOGLE_CLIENT_ID GOOGLE_CLIENT_SECRET TOKEN_ENC_KEY SESSION_SECRET)
OPTIONAL_VARS=(CONTACT_EMAIL)

# Where the variables come from: a secrets manager (the config defines with_env,
# which runs a command with them in its environment) or a local env file.
if declare -F with_env >/dev/null; then
  if [[ -z "${MAILMCP_ENV_LOADED:-}" ]]; then
    export MAILMCP_ENV_LOADED=1
    with_env "$SELF" ${ARGS[@]+"${ARGS[@]}"}
    exit $?
  fi
  for v in "${VARS[@]}"; do
    [[ -n "${!v:-}" ]] || { echo "missing variable for instance $INSTANCE: $v" >&2; exit 1; }
  done
  env_content() {
    for v in "${VARS[@]}"; do printf '%s=%s\n' "$v" "${!v}"; done
    for v in "${OPTIONAL_VARS[@]}"; do [[ -z "${!v:-}" ]] || printf '%s=%s\n' "$v" "${!v}"; done
  }
else
  ENV_FILE="${ENV_FILE:-.env}"
  [[ "$ENV_FILE" == /* ]] || ENV_FILE="$ROOT/$ENV_FILE"
  [[ -f "$ENV_FILE" ]] || { echo "env file not found: $ENV_FILE" >&2; exit 1; }
  for v in "${VARS[@]}"; do
    grep -q "^$v=." "$ENV_FILE" || { echo "missing variable in $ENV_FILE: $v" >&2; exit 1; }
  done
  env_content() { grep -vE '^[[:space:]]*(#|$)|^HOST_PORT=' "$ENV_FILE"; }
fi

if [[ -n "$DRY_RUN" ]]; then
  echo "instance:  $INSTANCE"
  echo "host:      $DEPLOY_HOST:~/$DIR (127.0.0.1:$HOST_PORT)"
  echo "repo:      $DEPLOY_REPO ($BRANCH)"
  echo "variables: $(env_content | cut -d= -f1 | tr '\n' ' ')HOST_PORT"
  echo "dry run: nothing was changed"
  exit 0
fi

echo "→ ensuring checkout on $DEPLOY_HOST:~/$DIR"
ssh "$DEPLOY_HOST" "test -d ~/$DIR/.git || git clone -q $DEPLOY_REPO ~/$DIR"

echo "→ writing .env (values sent over ssh stdin, never printed)"
{ env_content; printf 'HOST_PORT=%s\n' "$HOST_PORT"; } |
  ssh "$DEPLOY_HOST" "umask 077 && cat > ~/$DIR/.env"

# The checkout is deploy-only, so it is set to exactly what the branch holds.
echo "→ updating and rebuilding"
ssh "$DEPLOY_HOST" "export PATH=/opt/homebrew/bin:/usr/local/bin:\$PATH; cd ~/$DIR \
  && git fetch -q origin $BRANCH && git reset -q --hard FETCH_HEAD \
  && docker compose up -d --build && docker compose ps"

echo "→ health"
ssh "$DEPLOY_HOST" "curl -fsS --retry 5 --retry-connrefused --retry-delay 2 http://127.0.0.1:$HOST_PORT/healthz" && echo
