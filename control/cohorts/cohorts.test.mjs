import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { promisify } from "node:util";

import { openCredential, sealCredential } from "./credentials.mjs";

const install = fileURLToPath(new URL("./install.sql", import.meta.url));
const command = promisify(execFile);
const args = ["-XqAt", "-v", "ON_ERROR_STOP=1", "-v", "VERBOSITY=verbose"];
const model = "swift-flash-next-cohort";
const owner = "friend-organizer";
const allowanceId = randomUUID();
const wrappingKey = "fa".repeat(32);
const hash = (text) => createHash("sha256").update(text).digest("hex");
const literal = (str) => "'" + str.replaceAll("'", "''") + "'";
const quote = (value) => value === null ? "NULL" : typeof value === "number" ? String(value) : literal(value);
const call = (name, ...inputs) => `SELECT tabehodai_cohort.${name}(${inputs.map(quote).join(", ")})`;
const role = (as, sql) => `SET ROLE tabehodai_cohort_${as}; ${sql}`;

async function query(as, sql) {
  const { stdout } = await command("psql", [...args, "-c", as ? role(as, sql) : sql]);
  return stdout.trim();
}

async function rpc(as, name, ...inputs) {
  const output = await query(as, call(name, ...inputs));
  if (output === "t" || output === "f") return output === "t";
  return output ? JSON.parse(output) : null;
}

const web = (name, ...values) => rpc("web", name, ...values);
const worker = (name, ...values) => rpc("worker", name, ...values);
const take = (name = "test-worker", lease = 60) => worker("claim_job", name, lease);

async function rejects(queryPromise, code) {
  await assert.rejects(queryPromise, (error) => {
    assert.match(error.stderr, new RegExp(`ERROR: +${code}:`));
    return true;
  });
}

function setup() {
  // The deployment installer streams this file into PostgreSQL's container.
  execFileSync("psql", args, { cwd: "/", input: readFileSync(install), stdio: "pipe" });
  return query(null, `
    TRUNCATE tabehodai_cohort.stripe_test_checkouts, tabehodai_cohort.stripe_test_cohorts,
             tabehodai_cohort.stripe_test_prices,
             tabehodai_cohort.stripe_test_runpod_quotes,
             tabehodai_cohort.cohort_peak_plans, tabehodai_cohort.cohort_peak_windows, tabehodai_cohort.cohort_peak_votes,
             tabehodai_cohort.cohort_commitment_plans, tabehodai_cohort.cohort_commitment_tiers,
             tabehodai_cohort.cohort_commitment_requests, tabehodai_cohort.cohort_commitment_enrollments,
             tabehodai_cohort.cohort_commitment_service,
             tabehodai_cohort.offer, tabehodai_cohort.jobs, tabehodai_cohort.members,
             tabehodai_cohort.cohorts, tabehodai_cohort.capacity;
    INSERT INTO tabehodai_cohort.capacity DEFAULT VALUES;
    INSERT INTO tabehodai_cohort.offer (model, duration_options_seconds, max_members,
                                       max_concurrency, join_window_seconds)
    VALUES (${literal(model)}, ARRAY[60, 3600], 4, 4, 86400);
  `);
}

async function quoteRunpod() {
  await query(null, `INSERT INTO tabehodai_cohort.stripe_test_runpod_quotes
    (model, duration_seconds, gpu_model, gpu_count, startup_seconds, teardown_seconds, runpod_total_micros,
     source, quoted_at, expires_at, markup_bps, stripe_fee_bps, stripe_fee_fixed_minor)
    VALUES (${literal(model)}, 3600, 'Fixture GPU', 2, 300, 120, 5000000, 'Fixture quote',
            now() - interval '1 hour', now() + interval '1 hour', 1000, 250, 30)`);
  return (await web("stripe_test_quotes"))[3600];
}

async function create({ seats = 2, duration = 60 } = {}) {
  const id = randomUUID();
  const invitation = hash(randomUUID());
  const cohort = await web("create_cohort", owner, id, model, duration, seats, seats, invitation);
  assert.equal(cohort.id, id);
  return { id, invitation };
}

function address(email) {
  return { email, receipt: hash(randomUUID()), verification: hash(randomUUID()), claim: hash(randomUUID()) };
}

async function join(cohort, ...participants) {
  for (const p of participants) {
    const receipt = await web("join_cohort", cohort.invitation, p.email, p.receipt);
    assert.equal(receipt.cohortId, cohort.id);
    assert.equal(receipt.confirmedAt, null);
  }
}

async function verificationJobs(...participants) {
  for (const p of participants) {
    const job = await take();
    assert.equal(job.kind, "confirm");
    assert.equal(job.members.length, 1);
    const recipient = participants.find((candidate) => candidate.email.trim().toLowerCase() === job.members[0].email);
    assert.ok(recipient);
    assert.ok(Date.parse(job.validUntil) > Date.now());
    recipient.id = job.members[0].id;
    assert.equal(await worker("record_verification_hash", job.id, job.leaseToken, recipient.verification), true);
    assert.equal(await worker("complete_job", job.id, job.leaseToken), true);
  }
}

async function queueOne() {
  const cohort = await create({ seats: 1 });
  const p = address("fixture@example.test");
  await join(cohort, p);
  await verificationJobs(p);
  await web("confirm_contact", p.verification);
  return { ...cohort, participant: p };
}

test("organizer boundaries, invite expiry and bounded unverified signups", async () => {
  await setup();
  assert.deepEqual(await web("offerings"), [
    { model, durationOptionsSeconds: [60, 3600], maxMembers: 4, maxConcurrency: 4, joinWindowSeconds: 86400 },
  ]);
  await rejects(web("create_cohort", owner, randomUUID(), model, 61, 2, 2, hash(randomUUID())), "TH422");
  await rejects(web("create_cohort", owner, randomUUID(), model, 60, 2, 3, hash(randomUUID())), "TH422");
  await rejects(web("create_cohort", owner, randomUUID(), "swift-flash-next", 60, 2, 2, hash(randomUUID())), "TH422");

  const cohort = await create();
  const { id, invitation } = cohort;
  assert.equal((await web("create_cohort", owner, id, model, 60, 2, 2, invitation)).id, id);
  assert.equal(await web("cohort_status", "outside-organizer", id), null);
  assert.deepEqual(await web("list_cohorts", "outside-organizer"), []);
  assert.equal((await web("list_cohorts", owner))[0].id, id);
  assert.equal(await web("invite_status", hash("unknown")), null);
  await rejects(query("web", "SELECT * FROM tabehodai_cohort.members"), "42501");
  await rejects(query("worker", "SELECT * FROM tabehodai_cohort.jobs"), "42501");
  await rejects(worker("cohort_status", owner, id), "42501");
  await rejects(web("claim_job", "unauthorized", 60), "42501");

  const alpha = address(" Alpha@Example.test ");
  const duplicate = address("ALPHA@example.test");
  await join(cohort, alpha, duplicate);
  assert.equal((await web("member_status", alpha.receipt)).joinedCount, 1);
  assert.equal(await web("member_status", duplicate.receipt), null);
  assert.equal(await web("confirm_contact", alpha.verification), null);
  assert.equal("members" in await web("invite_status", invitation), false);
  assert.equal("email" in await web("member_status", alpha.receipt), false);

  await join(cohort, ...Array.from({ length: 7 }, (_, n) => address(`fixture-${n}@example.test`)));
  await rejects(web("join_cohort", invitation, "extra@example.test", hash(randomUUID())), "TH409");
  assert.equal(await query(null, "SELECT count(*) FROM tabehodai_cohort.jobs WHERE kind = 'confirm'"), "8");
  assert.equal(await query(null, "SELECT count(*) FROM tabehodai_cohort.jobs WHERE kind = 'activate'"), "0");

  await query(null, "UPDATE tabehodai_cohort.cohorts SET join_expires_at = now() - interval '1 minute'");
  assert.equal(await web("invite_status", invitation), null);
  await rejects(web("join_cohort", invitation, "extra@example.test", hash(randomUUID())), "TH410");
  assert.equal((await web("join_cohort", invitation, alpha.email, alpha.receipt)).joinedCount, 8);
  assert.equal(await take(), null);

  await setup();
  const expired = await create({ seats: 1 });
  const late = address("late@example.test");
  await join(expired, late);
  await verificationJobs(late);
  await query(null, "UPDATE tabehodai_cohort.jobs SET valid_until = now() - interval '1 minute'");
  assert.equal(await web("confirm_contact", late.verification), null);
  assert.equal((await web("member_status", late.receipt)).confirmedAt, null);
});

test("weekly peak planning handles two groups of 25 without granting access", async () => {
  await setup();
  const id = randomUUID();
  const invite = hash(randomUUID());
  const published = () => web("publish_peak_windows", owner, id, "GMT", "{7,7}", "{90,1140}", "{150,1200}");
  const cohort = await web("create_recruiting_cohort", owner, id, model, 3600, 4, 4, invite);
  assert.equal(cohort.interestLimit, 50);
  assert.equal(cohort.memberCount, 4);
  assert.equal(cohort.concurrency, 4);
  assert.equal(cohort.joinedCount, 0);
  assert.equal(cohort.confirmedCount, 0);
  await rejects(query("web", "SELECT * FROM tabehodai_cohort.cohort_peak_votes"), "42501");
  await rejects(worker("save_peak_preferences", hash("worker"), "{1}"), "42501");
  await rejects(web("publish_peak_windows", "other-owner", id, "America/New_York", "{7,7}", "{90,1140}", "{150,1200}"), "TH404");
  await rejects(web("publish_peak_windows", owner, id, "UTC+1", "{7,7}", "{90,1140}", "{150,1200}"), "TH406");
  await rejects(web("publish_peak_windows", owner, id, "UTC", "{7,7}", "{90,90}", "{150,150}"), "TH400");
  assert.equal((await published()).peakPlan.windows.length, 2);
  assert.equal((await published()).peakPlan.windows.length, 2);
  await rejects(web("publish_peak_windows", owner, id, "UTC", "{7,7}", "{90,1140}", "{150,1200}"), "TH409");

  const receipts = Array.from({ length: 50 }, (_, index) => hash(`peak-${index}`));
  await query("web", `SELECT tabehodai_cohort.join_cohort('${invite}', 'friend-' || n || '@example.test',
    encode(sha256(convert_to('peak-' || n, 'UTF8')), 'hex'))
    FROM generate_series(0, 49) n`);
  await rejects(web("join_cohort", invite, "overflow@example.test", hash("overflow")), "TH409");
  await web("join_cohort", invite, "friend-0@example.test", hash("duplicate"));
  assert.equal(await web("member_status", hash("duplicate")), null);
  await rejects(web("save_peak_preferences", hash("duplicate"), "{1}"), "TH404");
  await rejects(web("save_peak_preferences", receipts[2], "{3}"), "TH400");
  await query("web", `SELECT tabehodai_cohort.save_peak_preferences(
    encode(sha256(convert_to('peak-' || n, 'UTF8')), 'hex'),
    ARRAY[CASE WHEN n < 25 THEN 1 ELSE 2 END])
    FROM generate_series(0, 49) n`);
  const privateView = await web("cohort_status", owner, id);
  assert.equal(privateView.joinedCount, 50);
  assert.equal(privateView.confirmedCount, 0);
  assert.deepEqual(privateView.peakPlan.windows.map(({ votes }) => votes), [25, 25]);
  assert.equal(JSON.stringify(privateView.peakPlan).includes("example.test"), false);
  const publicView = await web("invite_status", invite);
  assert.ok(!("votes" in publicView.peakPlan.windows[0]));
  assert.ok(!("preferredWindowIds" in publicView.peakPlan));
  const mine = await web("member_status", receipts[0]);
  assert.deepEqual(mine.peakPlan.preferredWindowIds, [1]);
  assert.ok(!("votes" in mine.peakPlan.windows[0]));
  assert.deepEqual((await web("member_status", receipts[49])).peakPlan.preferredWindowIds, [2]);
  await rejects(web("choose_peak_windows", "other-owner", id, "{1,2}"), "TH404");
  await rejects(web("choose_peak_windows", owner, id, "{1,1}"), "TH400");
  const chosen = await web("choose_peak_windows", owner, id, "{1,2}");
  assert.equal(chosen.peakPlan.acceptingVotes, false);
  assert.deepEqual(chosen.peakPlan.windows.map(({ chosen }) => chosen), [true, true]);
  assert.deepEqual((await web("member_status", receipts[0])).peakPlan.windows.map(({ chosen }) => chosen), [true, true]);
  await rejects(web("save_peak_preferences", receipts[0], "{2}"), "TH410");
  assert.equal(await take(), null);
  assert.equal(await query(null, "SELECT count(*) FROM tabehodai_cohort.jobs"), "0");

  const funded = await create();
  await rejects(web("publish_peak_windows", owner, funded.id, "UTC", "{7,7}", "{90,1140}", "{150,1200}"), "TH404");
  const testQuote = (await quoteRunpod())[4];
  const stripe = await web("create_stripe_test_cohort", owner, randomUUID(), model, 3600, 4, 4, hash("stripe-peak"), testQuote.id);
  assert.ok(!("interestLimit" in stripe));
  await rejects(web("publish_peak_windows", owner, stripe.id, "UTC", "{7,7}", "{90,1140}", "{150,1200}"), "TH404");
});

test("the weekly occurrence uses dated time-zone rules and skips spring gaps", async () => {
  await setup();
  const occurrences = async (day, start, end, anchor) => {
    const response = await query(null, `SELECT jsonb_build_array(starts_at, ends_at)
      FROM tabehodai_cohort.next_peak_window('America/New_York', ${day}, ${start}, ${end}, '${anchor}')`);
    return JSON.parse(response).map((time) => new Date(time).toISOString());
  };
  assert.deepEqual(await occurrences(7, 150, 210, "2027-03-13T00:00Z"),
    ["2027-03-21T06:30:00.000Z", "2027-03-21T07:30:00.000Z"]);
  assert.deepEqual(await occurrences(7, 90, 150, "2027-11-06T00:00Z"),
    ["2027-11-07T06:30:00.000Z", "2027-11-07T07:30:00.000Z"]);
  assert.deepEqual(await occurrences(6, 1380, 60, "2027-11-05T00:00Z"),
    ["2027-11-07T03:00:00.000Z", "2027-11-07T06:00:00.000Z"]);
});

test("authored tiers enroll more than 50 friends and serialize each last spot", async () => {
  await setup();
  const id = randomUUID();
  const invite = hash(randomUUID());
  const early = address("early@example.test");
  await web("create_recruiting_cohort", owner, id, model, 3600, 4, 4, invite);
  await web("join_cohort", invite, early.email, early.receipt);

  const plan = JSON.stringify([
    { name: "Morning", spots: 37, offPeakConcurrentRequests: 0, peakConcurrentRequests: 10, peakWindowIds: [1, 2] },
    { name: "Anytime except peak", spots: 24, offPeakConcurrentRequests: 5, peakConcurrentRequests: 0, peakWindowIds: [1] },
    { name: "All week", spots: 1, offPeakConcurrentRequests: 3, peakConcurrentRequests: 3, peakWindowIds: [] },
  ]);
  await rejects(web("publish_commitment_plan", owner, id, plan), "TH400");
  await web("publish_peak_windows", owner, id, "America/New_York", "{1,2}", "{1320,60}", "{120,180}");
  await rejects(web("publish_commitment_plan", owner, id, plan), "TH400");
  await web("choose_peak_windows", owner, id, "{1,2}");
  await rejects(web("publish_commitment_plan", "other-owner", id, plan), "TH404");
  const published = await web("publish_commitment_plan", owner, id, plan);
  const planId = published.commitmentPlan.planId;
  assert.ok(!("interestLimit" in published));
  assert.equal(published.memberCount, 4);
  assert.equal(published.concurrency, 4);
  assert.equal(published.commitmentPlan.status, "proposed");
  assert.equal((await web("publish_commitment_plan", owner, id, plan)).commitmentPlan.planId, planId);
  await rejects(web("publish_commitment_plan", owner, id, plan.replace("Morning", "Changed")), "TH409");
  await rejects(query("web", "SELECT * FROM tabehodai_cohort.cohort_commitment_enrollments"), "42501");
  await rejects(worker("choose_commitment_tier", id, early.receipt, planId, 1, null), "42501");
  await rejects(web("join_cohort", invite, "no-tier@example.test", hash("no-tier")), "TH428");
  await rejects(web("choose_commitment_tier", id, hash("other-receipt"), planId, 1, null), "TH404");
  assert.equal((await web("choose_commitment_tier", id, early.receipt, planId, 1, null)).selectedCommitmentTierId, 1);
  await rejects(web("choose_commitment_tier", id, early.receipt, randomUUID(), 1, null), "TH428");
  await rejects(web("choose_commitment_tier", id, early.receipt, planId, 2, null), "TH409");

  await query("web", `SELECT tabehodai_cohort.join_cohort('${invite}', 'authored-' || n || '@example.test',
    encode(sha256(convert_to('authored-' || n, 'UTF8')), 'hex'), '${planId}'::uuid,
    CASE WHEN n < 36 THEN 1 ELSE 2 END) FROM generate_series(0, 58) n`);
  const first = address("race-one@example.test");
  const second = address("race-two@example.test");
  const contenders = await Promise.all([first, second].map((p) => web("join_cohort", invite, p.email, p.receipt, planId, 3)));
  assert.ok(contenders.every((result) => result.selectedCommitmentTierId === 3 && !("commitmentAllocation" in result)));
  assert.equal(await query(null, `SELECT count(*) FROM tabehodai_cohort.cohort_commitment_enrollments
    WHERE cohort_id = '${id}' AND tier_id = 3`), "1");
  const duplicate = address(first.email);
  const full = address("fresh-full@example.test");
  for (const candidate of [duplicate, full]) {
    const result = await web("join_cohort", invite, candidate.email, candidate.receipt, planId, 3);
    assert.equal(result.selectedCommitmentTierId, 3);
    assert.ok(!("commitmentAllocation" in result));
    await rejects(web("choose_commitment_tier", id, candidate.receipt, planId, 2, null), "TH409");
  }
  await rejects(query("web", "SELECT * FROM tabehodai_cohort.cohort_commitment_requests"), "42501");
  const masked = await web("join_cohort", invite, first.email, hash("masked-open"), planId, 2);
  assert.equal(masked.selectedCommitmentTierId, 2);
  assert.equal((await web("member_status", hash("masked-open"))).selectedCommitmentTierId, 2);

  const receipt = await web("member_status", first.receipt);
  const forOrganizer = await web("cohort_status", owner, id);
  const forInvite = await web("invite_status", invite);
  assert.equal(receipt.selectedCommitmentTierId, 3);
  assert.ok(!("selectedCommitmentTierId" in forInvite));
  assert.ok(!("selectedCommitmentTierId" in forOrganizer));
  assert.equal(forOrganizer.joinedCount, 63);
  // Roster previews do not turn into unbounded payloads when a plan is large.
  assert.equal(forOrganizer.members.length, 20);
  assert.deepEqual(forOrganizer.commitmentPlan.tiers.map((tier) => tier.remainingSpots), [0, 1, 0]);
  assert.deepEqual(forOrganizer.commitmentPlan.tiers.map((tier) => tier.requestsReceived), [37, 23, 3]);
  assert.equal(forOrganizer.members.find((member) => member.email === early.email).commitmentAllocation, "allocated");
  assert.ok(forInvite.commitmentPlan.tiers.every((tier) => !("remainingSpots" in tier) && !("requestsReceived" in tier)));
  for (const candidate of [first, second, duplicate, full]) {
    const own = await web("member_status", candidate.receipt);
    assert.equal(own.selectedCommitmentTierId, 3);
    assert.ok(!("commitmentAllocation" in own));
    assert.ok(own.commitmentPlan.tiers.every((tier) => !("remainingSpots" in tier) && !("requestsReceived" in tier)));
  }
  assert.equal(await take(), null);
  assert.equal(await query(null, "SELECT count(*) FROM tabehodai_cohort.jobs"), "0");

  const timing = async (tier, instant) => JSON.parse(await query(null, `
    SELECT tabehodai_cohort.commitment_tier_timing(t, 'America/New_York', '${instant}')
    FROM tabehodai_cohort.cohort_commitment_tiers t WHERE cohort_id = '${id}' AND tier_id = ${tier}`));
  const instant = "2026-12-01T06:00:00Z";
  assert.equal((await timing(1, instant)).plannedConcurrentRequestsNow, 10);
  const downtime = await timing(2, instant);
  assert.equal(downtime.plannedConcurrentRequestsNow, 0);
  assert.equal(new Date(downtime.nextOpeningAt).toISOString(), "2026-12-01T07:00:00.000Z");
  const offPeak = await timing(1, "2026-12-01T08:00:00Z");
  assert.equal(offPeak.plannedConcurrentRequestsNow, 0);
  assert.equal(new Date(offPeak.nextOpeningAt).toISOString(), "2026-12-08T03:00:00.000Z");

  const exportCandidate = (as = "owner", requestedOwner = owner, requestedPlan = planId) =>
    rpc(as, "settled_commitment_candidate", requestedOwner, id, requestedPlan);
  assert.equal(await exportCandidate(), null);
  await rejects(exportCandidate("web"), "42501");
  await rejects(exportCandidate("worker"), "42501");
  await query(null, `UPDATE tabehodai_cohort.cohorts SET join_expires_at = now() - interval '1 second'
    WHERE id = '${id}'`);
  assert.equal(await exportCandidate("owner", "other-owner"), null);
  assert.equal(await exportCandidate("owner", owner, randomUUID()), null);
  const candidate = await exportCandidate();
  assert.equal(await query(null, `BEGIN ISOLATION LEVEL REPEATABLE READ;
    SET ROLE tabehodai_cohort_owner;
    ${call("settled_commitment_candidate", owner, id, planId)};
    ROLLBACK`), "");
  const expectedPolicy = { ...published.commitmentPlan };
  delete expectedPolicy.status;
  expectedPolicy.tiers = expectedPolicy.tiers.map(
    ({ plannedConcurrentRequestsNow, nextOpeningAt, remainingSpots, requestsReceived, ...terms }) => terms,
  );
  assert.deepEqual(candidate.plan, expectedPolicy);
  assert.deepEqual(Object.keys(candidate).sort(), ["enrollments", "owner", "plan", "requestId"]);
  assert.equal(candidate.owner, owner);
  assert.equal(candidate.requestId, id);
  assert.equal(candidate.enrollments.length, 61);
  for (const enrollment of candidate.enrollments) {
    assert.deepEqual(Object.keys(enrollment).sort(), ["memberId", "tierId"]);
    assert.match(enrollment.memberId, /^[a-f0-9-]{36}$/);
  }
  assert.equal(candidate.enrollments.filter(({ tierId }) => tierId === 3).length, 1);
  assert.deepEqual(await exportCandidate(), candidate);
  assert.equal(await take(), null);

  const funded = await create();
  await rejects(web("publish_commitment_plan", owner, funded.id, plan), "TH404");
  const quote = (await quoteRunpod())[4];
  const stripe = await web("create_stripe_test_cohort", owner, randomUUID(), model, 3600, 4, 4, hash("stripe-commitment"), quote.id);
  await rejects(web("publish_commitment_plan", owner, stripe.id, plan), "TH404");
});

test("sponsored authored tiers require consent and exact funding, lease and capacity approval", async () => {
  await setup();
  const id = randomUUID();
  const invite = hash(randomUUID());
  const verificationUntil = new Date(Date.now() + 600_000).toISOString();
  const allocated = address("allocated@example.test");
  const waiting = address("waiting@example.test");
  const duplicate = address("ALLOCATED@example.test");
  const neverOptedIn = address("declined@example.test");
  await web("create_recruiting_cohort", owner, id, model, 3600, 4, 4, invite);
  const { commitmentPlan: { planId } } = await web("publish_commitment_plan", owner, id, JSON.stringify([
    { name: "Flexible", spots: 2, offPeakConcurrentRequests: 2, peakConcurrentRequests: 2, peakWindowIds: [] },
  ]));
  for (const candidate of [allocated, neverOptedIn, waiting, duplicate]) {
    await web("join_cohort", invite, candidate.email, candidate.receipt, planId, 1);
  }
  assert.equal(await rpc("owner", "prepare_commitment_service", owner, id, planId, verificationUntil), false);
  await query(null, `UPDATE tabehodai_cohort.cohorts SET join_expires_at = now() - interval '1 minute' WHERE id = '${id}'`);
  await rejects(web("prepare_commitment_service", owner, id, planId, verificationUntil), "42501");
  await rejects(worker("verified_commitment_candidate", owner, id, planId), "42501");
  assert.equal(await rpc("owner", "prepare_commitment_service", "another-owner", id, planId, verificationUntil), false);
  assert.equal(await rpc("owner", "prepare_commitment_service", owner, id, planId, verificationUntil), true);
  assert.equal(await rpc("owner", "prepare_commitment_service", owner, id, planId, verificationUntil), true);
  assert.equal(await rpc("owner", "verified_commitment_candidate", owner, id, planId), null);
  assert.equal(await worker("claim_job", "authored-worker", 60, "true"), null);
  assert.equal(await web("request_commitment_confirmation", id, neverOptedIn.verification), false);
  for (const candidate of [allocated, waiting, duplicate, allocated]) {
    assert.equal(await web("request_commitment_confirmation", id, candidate.receipt), true);
    assert.equal(Date.parse((await web("member_status", candidate.receipt)).tierVerificationUntil), Date.parse(verificationUntil));
  }
  assert.equal(await take(), null);
  const confirmation = await worker("claim_job", "authored-worker", 60, "true");
  assert.equal(confirmation.tierConfirmation, true);
  assert.deepEqual(confirmation.members.map(({ email }) => email), [allocated.email]);
  assert.equal(await worker("record_verification_hash", confirmation.id, confirmation.leaseToken, allocated.verification), true);
  assert.equal(await worker("complete_job", confirmation.id, confirmation.leaseToken), true);
  const consent = await web("confirm_contact", allocated.verification);
  assert.ok(consent.confirmedAt);
  assert.equal(consent.fundingApproved, false);
  assert.equal(await query(null, `SELECT count(confirmed_at) FROM tabehodai_cohort.members WHERE cohort_id = '${id}'`), "0");
  assert.equal(await web("confirm_contact", waiting.verification), null);
  assert.deepEqual(await web("confirm_contact", allocated.verification), consent);
  assert.equal((await web("member_status", waiting.receipt)).confirmedCount, 0);
  assert.equal(await worker("claim_job", "authored-worker", 60, "true"), null);
  assert.equal(await query(null, "SELECT count(*) FROM tabehodai_cohort.capacity WHERE cohort_id IS NOT NULL"), "0");
  await query(null, `UPDATE tabehodai_cohort.cohort_commitment_service
    SET verification_until = clock_timestamp()
    WHERE cohort_id = '${id}'`);
  const candidate = await rpc("owner", "verified_commitment_candidate", owner, id, planId);
  assert.deepEqual(candidate.enrollments, [{ memberId: confirmation.members[0].id, tierId: 1 }]);
  assert.equal(candidate.plan.planId, planId);
  assert.equal(candidate.owner, owner);
  assert.ok(!JSON.stringify(candidate).includes(allocated.email));
  assert.equal(await web("request_commitment_confirmation", id, allocated.receipt), false);

  const approval = {
    schemaVersion: 1,
    ...candidate,
    allowanceId,
    podId: "gpu-cohort-swift-tier-fixture",
    expiresAt: new Date(Date.now() + 120_000).toISOString(),
    capacity: { maxConcurrentRequests: 4, manifestSha256: hash("manifest"), evidenceSha256: hash("evidence") },
  };
  const accessUntil = new Date(Date.now() + 60_000).toISOString();
  const approve = (policy) => rpc("owner", "approve_commitment_service", owner, id, JSON.stringify(policy), accessUntil, "fixture/sponsor");
  await rejects(worker("approve_commitment_service", owner, id, JSON.stringify(approval), accessUntil, "fixture/sponsor"), "42501");
  await rejects(web("revoke_commitment_service", owner, id), "42501");
  assert.equal(await approve({ ...approval, enrollments: [...approval.enrollments, { memberId: randomUUID(), tierId: 1 }] }), false);
  assert.equal(await approve({ ...approval, capacity: { ...approval.capacity, maxConcurrentRequests: 3 } }), false);
  assert.equal(await approve({ ...approval, requestId: randomUUID() }), false);
  assert.equal(await approve({ ...approval, expiresAt: approval.expiresAt.slice(0, -1) }), false);
  assert.equal(await approve(approval), true);
  assert.equal(await approve(approval), true);
  assert.equal(await approve({ ...approval, podId: "gpu-cohort-swift-another" }), false);
  assert.equal(await take(), null);
  assert.equal(await worker("claim_job", "authored-worker", 60, "false"), null);
  const activation = await worker("claim_job", "authored-worker", 60, "true");
  const memberId = confirmation.members[0].id;
  assert.equal(activation.kind, "activate");
  assert.deepEqual(activation.commitment.approval, approval);
  assert.deepEqual(activation.members, [{ id: memberId, email: allocated.email, tierId: 1 }]);
  assert.equal(await worker("record_activation_submission", activation.id, activation.leaseToken, allowanceId), false);
  assert.equal(await worker("record_activation_probe", activation.id, activation.leaseToken, approval.podId, approval.expiresAt, 1), null);
  const sealed = sealCredential(wrappingKey, { cohortId: id, memberId, key: "sk-authored-fixture" });
  const credential = { memberId, credential: sealed, claimHash: allocated.claim };
  const complete = (items, expiry = approval.expiresAt) => worker("complete_activation", activation.id, activation.leaseToken,
    JSON.stringify(items), expiry, 1);
  assert.equal(await web("redeem_claim", allocated.claim), null);
  await rejects(complete([{ ...credential, memberId: randomUUID() }]), "TH400");
  await rejects(complete([credential], new Date(Date.now() + 300_000).toISOString()), "TH422");
  assert.equal(await complete([credential]), true);
  assert.equal(await complete([credential]), false);
  assert.equal((await web("member_status", allocated.receipt)).tierServiceState, "active");
  assert.equal((await web("member_status", waiting.receipt)).tierServiceState, undefined);
  assert.equal(await take(), null);
  const notify = await worker("claim_job", "authored-worker", 60, "true");
  assert.deepEqual(notify.members, [{ id: memberId, email: allocated.email, tierId: 1 }]);
  assert.equal(await worker("complete_job", notify.id, notify.leaseToken), true);
  const redeemed = await Promise.all([web("redeem_claim", allocated.claim), web("redeem_claim", allocated.claim)]);
  assert.equal(redeemed.filter(Boolean).length, 1);
  assert.equal(openCredential(wrappingKey, redeemed.find(Boolean)), "sk-authored-fixture");
  assert.equal(await rpc("owner", "revoke_commitment_service", owner, id), true);
  assert.equal(await rpc("owner", "revoke_commitment_service", owner, id), true);
  assert.equal(await take(), null);
  const cleanup = await worker("claim_job", "authored-worker", 60, "false");
  assert.equal(cleanup.kind, "teardown");
  assert.deepEqual(cleanup.commitment.approval, approval);
  assert.equal(await worker("complete_job", cleanup.id, cleanup.leaseToken), true);
  assert.equal((await web("member_status", allocated.receipt)).tierServiceState, "ended");
  assert.equal(await web("redeem_claim", allocated.claim), null);
  assert.equal(await query(null, "SELECT count(*) FROM tabehodai_cohort.capacity WHERE cohort_id IS NOT NULL"), "0");
});

test("rolling back to an earlier cohort writer preserves configured pilot funding", async () => {
  await setup();
  await query("owner", "ALTER TABLE tabehodai_cohort.cohorts ALTER COLUMN funding_approved DROP DEFAULT");
  await setup();
  // The previous release's create_cohort function omits funding_approved.
  const insert = `INSERT INTO tabehodai_cohort.cohorts
    (id, owner_id, model, duration_seconds, member_count, concurrency, invite_hash, created_at, join_expires_at)
    VALUES ('${randomUUID()}', '${owner}', '${model}', 60, 1, 1, '${hash(randomUUID())}', now(), now() + interval '1 hour')
    RETURNING funding_approved`;
  await rejects(query("web", insert), "42501");
  assert.equal(await query("owner", insert), "t");
});

test("unfunded recruitment records interest without mail or runner capacity", async () => {
  await setup();
  assert.deepEqual(await web("recruiting_offerings"), await web("offerings"));
  await query(null, "DELETE FROM tabehodai_cohort.offer");
  assert.deepEqual(await web("offerings"), []);
  assert.deepEqual(await web("recruiting_offerings"), [
    { model, durationOptionsSeconds: [3600], maxMembers: 4, maxConcurrency: 4, joinWindowSeconds: 86400 },
  ]);

  const organizer = "registered-organizer";
  const cohort = { id: randomUUID(), invitation: hash(randomUUID()) };
  const terms = [cohort.id, model, 3600, 2, 2, cohort.invitation];
  await rejects(web("create_cohort", owner, ...terms), "TH422");
  await rejects(web("create_recruiting_cohort", organizer, cohort.id, model, 60, 2, 2, cohort.invitation), "TH422");
  await rejects(web("create_recruiting_cohort", organizer, cohort.id, model, 3600, 2, 3, cohort.invitation), "TH422");

  const created = await web("create_recruiting_cohort", organizer, ...terms);
  assert.equal(created.id, cohort.id);
  assert.equal(created.fundingApproved, false);
  assert.deepEqual(await web("create_recruiting_cohort", organizer, ...terms), created);
  await rejects(web("create_cohort", organizer, ...terms), "TH409");
  await rejects(web("create_recruiting_cohort", owner, ...terms), "TH409");
  await rejects(query("web", "UPDATE tabehodai_cohort.cohorts SET funding_approved = true"), "42501");
  await rejects(query("web", `SELECT tabehodai_cohort.insert_cohort(
    '${organizer}', '${cohort.id}', '${model}', 3600, 2, 2, '${cohort.invitation}', true, false, NULL)`), "42501");
  assert.equal(await web("cohort_status", owner, cohort.id), null);

  const alpha = address("alpha@example.test");
  const beta = address("beta@example.test");
  const duplicate = address("ALPHA@example.test");
  await join(cohort, alpha, beta, duplicate);
  for (const participant of [alpha, beta]) {
    const receipt = await web("member_status", participant.receipt);
    assert.equal(receipt.fundingApproved, false);
    assert.equal(receipt.confirmedAt, null);
    assert.equal(receipt.deliveryState, null);
    assert.equal(await web("confirm_contact", participant.verification), null);
    assert.equal(await web("redeem_claim", participant.claim), null);
  }
  assert.equal(await web("member_status", duplicate.receipt), null);
  assert.equal((await web("invite_status", cohort.invitation)).fundingApproved, false);
  const status = await web("cohort_status", organizer, cohort.id);
  assert.equal(status.joinedCount, 2);
  assert.equal(status.confirmedCount, 0);
  assert.deepEqual(new Set(status.members.map(({ email }) => email)), new Set([alpha.email, beta.email]));
  assert.equal(status.state, "open");

  // The previous join function enqueued confirmation for every new friend.
  await query("owner", `INSERT INTO tabehodai_cohort.jobs (cohort_id, member_id, kind, valid_until)
    SELECT cohort_id, id, 'confirm', now() + interval '1 hour'
    FROM tabehodai_cohort.members WHERE cohort_id = '${cohort.id}'`);
  assert.equal(await query(null, "SELECT count(*) FROM tabehodai_cohort.jobs"), "0");
  assert.equal(await take(), null);
  assert.equal(await query(null, "SELECT cohort_id FROM tabehodai_cohort.capacity"), "");

  await rejects(query(null, `UPDATE tabehodai_cohort.cohorts SET state = 'queued' WHERE id = '${cohort.id}'`), "23514");
  // Even an erroneously inserted activation job cannot reserve the runner.
  await query(null, `INSERT INTO tabehodai_cohort.jobs (cohort_id, kind) VALUES ('${cohort.id}', 'activate')`);
  assert.equal(await take(), null);
  assert.equal(await query(null, "SELECT cohort_id FROM tabehodai_cohort.capacity"), "");
});

test("Stripe test quotes split marked-up Runpod cost, gross up each fee and freeze accepted terms", async () => {
  await setup();
  await query(null, "INSERT INTO tabehodai_cohort.stripe_test_prices VALUES (3600, 'gbp', 420)");
  assert.deepEqual(await web("stripe_test_quotes"), {});
  const legacy = { id: randomUUID(), invitation: hash(randomUUID()) };
  await web("create_recruiting_cohort", owner, legacy.id, model, 3600, 1, 1, legacy.invitation);
  await query(null, `INSERT INTO tabehodai_cohort.stripe_test_cohorts (cohort_id, currency, amount_minor)
    VALUES ('${legacy.id}', 'gbp', 420)`);
  const oldFriend = address("old@example.test");
  await join(legacy, oldFriend);
  const oldSession = await web("reserve_stripe_test_checkout", oldFriend.receipt, "https://tabehod.ai/status/legacy");
  assert.equal(oldSession.amountMinor, 420);
  assert.equal(oldSession.currency, "gbp");

  const quotes = await quoteRunpod();
  assert.deepEqual(Object.values(quotes).map(({ amountMinor, stripeFeeMinor }) => [amountMinor, stripeFeeMinor]),
    [[595, 45], [313, 38], [219, 35], [172, 34]]);
  assert.notEqual(quotes[1].id, quotes[2].id);
  assert.equal(quotes[2].billableSeconds, 4020);
  await rejects(query("web", "UPDATE tabehodai_cohort.stripe_test_runpod_quotes SET markup_bps = 0"), "42501");
  await rejects(worker("stripe_test_quotes"), "42501");

  const createPaid = (id, invite, quoteId) =>
    web("create_stripe_test_cohort", owner, id, model, 3600, 2, 2, invite, quoteId);
  const id = randomUUID();
  const invite = hash(randomUUID());
  await rejects(createPaid(id, invite, null), "TH412");
  await rejects(createPaid(id, invite, quotes[1].id), "TH412");
  const created = await createPaid(id, invite, quotes[2].id);
  assert.deepEqual(created.testQuote, quotes[2]);
  assert.equal(created.testCheckout.amountMinor, 313);
  assert.equal((await web("invite_status", invite)).testQuote, undefined);
  await rejects(createPaid(id, invite, quotes[1].id), "TH409");

  // A fee of 15.5 cents rounds up, so 620 gross would net 574 rather than 575.
  await query(null, `UPDATE tabehodai_cohort.stripe_test_runpod_quotes
    SET runpod_total_micros = 5750000, markup_bps = 0, source = 'Refreshed fixture quote'`);
  const refreshed = (await web("stripe_test_quotes"))[3600];
  assert.equal(refreshed[1].amountMinor, 621);
  assert.equal(refreshed[1].stripeFeeMinor, 46);
  await rejects(createPaid(randomUUID(), hash(randomUUID()), quotes[2].id), "TH412");
  await query(null, "UPDATE tabehodai_cohort.stripe_test_runpod_quotes SET expires_at = clock_timestamp()");
  assert.deepEqual(await web("stripe_test_quotes"), {});
  await rejects(createPaid(randomUUID(), hash(randomUUID()), refreshed[2].id), "TH412");
  assert.deepEqual(await createPaid(id, invite, quotes[2].id), created);
  const friend = address("friend@example.test");
  await join({ id, invitation: invite }, friend);
  const held = await web("reserve_stripe_test_checkout", friend.receipt, "https://tabehod.ai/status/current");
  assert.equal(held.amountMinor, 313);
  assert.equal(held.currency, "usd");
});

test("Stripe test checkout serializes the last seat and requires a bound matching session", async () => {
  await setup();
  const cohort = { id: randomUUID(), invitation: hash(randomUUID()) };
  const preview = (await quoteRunpod())[1];
  const amount = preview.amountMinor;
  const returnUrl = `https://tabehod.ai/status/${cohort.id}`;
  const createTestCohort = () => web("create_stripe_test_cohort", owner, cohort.id, model, 3600, 1, 1, cohort.invitation, preview.id);
  await query(null, "UPDATE tabehodai_cohort.offer SET join_window_seconds = 32 * 60");
  await rejects(createTestCohort(), "TH412");
  await query(null, "UPDATE tabehodai_cohort.offer SET join_window_seconds = 60 * 60 - 1");
  await rejects(createTestCohort(), "TH412");
  await query(null, "UPDATE tabehodai_cohort.offer SET join_window_seconds = 60 * 60");
  await createTestCohort();
  const alpha = address("alpha@example.test");
  const beta = address("beta@example.test");
  const reserve = (participant, target = returnUrl) => web("reserve_stripe_test_checkout", participant.receipt, target);
  const find = (participant) => web("find_stripe_test_checkout", participant.receipt);
  const bind = (attempt, session) => web("bind_stripe_test_checkout", attempt.id, session);
  const cancel = (attempt) => web("cancel_unbound_stripe_test_checkout", attempt.id);
  const settle = (attempt, session, status, event, paidAmount = amount, member = attempt.memberId) =>
    web("settle_stripe_test_checkout", attempt.id, cohort.id, member, session, paidAmount, "usd", status, event);

  await rejects(reserve(alpha), "TH404");
  await rejects(query("web", "SELECT * FROM tabehodai_cohort.stripe_test_checkouts"), "42501");
  await rejects(worker("find_stripe_test_checkout", alpha.receipt), "42501");
  await join(cohort, alpha, beta);
  const outcomes = await Promise.allSettled([reserve(alpha), reserve(beta)]);
  const winners = outcomes.filter((outcome) => outcome.status === "fulfilled");
  assert.equal(winners.length, 1);
  assert.match(outcomes.find((outcome) => outcome.status === "rejected").reason.stderr, /TH409/);
  const [winner, other] = outcomes[0].status === "fulfilled" ? [alpha, beta] : [beta, alpha];
  const held = winners[0].value;
  assert.equal(held.cohortId, cohort.id);
  assert.equal(held.amountMinor, amount);
  assert.equal(held.currency, "usd");
  assert.equal(held.sessionId, null);
  assert.equal(held.returnUrl, returnUrl);
  assert.ok(Number.isInteger(held.expiresAt) && held.expiresAt > Date.now() / 1000 + 32 * 60);
  assert.deepEqual(await reserve(winner, "https://fixture.example/changed"), held);
  assert.deepEqual(await find(winner), held);
  assert.equal(await find(other), null);
  assert.equal(await settle(held, "cs_test_first", "paid", "evt_early"), false);
  assert.equal(await bind(held, "cs_live_rejected"), false);
  assert.equal(await bind(held, "cs_test_first"), true);
  assert.equal(await bind(held, "cs_test_first"), true);
  assert.equal(await bind(held, "cs_test_mismatch"), false);
  assert.equal(await cancel(held), false);

  // The local clock cannot release a bound Session.
  await query(null, `UPDATE tabehodai_cohort.stripe_test_checkouts SET expires_at = now() - INTERVAL '1 second'
    WHERE id = '${held.id}'`);
  await rejects(reserve(other), "TH409");
  assert.equal(await settle(held, "cs_test_first", "expired", null, amount + 1), false);
  assert.equal(await settle(held, "cs_test_first", "expired", null, amount, randomUUID()), false);
  assert.equal(await settle(held, "cs_test_first", "expired", null), true);
  assert.equal(await settle(held, "cs_test_first", "paid", "evt_late"), true);

  const unbound = await reserve(other);
  assert.equal(await cancel(unbound), true);
  assert.equal(await bind(unbound, "cs_test_canceled"), false);
  const drifted = await reserve(winner);
  await query(null, `UPDATE tabehodai_cohort.stripe_test_checkouts SET expires_at = now() + INTERVAL '30 minutes'
    WHERE id = '${drifted.id}'`);
  const next = await reserve(other);
  assert.notEqual(next.id, drifted.id);
  assert.equal(await bind(drifted, "cs_test_drifted"), false);
  assert.equal(await bind(next, "cs_test_second"), true);
  assert.equal(await settle(next, "cs_test_second", "paid", null), false);
  assert.equal(await settle(next, "cs_test_second", "paid", "evt_paid"), true);
  assert.equal(await settle(next, "cs_test_second", "paid", "evt_paid"), true);
  assert.equal(await settle(next, "cs_test_second", "expired", "evt_late_expired"), true);
  assert.equal(await find(other), null);
  assert.equal((await web("member_status", other.receipt)).testPaymentState, "paid");
  await rejects(reserve(other), "TH409");
  await rejects(reserve(winner), "TH409");

  const status = await web("cohort_status", owner, cohort.id);
  assert.equal(status.testCheckout.paidCount, 1);
  assert.equal(status.fundingApproved, false);
  assert.equal(status.state, "open");
  assert.equal(status.confirmedCount, 0);
  assert.equal(await query(null, "SELECT count(*) FROM tabehodai_cohort.jobs"), "0");
  assert.equal(await take(), null);
  assert.equal(await query(null, "SELECT cohort_id FROM tabehodai_cohort.capacity"), "");
});

test("concurrent verified contacts create one activation and credentials are spent once", async () => {
  await setup();
  const cohort = await create();
  const alpha = address("alpha@example.test");
  const bravo = address("bravo@example.test");
  const charlie = address("charlie@example.test");
  await join(cohort, alpha, bravo, charlie);
  await verificationJobs(alpha, bravo, charlie);
  await web("confirm_contact", alpha.verification);

  // Hold the cohort row while each connection starts the last-seat request.
  const raceLock = command("psql", [...args, "-c", `BEGIN;
    SELECT id FROM tabehodai_cohort.cohorts WHERE id = ${literal(cohort.id)} FOR UPDATE;
    SELECT pg_sleep(0.2);
    COMMIT;`]);
  const race = await Promise.allSettled([web("confirm_contact", bravo.verification), web("confirm_contact", charlie.verification)]);
  await raceLock;
  const [winner] = race.flatMap((outcome, index) => outcome.status === "fulfilled" ? [index ? charlie : bravo] : []);
  assert.ok(winner);
  assert.equal(race.filter((outcome) => outcome.status === "fulfilled").length, 1);
  assert.match(race.find((outcome) => outcome.status === "rejected").reason.stderr, /TH410/);
  assert.equal((await web("confirm_contact", winner.verification)).state, "queued");
  assert.equal(await query(null, "SELECT count(*) FROM tabehodai_cohort.jobs WHERE kind = 'activate'"), "1");

  const jobs = await Promise.all([take("worker-one"), take("worker-two")]);
  assert.equal(jobs.filter(Boolean).length, 1);
  let [activation] = jobs.filter(Boolean);
  assert.equal(activation.kind, "activate");
  assert.equal(activation.activationJobId, activation.id);
  assert.deepEqual(new Set(activation.members.map((m) => m.id)), new Set([alpha.id, winner.id]));
  assert.equal(await worker("record_activation_submission", activation.id, activation.leaseToken, allowanceId), true);
  assert.equal(await worker("record_activation_submission", activation.id, activation.leaseToken, allowanceId), false);
  assert.equal(activation.cohort.ownerId, owner);
  const short = new Date(Date.now() + 60_000).toISOString();
  const adequate = new Date(Date.now() + 600_000).toISOString();
  const probe = (job, podId, runnerExpiresAt = adequate) =>
    worker("record_activation_probe", job.id, job.leaseToken, podId, runnerExpiresAt, 5);
  await rejects(probe(activation, "fixture-pod", short), "TH422");
  const frozen = await probe(activation, "fixture-pod");
  assert.equal(frozen.podId, "fixture-pod");
  assert.ok(Date.parse(frozen.accessUntil) > Date.now());
  assert.equal(await probe(activation, "second-pod"), null);

  // Provisioning may resume under a different worker lease. Neither its
  // recovery nor a second probe on the same pod can extend the key deadline.
  const original = activation;
  await query(null, `UPDATE tabehodai_cohort.jobs SET lease_until = now() - interval '1 second'
    WHERE id = ${literal(original.id)}`);
  activation = await take("replacement");
  assert.equal(activation.probePodId, frozen.podId);
  assert.equal(activation.probeAccessUntil, frozen.accessUntil);
  assert.equal(await probe(original, frozen.podId), null);
  assert.deepEqual(await probe(activation, frozen.podId), frozen);

  const ready = [alpha, winner].map((p) => {
    p.key = "sk-fixture-" + randomUUID();
    return {
      memberId: p.id, claimHash: p.claim,
      credential: sealCredential(wrappingKey, { cohortId: cohort.id, memberId: p.id, key: p.key }),
    };
  });

  await rejects(worker("complete_activation", activation.id, activation.leaseToken, JSON.stringify(ready), short, 5), "TH422");
  await rejects(worker("complete_activation", activation.id, activation.leaseToken, JSON.stringify(ready.slice(0, 1)), adequate, 5), "TH400");
  assert.equal(await worker("complete_activation", activation.id, activation.leaseToken, JSON.stringify(ready), adequate, 5), true);
  assert.equal(await worker("complete_activation", activation.id, activation.leaseToken, JSON.stringify(ready), adequate, 5), false);
  const status = await web("cohort_status", owner, cohort.id);
  assert.equal(status.expiresAt, frozen.accessUntil);
  assert.equal(Date.parse(status.expiresAt) - Date.parse(status.startsAt), 60_000);
  assert.equal(status.confirmedCount, 2);
  assert.equal(status.members.length, 3);
  assert.equal(status.state, "active");
  assert.equal(await web("redeem_claim", hash("invalid")), null);

  // A web handler can roll back consumption when the envelope key is unavailable.
  const rollback = await query("web", `BEGIN; ${call("redeem_claim", alpha.claim)}; ROLLBACK;`);
  assert.throws(() => openCredential("ef".repeat(32), JSON.parse(rollback)), /Unable to open/);
  const redemptions = await Promise.all([web("redeem_claim", alpha.claim), web("redeem_claim", alpha.claim)]);
  assert.equal(redemptions.filter(Boolean).length, 1);
  const [redemption] = redemptions.filter(Boolean);
  assert.equal(redemption.model, model);
  assert.equal(openCredential(wrappingKey, redemption), alpha.key);
  assert.throws(() => openCredential(wrappingKey, { ...redemption, memberId: winner.id }), /Unable to open/);
  assert.ok((await web("member_status", alpha.receipt)).claimedAt);

  const notify = await take();
  assert.equal(notify.kind, "notify");
  assert.equal(notify.expiresAt, status.expiresAt);
  assert.equal(notify.validUntil, status.expiresAt);
  assert.equal(await worker("retry_job", notify.id, notify.leaseToken, "smtp_unavailable", 0), true);
  assert.equal(await worker("complete_job", notify.id, notify.leaseToken), false);
  const notices = [await take(), await take()];
  assert.equal(notices.filter((n) => n.id === notify.id)[0].attempt, 2);
  for (const notice of notices) {
    assert.equal(await worker("complete_job", notice.id, notice.leaseToken), true);
  }
  assert.equal((await web("member_status", alpha.receipt)).deliveryState, "sent");

  await query(null, `UPDATE tabehodai_cohort.cohorts SET expires_at = now() - interval '1 second';
    UPDATE tabehodai_cohort.jobs SET available_at = now() - interval '1 second' WHERE kind = 'teardown'`);
  assert.equal(await web("redeem_claim", winner.claim), null);
  const teardown = await take();
  assert.equal(teardown.kind, "teardown");
  assert.equal(teardown.activationJobId, activation.id);
  assert.equal(await worker("complete_job", teardown.id, teardown.leaseToken), true);
  assert.equal((await web("cohort_status", owner, cohort.id)).state, "ended");
  assert.equal(await query(null, "SELECT count(credential) + count(claim_hash) FROM tabehodai_cohort.members"), "0");
  assert.equal(await take(), null);
});

test("an elapsed probe deadline cannot be extended or publish ready access", async () => {
  await setup();
  const { id: cohortId, participant } = await queueOne();
  const activation = await take();
  const { id, leaseToken } = activation;
  const runnerExpiry = new Date(Date.now() + 600_000).toISOString();
  assert.equal(await worker("record_activation_submission", id, leaseToken, allowanceId), true);
  assert.ok(await worker("record_activation_probe", id, leaseToken, "fixture-pod", runnerExpiry, 5));
  await query(null, `UPDATE tabehodai_cohort.jobs SET probe_access_until = now() - interval '1 second'
    WHERE id = ${literal(id)}`);

  const ready = [{
    memberId: participant.id, claimHash: participant.claim,
    credential: sealCredential(wrappingKey, { cohortId, memberId: participant.id, key: "sk-fixture" }),
  }];
  assert.equal(await worker("record_activation_probe", id, leaseToken, "fixture-pod", runnerExpiry, 5), null);
  assert.equal(await worker("complete_activation", id, leaseToken, JSON.stringify(ready), runnerExpiry, 5), false);
  assert.equal(await web("redeem_claim", participant.claim), null);
  assert.equal(await query(null, "SELECT count(*) FROM tabehodai_cohort.jobs WHERE kind = 'notify'"), "0");

  assert.equal(await worker("fail_activation", id, leaseToken, "access_window_elapsed"), true);
  assert.equal((await take()).kind, "teardown");
});

test("ambiguous launch and expired leases retain one capacity owner through teardown", async () => {
  await setup();
  const alpha = await queueOne();
  const launch = await take();
  assert.equal(launch.cohort.id, alpha.id);
  assert.equal(await worker("record_activation_submission", launch.id, launch.leaseToken, allowanceId), true);
  assert.equal(await worker("renew_lease", launch.id, launch.leaseToken, 60), true);

  const bravo = await queueOne();
  assert.equal(await take(), null);
  await query(null, `UPDATE tabehodai_cohort.jobs SET lease_until = now() - interval '1 second'
    WHERE id = ${literal(launch.id)}`);
  assert.equal(await worker("renew_lease", launch.id, launch.leaseToken, 60), false);

  const recovered = await take("replacement-worker");
  assert.equal(recovered.id, launch.id);
  assert.equal(recovered.attempt, 2);
  assert.notEqual(recovered.leaseToken, launch.leaseToken);
  assert.ok(recovered.submittedAt);
  assert.equal(recovered.runnerAllowanceId, allowanceId);
  assert.equal(await worker("fail_activation", launch.id, launch.leaseToken, "stale_worker"), false);
  assert.equal(await worker("quarantine_job", recovered.id, recovered.leaseToken, "runner_ambiguous"), true);
  assert.equal((await web("cohort_status", owner, alpha.id)).attentionCode, "runner_ambiguous");
  assert.equal(await take(), null);
  assert.equal(await worker("resume_job", recovered.id), true);

  const resumed = await take();
  assert.equal(resumed.id, launch.id);
  assert.equal(await worker("fail_activation", resumed.id, resumed.leaseToken, "runner_failed"), true);
  assert.equal((await web("cohort_status", owner, alpha.id)).state, "ending");
  const teardown = await take();
  assert.equal(teardown.kind, "teardown");
  assert.equal(teardown.activationJobId, launch.id);
  assert.equal(teardown.runnerAllowanceId, allowanceId);
  assert.equal(teardown.members[0].id, alpha.participant.id);
  assert.equal(await worker("retry_job", teardown.id, teardown.leaseToken, "runner_not_down", 60), true);
  assert.equal(await take(), null);

  await query(null, `UPDATE tabehodai_cohort.jobs SET available_at = now() - interval '1 second'
    WHERE id = ${literal(teardown.id)}`);
  const retriedTeardown = await take();
  assert.equal(retriedTeardown.id, teardown.id);
  assert.equal(retriedTeardown.attempt, 2);
  assert.equal(await worker("complete_job", retriedTeardown.id, retriedTeardown.leaseToken), true);
  assert.equal((await web("cohort_status", owner, alpha.id)).state, "failed");

  const next = await take();
  assert.equal(next.cohort.id, bravo.id);
  assert.equal(await worker("fail_activation", next.id, next.leaseToken, "runner_not_configured"), true);
  assert.equal((await web("cohort_status", owner, bravo.id)).state, "failed");
  assert.equal(await take(), null);
});

test("a lease that expires while waiting on a row lock cannot be renewed", async () => {
  await setup();
  await queueOne();
  const job = await take("original-worker", 8);
  const lockedJob = `FROM tabehodai_cohort.jobs WHERE id = ${literal(job.id)}`;
  const deadline = await query(null, `SELECT lease_until ${lockedJob}`);
  const lock = command("psql", [...args,
    "-c", "BEGIN",
    "-c", `SELECT id ${lockedJob} FOR UPDATE`,
    "-c", `SELECT pg_sleep_until(lease_until + interval '100 milliseconds') ${lockedJob}`,
    "-c", "COMMIT",
  ]);

  await Promise.race([
    once(lock.child.stdout, "data"),
    lock.then(() => assert.fail("The row lock was released before the request started")),
  ]);
  const renewal = await query("worker", `
    WITH request AS MATERIALIZED (SELECT clock_timestamp() AS started)
    SELECT json_build_object('started', started, 'renewed',
      tabehodai_cohort.renew_lease(${literal(job.id)}, ${literal(job.leaseToken)}, 60))
    FROM request`);
  await lock;

  const result = JSON.parse(renewal);
  assert.ok(Date.parse(result.started) < Date.parse(deadline), "the request started during the original lease");
  assert.equal(result.renewed, false);
  const recovered = await take("replacement-worker");
  assert.equal(recovered.id, job.id);
  assert.notEqual(recovered.leaseToken, job.leaseToken);
});

test("verification delivery retries have a fixed ceiling", async () => {
  await setup();
  const cohort = await create({ seats: 1 });
  const p = address("bounded@example.test");
  await join(cohort, p);
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const mail = await take();
    assert.equal(mail.attempt, attempt);
    assert.equal(await worker("record_verification_hash", mail.id, mail.leaseToken, p.verification), true);
    assert.equal(await worker("retry_job", mail.id, mail.leaseToken, "smtp_unavailable", 0), true);
  }
  const heldId = await query(null, "SELECT id FROM tabehodai_cohort.jobs WHERE hold_at IS NOT NULL");
  assert.equal((await web("cohort_status", owner, cohort.id)).attentionCode, "smtp_unavailable");
  assert.equal(await worker("resume_job", heldId), false);
  await join(cohort, p, { ...p, receipt: hash(randomUUID()) });
  assert.equal(await take(), null);
});
