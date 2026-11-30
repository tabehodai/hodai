# Pilot worker

Run the worker on the operator host that has the promoted GPU runner CLI and
gateway key helper. Use the operator account that owns the key directory.
Install the portal's pinned Node dependencies and apply the cohort SQL
migration first. The worker connects as `tabehodai_cohort_worker`. Python 3
provides the SMTP client.

```sh
node control/worker/run.mjs
node control/worker/run.mjs --once
node --test control/worker/test/*.test.mjs
```

The service processes one job at a time. `--once` tries one available job.
On each external operation, the worker renews its database lease. An
interrupted worker can be replaced after that lease expires.

## Configuration

Run the configuration check with the worker's environment loaded.

```sh
node control/worker/run.mjs --check-config
```

Exit `0` means the settings passed the startup checks. The output shows whether
launch is enabled (`yes`) or disabled (`no`). Exit `1` reports missing or
invalid settings without printing their values. Set
`TABEHODAI_PILOT_ALLOW_LAUNCH` explicitly for this check. Recovery settings
are required with either value. Exit `2` means invalid command arguments.

The check reads local settings and exits before worker startup. It checks that
the database connection string is present. Database access, the runner
allowance, the gateway, and SMTP delivery require separate verification.

| Variable | Value |
| --- | --- |
| `TABEHODAI_COHORT_WORKER_DATABASE_URL` | Connection string for the worker role |
| `TABEHODAI_PILOT_CREDENTIAL_KEY` | 64 hex characters. Share with the member portal for credential encryption. |
| `TABEHODAI_PILOT_LINK_SECRET` | Separate 64 hex characters for confirmation and claim links. Keep this on the worker. |
| `TABEHODAI_PORTAL_ORIGIN` | HTTPS origin where members open links |
| `TABEHODAI_API_ORIGIN` | HTTPS origin where members use the inference API. The worker probes the same origin. |
| `TABEHODAI_PILOT_OWNER` | Trusted organizer slug for this operator allowance |
| `TABEHODAI_PILOT_ALLOWANCE_ID` | UUID of the operator's one-use runner allowance |
| `TABEHODAI_PILOT_ALLOW_LAUNCH` | Set to `yes` to allow new rental requests. Confirmation, reconciliation, delivery and cleanup continue when launch is disabled. |
| `TABEHODAI_PILOT_ALLOW_AUTHORED_SERVICE` | Set to `yes` for sponsored authored-tier confirmation, activation and delivery. Starts disabled. Revocation and cleanup continue even when disabled. Requires the matching protected runner publisher and tier key helper. |
| `TABEHODAI_PILOT_MAXIMUM_HOURLY_USD` | Maximum allowance hourly rate in USD |
| `TABEHODAI_PILOT_MAXIMUM_TOTAL_USD` | Maximum allowance total charge estimate in USD |
| `TABEHODAI_PILOT_READINESS_TIMEOUT_SECONDS` | Time allowed from submission to verified readiness, 15–21600 seconds |
| `TABEHODAI_PILOT_TEARDOWN_GRACE_SECONDS` | Runner lease margin beyond the member window, 1–3600 seconds |
| `TABEHODAI_PILOT_SMTP_HOST`, `TABEHODAI_PILOT_SMTP_PORT` | Configured submission service for the pilot sender |
| `TABEHODAI_PILOT_SMTP_TLS` | `implicit` or `starttls`. Both verify the server certificate. |
| `TABEHODAI_PILOT_SMTP_FROM` | Authorized sender email address |
| `TABEHODAI_PILOT_SMTP_USERNAME`, `TABEHODAI_PILOT_SMTP_PASSWORD` | Both required if the SMTP service uses authentication |

The optional `TABEHODAI_PILOT_GPU_RUN` and `TABEHODAI_PILOT_GATEWAY_KEY`
settings select operator-installed executable paths. Defaults are
`gpu-run` and `inference-gateway-key` on the worker's PATH. The worker
passes only the supported NATS client settings to the runner CLI. The
gateway helper writes cohort key files under
`~/.config/inference-gateway/cohort-keys/` with mode 0600.

## Lease and delivery

Provision a runner allowance for the selected model, organizer, seat count,
price and TTL. The worker checks the allowance before asking for a rental.
The estimated runner deadline must cover readiness, the member window and
the teardown margin. The runner enforces its prepared image and weights,
stock, price, deadline and allowance independently. Price admission uses
catalog rates. A provider price difference can incur charges before
reconciliation.

The worker records submission intent and the allowance ID before invoking
`gpu-run cohort up`. Recovery looks up the exact organizer, allowance and
cohort request. If the runner still cannot establish what happened at the
readiness deadline, the database job stays on hold and retains capacity.
The worker does not issue a second launch. Inspect the exact request and
runner records before resuming a held job. A previously verified lease
enters scoped cleanup if runner status remains unavailable at the deadline.

Readiness requires a successful authenticated Chat Completions request over
the member ingress for `swift-flash-next-cohort`. The worker revokes the
temporary smoke key before recording the probe and creating scoped member
keys. Recording the probe freezes the access deadline. Every member key
uses that absolute expiry, and a retry preserves it. The cohort becomes
active after every member key passes its model check and the runner still
reports the same serving pod. A ready notice contains a private claim link.
The member portal redeems it for that member's key.

The outbox records SMTP acceptance. An interruption around acceptance can
cause another send with the same Message-ID and link. Confirmation emails
have three attempts, and ready notices retry while the member window is
open. The worker does not log SMTP outputs, links or keys.

At expiry or failed activation, the worker requests shutdown of the exact
owned lease and revokes only the cohort's keys. It releases database
capacity after both operations are confirmed. The runner independently
enforces its fixed TTL if the worker is offline at expiry. Gateway
authentication enforces the earlier member access deadline.

For a sponsored authored tier, the worker checks the exact existing lease and
calls the gateway helper for each verified UUID in the frozen roster. The
helper independently verifies the protected publisher approval. Issuance can
be retried for the same cohort and member IDs with the same deadline. The
worker checks each key on the member ingress before committing its one-time
delivery link. The worker revokes these keys at expiry or operator revocation.
The sponsored lease remains under its existing owner and TTL.
