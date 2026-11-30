import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";

import { chromium } from "playwright";
import { databaseUrl, psql, startPortal } from "./cohort-fixtures.mjs";

async function clickAction(page, label, action, status = 200) {
  const [response] = await Promise.all([
    page.waitForResponse((response) => response.url().endsWith("/api/pilot")
      && response.request().method() === "POST" && response.request().postDataJSON()?.action === action),
    page.getByRole("button", { name: label, exact: true }).click({ timeout: 10_000 }),
  ]);
  assert.equal(response.status(), status);
  if (action !== "join" || status !== 200) return response.json();
}

test("organizers publish their own caps and friends enroll without sharing their choices", { timeout: 90_000 }, async (t) => {
  const password = randomBytes(24).toString("hex");
  psql("-f", "../../control/cohorts/install.sql");
  psql("-c", `CREATE ROLE commitment_fixture_web LOGIN IN ROLE tabehodai_cohort_web PASSWORD '${password}'`);
  const { origin } = await startPortal(t, {
    TABEHODAI_COHORT_DATABASE_URL: databaseUrl("commitment_fixture_web", password),
    TABEHODAI_PILOT_SESSION_KEY: randomBytes(32).toString("hex"),
  });
  const browser = await chromium.launch({ executablePath: process.env.TABEHODAI_TEST_CHROMIUM || undefined });
  t.after(() => browser.close());

  const organizer = await browser.newPage();
  await organizer.goto(origin + "/login");
  await organizer.getByRole("button", { name: "Create account", exact: true }).click();
  await organizer.getByLabel("Organizer ID").fill("commitment-fixture");
  await organizer.getByLabel("Password", { exact: true }).fill("fixture organizer password");
  await clickAction(organizer, "Create account", "create-account", 201);
  await organizer.getByLabel("Seats", { exact: true }).fill("4");
  const cohort = await clickAction(organizer, "Create cohort", "create", 201);
  const invite = await organizer.getByLabel("Signup link", { exact: true }).inputValue();
  async function openFriend(email, zone = "Asia/Tokyo") {
    const page = await browser.newPage({ timezoneId: zone, locale: "en-US" });
    await page.goto(invite);
    await page.getByLabel("Email address").fill(email);
    return page;
  }

  const early = await openFriend("first@example.test", "America/Los_Angeles");
  await clickAction(early, "Register interest", "join");
  await early.getByRole("heading", { name: "Interest registered" }).waitFor();
  const earlyDuplicate = await openFriend("FIRST@EXAMPLE.TEST");
  await clickAction(earlyDuplicate, "Register interest", "join");
  await earlyDuplicate.getByRole("heading", { name: "Interest registered" }).waitFor();

  const fresh = await openFriend("fresh@example.test");

  await organizer.getByLabel("Time zone", { exact: true }).fill("UTC");
  const nextDay = (new Date().getUTCDay() % 7) + 1;
  for (const [index, day] of [[1, nextDay], [2, (nextDay % 7) + 1]]) {
    const group = organizer.getByRole("group", { name: `Window ${index}` });
    await group.getByLabel("Day").selectOption(String(day));
    await group.getByLabel("Starts").fill("09:30");
    await group.getByLabel("Ends").fill("11:00");
  }
  await clickAction(organizer, "Publish proposed times", "publish-peak-windows");
  for (const [page, preference] of [[early, 1], [earlyDuplicate, 2]]) {
    await clickAction(page, "Refresh status", "member");
    await page.getByRole("region", { name: "Peak hours" }).getByRole("checkbox").nth(preference - 1).check();
    const vote = await clickAction(page, "Save preferences", "save-peak-preferences");
    assert.deepEqual(vote.peakPlan.preferredWindowIds, [preference]);
  }
  await organizer.getByRole("checkbox").first().check();
  await clickAction(organizer, "Choose peak hours", "choose-peak-windows");
  await organizer.getByRole("button", { name: "Add a tier" }).click();
  for (const [index, name, spots, outside, inside] of [
    [1, "Morning ensemble", "1", "0", "10"], [2, "Always open", "59", "6", "6"],
  ]) {
    const group = organizer.getByRole("group", { name: `Tier ${index}`, exact: true });
    await group.getByLabel("Tier name").fill(name);
    await group.getByLabel("Available spots").fill(spots);
    await group.getByLabel("Simultaneous requests outside peak").fill(outside);
    await group.getByLabel("Simultaneous requests during peak").fill(inside);
    if (outside !== inside) await group.getByRole("checkbox").first().check();
  }
  const published = await clickAction(organizer, "Publish proposed tiers", "publish-commitment-plan");
  assert.equal(published.id, cohort.id);
  assert.equal(published.memberCount, 4);
  assert.ok(!("interestLimit" in published));
  const { planId, status, tiers } = published.commitmentPlan;
  assert.equal(status, "proposed");
  assert.deepEqual(tiers.map((tier) => tier.remainingSpots), [1, 59]);

  await clickAction(early, "Refresh status", "member");
  await early.getByLabel("Choose a tier").selectOption("1");
  const enrolled = await clickAction(early, "Register for this tier", "choose-commitment-tier");
  assert.equal(enrolled.selectedCommitmentTierId, 1);
  assert.equal(enrolled.commitmentPlan.planId, planId);
  assert.deepEqual(enrolled.peakPlan.preferredWindowIds, [1]);
  await clickAction(earlyDuplicate, "Refresh status", "member");
  await earlyDuplicate.getByLabel("Choose a tier").selectOption("2");
  const maskedEnrollment = await clickAction(earlyDuplicate, "Register for this tier", "choose-commitment-tier");
  assert.equal(maskedEnrollment.selectedCommitmentTierId, 2);
  assert.deepEqual(maskedEnrollment.peakPlan.preferredWindowIds, [2]);
  assert.deepEqual(Object.keys(maskedEnrollment.peakPlan).sort(), Object.keys(enrolled.peakPlan).sort());
  await earlyDuplicate.getByRole("heading", { name: "Always open" }).waitFor();
  const own = early.getByRole("region", { name: "Your proposed tier" });
  await own.getByRole("heading", { name: "Morning ensemble" }).waitFor();
  assert.ok((await own.innerText()).includes("Closed to new requests"));
  assert.equal(await own.getByText("Always open", { exact: true }).count(), 0);
  const visibleOpening = await own.locator("time").innerText();
  const local = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles", weekday: "short", month: "short", day: "numeric",
    year: "numeric", hour: "numeric", minute: "numeric", timeZoneName: "shortOffset",
  });
  assert.equal(visibleOpening, local.format(new Date(enrolled.commitmentPlan.tiers[0].nextOpeningAt)));

  const duplicate = await openFriend("FIRST@EXAMPLE.TEST");
  await clickAction(fresh, "Register interest", "join", 409);
  await fresh.getByLabel("Choose a tier").waitFor();
  assert.equal(await fresh.getByLabel("Email address").inputValue(), "fresh@example.test");
  assert.equal(await duplicate.getByText("Spots remaining", { exact: true }).count(), 0);
  for (const page of [duplicate, fresh]) await page.getByLabel("Choose a tier").selectOption("1");
  const duplicateFull = await clickAction(duplicate, "Register for this tier", "join", 409);
  assert.match(duplicateFull.error, /All spots/);
  assert.deepEqual(await clickAction(fresh, "Register for this tier", "join", 409), duplicateFull);
  for (const page of [duplicate, fresh]) {
    await page.getByLabel("Choose a tier").selectOption("2");
    await clickAction(page, "Register for this tier", "join");
    await page.getByRole("heading", { name: "Always open" }).waitFor();
    await page.reload();
    await page.getByRole("region", { name: "Your proposed tier" }).getByRole("heading", { name: "Always open" }).waitFor();
  }
  await early.reload();
  await own.getByRole("heading", { name: "Morning ensemble" }).waitFor();
  const dashboard = await clickAction(organizer, "Refresh status", "organizer");
  assert.deepEqual(dashboard.cohorts[0].commitmentPlan.tiers.map((tier) => tier.remainingSpots), [0, 58]);
  assert.equal(dashboard.cohorts[0].joinedCount, 2);
});
