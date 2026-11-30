# Host the friend pilot

Run the pilot on the host that runs the inference gateway, PostgreSQL, and the
GPU runner client. This package uses one Next.js build, three service accounts,
and a loopback Caddy origin for Cloudflare Tunnel. Caddy serves the landing
page from `apps/site` and the portal at `/login` on the canonical hostname.

| Endpoint | Listener | Access |
| --- | --- | --- |
| Website and portal | `127.0.0.1:18308` | Tunnel to the canonical and legacy HTTPS hostnames |
| Member and organizer app | `127.0.0.1:18300` | Through the Caddy origin |
| Inference operator console | `127.0.0.1:18301` | SSH port forward, then HTTP Basic |
| Cohort worker | None | Local systemd service under the gateway operator account |

The canonical hostname serves organizer sign-in, member access, and
cohort signup, confirmation, access, and status pages. The app checks the
signed organizer session for organizer actions and scopes them to that
organizer. The legacy hostname still serves previously shared `/pilot` URLs
and keeps their browser receipts on that hostname. The operator console,
runner control, and key-management commands stay on the host. Use the existing
inference API ingress for member requests.

## Prepare the host

Use an approved release in `/opt/tabehodai`. Build with Node.js 22 or newer.
Install Node on `/usr/local/bin:/usr/bin:/bin` so each service account can run
it without a login shell. Install Caddy 2.10 or newer at `/usr/bin/caddy` and
the client tools for the existing PostgreSQL server.

```sh
cd /opt/tabehodai/apps/portal
env PATH=/usr/local/bin:/usr/bin:/bin node --version
npm ci
NEXT_TELEMETRY_DISABLED=1 npm run build
cd /opt/tabehodai
```

Make the release readable by the service accounts and writable only by the
deployment account. Keep runtime configuration out of the checkout and build.
Create dedicated system accounts if they are missing.

```sh
sudo useradd --system --no-create-home --shell /usr/sbin/nologin tabehodai-web
sudo useradd --system --no-create-home --shell /usr/sbin/nologin tabehodai-operator
```

Use the host account authorized to manage cohort keys as the worker service
account. The installed `inference-gateway-key` wrapper must support
`ensure-cohort <slug> --expires-at <UTC timestamp>` and `revoke-cohort <slug>`
under the restricted sudo policy for that account. `--expires-at` sets an
absolute access deadline. The worker supplies it automatically, including for
the short-lived readiness probe. The gateway writes key files in that
account's private home directory. Provision this host access once before
sharing any invites.

The companion release must include the `swift-flash-next-cohort` model route,
private cohort discovery, and runner support for cohort-owned leases and
one-use allowances. `gpu-run-promoted` runs the CLI from the standard
management-plane installation. Configure its Python interpreter with the
installed `nats-py` dependency in `worker.env`. For a different installation,
set `TABEHODAI_PILOT_GPU_RUN` to the absolute path of an executable `gpu-run`.

Check `/health/readiness` on the installed gateway's loopback origin and
`/inference/targets` on the configured private runner discovery origin.
Discovery can report `inference_offline` with HTTP 503 before any serving
target is available. Use the installed service settings for all private
origins and PostgreSQL endpoints.

## Install the database schemas

Use the existing PostgreSQL server. Install the usage projection in the
existing `inference_gateway` database after LiteLLM creates its tables.
Create a separate database named `tabehodai_cohort` for pilot state. Run these
commands as an authorized DBA with the connection settings for the existing
server.

```sh
psql -X -d inference_gateway -f apps/portal/sql/install.sql
createdb tabehodai_cohort
psql -X -d tabehodai_cohort -f control/cohorts/install.sql
```

In the gateway database, use the existing portal setup to enable the two
runtime logins `tabehodai_portal_member` and `tabehodai_portal_operator`.
Each gets a distinct password via psql's `\password` prompt.
[Portal database setup](../../apps/portal/README.md#grant-database-access)

In the new pilot database, create two service logins and grant the
corresponding SQL installer roles. Run this once from psql as the DBA.

```sql
CREATE ROLE tabehodai_cohort_web_login LOGIN IN ROLE tabehodai_cohort_web;
CREATE ROLE tabehodai_cohort_worker_login LOGIN IN ROLE tabehodai_cohort_worker;
REVOKE CONNECT ON DATABASE tabehodai_cohort FROM PUBLIC;
GRANT CONNECT ON DATABASE tabehodai_cohort
  TO tabehodai_cohort_web_login, tabehodai_cohort_worker_login;
ALTER ROLE tabehodai_cohort_web_login IN DATABASE tabehodai_cohort
  SET log_parameter_max_length = 0;
ALTER ROLE tabehodai_cohort_web_login IN DATABASE tabehodai_cohort
  SET log_parameter_max_length_on_error = 0;
ALTER ROLE tabehodai_cohort_worker_login IN DATABASE tabehodai_cohort
  SET log_parameter_max_length = 0;
ALTER ROLE tabehodai_cohort_worker_login IN DATABASE tabehodai_cohort
  SET log_parameter_max_length_on_error = 0;
\password tabehodai_cohort_web_login
\password tabehodai_cohort_worker_login
```

Keep the installer roles as `NOLOGIN`. Scope each login to its database in
the host's PostgreSQL access policy. Back up the pilot database and its
credential encryption key under the site's existing backup policy. Review
the cohort offer setup before enabling signups. The installer starts with an
empty offer table. Configure the offer for `swift-flash-next-cohort` with
capacity and durations the runner can support.
[Friend pilot runbook](../../docs/runbooks/friend-pilot.md)

## Fill in service configuration

Install the four units and the Caddy origin configuration. Copy the examples
to a private service configuration directory before editing.

```sh
sudo install -d -m 0755 /etc/tabehodai-cohort
sudo install -m 0644 infra/cohort-pilot/systemd/*.service /etc/systemd/system/
sudo install -m 0644 infra/cohort-pilot/Caddyfile /etc/tabehodai-cohort/Caddyfile
sudo install -m 0600 infra/cohort-pilot/ingress.env.example /etc/tabehodai-cohort/ingress.env
sudo install -m 0600 infra/cohort-pilot/web.env.example /etc/tabehodai-cohort/web.env
sudo install -m 0600 infra/cohort-pilot/operator.env.example /etc/tabehodai-cohort/operator.env
sudo install -m 0600 infra/cohort-pilot/worker.env.example /etc/tabehodai-cohort/worker.env
```

These commands are for first installation. Edit the installed files in place
to preserve credentials on later releases. Use root-owned files with mode
`0600`. The examples use systemd environment-file syntax. Quote JSON values
as a single-quoted string. Percent-encode reserved characters in database
credentials when using PostgreSQL URLs.

- Set `TABEHODAI_PUBLIC_HOST` and `TABEHODAI_PILOT_HOST` in `ingress.env` to
  the canonical and legacy hostnames. Set `TABEHODAI_PORTAL_ORIGIN` in
  `web.env` and `worker.env` to the live HTTPS origin used to issue links.
  During a move from a live legacy hostname, keep that origin in both files
  and set `TABEHODAI_PORTAL_LEGACY_ORIGIN` in `web.env` to the new origin
  while verifying the new route. For a fresh installation with the canonical
  hostname live, use the canonical origin in both files and set
  `TABEHODAI_PORTAL_LEGACY_ORIGIN` to the exact legacy HTTPS origin.
  Set `TABEHODAI_API_ORIGIN` in both files to the existing public inference
  API origin. Fill in the private discovery origin in `web.env` and
  `operator.env`.
- Fill in the two existing gateway database logins and the two new pilot
  logins where the examples name them. The public web process gets only its
  own gateway usage projection and pilot web credentials.
- Organizers can create an account on the sign-in page. Keep existing
  entries in `TABEHODAI_PILOT_ORGANIZERS` to preserve their sign-in and cohort
  access. The optional JSON map pairs organizer IDs with lowercase
  SHA-256 digests of distinct high-entropy passwords. Reserve the `acct-`
  prefix for generated account owners. Give the gateway operator a separate
  high-entropy password and set its digest in
  `operator.env`. [Digest instructions](../../apps/portal/README.md#run-the-portal)
- Generate three independent 32-byte random values encoded as 64 lowercase
  hex characters. Put the session key in `web.env` and the link secret in
  `worker.env`. Put the same credential encryption key in both files. Store
  the values in the operator's secret manager.
- Fill in `worker.env` with an authorized SMTP relay and verified From
  address. Use `implicit` for TLS on connect or `starttls` for a relay that
  upgrades the connection. Set both SMTP auth fields for an authenticated
  relay. Keep relay credentials and GPU runner client credentials in the
  worker environment file. Set `GPU_RUNNER_NATS_PYTHON` to the absolute path
  of the runner client interpreter for `gpu-run-promoted`.
- Keep `TABEHODAI_PILOT_ALLOW_LAUNCH=no` during installation and mail checks.
  A paid launch requires an explicit `yes`, the runner owner matching the
  authorized organizer ID, a private approved allowance ID, and the worker's
  hourly and total price ceilings. The worker requires recovery configuration
  even with launch disabled. The allowance controls the provider lease
  independently.
  Set the readiness timeout from 15 to 21,600 seconds and teardown grace from
  1 to 3,600 seconds. Check that the offer duration plus readiness and teardown
  time fit inside the allowance and the runner's nightly cutoff. Leave launch
  disabled until this configuration has separate operator authorization.
  Keep the owner, allowance ID, and credentials available through teardown.

Stage the private one-use allowance on the runner before the organizer
shares the signup link. Set a seat limit that covers the cohort. The worker
handles every seat under that allowance after enrollment closes. Set
`pilot_worker_user`, `pilot_owner`, and `pilot_allowance_id` to the configured
account, organizer ID, and allowance ID in the shell. The
following check uses the worker's service credentials and reports the staged
offer without launching. Use the executable from `TABEHODAI_PILOT_GPU_RUN`
if you changed it.

```sh
sudo systemd-run --wait --pipe --collect --property="User=$pilot_worker_user" \
  --property=EnvironmentFile=/etc/tabehodai-cohort/worker.env \
  /opt/tabehodai/infra/cohort-pilot/gpu-run-promoted --timeout 15 cohort offer \
  --owner "$pilot_owner" --allowance-id "$pilot_allowance_id"
```

Check for an available offer with the intended model, seat count, and lease
bounds. Keep the allowance in the runner's private state directory.

## Verify the local services

Run the config checks before starting the services. Start the worker only
after its environment file is complete and launch is disabled. Set
`public_host` and `pilot_host` in the shell to the hostnames in `ingress.env`. Use the same
`pilot_worker_user` as the allowance check and start only one worker instance.
On an existing installation, restart the enabled services after changing the
release, units, or environment files so running processes load the changes.

```sh
sudo env TABEHODAI_PUBLIC_HOST="$public_host" TABEHODAI_PILOT_HOST="$pilot_host" /usr/bin/caddy validate \
  --adapter caddyfile --config /etc/tabehodai-cohort/Caddyfile
sudo systemd-analyze verify /etc/systemd/system/tabehodai-cohort-*.service
sudo systemctl daemon-reload
sudo systemctl enable --now tabehodai-cohort-web.service tabehodai-cohort-operator.service \
  tabehodai-cohort-ingress.service "tabehodai-cohort-worker@$pilot_worker_user.service"
curl --fail --silent --show-error --output /dev/null \
  -H "Host: $public_host" -H 'X-Forwarded-Proto: https' http://127.0.0.1:18308/login
curl --fail --silent --show-error --output /dev/null \
  -H "Host: $pilot_host" -H 'X-Forwarded-Proto: https' http://127.0.0.1:18308/pilot/join
curl --silent --output /dev/null --write-out '%{http_code}\n' \
  -H "Host: $public_host" -H 'X-Forwarded-Proto: https' http://127.0.0.1:18308/operator
curl --silent --output /dev/null --write-out '%{http_code}\n' \
  http://127.0.0.1:18301/operator
```

Expect successful sign-in and legacy join pages, public-origin 404 for `/operator`, and 401
with an authentication challenge on the private process. Open the private
console at `http://127.0.0.1:18301/operator` through
`ssh -N -L 18301:127.0.0.1:18301 portal-host` and sign in as `operator`.
Review service diagnostics through `journalctl`. Use the offline acceptance
test to verify signup, confirmation, claim, and cleanup against fixtures.
[Friend pilot acceptance](../../docs/runbooks/friend-pilot.md)

## Connect the HTTPS edge

After an approved ingress change, configure Cloudflare Tunnel to forward both
hostnames to `http://127.0.0.1:18308`. Preserve the incoming HTTP Host header
or set it to the corresponding hostname on each route. If the host uses management-plane
Terraform, promote the tunnel and DNS changes
through its existing release workflow.
[Cloudflare Tunnel origin parameters](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/origin-parameters/)

Keep the Caddy listener on loopback, reachable by the local Cloudflare Tunnel.
Caddy uses Cloudflare's `X-Forwarded-Proto` to redirect HTTP page requests to
HTTPS without their query string. It accepts public POST paths only over
HTTPS. The portal reads Cloudflare's `CF-Connecting-IP` from the tunnel
request. Keep the Cloudflare visitor IP header enabled.
[Cloudflare request headers](https://developers.cloudflare.com/fundamentals/reference/http-headers/)

The web service gives each client IP 30 requests per minute across
`POST /api/pilot` and `POST /api/member`. It uses a fixed window in one web
process and tracks up to 4,096 IPs per window. Excess requests get 429 and a
`Retry-After` header. A portal restart clears the counters. Caddy caps request
bodies, sets `no-store` on HTML and action responses, and serves only the
public paths. It keeps access logs and HTTP request error logs disabled.

Caddy accepts `POST /api/stripe/webhook` over HTTPS on both portal hostnames
and caps the webhook body at 64 KiB. The portal verifies Stripe's signature
before processing any configured sandbox events.
[Stripe sandbox setup](../../docs/runbooks/friend-pilot.md#try-stripe-checkout-in-a-sandbox)

After building the portal, run `node --experimental-strip-types --test test/pilot-ingress.mjs`
from `apps/portal` to test these controls with local Caddy and Next.js
processes.

Verify both HTTPS hosts and the private operator boundary before sharing new
links. Once the canonical hostname serves the Next.js portal over public HTTPS,
set `TABEHODAI_PORTAL_ORIGIN` in `web.env` and `worker.env` to the canonical
origin. Set `TABEHODAI_PORTAL_LEGACY_ORIGIN` in `web.env` to the legacy origin
and restart the web and worker services through the release workflow.
Keep the legacy host available through the lifetime of the old links and browser receipts.
