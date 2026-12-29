#!/usr/bin/env bash
# One JEFA-agents instance per agency on a shared Docker host, next to the others.
#
#   provision-agency.sh [--dry-run] list
#   provision-agency.sh [--dry-run] add <slug>
#   provision-agency.sh [--dry-run] update-all [--tag <image tag>]
#   provision-agency.sh [--dry-run] remove <slug> [--purge]
#
# Each instance is the Compose project jefa-<slug> under $JEFA_ROOT/agencies/<slug>: the same
# app image for every agency, its own Postgres volume, .env, theme and web port on 127.0.0.1,
# published as <slug>.<BASE_DOMAIN> by a Caddy site file. The registry is $JEFA_ROOT/agencies.json.
# Every step is safe to repeat: existing secrets, accounts, bots and ports are kept.
# --dry-run prints every command and every generated file without touching anything.
# See README.md next to this file.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly SCRIPT_DIR
readonly TEMPLATES="${SCRIPT_DIR}/templates"
readonly HELPER="${SCRIPT_DIR}/jefa-helper.py"
readonly COMPOSE_SRC="${SCRIPT_DIR}/../compose/docker-compose.images.yml"

JEFA_ROOT="${JEFA_ROOT:-/opt/jefa}"
readonly JEFA_ROOT
readonly REGISTRY="${JEFA_ROOT}/agencies.json"
readonly GLOBAL_ENV="${JEFA_ROOT}/jefa.env"
readonly AGENCIES_DIR="${JEFA_ROOT}/agencies"
readonly ARCHIVE_DIR="${JEFA_ROOT}/archive"

# Shared settings; $JEFA_ROOT/jefa.env overrides any of them.
BASE_DOMAIN="${BASE_DOMAIN:-}"
RAKAZO_IMAGE="${RAKAZO_IMAGE:-jefa/rakazo-app}"
RAKAZO_IMAGE_TAG="${RAKAZO_IMAGE_TAG:-jefa}"
BRAND_DIR="${BRAND_DIR:-${JEFA_ROOT}/brand}"
CADDY_SITES_DIR="${CADDY_SITES_DIR:-/etc/caddy/sites}"
CADDYFILE="${CADDYFILE:-/etc/caddy/Caddyfile}"
OIDC_ISSUER="${OIDC_ISSUER:-https://www.hirejefa.com}"
DEFAULT_PLUGINS="${DEFAULT_PLUGINS:-https://github.com/commerxia/jefa-rakazo-plugin}"
RATE_PROMPT_URL="${RATE_PROMPT_URL:-https://www.hirejefa.com/resena?src=rakazo}"
INTEGRATIONS_CATALOG_URL="${INTEGRATIONS_CATALOG_URL:-https://www.hirejefa.com/rakazo-catalog}"
# Product links shown in the app (help, support, privacy); same shape as RAKAZO_LINKS_JSON in .env.example.
LINKS_JSON="${LINKS_JSON:-{\"docs\":\"https://www.hirejefa.com/nosotros/ayuda/agentes\",\"docsAccounts\":\"https://www.hirejefa.com/nosotros/ayuda/iniciar-sesion-con-jefa\",\"docsMeetings\":\"https://www.hirejefa.com/nosotros/ayuda/agente-de-operaciones\",\"docsIntegrations\":\"https://www.hirejefa.com/nosotros/ayuda/agentes-conectar-plataformas\",\"docsPermissions\":\"https://www.hirejefa.com/nosotros/ayuda/agentes-que-ve-cada-persona\",\"docsTools\":\"https://www.hirejefa.com/nosotros/ayuda/agentes-herramientas\",\"docsTroubleshooting\":\"https://www.hirejefa.com/nosotros/ayuda/agentes\",\"docsSelfHost\":\"https://www.hirejefa.com/nosotros/ayuda/agentes\",\"docsBotApi\":\"https://www.hirejefa.com/nosotros/ayuda/agentes\",\"docsBuildPlugin\":\"https://www.hirejefa.com/nosotros/ayuda/agentes\",\"support\":\"mailto:soporte@hirejefa.com\",\"privacy\":\"https://www.hirejefa.com/privacy\",\"changelog\":\"\",\"feedback\":\"\",\"community\":\"\",\"pluginsSubmit\":\"\",\"integrationsPage\":\"\",\"appIos\":\"\",\"appAndroid\":\"\",\"appApk\":\"\",\"downloadMac\":\"\",\"downloadWindows\":\"\",\"downloadLinux\":\"\",\"emailHeaderImage\":\"\"}}"
MCP_SERVERS_JSON="${MCP_SERVERS_JSON:-[\"https://www.hirejefa.com\"]}"
MCP_SCOPE="${MCP_SCOPE:-jefa.read jefa.write}"
BASE_WEB_PORT=5173
BASE_API_PORT=3100
PORT_STEP=10
readonly ROUTINE_CRON='*/15 8-20 * * 1-5'
readonly ROUTINE_NAME='Meeting loop'
readonly DISABLED_TOOLS='computer_observe,computer_act,browser_navigate,browser_snapshot,browser_act,shell,sandbox,user_computer_list,user_computer_shell,user_computer_observe,user_computer_act,generate_image,generate_video'

DRY_RUN=false
COMPOSE=()

# --- output ---------------------------------------------------------------------------------

say() { printf '%s\n' "$*"; }
note() { printf '# %s\n' "$*"; }
fail() {
  printf 'provision-agency: %s\n' "$*" >&2
  exit 1
}
warn() { printf 'provision-agency: warning: %s\n' "$*" >&2; }

# redact: KEY=value lines whose key names a secret lose their value. Dry-run output goes through
# this, so a transcript of a dry run can be shared.
redact() {
  sed -E 's/^([A-Za-z0-9_]*(SECRET|KEY|PASSWORD|TOKEN)[A-Za-z0-9_]*|MCP_OAUTH_DEFAULT_CLIENTS)=.*/\1=<redacted>/'
}

show_cmd() {
  local out="+" arg
  for arg in "$@"; do out+=" $(printf '%q' "$arg")"; done
  say "$out"
}

# run <cmd...>: print the command; execute it unless --dry-run.
run() {
  show_cmd "$@"
  if ! $DRY_RUN; then "$@"; fi
}

# run_stdin <file> <cmd...>: like run, with the file on stdin.
run_stdin() {
  local file="$1"
  shift
  show_cmd "$@" "<" "$file"
  if ! $DRY_RUN; then "$@" <"$file"; fi
}

# capture <placeholder> <cmd...>: the command's stdout, or the placeholder in a dry run.
capture() {
  local placeholder="$1"
  shift
  show_cmd "$@" >&2
  if $DRY_RUN; then
    printf '%s' "$placeholder"
  else
    "$@"
  fi
}

# write_file <path> <mode> < content: print the file (secrets redacted) in a dry run; otherwise
# write it atomically.
write_file() {
  local path="$1" mode="$2" content
  content="$(cat)"
  if $DRY_RUN; then
    say "--- file: ${path} (mode ${mode}; secret values shown as <redacted>)"
    printf '%s\n' "$content" | redact
    say "--- end: ${path}"
    return
  fi
  mkdir -p "$(dirname "$path")"
  printf '%s\n' "$content" >"${path}.tmp"
  chmod "$mode" "${path}.tmp"
  mv "${path}.tmp" "$path"
}

helper() { python3 -I "$HELPER" "$@"; }

# ensure_root_dirs: every level listed, since install -d gives intermediate directories 0755.
ensure_root_dirs() { run install -d -m 0700 "$JEFA_ROOT" "$AGENCIES_DIR" "$ARCHIVE_DIR"; }

utc_now() { date -u +%Y-%m-%dT%H:%M:%SZ; }

# --- small parsers ----------------------------------------------------------------------------

# load_kv <file>: sets shell variables from KEY=value lines (no quoting; # lines are comments).
# Plain variables, not exported: child processes such as Compose read the instance .env instead.
load_kv() {
  local file="$1" line key value
  [[ -f "$file" ]] || return 0
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line#"${line%%[![:space:]]*}"}"
    [[ -z "$line" || "$line" == \#* ]] && continue
    [[ "$line" == *=* ]] || fail "${file}: not a KEY=value line: ${line}"
    key="${line%%=*}"
    value="${line#*=}"
    value="${value%"${value##*[![:space:]]}"}"
    # A matching pair of surrounding quotes is forgiven, nothing else is interpreted.
    if [[ ${#value} -ge 2 && ( "$value" == \"*\" || "$value" == \'*\' ) ]]; then value="${value:1:${#value}-2}"; fi
    [[ "$key" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || fail "${file}: bad key: ${key}"
    printf -v "$key" '%s' "$value"
  done <"$file"
}

# env_get <key> <file>: a value as Compose reads it (last assignment wins, quotes stripped).
env_get() {
  [[ -f "$2" ]] || return 0
  sed -nE "s/^[[:space:]]*$1[[:space:]]*=[[:space:]]*[\"']?([^\"']*).*/\1/p" "$2" | tail -n 1
}

# env_quote <value>: a .env value Compose reads back literally.
env_quote() {
  local v="$1"
  if [[ "$v" =~ ^[A-Za-z0-9_./:@,=+*|-]*$ ]]; then
    printf '%s' "$v"
  elif [[ "$v" != *"'"* ]]; then
    printf "'%s'" "$v"
  else
    v="${v//\\/\\\\}"
    v="${v//\"/\\\"}"
    v="${v//\$/\\\$}"
    printf '"%s"' "$v"
  fi
}

# sql_str <value>: a single-quoted SQL literal.
sql_str() { printf "'%s'" "${1//\'/\'\'}"; }

# sql_text_array a,b,c: an ARRAY['a','b','c']::text[] literal.
sql_text_array() {
  local out="ARRAY[" first=true item items
  IFS=',' read -ra items <<<"$1"
  for item in "${items[@]}"; do
    $first || out+=","
    first=false
    out+="$(sql_str "$item")"
  done
  printf '%s]::text[]' "$out"
}

# render <template file> KEY=VALUE...: {{KEY}} substitution; other braces stay as they are.
render() {
  local file="$1" text pair
  shift
  text="$(cat "$file")"
  for pair in "$@"; do
    text="${text//\{\{${pair%%=*}\}\}/${pair#*=}}"
  done
  printf '%s\n' "$text"
}

secret_hex() {
  if $DRY_RUN; then printf '<generated-hex-%s>' "$1"; else openssl rand -hex "$1"; fi
}

# --- instance context -------------------------------------------------------------------------

slug_ok() { [[ "$1" =~ ^[a-z0-9]([a-z0-9-]{0,30}[a-z0-9])?$ ]]; }

# set_instance <slug>: paths, project name and Compose argv for one agency.
set_instance() {
  SLUG="$1"
  slug_ok "$SLUG" || fail "slug must be lowercase letters, digits and dashes: ${SLUG}"
  PROJECT="jefa-${SLUG}"
  DIR="${AGENCIES_DIR}/${SLUG}"
  INPUT_FILE="${DIR}/agency.env"
  ENV_FILE="${DIR}/.env"
  COMPOSE_FILE="${DIR}/docker-compose.images.yml"
  OVERRIDE_FILE="${DIR}/docker-compose.override.yml"
  SITE_FILE="${CADDY_SITES_DIR}/${SLUG}.caddy"
  COMPOSE=(docker compose --project-name "$PROJECT" --env-file "$ENV_FILE" -f "$COMPOSE_FILE" -f "$OVERRIDE_FILE")
  PG_USER="$(env_get POSTGRES_USER "$ENV_FILE")"
  PG_DB="$(env_get POSTGRES_DB "$ENV_FILE")"
  PG_USER="${PG_USER:-rakazo}"
  PG_DB="${PG_DB:-rakazo}"
}

psql_argv() {
  printf '%s\n' "${COMPOSE[@]}" exec -T -e PGCLIENTENCODING=UTF8 postgres \
    psql -v ON_ERROR_STOP=1 -qAt -U "$PG_USER" -d "$PG_DB"
}

# db_value <placeholder> <sql>: one value from the instance database, as its owner login.
db_value() {
  local argv=()
  mapfile -t argv < <(psql_argv)
  capture "$1" "${argv[@]}" -c "$2"
}

# db_exec <sql>: a statement against the instance database.
db_exec() {
  local argv=()
  mapfile -t argv < <(psql_argv)
  run "${argv[@]}" -c "$1"
}

# --- add -----------------------------------------------------------------------------------

require_input() {
  local key missing=()
  for key in AGENCY_NAME AGENCY_ID AGENCY_TIMEZONE OWNER_EMAIL OIDC_CLIENT_ID OIDC_CLIENT_SECRET \
    EMAIL_API_KEY EMAIL_FROM DEEPSEEK_API_KEY MEETING_VEXA_URL MEETING_API_KEY; do
    [[ -n "${!key:-}" ]] || missing+=("$key")
  done
  ((${#missing[@]} == 0)) || fail "fill these in ${INPUT_FILE}: ${missing[*]}"
  [[ -z "${OWNER_PASSWORD:-}" || ${#OWNER_PASSWORD} -ge 16 ]] || fail "OWNER_PASSWORD needs at least 16 characters"
  [[ "$AGENCY_ID" != *"|"* && "$AGENCY_ID" != *","* ]] || fail "AGENCY_ID cannot contain | or ,"
  python3 -I -c 'import sys, zoneinfo; zoneinfo.ZoneInfo(sys.argv[1])' "$AGENCY_TIMEZONE" 2>/dev/null \
    || fail "AGENCY_TIMEZONE is not an IANA zone: ${AGENCY_TIMEZONE}"
}

allocate_ports() {
  local entry port
  if entry="$(helper registry-get "$REGISTRY" "$SLUG" 2>/dev/null)"; then
    INDEX="$(printf '%s' "$entry" | python3 -I -c 'import json,sys; print(json.load(sys.stdin)["index"])')"
    note "registry has ${SLUG} at index ${INDEX}"
  else
    INDEX="$(helper next-index "$REGISTRY")"
    note "allocating index ${INDEX} for ${SLUG}"
  fi
  WEB_PORT=$((BASE_WEB_PORT + PORT_STEP * INDEX))
  API_PORT=$((BASE_API_PORT + PORT_STEP * INDEX))
  if ! $DRY_RUN && command -v ss >/dev/null; then
    for port in "$WEB_PORT" "$API_PORT"; do
      if ss -ltnH "sport = :${port}" | grep -q . && ! port_held_by_project "$port"; then
        fail "port ${port} is in use and no container of ${PROJECT} publishes it; free the port or fix the registry (${REGISTRY})"
      fi
    done
  fi
}

# port_held_by_project <port>: a running container of this Compose project publishes the port.
port_held_by_project() {
  docker ps --filter "label=com.docker.compose.project=${PROJECT}" --format '{{.Ports}}' | grep -q -- ":${1}->"
}

# registry_put <status>: upsert this agency's entry. Called right after the ports are allocated
# (status provisioning: the index is taken even if this run stops) and at the end (ready).
registry_put() {
  local entry
  entry="$(python3 -I -c 'import json,sys; a=sys.argv[1:]; e={"slug":a[0],"index":int(a[1]),"webPort":int(a[2]),"apiPort":int(a[3]),"host":a[4],"agencyId":a[5],"status":a[6],"updatedAt":a[7]}
for k,v in (("orgId",a[8]),("spaceId",a[9]),("ownerUserId",a[10]),("ownerEmail",a[11])):
    if v: e[k]=v
print(json.dumps(e, separators=(",", ":")))' \
    "$SLUG" "$INDEX" "$WEB_PORT" "$API_PORT" "$PUBLIC_HOST" "$AGENCY_ID" "$1" "$(utc_now)" \
    "${ORG_ID:-}" "${SPACE_ID:-}" "${USER_ID:-}" "${OWNER_EMAIL:-}")"
  run python3 -I "$HELPER" registry-put "$REGISTRY" "$entry"
}

write_env() {
  local key value origin mcp_clients
  # Secrets a previous run made stay; everything else follows the inputs.
  declare -A secret=()
  for key in POSTGRES_PASSWORD POSTGRES_APP_PASSWORD BETTER_AUTH_SECRET ENCRYPTION_KEY \
    SCREEN_PROXY_SECRET SANDBOX_SUPERVISOR_TOKEN RAKAZO_UPDATER_TOKEN; do
    value="$(env_get "$key" "$ENV_FILE")"
    if [[ -z "$value" ]]; then
      case "$key" in
        POSTGRES_PASSWORD | POSTGRES_APP_PASSWORD) value="$(secret_hex 16)" ;;
        *) value="$(secret_hex 32)" ;;
      esac
    fi
    secret[$key]="$value"
  done
  origin="https://${PUBLIC_HOST}"
  mcp_clients="$(python3 -I -c 'import json,sys; print(json.dumps({sys.argv[1]: {"client_id": sys.argv[2], "client_secret": sys.argv[3], "servers": json.loads(sys.argv[4]), "scope": sys.argv[5]}}, separators=(",", ":")))' \
    "$OIDC_ISSUER" "$OIDC_CLIENT_ID" "$OIDC_CLIENT_SECRET" "$MCP_SERVERS_JSON" "$MCP_SCOPE")"
  write_file "$ENV_FILE" 0600 <<EOF
# Generated by provision-agency.sh for agency ${SLUG}; inputs live in agency.env. Re-run
# \`provision-agency.sh add ${SLUG}\` after editing inputs: secrets here are kept, the rest rewritten.
COMPOSE_PROJECT_NAME=${PROJECT}
COMPOSE_PROFILES=
RAKAZO_IMAGE=${RAKAZO_IMAGE}
RAKAZO_IMAGE_TAG=${RAKAZO_IMAGE_TAG}

# Database (own volume per agency)
POSTGRES_USER=rakazo
POSTGRES_DB=rakazo
POSTGRES_PASSWORD=${secret[POSTGRES_PASSWORD]}
POSTGRES_APP_PASSWORD=${secret[POSTGRES_APP_PASSWORD]}

# Instance secrets. Back up ENCRYPTION_KEY: encrypted content cannot be recovered without it.
BETTER_AUTH_SECRET=${secret[BETTER_AUTH_SECRET]}
ENCRYPTION_KEY=${secret[ENCRYPTION_KEY]}
SCREEN_PROXY_SECRET=${secret[SCREEN_PROXY_SECRET]}
SANDBOX_SUPERVISOR_TOKEN=${secret[SANDBOX_SUPERVISOR_TOKEN]}
RAKAZO_UPDATER_TOKEN=${secret[RAKAZO_UPDATER_TOKEN]}

# Addresses: Caddy terminates TLS for ${PUBLIC_HOST} and proxies to the web port.
RAKAZO_WEB_BIND=127.0.0.1
RAKAZO_WEB_PORT=${WEB_PORT}
RAKAZO_API_PORT=${API_PORT}
RAKAZO_HOST=${PUBLIC_HOST}
WEB_ORIGIN=${origin}
BETTER_AUTH_URL=${origin}
API_URL=${origin}

# Brand
RAKAZO_PRODUCT_NAME=$(env_quote "$AGENCY_NAME")
RAKAZO_THEME=/theme/theme.json
RAKAZO_HIDE_MODEL_SETTINGS=true
RAKAZO_DEFAULT_PLUGINS=${DEFAULT_PLUGINS}
RAKAZO_RATE_PROMPT_URL=$(env_quote "$RATE_PROMPT_URL")
INTEGRATIONS_CATALOG_URL=${INTEGRATIONS_CATALOG_URL}
RAKAZO_LINKS_JSON=$(env_quote "$LINKS_JSON")
# JEFA origins: connect each member's JEFA connector at the first sign-in, tag MCP calls with person/routine.
RAKAZO_CONNECT_ON_SIGNIN_ORIGINS=${OIDC_ISSUER}
RAKAZO_MCP_CONTEXT_HEADER_ORIGINS=${OIDC_ISSUER}

# Accounts: the owner signs in with a password; everyone else arrives through JEFA (OIDC).
SIGNUPS_ENABLED=true
SIGNUP_ALLOWLIST=${OWNER_EMAIL}
RAKAZO_ADMIN_EMAILS=${OWNER_EMAIL}
AUTH_PASSWORD_ENABLED=true
AUTH_ENROLLMENT_ORGANIZATION_ID=${ENROLLMENT_ORG_ID:-}
OIDC_ISSUER=${OIDC_ISSUER}
OIDC_CLIENT_ID=$(env_quote "$OIDC_CLIENT_ID")
OIDC_CLIENT_SECRET=$(env_quote "$OIDC_CLIENT_SECRET")
OIDC_NAME=JEFA
OIDC_SCOPES=$(env_quote "openid email profile")
OIDC_ALLOW_SIGNUP_BYPASS=true
OIDC_REQUIRED_CLAIMS=$(env_quote "jefa_agency_id=${AGENCY_ID}")
MCP_OAUTH_DEFAULT_CLIENTS=$(env_quote "$mcp_clients")

# Email
EMAIL_PROVIDER=resend
EMAIL_API_KEY=$(env_quote "$EMAIL_API_KEY")
EMAIL_FROM=$(env_quote "$EMAIL_FROM")

# Model
PI_DEFAULT_PROVIDER=deepseek
PI_DEFAULT_MODEL=$(env_quote "${PI_DEFAULT_MODEL:-}")
DEEPSEEK_API_KEY=$(env_quote "$DEEPSEEK_API_KEY")

# Meetings (Vexa)
MEETING_PROVIDER=vexa
MEETING_VEXA_URL=$(env_quote "$MEETING_VEXA_URL")
MEETING_API_KEY=$(env_quote "$MEETING_API_KEY")
MEETING_SPACE_IDS=*
MEETING_VEXA_LANGUAGE=es
MEETING_VEXA_BOT_NAME=$(env_quote "Notas de ${AGENCY_NAME}")
EOF
}

write_instance_files() {
  run install -d -m 0700 "$DIR"
  run install -d "${DIR}/theme"
  run install -m 0644 "$COMPOSE_SRC" "$COMPOSE_FILE"
  run install -m 0644 "${TEMPLATES}/docker-compose.override.yml" "$OVERRIDE_FILE"
  if [[ -f "${DIR}/theme/theme.json" ]]; then
    note "keeping existing theme ${DIR}/theme/theme.json"
  else
    run install -m 0644 "${TEMPLATES}/theme.json" "${DIR}/theme/theme.json"
  fi
}

ensure_image() {
  local image="${RAKAZO_IMAGE}:${RAKAZO_IMAGE_TAG}"
  if ! $DRY_RUN && docker image inspect "$image" >/dev/null 2>&1; then return; fi
  if $DRY_RUN; then
    note "a real run uses the local image ${image}, or pulls it, or stops"
    return
  fi
  docker pull "$image" \
    || fail "image ${image} is neither local nor pullable; build it from the fork: docker build -f infra/compose/Dockerfile -t ${image} ."
}

# api_running: the instance's api container is up (its image holds the deployed migrations).
api_running() {
  "${COMPOSE[@]}" ps -q --status running api 2>/dev/null | grep -q .
}

# deployed_migrations: the migrations the running API shipped with (0001_init and dated names
# alike), comma-separated; empty when the container cannot be asked.
deployed_migrations() {
  if $DRY_RUN; then
    printf '<migrations of the running api>'
    return
  fi
  "${COMPOSE[@]}" exec -T api sh -c 'ls /app/packages/db/prisma/migrations 2>/dev/null' 2>/dev/null | grep -E '^[0-9]+_' | paste -sd, - || true
}

migrate_and_start() {
  run "${COMPOSE[@]}" run --rm -T -e "RAKAZO_DEPLOYED_MIGRATIONS=${1:-}" migrate
  run "${COMPOSE[@]}" up -d --wait api worker web supervisor
}

owner_id_sql() { printf 'SELECT id FROM "user" WHERE lower(email) = lower(%s)' "$(sql_str "$OWNER_EMAIL")"; }

ensure_owner() {
  local found password password_file="${DIR}/owner-password.txt"
  found="$(db_value '' "$(owner_id_sql)")"
  if [[ -n "$found" ]]; then
    note "owner ${OWNER_EMAIL} exists"
    USER_ID="$found"
    return
  fi
  password="${OWNER_PASSWORD:-}"
  if [[ -z "$password" ]]; then
    if $DRY_RUN; then
      password='<generated-password>'
    else
      password="$(openssl rand -base64 24 | tr -d '/+=' | cut -c1-24)"
    fi
    write_file "$password_file" 0600 <<<"$password"
    note "owner password saved once to ${password_file}; hand it over, then delete the file"
  fi
  # The password travels in the environment, never in argv.
  show_cmd env OWNER_EMAIL="$OWNER_EMAIL" OWNER_PASSWORD='<hidden>' "${COMPOSE[@]}" exec -T -e OWNER_EMAIL -e OWNER_PASSWORD api node dist/cli/bootstrap-owner.js
  if ! $DRY_RUN; then
    OWNER_EMAIL="$OWNER_EMAIL" OWNER_PASSWORD="$password" \
      "${COMPOSE[@]}" exec -T -e OWNER_EMAIL -e OWNER_PASSWORD api node dist/cli/bootstrap-owner.js
  fi
  USER_ID="$(db_value '<USER_ID>' "$(owner_id_sql)")"
  [[ -n "$USER_ID" ]] || fail "owner account was not created"
}

find_org_and_space() {
  ORG_ID="$(db_value '<ORG_ID>' "SELECT m.\"organizationId\" FROM member m JOIN organization o ON o.id = m.\"organizationId\" WHERE m.\"userId\" = $(sql_str "$USER_ID") AND m.role = 'owner' ORDER BY o.\"createdAt\" LIMIT 1")"
  [[ -n "$ORG_ID" ]] || fail "no organization owned by ${OWNER_EMAIL}"
  SPACE_ID="$(db_value '<SPACE_ID>' "SELECT id FROM spaces WHERE \"organizationId\" = $(sql_str "$ORG_ID") AND \"isDefault\" AND \"deletingAt\" IS NULL ORDER BY \"createdAt\" LIMIT 1")"
  [[ -n "$SPACE_ID" ]] || fail "organization ${ORG_ID} has no default Space"
}

# bot_sql <name> <description> <instructions template> <color>: idempotent bot + home thread.
bot_sql() {
  local name="$1" description="$2" instructions color="$4"
  instructions="$(render "$3" "AGENCY=${AGENCY_NAME}")"
  cat <<EOF
INSERT INTO bots (id, "spaceId", "userId", name, description, instructions, color,
                  "conversationMode", "memoryScope", "disabledBuiltinTools", "position", "updatedAt")
SELECT 'c' || substr(md5(random()::text || clock_timestamp()::text), 1, 24),
       $(sql_str "$SPACE_ID"), $(sql_str "$USER_ID"), $(sql_str "$name"), $(sql_str "$description"),
       $(sql_str "$instructions"),
       $(sql_str "$color"), 'private', 'isolated', $(sql_text_array "$DISABLED_TOOLS"),
       COALESCE((SELECT max("position") + 1 FROM bots WHERE "spaceId" = $(sql_str "$SPACE_ID")), 0), now()
WHERE NOT EXISTS (SELECT 1 FROM bots WHERE "spaceId" = $(sql_str "$SPACE_ID") AND name = $(sql_str "$name") AND "archivedAt" IS NULL);

INSERT INTO threads (id, "spaceId", "botId", "userId")
SELECT 'c' || substr(md5(random()::text || clock_timestamp()::text), 1, 24), b."spaceId", b.id, $(sql_str "$USER_ID")
FROM bots b
WHERE b."spaceId" = $(sql_str "$SPACE_ID") AND b.name = $(sql_str "$name") AND b."archivedAt" IS NULL
  AND NOT EXISTS (SELECT 1 FROM threads t WHERE t."botId" = b.id);
EOF
}

write_seed_sql() {
  local next_run prompt
  SEED_FILE="${DIR}/seed.sql"
  next_run="$(helper next-cron "$ROUTINE_CRON" "$AGENCY_TIMEZONE")"
  prompt="$(render "${TEMPLATES}/operaciones-routine.txt" "AGENCY=${AGENCY_NAME}")"
  write_file "$SEED_FILE" 0600 <<EOF
-- Seed for agency ${SLUG}, generated by provision-agency.sh. Safe to run again.
BEGIN;

UPDATE organization SET name = $(sql_str "$AGENCY_NAME") WHERE id = $(sql_str "$ORG_ID");
UPDATE spaces SET name = $(sql_str "$AGENCY_NAME"), "enrollOrganizationMembers" = true WHERE id = $(sql_str "$SPACE_ID");

$(bot_sql "Chief" "Asistente de ${AGENCY_NAME}: responde con los datos de JEFA." "${TEMPLATES}/chief-instructions.txt" "#00C972")
$(bot_sql "Operaciones" "Reuniones de ${AGENCY_NAME}: brief antes, resumen y tareas después." "${TEMPLATES}/operaciones-instructions.txt" "#2A92FE")

-- threadId is NULL, as the app leaves it for a routine made outside a chat: a private bot's routine
-- finds its member's own chat when it runs. nextRunAt is timestamp without time zone, so the UTC
-- instant is converted explicitly and the session TimeZone plays no part.
INSERT INTO routines (id, "spaceId", "botId", "userId", "threadId", name, prompt, crons, timezone,
                      active, notify, "inChat", "sendToMessagingApp", "rememberItems",
                      "eventFilters", "spaceEvents", "nextRunAt", "updatedAt")
SELECT 'c' || substr(md5(random()::text || clock_timestamp()::text), 1, 24), b."spaceId", b.id, $(sql_str "$USER_ID"), NULL,
       $(sql_str "$ROUTINE_NAME"), $(sql_str "$prompt"), $(sql_text_array "$ROUTINE_CRON"), $(sql_str "$AGENCY_TIMEZONE"),
       true, true, false, false, true, '{}'::jsonb, '[]'::jsonb, ($(sql_str "$next_run")::timestamptz AT TIME ZONE 'UTC'), now()
FROM bots b
WHERE b."spaceId" = $(sql_str "$SPACE_ID") AND b.name = 'Operaciones' AND b."archivedAt" IS NULL
  AND NOT EXISTS (SELECT 1 FROM routines r WHERE r."botId" = b.id AND r.name = $(sql_str "$ROUTINE_NAME"));

COMMIT;
EOF
}

seed_database() {
  local argv=()
  write_seed_sql
  mapfile -t argv < <(psql_argv)
  run_stdin "$SEED_FILE" "${argv[@]}"
}

install_plugins() {
  run "${COMPOSE[@]}" exec -T api node dist/cli/install-default-plugins.js --user "$USER_ID" --space "$SPACE_ID"
  db_exec "UPDATE mcp_servers SET \"allBots\" = true WHERE \"spaceId\" = $(sql_str "$SPACE_ID") AND \"userId\" = $(sql_str "$USER_ID") AND NOT \"allBots\""
}

write_caddy_site() {
  local icons="" icon_files=() file
  for file in favicon.ico favicon.png favicon-16x16.png favicon-32x32.png apple-touch-icon.png icon-192.png icon-512.png site.webmanifest; do
    [[ -f "${BRAND_DIR}/${file}" ]] && icon_files+=("/${file}")
  done
  if ((${#icon_files[@]})); then
    icons=$'\t@icons path '"${icon_files[*]}"$'\n\thandle @icons {\n\t\troot * '"${BRAND_DIR}"$'\n\t\tfile_server\n\t}\n'
  elif [[ -d "$BRAND_DIR" ]]; then
    note "no icons in ${BRAND_DIR}; the app's own favicons are served"
  else
    warn "BRAND_DIR ${BRAND_DIR} does not exist; the app's own favicons are served. Set BRAND_DIR in ${GLOBAL_ENV}"
  fi
  render "${TEMPLATES}/site.caddy" "SLUG=${SLUG}" "PUBLIC_HOST=${PUBLIC_HOST}" "WEB_PORT=${WEB_PORT}" "ICONS_BLOCK=${icons}" \
    | write_file "$SITE_FILE" 0644
  reload_caddy
}

reload_caddy() {
  if $DRY_RUN || command -v caddy >/dev/null; then
    run caddy validate --config "$CADDYFILE"
  fi
  run systemctl reload caddy
}

# regex_escape <text>: the text as a literal inside an extended regular expression.
regex_escape() { printf '%s' "$1" | sed -E 's/[][\\.^$*+?(){}|]/\\&/g'; }

# check_caddy_import: without `import sites/*.caddy` in the main Caddyfile no site file is read and
# the instance is never published, so stop before anything is written.
check_caddy_import() {
  local sites
  if [[ "$(dirname "$CADDY_SITES_DIR")" == "$(dirname "$CADDYFILE")" ]]; then
    sites="$(basename "$CADDY_SITES_DIR")"
  else
    sites="$CADDY_SITES_DIR"
  fi
  if [[ ! -f "$CADDYFILE" ]]; then
    $DRY_RUN || fail "${CADDYFILE} not found; install Caddy and add this line to it: import ${sites}/*.caddy"
    warn "${CADDYFILE} not found on this machine; a real run needs it with the line: import ${sites}/*.caddy"
    return
  fi
  grep -Eq "^[[:space:]]*import[[:space:]]+$(regex_escape "$sites")/\\*\\.caddy([[:space:]]|$)" "$CADDYFILE" \
    || fail "${CADDYFILE} does not import the site files, so https://<slug>.${BASE_DOMAIN} would never be served. Add this line to it (at the top level, outside any site block) and run \`systemctl reload caddy\`:
    import ${sites}/*.caddy"
}

cmd_add() {
  [[ -n "$BASE_DOMAIN" ]] || fail "set BASE_DOMAIN in ${GLOBAL_ENV} (e.g. BASE_DOMAIN=agents.hirejefa.com)"
  check_caddy_import
  set_instance "$1"
  if [[ ! -f "$INPUT_FILE" ]]; then
    render "${TEMPLATES}/agency.env.example" "SLUG=${SLUG}" | write_file "$INPUT_FILE" 0600
    say "Wrote ${INPUT_FILE}. Fill it in, then run again: provision-agency.sh add ${SLUG}"
    exit 2
  fi
  PUBLIC_HOST=""
  load_kv "$INPUT_FILE"
  require_input
  PUBLIC_HOST="${PUBLIC_HOST:-${SLUG}.${BASE_DOMAIN}}"
  ensure_root_dirs
  allocate_ports
  registry_put provisioning
  ENROLLMENT_ORG_ID="$(env_get AUTH_ENROLLMENT_ORGANIZATION_ID "$ENV_FILE")"

  note "1/7 files for ${PROJECT} in ${DIR} (web 127.0.0.1:${WEB_PORT}, api 127.0.0.1:${API_PORT})"
  write_instance_files
  write_env

  note "2/7 image, migrations, services"
  ensure_image
  migrate_and_start ""

  note "3/7 owner account ${OWNER_EMAIL}"
  ensure_owner
  find_org_and_space
  note "owner ${USER_ID}, organization ${ORG_ID}, default Space ${SPACE_ID}"

  note "4/7 names, enrollment flag, bots and routine"
  seed_database

  if [[ "$ENROLLMENT_ORG_ID" != "$ORG_ID" ]]; then
    note "5/7 AUTH_ENROLLMENT_ORGANIZATION_ID=${ORG_ID}; recreating the API"
    ENROLLMENT_ORG_ID="$ORG_ID"
    write_env
    run "${COMPOSE[@]}" up -d --no-deps --wait api
  else
    note "5/7 enrollment organization already set"
  fi

  note "6/7 default plugin for the owner"
  install_plugins

  note "7/7 Caddy site and registry"
  write_caddy_site
  registry_put ready
  say "Done: https://${PUBLIC_HOST} (project ${PROJECT}, web port ${WEB_PORT})."
  say "DNS for ${PUBLIC_HOST} must point at this host; Caddy fetches the certificate on first request."
}

# --- update-all -------------------------------------------------------------------------------

cmd_update_all() {
  local tag="" slug deployed api_port skipped=()
  while (($#)); do
    case "$1" in
      --tag)
        tag="${2:?--tag needs a value}"
        shift 2
        ;;
      *) fail "unknown update-all option: $1" ;;
    esac
  done
  [[ -z "$tag" ]] || RAKAZO_IMAGE_TAG="$tag"
  ensure_image
  while IFS= read -r slug; do
    [[ -n "$slug" ]] || continue
    set_instance "$slug"
    if [[ ! -f "$ENV_FILE" ]]; then
      note "skipping ${slug}: no ${ENV_FILE}"
      continue
    fi
    note "updating ${PROJECT} to ${RAKAZO_IMAGE}:${RAKAZO_IMAGE_TAG}"
    # The migrate step must know which migrations the running release shipped with. Without the
    # api container that list is unknown, and an empty list would make migrate treat the database
    # as new, so such an instance is left as it is.
    if ! $DRY_RUN && ! api_running; then
      warn "skipping ${slug}: its api container is not running, so the deployed migrations are unknown. Start it (${COMPOSE[*]} up -d api) and run update-all again"
      skipped+=("$slug")
      continue
    fi
    deployed="$(deployed_migrations)"
    if [[ -z "$deployed" ]]; then
      warn "skipping ${slug}: the running api lists no migrations under /app/packages/db/prisma/migrations"
      skipped+=("$slug")
      continue
    fi
    run install -m 0644 "$COMPOSE_SRC" "$COMPOSE_FILE"
    run install -m 0644 "${TEMPLATES}/docker-compose.override.yml" "$OVERRIDE_FILE"
    run sed -i "s|^RAKAZO_IMAGE_TAG=.*|RAKAZO_IMAGE_TAG=${RAKAZO_IMAGE_TAG}|" "$ENV_FILE"
    migrate_and_start "$deployed"
    api_port="$(env_get RAKAZO_API_PORT "$ENV_FILE")"
    run curl -fsS -o /dev/null "http://127.0.0.1:${api_port:-3100}/health"
  done < <(helper registry-slugs "$REGISTRY")
  if ((${#skipped[@]})); then
    fail "not updated: ${skipped[*]} (see the warnings above); every other instance runs ${RAKAZO_IMAGE}:${RAKAZO_IMAGE_TAG}"
  fi
  say "All instances updated to ${RAKAZO_IMAGE}:${RAKAZO_IMAGE_TAG}."
}

# --- remove -------------------------------------------------------------------------------

cmd_remove() {
  local purge=false stamp volume archive
  set_instance "${1:?remove needs a slug}"
  shift
  while (($#)); do
    case "$1" in
      --purge) purge=true ;;
      *) fail "unknown remove option: $1" ;;
    esac
    shift
  done
  if ! helper registry-get "$REGISTRY" "$SLUG" >/dev/null 2>&1 && [[ ! -d "$DIR" ]]; then
    fail "unknown agency ${SLUG}"
  fi
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  archive="${ARCHIVE_DIR}/${SLUG}-${stamp}"
  note "stopping ${PROJECT}"
  if [[ -f "$ENV_FILE" ]]; then run "${COMPOSE[@]}" down; fi
  if $DRY_RUN || [[ -f "$SITE_FILE" ]]; then
    run rm -f "$SITE_FILE"
    reload_caddy
  fi
  ensure_root_dirs
  run install -d -m 0700 "$archive"
  for volume in pgdata appdata; do
    # Only a volume that exists is archived: `docker run -v` would otherwise create an empty one
    # and the archive would look like a backup. tar from a throwaway container: the volumes belong
    # to Docker, not the host filesystem.
    if $DRY_RUN; then
      note "a real run archives ${PROJECT}_${volume} only if docker volume inspect finds it"
    elif ! docker volume inspect "${PROJECT}_${volume}" >/dev/null 2>&1; then
      warn "volume ${PROJECT}_${volume} does not exist; nothing to archive for ${volume}"
      continue
    fi
    run docker run --rm -v "${PROJECT}_${volume}:/data:ro" -v "${archive}:/backup" \
      busybox:1 tar czf "/backup/${volume}.tgz" -C /data .
    run chmod 0600 "${archive}/${volume}.tgz"
  done
  if [[ -d "$DIR" ]]; then run cp -a "$DIR" "${archive}/config"; fi
  run python3 -I "$HELPER" registry-del "$REGISTRY" "$SLUG"
  if $purge; then
    note "purging volumes and files of ${PROJECT}"
    if [[ -f "$ENV_FILE" ]]; then run "${COMPOSE[@]}" down -v --remove-orphans; fi
    run rm -rf "$DIR"
    say "Removed ${SLUG}; archive at ${archive}."
  else
    say "Stopped ${SLUG}; volumes kept, archive at ${archive}. Run with --purge to delete the volumes and ${DIR}."
  fi
}

# --- main ---------------------------------------------------------------------------------

usage() {
  sed -n '2,14p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
  exit "${1:-2}"
}

main() {
  local args=() arg
  for arg in "$@"; do
    case "$arg" in
      --dry-run) DRY_RUN=true ;;
      -h | --help) usage 0 ;;
      *) args+=("$arg") ;;
    esac
  done
  ((${#args[@]})) || usage
  set -- "${args[@]}"
  for arg in python3 openssl; do
    command -v "$arg" >/dev/null || fail "${arg} is required"
  done
  load_kv "$GLOBAL_ENV"
  if [[ "$1" == list ]]; then
    helper registry-list "$REGISTRY"
    return
  fi
  if ! command -v docker >/dev/null; then
    $DRY_RUN || fail "docker is required"
    note "dry run without docker: image and container checks are skipped"
  fi
  if $DRY_RUN; then note "DRY RUN: nothing below is executed or written"; fi
  case "$1" in
    add) cmd_add "${2:?add needs a slug}" ;;
    update-all)
      shift
      cmd_update_all "$@"
      ;;
    remove)
      shift
      cmd_remove "$@"
      ;;
    *) usage ;;
  esac
}

main "$@"
