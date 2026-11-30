# Pilot portal

Members use their existing inference key to check access, see recorded use over
the last seven UTC calendar days, and get the settings for their coding client.
The operator console shows the gateway roster, managed key status, and serving
availability. The operator issues and revokes keys from the gateway host.

The portal uses the existing [LiteLLM 1.101.2](https://github.com/BerriAI/litellm/releases/tag/v1.101.2) gateway and its PostgreSQL
database. Keep the two public inference routes in the gateway ingress as they
are. The portal needs no LiteLLM master key, relay credential, pod control
credential, or write access to inference data.

## Run the portal

Install Node.js 22 or newer and run the following from this directory.

```sh
npm ci
npm run build
```

Run the member portal and operator console as separate processes under distinct
unprivileged OS accounts. Give each account access only to its own credentials
and read-only access to the shared build. Serve the member portal over HTTPS
with an ingress that forwards to its loopback port. Keep the operator port
private and reach it through an SSH tunnel or a private HTTPS ingress.
Configure the ingress to bypass caching and to limit request rate, body size,
and time on `POST /api/member`. Allow at least 20 seconds for the portal to
respond. Keep request bodies and Authorization headers out of access and trace
logs.

Use a private environment file or your service manager's secret configuration.
These settings apply at runtime.

| Setting | Member process | Private operator process |
| --- | --- | --- |
| `TABEHODAI_ROLE` | `member` (default) | `operator` |
| `TABEHODAI_DATABASE_URL` | Connect as `tabehodai_portal_member` | Connect as `tabehodai_portal_operator` |
| `TABEHODAI_DISCOVERY_ORIGIN` | Private GPU runner origin | Same private origin |
| `TABEHODAI_PORTAL_ORIGIN` | Canonical browser origin, such as `https://tabehod.ai` | Unset |
| `TABEHODAI_PORTAL_LEGACY_ORIGIN` | Optional second HTTPS origin behind the Cloudflare ingress, including for existing links and browser receipts | Unset |
| `TABEHODAI_GATEWAY_ORIGIN` | Private gateway origin, such as `http://127.0.0.1:19440` | Unset |
| `TABEHODAI_API_ORIGIN` | Public API origin, such as `https://api.example.org` | Unset |
| `TABEHODAI_OPERATOR_PASSWORD_SHA256` | Unset | Lowercase hex SHA-256 of a unique random password |

Origins include a scheme and optional port. Leave paths such as `/v1` out
of the setting. The portal appends the known endpoint paths itself. Keep the
database, gateway and discovery connections on trusted private interfaces.
The companion stack binds PostgreSQL and LiteLLM to host loopback and binds
discovery to the management network. Ensure the process can reach these
private addresses from its namespace. Do not publish the discovery endpoint.
When access to the metrics service needs to be narrowed, use a private proxy
that forwards only `GET /inference/targets`.

Run `npm start -- --port 3000` for the member process and
`npm start -- --port 3001` for the private operator process, with their
respective settings. From another machine, run
`ssh -N -L 3001:127.0.0.1:3001 portal-host` to reach the operator console
at `http://127.0.0.1:3001/operator`. Sign in with the HTTP Basic username
`operator`. Use a password with at least 128 bits of random
entropy and store it in a password manager. To obtain the digest without
putting the password in your shell history, run the following in Bash.

```sh
read -rs -p 'Operator password: ' portal_operator_password
printf '\n'
printf %s "$portal_operator_password" | sha256sum
unset portal_operator_password
```

The member process returns 404 for the operator route. The operator process
checks credentials before it reads data and serves no member API.

## Grant database access

After LiteLLM creates its tables, an authorized database administrator runs
`psql -X -d inference_gateway -f sql/install.sql` using the database's private
connection. Reserve the three `tabehodai_portal_*` role names for this portal.
The script creates a non-login function owner and two roles that can each
execute one function. The portal roles have no direct access to LiteLLM
tables, the private view, or the other role's function. Preserve this
separation when setting login credentials. The member role suppresses bind
parameter values in PostgreSQL statement and error logs.

Use `\password tabehodai_portal_member` in psql to set a unique password,
then run `ALTER ROLE tabehodai_portal_member LOGIN;`. Do the same for
`tabehodai_portal_operator` with a separate password. Restrict these logins to
the existing gateway database and the portal's network addresses in the
database access policy. The portal DSN can use a service account's mode-0600
`.pgpass` file for password delivery. Keep the function owner as `NOLOGIN`.

The functions read columns from the pinned LiteLLM schema. Before upgrading
LiteLLM, verify the schema and rerun the portal integration tests against the
new version. Run the installer again if gateway maintenance replaces the
source tables or drops their grants.

## Invite a member

1. On the gateway host, choose a unique lowercase member ID and run
   `inference-gateway-key create friend-name` using the authorized operator
   account. The CLI saves the key in the companion installer's key owner's
   private `~/.config/inference-gateway/keys/friend-name.env` file.
2. Send the portal URL and deliver the `TABEHOD_API_KEY` value through an
   approved secret-sharing channel. The portal does not send invitations.
   Tell the member to keep the key in their client environment or secret
   store.
3. Reload the private roster and confirm the member's managed key is active.
   Have the member paste their key into the portal and check their access.
4. To remove access, run `inference-gateway-key revoke friend-name` on the
   gateway host. Reload the private console to confirm the key is inactive.
   A new portal check with the old key fails after revocation. To replace a
   key, revoke it and repeat the create and delivery steps.

## What the portal measures

The member portal verifies the managed key against the database and checks it
against LiteLLM's authenticated `GET /v1/models` route. It reads individual
concurrency from the key. For request and token rates, it reports the lower
configured cap when both the user and key have a cap. The shared four-request
cap and the 8,192-token output cap come from the companion relay configuration.
The gateway can reject calls when the limit is reached.

Usage comes from chat rows in LiteLLM's spend log for the exact key used to
check access. It covers the current UTC day and the previous six UTC days.
A replacement key starts its own reporting history. The portal reads counts
and token totals. It leaves prompts, responses, request metadata, and key
hashes out of the result. It stores no key or session in the browser. Clearing
a snapshot removes it from the current page. A new check reads current data.

Server status comes from the runner's private target discovery, which probes
the configured model on a candidate pod. A successful probe can coexist with
a busy gateway. The portal shows unknown status if it cannot reach or validate
discovery. A key check sends no chat completions and leaves cohort signups unchanged.

## Verify locally

Install PostgreSQL 18 and the Debian or Ubuntu `postgresql-common` package
for `pg_virtualenv`. Playwright needs Chromium and its system dependencies.
Run the following from the portal directory.

```sh
npm ci
npx playwright install chromium
npm run build
npm test
```

The test suite creates a disposable PostgreSQL cluster with a subset of the
LiteLLM 1.101.2 schema, runs the real SQL installer, and serves local
model-list and discovery fixtures. It drives both portal roles over HTTP
and checks the member and operator screens in Chromium. It uses fake keys
and sends no inference requests.

## Enable cohort signup

The member process serves the organizer workspace at `/login` when its
`TABEHODAI_COHORT_DATABASE_URL` is set. Use the `tabehodai_cohort_web` login for
that connection. Keep the existing read-only member and operator database
connections separate. Build the portal from a checkout that also contains
`control/cohorts/credentials.mjs`. Apply
[the cohort schema](../../control/cohorts/install.sql) before serving this
release. The installer can run again on an existing database.

Set these variables on the member process.

| Setting | Value |
| --- | --- |
| `TABEHODAI_COHORT_DATABASE_URL` | Private PostgreSQL connection for the cohort web role |
| `TABEHODAI_PILOT_ORGANIZERS` | Optional JSON map of configured organizer IDs to the lowercase hex SHA-256 digest of each password |
| `TABEHODAI_PILOT_SESSION_KEY` | 32 random bytes encoded as 64 lowercase hexadecimal characters |
| `TABEHODAI_PILOT_CREDENTIAL_KEY` | Separate 32-byte key encoded as lowercase hex that also configures the cohort worker |
| `TABEHODAI_PORTAL_ORIGIN` | Canonical browser origin over HTTPS. HTTP is supported on loopback for local testing. |
| `TABEHODAI_PORTAL_LEGACY_ORIGIN` | Optional second exact HTTPS origin, such as `https://pilot.tabehod.ai` for existing links. Set this only alongside the Cloudflare Tunnel and its Caddy allowlist. |
| `TABEHODAI_API_ORIGIN` | Public OpenAI-compatible API origin. The portal adds `/v1`. |

Use at least 128 bits of randomness for each password in
`TABEHODAI_PILOT_ORGANIZERS`. Existing configured IDs can sign in and are
reserved when users create accounts. Reserve the `acct-` prefix for generated
account owners. Changing a configured password digest ends the organizer's
existing sessions. Keep the session key stable while invitations are open.
Changing it invalidates existing organizer sessions and signup links.

Disable proxy caching for `/login`, `/member`, `/join`, `/confirm`, `/access`,
`/status/<cohort-id>`, legacy `/pilot` paths, and the two POST paths. Apply rate
and body limits to the POST endpoints. They accept JSON from the exact origin
serving the page. Exclude request bodies, cookies, and authorization headers
from request logs and tracing. Keep the operator console on its private
listener.

### Recruit friends

Open `/login` and choose **Create account**. Use a unique organizer ID of
3–32 lowercase letters, digits, underscores or hyphens, starting with a letter
or digit. Passwords must be 15–160 characters. Account creation signs you in.
Use the same ID and password to return to the dashboard. The portal stores a
salted password verifier and assigns each account a permanent cohort owner ID.

Choose a planned model, duration and seat count, then share the signup link.
The inference offer covers up to four seats, and the pilot operator arranges
funding separately. Recruitment does not send mail or start inference access.

Under **Plan peak hours**, publish two to four weekly windows in a named time
zone. Friends can mark every time that works for them from their signup
status page until signup closes or you finalize the poll. The dashboard
shows vote totals for each window. Choose one or two windows to finalize and
share the group's recurring planning times.

The portal shows each upcoming occurrence in the viewer's local time zone.
An end time earlier than the start is on the next day. If either time falls
in a daylight-saving gap, the portal skips that week. If a time occurs twice,
the portal uses the later occurrence. Chosen times are for planning. Access
requires funded seats and available capacity.

Under **Author service tiers**, give each tier a name and set its planning
spots and its total number of simultaneous requests per friend. For a limit
that changes on a weekly schedule, finalize your peak hours first. Select
the windows that apply and enter limits inside and outside those windows.
With a cap of zero, that period is closed to new requests. Overlapping peak
windows share the same cap. Caps apply to requests in flight. Session
duration and model context are separate.

Publish tiers while signup is open. Friends request one tier and can review
its terms and next opening in their signup browser. Earlier signups can
request a tier from their status page. Published terms and recorded requests
stay fixed. The receipt acknowledges the request. The organizer can see the
waitlist and exact remaining spots for each tier. The spot counts you set
determine enrollment capacity. Recruiting cohorts without published tiers
keep their 50-interest limit.
The dashboard shows a preview of unverified addresses for larger plans.

A planning spot records interest under the proposed terms. Service requires
approved funding and verified capacity. The funded pilot keeps its existing
four-seat limit.

For sponsored tier service, the operator can open email confirmation after
signup closes. Friends opt in from their original signup browser. An allocated
friend who confirms their address can receive a private, single-use key link
once the operator approves funding and verifies the capacity. Their signup
status shows when access is ready and when it ends.

### Run a funded cohort

A configured organizer selects an offered model, duration and seat count.
The pilot gives each seat one concurrent request. Arrange funding outside
the portal before sharing the signup link.

Friends enter their email on the signup page, then open the confirmation email
and select **Confirm email**. Confirmed signups count toward capacity. Members
can refresh the signup status in the browser they used to join. Once access
is ready, each member receives a separate link by email. They select
**Reveal API key** to see the OpenAI base URL, model, and their one-time key.
They should save the key before leaving the page. Both email links work on a
different device from the signup browser.
Existing signed links still open on their original hostname. Keep that
hostname available while browser receipts and old signed links are in use.
