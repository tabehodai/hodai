import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";

import { chromium } from "playwright";

import { databaseUrl, psql, startPortal } from "./cohort-fixtures.mjs";

async function clickAction(page, label, action, status = 200) {
  const pending = page.waitForResponse((response) => response.url().endsWith("/api/pilot")
    && response.request().method() === "POST" && response.request().postDataJSON()?.action === action);
  await page.getByRole("button", { name: label, exact: true }).click();
  const response = await pending;
  assert.equal(response.status(), status);
  if (action !== "join") return response.json();
}

test("friends see weekly peak windows in their own zones and can edit only their receipt's preferences", { timeout: 90_000 }, async (t) => {
  const password = randomBytes(24).toString("hex");
  psql("-f", "../../control/cohorts/install.sql");
  psql("-c", `CREATE ROLE peak_acceptance_web LOGIN IN ROLE tabehodai_cohort_web PASSWORD '${password}'`);
  const { origin } = await startPortal(t, {
    TABEHODAI_COHORT_DATABASE_URL: databaseUrl("peak_acceptance_web", password),
    TABEHODAI_PILOT_SESSION_KEY: randomBytes(32).toString("hex"),
  });
  const browser = await chromium.launch({ executablePath: process.env.TABEHODAI_TEST_CHROMIUM || undefined });
  t.after(() => browser.close());

  const organizer = await browser.newPage();
  await organizer.addInitScript(() => { Intl.supportedValuesOf = undefined; });
  await organizer.goto(origin + "/login");
  await organizer.getByRole("button", { name: "Create account", exact: true }).click();
  await organizer.getByLabel("Organizer ID").fill("peak-fixture");
  await organizer.getByLabel("Password", { exact: true }).fill("fixture organizer password");
  await clickAction(organizer, "Create account", "create-account", 201);
  await organizer.getByLabel("Seats", { exact: true }).fill("4");
  await clickAction(organizer, "Create cohort", "create", 201);
  for (const [index, start, end] of [[1, "09:30", "11:00"], [2, "21:00", "22:30"]]) {
    const group = organizer.getByRole("group", { name: `Window ${index}` });
    await group.getByLabel("Starts").fill(start);
    await group.getByLabel("Ends").fill(end);
  }
  const zone = organizer.getByLabel("Time zone", { exact: true });
  await zone.fill("Unknown/Zone");
  const rejectedZone = await clickAction(organizer, "Publish proposed times", "publish-peak-windows", 400);
  assert.match(rejectedZone.error, /supported time zone/);
  await zone.fill("America/New_York");
  const published = await clickAction(organizer, "Publish proposed times", "publish-peak-windows");
  assert.equal(published.interestLimit, 50);
  assert.equal(published.memberCount, 4);
  const invite = await organizer.getByLabel("Signup link", { exact: true }).inputValue();
  const preset = published.peakPlan.windows.map((window) => window.id);

  async function join(email, zone) {
    const friend = await browser.newPage({ timezoneId: zone, locale: "en-US" });
    await friend.goto(invite);
    const proposed = friend.getByRole("heading", { name: "Proposed peak hours" });
    await proposed.waitFor();
    const invitation = friend.getByRole("region", { name: "Peak hours" });
    assert.equal(await invitation.getByText(/\bvotes?\b/).count(), 0);
    assert.match(await invitation.innerText(), new RegExp(`Next occurrences in ${zone}`));
    const displayed = await invitation.locator("time").first().innerText();
    const format = new Intl.DateTimeFormat("en-US", {
      timeZone: zone, weekday: "short", month: "short", day: "numeric", year: "numeric",
      hour: "numeric", minute: "numeric", timeZoneName: "shortOffset",
    });
    assert.equal(displayed, format.format(new Date(published.peakPlan.windows[0].nextStartAt)));
    await friend.getByLabel("Email address").fill(email);
    await clickAction(friend, "Register interest", "join");
    await friend.getByRole("checkbox").first().waitFor();
    return friend;
  }

  const west = await join("west@example.test", "America/Los_Angeles");
  await west.getByRole("checkbox").first().check();
  const western = await clickAction(west, "Save preferences", "save-peak-preferences");
  assert.deepEqual(western.peakPlan.preferredWindowIds, [preset[0]]);
  assert.ok(western.peakPlan.windows.every((window) => !("votes" in window)));

  const duplicate = await join("WEST@EXAMPLE.TEST", "Asia/Tokyo");
  assert.equal(await duplicate.getByRole("checkbox", { checked: true }).count(), 0);
  await duplicate.getByRole("checkbox").last().check();
  const duplicateVote = await clickAction(duplicate, "Save preferences", "save-peak-preferences");
  assert.deepEqual(duplicateVote.peakPlan.preferredWindowIds, [preset[1]]);
  await duplicate.reload();
  await duplicate.getByRole("checkbox", { checked: true }).waitFor();

  const east = await join("east@example.test", "Asia/Tokyo");
  assert.equal(await east.getByRole("checkbox", { checked: true }).count(), 0);
  await east.getByRole("checkbox").last().check();
  await clickAction(east, "Save preferences", "save-peak-preferences");
  await west.reload();
  await west.getByRole("checkbox", { name: /Monday/, checked: true }).waitFor();

  const unauthorized = await browser.newPage();
  await unauthorized.goto(origin + "/login");
  const noReceipt = await unauthorized.request.post(origin + "/api/pilot", {
    headers: { Origin: origin }, data: { action: "save-peak-preferences", cohortId: published.id, windowIds: preset },
  });
  assert.equal(noReceipt.status(), 404);

  const tally = await clickAction(organizer, "Refresh status", "organizer");
  const [cohort] = tally.cohorts;
  assert.deepEqual(cohort.peakPlan.windows.map((window) => window.votes), [1, 1]);
  assert.equal(cohort.members.length, 2);
  assert.ok(!("preferredWindowIds" in cohort.peakPlan));
  assert.ok(cohort.members.every((member) => !("preferredWindowIds" in member)));
  for (const checkbox of await organizer.getByRole("checkbox").all()) await checkbox.check();
  await clickAction(organizer, "Choose peak hours", "choose-peak-windows");
  await clickAction(east, "Refresh status", "member");
  await east.getByRole("heading", { name: "Chosen peak hours" }).waitFor();
  assert.equal(await east.getByRole("checkbox").count(), 0);
  assert.equal(await east.getByRole("region", { name: "Peak hours" }).locator("time").count(), 4);
});
