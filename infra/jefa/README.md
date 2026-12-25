# JEFA agents: one instance per agency

`provision-agency.sh` stands up, updates and removes JEFA-agents instances on one Linux box with
Docker and Caddy. Every agency gets its own copy of the stack (Compose project `jefa-<slug>`), its own
Postgres volume, `.env`, theme and loopback web port, published as `https://<slug>.<BASE_DOMAIN>`.
All instances run the same image, `jefa/rakazo-app:jefa`, built from this fork.

```
provision-agency.sh [--dry-run] list
provision-agency.sh [--dry-run] add <slug>
provision-agency.sh [--dry-run] update-all [--tag <image tag>]
provision-agency.sh [--dry-run] remove <slug> [--purge]
```

`--dry-run` prints every command and every generated file and changes nothing. Run it first.

## Host requirements (once)

- Docker with Compose v2, `python3` (3.9+), `openssl`, `curl`; Caddy as a systemd service.
- The fork checked out on the box (this directory is used in place; the compose file is copied from
  `../compose/docker-compose.images.yml`) and the image built:
  `docker build -f infra/compose/Dockerfile -t jefa/rakazo-app:jefa .`
- `/opt/jefa/jefa.env` with at least `BASE_DOMAIN=agents.example.com`. Optional overrides:
  `RAKAZO_IMAGE`, `RAKAZO_IMAGE_TAG`, `BRAND_DIR` (default `/opt/jefa/brand`), `CADDY_SITES_DIR`
  (default `/etc/caddy/sites`), `CADDYFILE`, `OIDC_ISSUER`, `DEFAULT_PLUGINS`, `RATE_PROMPT_URL`,
  `INTEGRATIONS_CATALOG_URL`. `JEFA_ROOT` (env var) moves `/opt/jefa` elsewhere.
- The main `/etc/caddy/Caddyfile` must contain `import sites/*.caddy`, and `/etc/caddy/sites` must
  exist. Caddy gets a certificate per host, so `*.<BASE_DOMAIN>` (or each host) must resolve to the box.
- Optional `BRAND_DIR` with `favicon.ico`, `favicon.png`, `apple-touch-icon.png`, `icon-192.png`,
  `icon-512.png`, `site.webmanifest`: the ones present are served by Caddy instead of the app's. The
  `caddy` user needs read access to that directory.

## Add an agency

1. `provision-agency.sh add <slug>` writes `/opt/jefa/agencies/<slug>/agency.env` from
   `templates/agency.env.example` and stops. Fill it in (brand name, JEFA agency id, timezone, owner
   email, OIDC client, Resend key, DeepSeek key, Vexa URL and key). Secrets live only in that file.
2. `provision-agency.sh --dry-run add <slug>`, read the output.
3. `provision-agency.sh add <slug>`. It does, in order:
   - allocates index `n` from `/opt/jefa/agencies.json` (web `5173+10n`, API `3100+10n`, both on
     127.0.0.1), copies the compose file, the theme override and `templates/theme.json`, and writes
     `.env` with fresh secrets (existing secrets are kept on re-runs);
   - runs migrations (`run --rm migrate` with `RAKAZO_DEPLOYED_MIGRATIONS=`) and starts
     api, worker, web and supervisor; the updater profile is not used;
   - creates the owner with `bootstrap-owner.js` (verified password account plus personal
     organization, no email round-trip). Without `OWNER_PASSWORD` a password is generated into
     `owner-password.txt` (0600): hand it over, then delete the file. The owner can also sign in with
     JEFA (OIDC) on the same email;
   - seeds the database over `psql` in the postgres container (`seed.sql` is kept in the agency
     directory): renames the organization and its default Space to the agency, sets
     `enrollOrganizationMembers`, creates the Chief and Operaciones bots (private, isolated memory,
     computer/browser/shell/media tools disabled) with their home threads, and the Operaciones
     routine `*/15 8-20 * * 1-5` in the agency timezone. Instructions come from
     `templates/*-instructions.txt` with `{{AGENCY}}` replaced;
   - writes `AUTH_ENROLLMENT_ORGANIZATION_ID` and recreates the API;
   - installs the default plugin for the owner in that Space (`install-default-plugins.js`) and marks
     the resulting servers `allBots`;
   - writes `/etc/caddy/sites/<slug>.caddy`, validates and reloads Caddy, updates the registry.

Re-running `add` is safe: it rewrites `.env` from the inputs (keeping secrets), skips the owner, bots,
threads and routine that already exist, and keeps the port. Edit `agency.env` and run `add` again to
change inputs; edit `theme/theme.json` directly (it is never overwritten).

## Update every instance

Build or pull the new image, then `provision-agency.sh update-all [--tag <tag>]`. For each registered
agency it refreshes the compose and override files from the checkout, sets `RAKAZO_IMAGE_TAG`, runs
migrations with the running API's migration list as `RAKAZO_DEPLOYED_MIGRATIONS`, recreates api,
worker, web and supervisor (`up -d --wait`) and checks `/health` on the API port. Instances are
updated one after another; a failure stops the loop at that agency.

## Remove an agency

`provision-agency.sh remove <slug>` stops the project, deletes its Caddy site, archives `pgdata` and
`appdata` as tarballs plus the config directory under `/opt/jefa/archive/<slug>-<stamp>/`, and drops
the registry entry. Volumes and `/opt/jefa/agencies/<slug>` stay until `remove <slug> --purge`.

## Files

| Path | Purpose |
| --- | --- |
| `/opt/jefa/jefa.env` | shared settings (`BASE_DOMAIN`, image, brand dir) |
| `/opt/jefa/agencies.json` | registry: slug, index, ports, host, agency id, org/space/owner ids, dates |
| `/opt/jefa/agencies/<slug>/agency.env` | operator inputs and secrets (0600) |
| `/opt/jefa/agencies/<slug>/.env` | generated Compose environment (0600); back up `ENCRYPTION_KEY` |
| `/opt/jefa/agencies/<slug>/theme/theme.json` | the agency theme (default: JEFA colors) |
| `/opt/jefa/agencies/<slug>/seed.sql` | the last seed run, for inspection |
| `/etc/caddy/sites/<slug>.caddy` | the public site block |
| `templates/` | input template, theme, override, Caddy site, bot instructions, routine prompt |
| `jefa-helper.py` | registry edits and the first `nextRunAt` for the routine (run with `python3 -I`) |

Manual work on one instance: `docker compose --project-name jefa-<slug> --env-file
/opt/jefa/agencies/<slug>/.env -f .../docker-compose.images.yml -f .../docker-compose.override.yml ...`
from that agency's directory.
