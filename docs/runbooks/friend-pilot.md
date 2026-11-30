# Friend cohort pilot

An organizer creates a short inference cohort and shares its signup link. For a funded pilot, a seat counts when a member confirms their email. The final confirmation queues one start for the cohort. The worker verifies a chat completion through the gateway, then fixes the access deadline before issuing member keys.

## Prepare the pilot

Use the host setup for the database, portal, worker, and HTTPS ingress. The organizer signs in at `https://tabehod.ai/login`. The private operator console shows the existing gateway roster. Follow the [cohort pilot host setup](../../infra/cohort-pilot/README.md).

Configure one offer for the dedicated `swift-flash-next-cohort` route. Allow up to four seats, with one concurrent request per seat. Choose durations that fit the approved runner allowance after startup and cleanup time. Reserve the billable capacity before enabling the worker's launch setting. Give the worker its scoped runner and gateway credentials and configure the approved SMTP sender. See the [cohort database setup](../../control/cohorts/README.md) and [worker setup](../../control/worker/README.md).

## Recruit friends

Create an organizer account at `https://tabehod.ai/login`, choose the planned duration and seat count, and create a cohort. Share the signup link with your friends. Each signup records an unverified email address that appears in your organizer dashboard. Arrange funding separately with the pilot operator. The configured funded pilot flow below is used for approved access.

## Try Stripe Checkout in a sandbox

Apply `control/cohorts/install.sql`. For each supported model and duration,
record a dated Runpod estimate in `tabehodai_cohort.stripe_test_runpod_quotes`.
Use the pre-deployment rate for the intended GPU model, count, tier, and region
to estimate the total bill. Include access time, billable startup and teardown,
and any applicable storage charges. Record the source and rate assumptions in
a reference suitable for organizers to see, and set a time for the quote to
expire. This is an estimate for checkout testing. The portal uses the saved
quote and makes no Runpod calls. [Runpod Pod pricing](https://docs.runpod.io/pods/pricing)

Set the markup and Stripe card fee assumptions explicitly. The two rates are
integer basis points, with 100 basis points equal to 1%. The fixed Stripe fee
is in USD cents and the Runpod total is in millionths of one USD. With your
values supplied as psql variables, replace the quote in one transaction.

```sql
BEGIN;
DELETE FROM tabehodai_cohort.stripe_test_runpod_quotes
WHERE model = :'model' AND duration_seconds = :'duration_seconds';
INSERT INTO tabehodai_cohort.stripe_test_runpod_quotes
  (model, duration_seconds, gpu_model, gpu_count, startup_seconds, teardown_seconds,
   runpod_total_micros, source, quoted_at, expires_at, markup_bps, stripe_fee_bps,
   stripe_fee_fixed_minor)
VALUES
  (:'model', :'duration_seconds', :'gpu_model', :'gpu_count', :'startup_seconds',
   :'teardown_seconds', :'runpod_total_micros', :'source', :'quoted_at',
   :'expires_at', :'markup_bps', :'stripe_fee_bps', :'stripe_fee_fixed_minor');
COMMIT;
```

The preview assumes all selected seats pay. It adds the markup to the Runpod
total, divides by the selected seat count, and rounds the result up to a cent.
It then finds the smallest whole-cent charge that covers that share after one
Stripe fee. The percentage fee is calculated on the charge and rounded to the
nearest cent, with half cents rounded up. The sandbox simulates payments. The
preview includes one modeled fixed fee per paid seat using the configured
live-fee assumptions. Quotes outside the supported USD charge range of 50 to
99,999,999 cents are unavailable for that seat count.
[Stripe fee rounding](https://stripe.com/legal/pricing-policy)

Set an offer signup window of at least one hour. Friends can start a new test
checkout until 32 minutes before signups close. An existing cohort keeps the
price it accepted when it was created, including earlier fixed EUR and GBP
prices. New cohorts use USD without currency conversion.

In a Stripe sandbox, set a test API key with Checkout Session write access as
`TABEHODAI_STRIPE_TEST_SECRET_KEY` in the portal's secret configuration. Add a
webhook endpoint for `POST /api/stripe/webhook` on the reachable HTTPS portal
origin configured in `TABEHODAI_PORTAL_ORIGIN`.
Subscribe to the Checkout Session snapshot events
`checkout.session.completed` and `checkout.session.expired` with API version
`2026-11-18.endive`. Store its signing secret in
`TABEHODAI_STRIPE_TEST_WEBHOOK_SECRET`. Managed releases keep checkout disabled
until the deployment supplies both sandbox secrets. Use Stripe's default
hosted Checkout domain and enable cards in the sandbox.
[Stripe webhook setup](https://docs.stripe.com/events/set-up-events)

1. Select **Stripe test checkout** under **Seat payment**. Review the total per
   seat for your selected duration and number of seats, then create the cohort.
2. Open the signup link in a different browser and enter a test email address.
   Open Stripe test checkout from the signup status and use a Stripe test card.
3. Return to signup status in the same browser and refresh until **Test payment
   recorded** appears. Check the same count in the organizer dashboard.
4. For a second signup, return from Checkout without paying. Resume the same
   checkout, or select **Cancel test checkout** to release the seat after Stripe
   expires that session. Retry to start a new session.

If a completed checkout stays pending, check the sandbox's webhook delivery.
Fix the delivery and resend the original completion event.
[Stripe webhook delivery](https://docs.stripe.com/events/manage-webhook-endpoints)

A signed Stripe payment event records one test seat. Returning from Stripe
only opens the status page. Test seats leave the cohort unfunded and queue
zero confirmation messages, GPU rentals, or access keys. Live seat sales
require a separate launch that funds capacity and handles refunds when the
cohort cannot run.
[Stripe test cards](https://docs.stripe.com/testing#cards)

## Run a funded cohort

1. Choose **Sign in** on the homepage, choose the duration and seat count, and create the cohort. Copy the signup link and share it with the intended group.
2. Members enter their own email addresses. Each member opens the confirmation email and selects **Confirm email**. Refresh the cohort status to see the confirmed seat count.
3. Once the last seat is confirmed, wait for **Ready**. The worker verifies the assigned model with a temporary gateway key and revokes it before issuing member keys. The ready email contains a private claim link for one member.
4. Members open their claim links and select **Reveal API key**. Save the key in the client's secret store before closing the page. Use the displayed model and OpenAI base URL.
5. When the access window ends, the worker retires the owned runner lease and revokes the cohort's keys. Check that the cohort reaches **Ended**.

If a cohort remains in **Starting**, check the worker status and the owned runner lease. Keep the same cohort so the worker can resume the existing request. If it remains in **Ending**, verify that the controller confirms the lease is closed and the gateway confirms key revocation.

## Run local acceptance

The acceptance run starts the production-built Next.js portal, a disposable PostgreSQL cluster, LiteLLM, and a loopback SMTP server. Chromium drives the organizer and member screens. The worker uses its normal database dispatch and application adapters. A controlled runner command returns lease responses. A local OpenAI-compatible fixture responds to chat requests. The acceptance run uses synthetic email addresses and keys.

Install Node.js 22 or newer, Python 3.12, uv, OpenSSL, PostgreSQL 18, and the Debian or Ubuntu `postgresql-common` package. Chromium needs its Playwright system dependencies. Prepare the pinned LiteLLM executable, Prisma bindings, and schema in a disposable environment.

```sh
pilot_test_env="$(mktemp -d /var/tmp/tabehodai-acceptance-libs.XXXXXX)"
uv venv --python 3.12 "$pilot_test_env/venv"
uv pip install --python "$pilot_test_env/venv/bin/python" 'litellm[proxy,extra_proxy]==1.101.2'
pilot_schema=$(printf '%s' "$pilot_test_env"/venv/lib/python*/site-packages/litellm/proxy/schema.prisma)
PATH="$pilot_test_env/venv/bin:$PATH" "$pilot_test_env/venv/bin/prisma" generate --schema "$pilot_schema"
PATH="$pilot_test_env/venv/bin:$PATH" "$pilot_test_env/venv/bin/prisma" migrate diff \
  --from-empty --to-schema-datamodel "$pilot_schema" --script > "$pilot_test_env/venv/cohort-fixture-schema.sql"
export TABEHODAI_TEST_LITELLM="$pilot_test_env/venv/bin/litellm"
```

From `apps/portal`, build and run the fixture.

```sh
npm ci
npx playwright install chromium
NEXT_TELEMETRY_DISABLED=1 npm run build
pg_virtualenv node --test test/cohort-acceptance.mjs
```

The test races duplicate signups and workers. It simulates a lost wake response and exercises a failed readiness probe before a successful one. It checks one-time key redemption, model isolation, and the one-request concurrency limit on a live completion. It checks the configured key lifetime and advances the cohort and key expiry in the disposable database. It verifies that LiteLLM rejects an expired key before the worker clears claims, revokes keys, and releases the owned lease. The run covers local dispatch and access. GPU capacity, the live runner, and external mail delivery need a separate pilot.
