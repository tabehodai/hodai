import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import pg from "pg";
import { chromium } from "playwright";

import { MODEL, databaseUrl, psql, startPortal } from "./cohort-fixtures.mjs";

test("friend signup status shows cohort progress without exposing the signup roster", { timeout: 60_000 }, async (t) => {
  const password = randomBytes(24).toString("hex");
  psql("-f", "../../control/cohorts/install.sql");
  psql("-c", `CREATE ROLE progress_test_web LOGIN IN ROLE tabehodai_cohort_web PASSWORD '${password}'`);
  const db = new pg.Client({ connectionString: databaseUrl() });
  await db.connect();
  t.after(() => db.end());
  const webDatabase = databaseUrl("progress_test_web", password);
  const sessionKey = randomBytes(32);
  const { origin } = await startPortal(t, {
    TABEHODAI_COHORT_DATABASE_URL: webDatabase,
    TABEHODAI_PILOT_SESSION_KEY: sessionKey.toString("hex"),
  });
  const browser = await chromium.launch({ executablePath: process.env.TABEHODAI_TEST_CHROMIUM || undefined });
  t.after(() => browser.close());
  const friend = await browser.newPage();
  const outsider = await browser.newPage();
  const otherEmail = "another-friend@example.test";
  const email = "friend@example.test";

  async function action(page, action, fields) {
    return page.request.post(origin + "/api/pilot", {
      headers: { Origin: origin, "Content-Type": "application/json" },
      data: { action, ...fields },
    });
  }

  async function cohort(funded) {
    const cohortId = randomUUID();
    const token = createHmac("sha256", sessionKey).update("invite." + cohortId).digest("base64url");
    const inviteHash = createHash("sha256").update(token).digest("hex");
    await db.query(`INSERT INTO tabehodai_cohort.cohorts
      (id, owner_id, model, duration_seconds, member_count, concurrency, invite_hash, created_at, join_expires_at, funding_approved)
      VALUES ($1, 'fixture-organizer', $2, 3600, 2, 2, $3, now(), now() + interval '2 hours', $4)`,
    [cohortId, MODEL, inviteHash, funded]);
    return { cohortId, token };
  }

  async function join(page, { token }, address) {
    assert.ok((await action(page, "invite", { token })).ok());
    const response = await action(page, "join", { token, email: address });
    assert.ok(response.ok());
    return response.json();
  }

  async function openStatus({ cohortId }, heading) {
    await friend.goto(origin + "/status/" + cohortId);
    await friend.getByRole("heading", { name: heading, exact: true }).waitFor();
    return friend.getByRole("region", { name: "Cohort progress" });
  }

  const recruiting = await cohort(false);
  const publicInvite = await (await action(outsider, "invite", { token: recruiting.token })).json();
  assert.equal(publicInvite.invite.joinedCount, undefined);
  assert.equal(publicInvite.invite.interestCount, undefined);
  assert.equal((await action(outsider, "member", { cohortId: recruiting.cohortId })).status(), 404);
  assert.deepEqual(await join(friend, recruiting, email), await join(outsider, recruiting, email.toUpperCase()));
  const live = await (await action(friend, "member", { cohortId: recruiting.cohortId })).json();
  assert.equal(live.interestCount, undefined);
  assert.deepEqual(live, await (await action(outsider, "member", { cohortId: recruiting.cohortId })).json());
  const interest = await openStatus(recruiting, "Interest registered");
  await interest.getByText("Recruiting", { exact: true }).waitFor();
  await interest.getByText("Target seats", { exact: true }).waitFor();
  await interest.getByText("Signup deadline", { exact: true }).waitFor();
  assert.equal(await interest.getByText("Interest signups", { exact: true }).count(), 0);
  assert.equal(await interest.getByText("Access started", { exact: true }).count(), 0);

  const writer = new pg.Client({ connectionString: webDatabase });
  const reader = new pg.Client({ connectionString: webDatabase, options: "-c statement_timeout=5000" });
  await Promise.all([writer.connect(), reader.connect()]);
  t.after(() => Promise.all([writer.end(), reader.end()]));
  await writer.query("BEGIN");
  const { rows: [{ invite_hash, receipt_hash }] } = await db.query(`SELECT c.invite_hash, m.receipt_hash
    FROM tabehodai_cohort.cohorts c JOIN tabehodai_cohort.members m ON m.cohort_id = c.id
    WHERE c.id = $1`, [recruiting.cohortId]);
  await db.query(`UPDATE tabehodai_cohort.cohorts
    SET join_expires_at = clock_timestamp() + interval '2 seconds' WHERE id = $1`, [recruiting.cohortId]);
  const { rows: [{ signup }] } = await writer.query("SELECT tabehodai_cohort.join_cohort($1, $2, $3) AS signup",
    [invite_hash, otherEmail, randomBytes(32).toString("hex")]);
  assert.equal(signup.joinedCount, 2, "The second interest was admitted before the deadline");
  await db.query(`SELECT pg_sleep(greatest(0, extract(epoch FROM join_expires_at - clock_timestamp())) + 0.05)
    FROM tabehodai_cohort.cohorts WHERE id = $1`, [recruiting.cohortId]);
  async function commitWhenReaderWaits() {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const { rows: [{ blockers }] } = await db.query("SELECT pg_blocking_pids($1) AS blockers", [reader.processID]);
      if (blockers.includes(writer.processID)) {
        await writer.query("COMMIT");
        return;
      }
      await delay(25);
    }
    assert.fail("The post-deadline receipt read did not wait for the admitted signup");
  }
  const [{ rows: [{ status: settled }] }] = await Promise.all([
    reader.query("SELECT tabehodai_cohort.member_status($1) AS status", [receipt_hash]),
    commitWhenReaderWaits(),
  ]);
  assert.equal(settled.joinedCountSettled, true);
  assert.equal(settled.joinedCount, 2, "The waiting read includes the signup that just committed");

  await interest.getByRole("button", { name: "Refresh status" }).click();
  await interest.getByText("Signup closed", { exact: true }).waitFor();
  const interestCount = interest.locator("div").filter({
    has: friend.getByText("Interest signups", { exact: true }),
  }).locator("dd");
  assert.equal(await interestCount.textContent(), "2");
  const privateResponse = await action(friend, "member", { cohortId: recruiting.cohortId });
  assert.match(privateResponse.headers()["cache-control"], /no-store/);
  const rawStatus = await privateResponse.text();
  const privateStatus = JSON.parse(rawStatus);
  assert.equal(privateStatus.interestCount, 2);
  assert.equal(privateStatus.joinedCount, undefined);
  assert.equal(privateStatus.joinedCountSettled, undefined);
  for (const privateValue of [email, otherEmail, recruiting.token]) {
    assert.ok(!rawStatus.includes(privateValue));
    assert.ok(!(await friend.content()).includes(privateValue));
  }
  assert.equal((await action(outsider, "member", { cohortId: recruiting.cohortId })).status(), 404);

  const funded = await cohort(true);
  await join(friend, funded, email);
  const fundedProgress = await openStatus(funded, "Check your email to confirm");
  await fundedProgress.getByText("0 of 2 confirmed", { exact: true }).waitFor();
  await db.query("UPDATE tabehodai_cohort.members SET confirmed_at = now() WHERE cohort_id = $1", [funded.cohortId]);
  await fundedProgress.getByRole("button", { name: "Refresh status" }).click();
  await friend.getByRole("heading", { name: "Your seat is confirmed", exact: true }).waitFor();
  await fundedProgress.getByText("1 of 2 confirmed", { exact: true }).waitFor();

  await db.query(`UPDATE tabehodai_cohort.cohorts SET state = 'active',
    starts_at = now() - interval '1 hour', expires_at = now() - interval '1 minute' WHERE id = $1`, [funded.cohortId]);
  await fundedProgress.getByRole("button", { name: "Refresh status" }).click();
  await friend.getByRole("heading", { name: "Access has ended", exact: true }).waitFor();
  for (const label of ["Access ended", "Access started", "Access deadline", "Last checked"]) {
    await fundedProgress.getByText(label, { exact: label !== "Last checked" }).waitFor();
  }

  const stripe = await cohort(false);
  await db.query("INSERT INTO tabehodai_cohort.stripe_test_cohorts VALUES ($1, 'usd', 100)", [stripe.cohortId]);
  await join(friend, stripe, email);
  await db.query(`INSERT INTO tabehodai_cohort.stripe_test_checkouts
    (cohort_id, member_id, status, session_id, settled_event_id, expires_at, return_url)
    SELECT cohort_id, id, 'paid', 'cs_test_fixture', 'evt_fixture', now() + interval '1 hour', $2
    FROM tabehodai_cohort.members WHERE cohort_id = $1`, [stripe.cohortId, origin]);
  const stripeProgress = await openStatus(stripe, "Test payment recorded");
  await stripeProgress.getByText("1 of 2 test payments recorded", { exact: true }).waitFor();
  assert.equal(await stripeProgress.getByText("Interest signups", { exact: true }).count(), 0);
  assert.equal(await stripeProgress.getByText("Access started", { exact: true }).count(), 0);
});
