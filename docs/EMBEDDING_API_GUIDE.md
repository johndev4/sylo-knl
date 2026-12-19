# Embedding Worker Setup

Sylo processes embeddings after a document is saved. The optional `pg_cron`
worker calls `POST /api/embed-pending` once per minute as a fallback for pending
chunks. The worker URL and bearer token are read from that database's Supabase
Vault.

## Configure the Worker

1. Set `CRON_SECRET` in the Next.js app environment (`.env.local` locally,
   `.env` for [Docker Compose](DOCKER_SETUP.md), or your hosting provider's
   environment settings). Generate a random value, for example with
   `openssl rand -hex 32`.

2. Open Supabase Studio for the database where the worker should run. For local
   Supabase, Studio is at `http://localhost:54323`; for a hosted project, use
   that project's dashboard. In **Database > Vault**, create these secrets:

   | Name                    | Value                                                                            |
   | ----------------------- | -------------------------------------------------------------------------------- |
   | `embed_worker_base_url` | The app's base URL, reachable from Postgres; do not include `/api/embed-pending` |
   | `cron_secret`           | The exact `CRON_SECRET` value set in the app environment                         |

   For local Supabase with the app running on your machine, use
   `http://host.docker.internal:3000` as the base URL. For hosted or
   self-hosted deployments, use the public app URL or an address reachable on
   the shared network. Avoid `localhost` unless Postgres and the app share the
   same network namespace.

3. Apply migrations normally. For local development, run
   `supabase migration up`; for a linked hosted project, run
   `supabase db push --remote`. The `[db.vault]` block in
   `supabase/config.toml` is optional and remains commented out by default, so
   migrations do not need local secret values. If you opt into that block, it
   can sync environment values during database initialization/reset; do not use
   it to manage hosted production secrets.

Vault values are per database. Set them separately in local Studio and in each
hosted or self-hosted Supabase project where you enable this fallback worker.
When rotating `CRON_SECRET`, update both the app environment and the matching
Vault secret.

## Test and Verify

With the app running, send a manual request. The app server must have
`CRON_SECRET` set to the same value used by the request.

### Windows (PowerShell)

```powershell
$env:CRON_SECRET = (Get-Content .env.local | Select-String '^CRON_SECRET=' | ForEach-Object { $_.Line.Split('=', 2)[1].Trim('"') })

Invoke-RestMethod -Method Post `
  -Uri "http://localhost:3000/api/embed-pending" `
  -Headers @{ Authorization = "Bearer $env:CRON_SECRET" }
```

### Linux and macOS (bash or zsh)

Run this from the project folder that contains `.env.local`:

```bash
export CRON_SECRET=$(grep '^CRON_SECRET=' .env.local | cut -d= -f2- | tr -d '"')

curl -X POST "http://localhost:3000/api/embed-pending" \
  -H "Authorization: Bearer $CRON_SECRET"
```

A successful response has this shape:

```json
{ "processed": 5 }
```

The count is the number of chunks embedded in that invocation. It can be `0`
when no pending or recoverable failed chunks exist.

The route returns:

- `200` with `{"processed": count}` on success.
- `401 Unauthorized` when the bearer token does not match `CRON_SECRET`.
- `429` when the embedding provider rate-limits the request; the selected
  chunks remain pending for a later invocation.
- `500` for a missing app-side `CRON_SECRET`, database errors, or other
  embedding failures.

To confirm that a shell variable is present without printing its value:

```bash
if [ -n "$CRON_SECRET" ]; then echo "CRON_SECRET is set"; else echo "CRON_SECRET is not set"; fi
```

In Studio's SQL Editor, check that the cron job is registered and inspect recent
HTTP responses:

```sql
SELECT jobname, schedule, active
FROM cron.job
WHERE jobname = 'embedding-worker';

SELECT status_code, error_msg, content, created
FROM net._http_response
ORDER BY created DESC
LIMIT 5;
```

The endpoint selects up to 5 pending chunks, ordered by creation time and chunk
index. If no pending chunks exist, it selects up to 5 failed chunks for
self-healing. A failed chunk is not selected while pending chunks remain.

For self-hosting, make sure the database can reach the application URL and
configure the Vault secrets in the Studio instance attached to that database.
