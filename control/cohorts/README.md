# Cohort control v1

Install the schema into PostgreSQL as a database administrator.

```sh
psql -X -f control/cohorts/install.sql
```

The operator configures one offer for funded cohorts. Choose durations supported by the worker's runner lease after allowing time for startup and teardown. Registered organizers can recruit with those terms or, while the offer table is empty, the pilot's one-hour plan with up to four seats and a 24-hour signup window.

```sql
INSERT INTO tabehodai_cohort.offer
  (model, duration_options_seconds, max_members, max_concurrency, join_window_seconds)
VALUES ('swift-flash-next-cohort', ARRAY[3600], 4, 4, 86400);
```

Each confirmed member gets one concurrent request. The cohort's shared concurrency must equal its member count, up to four. One cohort can hold the dedicated runner at a time. Funded cohorts can sign up while the runner is occupied and queue when they reach their target.

Use separate database logins for the portal and worker. Grant the portal `tabehodai_cohort_web` and the worker `tabehodai_cohort_worker`. Both roles can execute their functions and have no direct table access. Grant database connection access as needed. Configure the login roles to omit bind values from database logs. Keep mail addresses, token hashes, and encrypted credentials out of application logs.

## Portal functions

Call the functions with bound parameters from the server. The portal authenticates organizers and supplies their stable identity. Share links use an unguessable secret, and member receipts use a separate random browser secret. The portal and worker pass lowercase SHA-256 hex digests of all tokens.

| Function in `tabehodai_cohort` | Result |
| --- | --- |
| `offerings()`, `recruiting_offerings()` | Funded and recruiting terms respectively. An offer contains `model`, `durationOptionsSeconds`, `maxMembers`, `maxConcurrency` and `joinWindowSeconds`. |
| `create_cohort(text, uuid, text, integer, integer, integer, text)`, `create_recruiting_cohort(text, uuid, text, integer, integer, integer, text)` | Takes organizer ID, cohort ID, model, duration in seconds, seat count, shared concurrency and invite hash. Returns private status. Retrying with the same arguments returns the existing cohort. |
| `cohort_status(text, uuid)` | Private status by organizer ID and cohort ID. |
| `list_cohorts(text)` | Array of private statuses for the organizer. |
| `invite_status(text)` | Public status by unexpired invite hash. |
| `join_cohort(text, text, text)` | Takes invite hash, email and receipt hash. Returns receipt status and enqueues verification for a new address in a funded cohort. |
| `publish_commitment_plan(text, uuid, jsonb)` | Publishes fixed recruiting tiers for an organizer's open cohort from an array of tier drafts. Identical retries return the same plan. |
| `join_cohort(text, text, text, uuid, integer)` | Adds a signup and chosen tier against the exact published plan ID. Enrollment and the remaining-place check use the cohort lock. |
| `commitment_signup_preview(uuid, text)` | Returns the proposed terms for a signed earlier signup holder who has yet to request a tier. |
| `choose_commitment_tier(uuid, text, uuid, integer, text)` | Lets an earlier signup choose a tier. Pass cohort ID, receipt hash, plan ID, tier ID and a masked duplicate's invite hash only after verifying the signed signup marker. |
| `request_commitment_confirmation(uuid, text)` | Accepts a request from the original signup browser once the operator opens confirmation. Sends one link to a friend with an allocated planning spot. The browser receives the same acknowledgment if no link is sent. |
| `member_status(text)` | Receipt status by receipt hash. |
| `confirm_contact(text)` | Admits the member by verification hash. Replaying a valid proof returns the same receipt status. An unknown or expired proof returns null. |
| `redeem_claim(text)` | One-time access by claim hash. Returns `{cohortId, memberId, model, credential}` or null. Decrypt in the same transaction, then commit before returning the key. |

Status contains `id`, `model`, `durationSeconds`, `memberCount`, `concurrency`, `state`, `fundingApproved`, `joinExpiresAt`, `startsAt`, `expiresAt`, `joinedCount` and `confirmedCount`. Private status also contains `attentionCode` and `members` with `id`, `email` and `confirmedAt`. Receipt status uses `cohortId` in place of `id` and includes `confirmedAt`, `claimedAt` and `deliveryState`. Times are ISO strings or null. Delivery state is `pending`, `sent`, `needs_attention` or null. Cohort state is `open`, `queued`, `starting`, `active`, `ending`, `ended` or `failed`.

For closed recruiting cohorts, a receipt lookup at Read Committed waits for
admitted signups to settle and marks the result with `joinedCountSettled`.
The portal uses this marker to decide when it can show the final interest total.

A missing or inaccessible status returns null. Mutation errors use `TH400` for invalid input, `TH404` for unknown invite, `TH409` for a conflict or signup limit, `TH410` for closed signup, `TH422` for an unsupported offer and `TH428` for missing or mismatched tier terms.

Funded pilot organizers arrange funding outside Tabehodai before sharing the link. A signup takes a confirmed seat when the member proves control of the email address. That admission transition queues activation when it fills the cohort. Each invite accepts up to four signup addresses per seat, with a minimum of eight in total. Each normalized address gets one verification job and up to three delivery attempts. Proof expires after 24 hours or when the invite expires, whichever comes first.

Recruiting cohorts record interest and show the organizer a roster of unverified addresses. The signup generates zero mail or activation jobs. The operator handles funding and runner approval separately.

Published recruiting tiers appear in `commitmentPlan` with `schemaVersion: 1`,
`status: "proposed"` and a generated `planId`. Drafts supply `name`, `spots`,
`offPeakConcurrentRequests`, `peakConcurrentRequests` and `peakWindowIds`. A
constant positive cap uses an empty window list. Varying caps use IDs from
the cohort's finalized weekly windows. The plan projects those windows with
their common IANA `timeZone`, ISO `weekday`, `startMinute` and `endMinute`.
The two caps are totals. The peak cap applies to the union of the tier's
selected windows. Zero means the period is closed to new requests.

Each receipt records a request for exactly one tier. An organizer sees
`remainingSpots` and `requestsReceived` for distinct signup addresses, with
allocation or waitlist status in the roster preview. The cohort lock keeps
allocations within tier inventory. An exact receipt shows its own
`selectedCommitmentTierId` and receives the same acknowledgment whether
the request was allocated, waitlisted, or submitted with a repeated address.
Tier responses include planning information derived as of the request,
`plannedConcurrentRequestsNow` and `nextOpeningAt`. Any later approved
activation must bind the stored `planId` and tier to verified capacity and
use the same persistent caps and windows.

The database owner can call `settled_commitment_candidate(owner, cohort_id,
plan_id)` after signup closes in a short Read Committed transaction. The function
waits for any signup already holding the cohort row lock, then returns the
exact versioned `plan` and its `enrollments` as stable friend and tier IDs,
along with the owner and request ID. End the transaction before reviewing
the export so portal requests can acquire the row lock. It returns null for
an open or mismatched plan or a different isolation level. The portal and worker roles cannot execute it. The candidate contains no
email addresses, credentials, funding, or runner approval.

## Sponsored authored tiers

The database owner opens opt-in email confirmation with
`prepare_commitment_service(owner, cohort_id, plan_id, verification_until)`
after recruiting closes. Confirmation can run for up to 24 hours. Friends
request a confirmation link in the original signup browser and open that link
to accept. `verified_commitment_candidate(owner, cohort_id, plan_id)` returns
the immutable plan and verified allocation IDs once the confirmation period has
closed. Both operations use short Read Committed transactions.

`approve_commitment_service(owner, cohort_id, approval, access_until,
sponsor_reference)` records operator-confirmed sponsorship for an already ready
lease and queues key issuance. The operator supplies the exact approval already
published by the protected runner authority, including the verified cohort plan
and roster, lease identity and expiry, and measured manifest and evidence
digests. The issuer compares the full approval and fixed member deadline to
its own protected record. The deadline must fit within the cohort duration and
leave the lease margin. The measured concurrency must cover every published spot at its
higher cap so requests still in flight at a window boundary can finish. The
sponsor reference is a nonsecret operator record identifier. Stripe sandbox
payments are ineligible.

`revoke_commitment_service(owner, cohort_id)` disables unredeemed access links
and schedules revocation of the approved roster's keys. The worker also revokes
keys at expiry. Repeating these operator calls preserves the original approval,
deadline and identities. Access links remain single-use. These operator functions
are available only to the database owner. The worker requires the authored-service
setting for confirmation, activation and delivery. Cleanup continues when the setting is disabled.

## Stripe test seats

The operator configures a dated Runpod quote and explicit markup and card fees
for each priced model and duration. `stripe_test_quotes()` returns current USD
previews keyed by duration in seconds and paying seat count. Each preview has a
fingerprint of the inputs and calculated terms. Use it as the last argument to
`create_stripe_test_cohort(text, uuid, text, integer, integer, integer, text, text)`.
A changed, missing or expired quote returns `TH412`. The accepted quote and
per-seat amount are saved together. Replaying the same creation returns those
saved terms even after the operator updates the quote.

Public status exposes the saved per-seat price and aggregate test payment count.
The original signup receipt shows that friend's own test payment state. The
organizer can also see the saved quote and each signup's test payment state.
Earlier USD, EUR and GBP cohorts keep their saved fixed prices.

The portal reserves one seat before asking Stripe to create a session.
Pending reservations and recorded test payments both count against the
cohort's seat limit. The portal gives Stripe the reservation ID as the
idempotency key and commits the session binding before returning a checkout
URL. A bound reservation holds its seat until Stripe verifies payment or
confirms expiry. Test payment records do not confirm a member or advance the
cohort to the worker. [Stripe sandbox setup](../../docs/runbooks/friend-pilot.md#try-stripe-checkout-in-a-sandbox)

## Worker functions

Use the job ID as the durable identity and supply the current lease token with each mutation. A false result means the transition did not apply. The worker owns the provider calls, scoped key management, and mail delivery.

| Function in `tabehodai_cohort` | Purpose |
| --- | --- |
| `claim_job(text, integer)` | Legacy worker entry point. Takes worker ID and lease seconds. Returns a funded pilot job or null. |
| `claim_job(text, integer, boolean)` | Current workers pass `true` for authored confirmation, activation and delivery or `false` to pause them. Either value allows authored cleanup. A backed job carries `commitment.approval`, `commitment.accessUntil` and member `tierId` values. |
| `renew_lease(uuid, uuid, integer)` | Extends a live lease. |
| `record_verification_hash(uuid, uuid, text)` | Records a stable token hash before sending contact verification. |
| `record_activation_submission(uuid, uuid, uuid)` | Records submission intent once, along with the runner allowance ID. After this commits, recover the same provider request on retry. |
| `record_activation_probe(uuid, uuid, text, timestamptz, integer)` | Takes the activation job and lease IDs, pod ID, runner expiry and teardown grace in seconds. After the smoke key is revoked, records the probed runner and freezes the access deadline. Returns `{podId, accessUntil}` or null. A successful replay returns the same deadline. |
| `complete_activation(uuid, uuid, jsonb, timestamptz, integer)` | Takes results as an array of `{memberId, credential, claimHash}`, the runner's expiry and teardown grace in seconds. Makes the cohort active using the frozen deadline, queues one notice per member and schedules teardown. Both probe and completion raise `TH422` if the runner lease cannot cover the window plus grace. |
| `complete_job(uuid, uuid)` | Acknowledges a verification or access notice. For teardown, call after removing access and stopping the runner, then the database releases capacity. |
| `retry_job(uuid, uuid, text, integer)` | Takes a safe status code and retry delay in seconds. |
| `quarantine_job(uuid, uuid, text)` | Takes a safe status code and holds the job for operator intervention. |
| `resume_job(uuid)` | Requeues a held job within its delivery window and retry limit. |
| `fail_activation(uuid, uuid, text)` | Records a safe status code. Queues cleanup if submission intent was recorded. |

A claimed job contains `id`, `leaseToken`, `kind`, `attempt`, `createdAt`, `submittedAt`, `probePodId`, `probeAccessUntil`, `validUntil`, `expiresAt`, `activationJobId`, `runnerAllowanceId`, `cohort` and `members`. Kinds are `confirm`, `activate`, `notify` and `teardown`. The cohort fields are `id`, `ownerId`, `model`, `durationSeconds`, `memberCount` and `concurrency`. Members contain `{id, email}`. Mail jobs receive one recipient and a delivery deadline. Activation and teardown receive the confirmed roster. An expired lease can be claimed with a new token. Retried runner work keeps the original capacity reservation until teardown completes.

The cohort window starts at the recorded probe. Member key issuance uses the absolute deadline from that probe, including after retries. The gateway enforces its key deadline independently of the worker. Only a completed issuance enables claims and notices.

`credentials.mjs` binds each encrypted gateway key to its cohort and member IDs. Use the same 32-byte wrapping key in the worker and portal, encoded as 64 hex characters. The worker seals with `sealCredential(wrappingKey, {cohortId, memberId, key})`. The portal opens the envelope with `openCredential(wrappingKey, redemption)`.

Run the focused tests in a disposable PostgreSQL cluster.

```sh
pg_virtualenv node --test control/cohorts/cohorts.test.mjs
```
