import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import pg from "pg";
import { chromium } from "playwright";

import { sealCredential } from "../../../control/cohorts/credentials.mjs";
import { createGateway, createMail, createRunner } from "../../../control/worker/adapters.mjs";
import { createWorkerStore } from "../../../control/worker/store.mjs";
import { createWorker } from "../../../control/worker/worker.mjs";
import {
  DECOY_MODEL, MODEL, databaseUrl, psql, scratch, startGateway, startPortal, startSmtp, startUpstream,
} from "./cohort-fixtures.mjs";

const DURATION = 3600;
const READINESS_SECONDS = 900;
const TEARDOWN_SECONDS = 120;
const ALPHA = "alpha@example.test";
const BETA = "beta@example.test";
const ORGANIZER = "pilot-organizer";
const ROUTES = ["/v1/models", "/models", "/v1/chat/completions", "/chat/completions"];
const secret = () => randomBytes(32).toString("hex");
const sha256 = (value) => createHash("sha256").update(value).digest("hex");

function install() {
  const password = secret();
  psql("-f", "../../control/cohorts/install.sql");
  psql("-f", "../../control/cohorts/install.sql");
  psql("-c", `
    CREATE ROLE pilot_fixture_web LOGIN IN ROLE tabehodai_cohort_web PASSWORD '${password}';
    CREATE ROLE pilot_fixture_worker LOGIN IN ROLE tabehodai_cohort_worker PASSWORD '${password}';
    INSERT INTO tabehodai_cohort.offer
      (model, duration_options_seconds, max_members, max_concurrency, join_window_seconds)
    VALUES ('${MODEL}', ARRAY[${DURATION}], 4, 4, 86400);
  `);
  return { web: databaseUrl("pilot_fixture_web", password), worker: databaseUrl("pilot_fixture_worker", password) };
}

function fixtureRunner(owner, allowanceId) {
  let state = "provisioning";
  const calls = [];
  const expiresAt = new Date(Date.now() + 3 * 3600_000).toISOString();
  const runner = createRunner({
    gpuRun: "/fixture/gpu-run",
    command: async (binary, [timeoutFlag, timeout, group, action, ownerFlag, runnerOwner, allowanceFlag, allowance, ...rest]) => {
      assert.equal(binary, "/fixture/gpu-run");
      assert.deepEqual([timeoutFlag, timeout, group, ownerFlag, runnerOwner, allowanceFlag, allowance],
        ["--timeout", "30", "cohort", "--owner", owner, "--allowance-id", allowanceId]);
      const scoped = { owner, allowance_id: allowanceId, model: MODEL };
      if (action === "offer") {
        assert.deepEqual(rest, []);
        return JSON.stringify({ ...scoped, state: "available", lease_expires_at: expiresAt, max_usd_hourly: 0.5, max_total_usd: 1.5, max_members: 2 });
      }
      const [requestFlag, requestId, ...terms] = rest;
      assert.equal(requestFlag, "--request-id");
      calls.push({ action, requestId, terms, observedAt: Date.now() });
      // The controller accepted the wake. The worker loses the response and must look it up.
      if (action === "up") throw new Error("Fixture lost the wake reply");
      if (action === "down") state = "closed";
      return JSON.stringify({ ...scoped, state, request_id: requestId,
        pod_id: "pilot-fixture-pod", expires_at: expiresAt, rate_usd_hourly: 0.5, max_members: 2 });
    },
  });
  return { runner, calls, ready() { state = "ready"; } };
}

async function managedGateway(proxy, directory) {
  const keyDirectory = join(directory, "keys");
  await mkdir(keyDirectory, { mode: 0o700 });
  const issued = new Map();
  const users = new Set();
  const gateway = createGateway({
    apiOrigin: proxy.origin, keyCli: "/fixture/inference-gateway-key", keyDirectory,
    command: async (binary, [action, slug, ...options]) => {
      assert.equal(binary, "/fixture/inference-gateway-key");
      const file = join(keyDirectory, slug + ".env");
      const existing = issued.get(slug);
      if (action === "revoke-cohort") {
        assert.deepEqual(options, []);
        if (existing) {
          const { deleted_keys: deletedKeys } = await proxy.manage("/key/delete", { keys: [sha256(existing)] });
          assert.equal(deletedKeys?.length, 1, "LiteLLM revoked the managed key");
          await rm(file);
          issued.delete(slug);
        }
        return;
      }
      assert.equal(action, "ensure-cohort");
      assert.equal(options.length, 2);
      assert.equal(options[0], "--expires-at");
      const accessUntil = options[1];
      assert.equal(new Date(accessUntil).toISOString(), accessUntil);
      const remainingSeconds = Math.ceil((Date.parse(accessUntil) - Date.now()) / 1000);
      assert.ok(remainingSeconds > 0);
      if (existing) return;
      const user = `inference-cohort-${slug}`;
      const limits = { models: [MODEL], max_parallel_requests: 1, rpm_limit: 20, tpm_limit: 1_000_000 };
      if (!users.has(user)) {
        await proxy.manage("/user/new", { ...limits, user_id: user, user_role: "internal_user", auto_create_key: false });
        users.add(user);
      }
      const { key } = await proxy.manage("/key/generate", {
        ...limits, user_id: user, key_alias: user, allowed_routes: ROUTES,
        duration: `${remainingSeconds}s`,
        metadata: { owner: slug, purpose: "cohort-inference", access_expires_at: accessUntil },
      });
      assert.ok(key?.startsWith("sk-"), "LiteLLM returned a member key");
      issued.set(slug, key);
      await writeFile(file, `TABEHOD_API_KEY=${key}\n`, { mode: 0o600 });
    },
  });
  return { gateway, issued };
}

function mailLink(smtp, recipient, origin, kind) {
  const fragmentName = kind === "access" ? "claim" : kind;
  const prefix = `${origin}/${kind}#${fragmentName}=`;
  const links = smtp.messages.filter((mail) => mail.recipient === recipient).flatMap(({ text }) => {
    const separator = text.indexOf("\r\n\r\n");
    const header = text.slice(0, separator);
    let body = text.slice(separator + 4);
    if (/^Content-Transfer-Encoding: quoted-printable$/mi.test(header)) {
      body = body.replace(/=\r\n/g, "").replace(/=([\dA-F]{2})/g, (_, byte) => String.fromCharCode(parseInt(byte, 16)));
    }
    assert.ok(!/sk-[\w-]{20,}/.test(body), "SMTP message contains no API key");
    return body.split(/\s+/).filter((word) => word.startsWith(prefix));
  });
  assert.equal(links.length, 1, `One ${kind} message reaches each address`);
  return links[0];
}

function fragment(url) {
  return new URLSearchParams(new URL(url).hash.slice(1)).values().next().value;
}

function legacyLink(url) {
  const legacy = new URL(url);
  legacy.pathname = "/pilot" + legacy.pathname;
  return legacy.href;
}

async function fillJoin(page, invite, email) {
  await page.goto(invite);
  await page.getByLabel("Email address").fill(email);
}

async function clickAndReceive(page, button, expected = 200) {
  const [response] = await Promise.all([
    page.waitForResponse((entry) => entry.url().endsWith("/api/pilot") && entry.request().method() === "POST"),
    page.getByRole("button", { name: button, exact: true }).click(),
  ]);
  if (typeof expected === "number") assert.equal(response.status(), expected, `${button} HTTP status`);
  return response;
}

async function chat(proxy, key, model = MODEL) {
  return proxy.api("/v1/chat/completions", key, {
    model, messages: [{ role: "user", content: "Reply with OK." }], max_tokens: 8,
  });
}

test("friend cohort opens after mail confirmation, becomes usable, and expires", { timeout: 210_000 }, async (t) => {
  const administrator = new pg.Pool({ connectionString: databaseUrl() });
  t.after(() => administrator.end());
  const directory = await scratch(t);
  const upstream = await startUpstream(t);
  const proxy = await startGateway(t, directory, upstream.origin);
  const smtp = await startSmtp(t, directory);
  const roles = install();
  const pool = new pg.Pool({ connectionString: roles.worker });
  t.after(() => pool.end());
  const password = secret();
  const credentialKey = secret();
  const portal = await startPortal(t, {
    TABEHODAI_COHORT_DATABASE_URL: roles.web,
    TABEHODAI_PILOT_ORGANIZERS: JSON.stringify({ [ORGANIZER]: sha256(password) }),
    TABEHODAI_PILOT_SESSION_KEY: secret(),
    TABEHODAI_PILOT_CREDENTIAL_KEY: credentialKey,
    TABEHODAI_API_ORIGIN: proxy.origin,
  });
  const lastCa = process.env.SSL_CERT_FILE;
  process.env.SSL_CERT_FILE = smtp.cert;
  t.after(() => {
    if (lastCa === undefined) delete process.env.SSL_CERT_FILE;
    else process.env.SSL_CERT_FILE = lastCa;
  });
  const owner = ORGANIZER;
  const allowanceId = randomUUID();
  const controlled = fixtureRunner(owner, allowanceId);
  const { gateway, issued } = await managedGateway(proxy, directory);
  const configuration = {
    owner, allowanceId, allowLaunch: true, maximumTotalUsd: 2,
    readinessTimeoutSeconds: READINESS_SECONDS, teardownGraceSeconds: TEARDOWN_SECONDS, maximumHourlyUsd: 1,
    portalOrigin: portal.origin, linkSecret: secret(),
  };
  const adapters = {
    store: createWorkerStore(pool), runner: controlled.runner, gateway,
    sealCredential: (fields) => sealCredential(credentialKey, fields),
    mail: createMail({ host: smtp.host, port: smtp.port, tlsMode: "implicit", from: "pilot@example.test" }),
  };
  const worker = createWorker({ ...adapters, config: { ...configuration, workerId: "fixture-a" } });
  const competitor = createWorker({ ...adapters, config: { ...configuration, workerId: "fixture-b" } });

  const browser = await chromium.launch({ executablePath: process.env.TABEHODAI_TEST_CHROMIUM || undefined });
  t.after(() => browser.close());
  const requests = [];
  async function open() {
    const page = await browser.newPage();
    page.on("request", (request) => requests.push({ url: request.url(), headers: request.headers() }));
    return page;
  }
  const blockedOrigin = await fetch(portal.origin + "/api/pilot", {
    method: "POST",
    headers: { Origin: "https://outside.example.test", "Content-Type": "application/json" },
    body: JSON.stringify({ action: "sign-in", ownerId: ORGANIZER, password }),
  });
  assert.equal(blockedOrigin.status, 403);
  const organizer = await open();
  await organizer.goto(portal.origin + "/login");
  await organizer.getByLabel("Organizer ID").fill(ORGANIZER);
  await organizer.getByLabel("Password", { exact: true }).fill(password);
  await clickAndReceive(organizer, "Sign in");
  assert.equal(new URL(organizer.url()).pathname, "/login");
  await organizer.getByLabel("Model").selectOption(MODEL);
  await organizer.getByLabel("Duration").selectOption(String(DURATION));
  await organizer.getByLabel("Seats").fill("2");
  assert.equal(await organizer.getByLabel("Concurrent requests").inputValue(), "2");
  const created = await clickAndReceive(organizer, "Create cohort", 201);
  const invite = await organizer.getByLabel("Signup link", { exact: true }).inputValue();
  assert.equal(new URL(invite).pathname, "/join");
  assert.ok(fragment(invite), "The signup token is in the fragment");
  const { rows: [cohort] } = await administrator.query(`SELECT * FROM tabehodai_cohort.cohorts`);
  assert.ok(cohort, "The portal created a persisted cohort");
  const state = async () => {
    const { rows: [row] } = await administrator.query(
      "SELECT * FROM tabehodai_cohort.cohorts WHERE id = $1", [cohort.id]);
    return row;
  };
  const jobCount = async (kind) => {
    const { rows: [row] } = await administrator.query(
      "SELECT count(*)::int AS count FROM tabehodai_cohort.jobs WHERE cohort_id = $1 AND kind = $2", [cohort.id, kind]);
    return row.count;
  };
  const advanceJob = (kind) => administrator.query(`
    UPDATE tabehodai_cohort.jobs SET available_at = clock_timestamp() - interval '1 second'
    WHERE cohort_id = $1 AND kind = $2 AND completed_at IS NULL`, [cohort.id, kind]);
  assert.deepEqual([cohort.model, cohort.duration_seconds, cohort.member_count, cohort.concurrency], [MODEL, DURATION, 2, 2]);
  assert.equal(cohort.state, "open");
  assert.equal(cohort.expires_at, null);
  assert.match(created.headers()["cache-control"], /no-store/);

  const [alpha, duplicate, beta] = await Promise.all([open(), open(), open()]);
  await Promise.all([
    fillJoin(alpha, invite, ALPHA),
    fillJoin(duplicate, legacyLink(invite), ALPHA.toUpperCase()),
    fillJoin(beta, invite, BETA),
  ]);
  await Promise.all([clickAndReceive(alpha, "Join pilot"), clickAndReceive(duplicate, "Join pilot"), clickAndReceive(beta, "Join pilot")]);
  await beta.getByRole("heading", { name: "Check your email to confirm" }).waitFor();
  const signup = (await administrator.query("SELECT email, confirmed_at FROM tabehodai_cohort.members ORDER BY email")).rows;
  assert.deepEqual(signup, [{ email: ALPHA, confirmed_at: null }, { email: BETA, confirmed_at: null }]);
  assert.equal(await jobCount("confirm"), 2);
  assert.equal(await jobCount("activate"), 0);
  for (const recipient of [ALPHA, BETA]) {
    assert.deepEqual(await worker.runOnce(), { kind: "confirm", outcome: "sent" }, `Dispatch confirmation for ${recipient}`);
  }
  assert.equal(smtp.messages.length, 2);
  assert.deepEqual(controlled.calls, []);
  const confirmationLinks = [mailLink(smtp, ALPHA, portal.origin, "confirm"), mailLink(smtp, BETA, portal.origin, "confirm")];
  await Promise.all([alpha.goto(confirmationLinks[0]), beta.goto(confirmationLinks[1])]);
  assert.equal((await state()).state, "open", "Opening the email link requires an explicit confirmation action");
  await clickAndReceive(alpha, "Confirm email");
  assert.equal(await jobCount("activate"), 0, "The first confirmation cannot start the two-seat cohort");
  await duplicate.goto(legacyLink(confirmationLinks[1]));
  await Promise.all([clickAndReceive(beta, "Confirm email"), clickAndReceive(duplicate, "Confirm email")]);
  assert.equal(await jobCount("activate"), 1, "Racing final confirmations create one activation job");
  assert.equal((await state()).state, "queued");

  const memberStatus = portal.origin + "/status/" + cohort.id;
  const outsider = await open();
  const [inviteView] = await Promise.all([
    outsider.waitForResponse((response) => response.url().endsWith("/api/pilot")
      && response.request().postDataJSON()?.action === "invite"),
    outsider.goto(invite),
  ]);
  await outsider.getByText("This cohort is closed to new signups.").waitFor();
  const publicData = (await inviteView.text()) + (await outsider.content());
  for (const value of [ALPHA, BETA, fragment(invite), ...confirmationLinks.map(fragment)]) {
    assert.ok(!publicData.includes(value), "Public signup excludes private contact and link data");
  }
  await outsider.goto(memberStatus);
  await outsider.getByText("Open the signup status in the browser where you first joined.", { exact: true }).waitFor();

  await Promise.all([worker.runOnce(), competitor.runOnce()]);
  const wakeCalls = controlled.calls.filter(({ action }) => action === "up");
  assert.equal(wakeCalls.length, 1, "Racing workers wake one lease");
  const { terms, observedAt } = wakeCalls[0];
  assert.deepEqual(terms.slice(0, 3), ["--members", "2", "--minimum-expires-at"]);
  const minimumLeaseMs = (DURATION + READINESS_SECONDS + TEARDOWN_SECONDS) * 1000;
  assert.ok(Math.abs(Date.parse(terms[3]) - observedAt - minimumLeaseMs) < 5_000,
    "The wake request covers startup, access and cleanup time");
  assert.equal((await state()).state, "starting");
  assert.equal(await jobCount("notify"), 0);
  controlled.ready();
  await advanceJob("activate");
  await worker.runOnce();
  assert.ok(upstream.requests.length > 0, "The activation worker tried an authenticated completion");
  assert.equal((await state()).state, "starting", "A listed model with a failed completion cannot become ready");
  assert.equal((await state()).expires_at, null);
  assert.equal(await jobCount("notify"), 0);
  assert.equal(smtp.messages.length, 2);
  assert.equal(issued.size, 0, "Failed smoke revokes the temporary key before provisioning any members");

  upstream.serve();
  await advanceJob("activate");
  await worker.runOnce();
  const active = await state();
  assert.equal(active.state, "active");
  assert.equal(active.expires_at.getTime() - active.starts_at.getTime(), DURATION * 1000);
  assert.equal(await jobCount("notify"), 2);
  assert.equal(issued.size, 2);
  assert.ok([...issued.keys()].every((slug) => !slug.endsWith("-s")), "Only member keys remain after the smoke probe");
  assert.equal(controlled.calls.filter(({ action }) => action === "up").length, 1);
  await worker.runOnce();
  await worker.runOnce();
  assert.equal(smtp.messages.length, 4);
  assert.equal(await worker.runOnce(), null, "Dispatching completed jobs sends no duplicate mail");

  const claimAlpha = mailLink(smtp, ALPHA, portal.origin, "access");
  const claimBeta = mailLink(smtp, BETA, portal.origin, "access");
  assert.ok(fragment(claimAlpha) !== fragment(claimBeta), "Each member receives a different claim");
  await beta.goto(legacyLink(memberStatus));
  await beta.getByRole("heading", { name: "Access is ready" }).waitFor();
  await outsider.goto(invite);
  await outsider.getByText("This cohort is closed to new signups.").waitFor();
  assert.ok(!(await outsider.content()).includes(fragment(claimAlpha)), "Public signup excludes the ready mail claim");
  await alpha.goto(claimAlpha);
  assert.equal((await administrator.query("SELECT count(claimed_at)::int AS count FROM tabehodai_cohort.members")).rows[0].count, 0);
  const claimResponse = await clickAndReceive(alpha, "Reveal API key");
  assert.match(claimResponse.headers()["cache-control"], /no-store/);
  const key = await alpha.getByLabel("API key", { exact: true }).inputValue();
  assert.ok(key.startsWith("sk-"), "The member obtained a serving credential");
  assert.equal(new URL(alpha.url()).hash, "", "The claim fragment is removed from the browser address");
  assert.equal(await alpha.getByLabel("OpenAI base URL").inputValue(), proxy.origin + "/v1");
  await duplicate.goto(legacyLink(claimAlpha));
  const replay = await clickAndReceive(duplicate, "Reveal API key", null);
  assert.ok(!replay.ok(), "The same private claim cannot disclose a key twice");
  const models = await proxy.api("/v1/models", key);
  assert.equal(models.status, 200);
  assert.deepEqual((await models.json()).data.map(({ id }) => id), [MODEL]);
  const upstreamCalls = upstream.requests.length;
  assert.ok(!(await chat(proxy, key, DECOY_MODEL)).ok, "Member key cannot use another configured model");
  assert.equal(upstream.requests.length, upstreamCalls);
  const arrived = Promise.withResolvers();
  const release = Promise.withResolvers();
  let holding = false;
  upstream.onRequest(() => {
    if (holding) return;
    holding = true;
    arrived.resolve();
    return release.promise;
  });
  const inFlight = chat(proxy, key);
  try {
    await Promise.race([arrived.promise, inFlight.then(({ status }) => {
      throw new Error(`The first completion ended before reaching the model (HTTP ${status})`);
    })]);
    assert.equal((await chat(proxy, key)).status, 429, "The same key cannot exceed one concurrent request");
  } finally {
    release.resolve();
    upstream.onRequest(() => {});
  }
  const completion = await inFlight;
  assert.equal(completion.status, 200);
  assert.equal((await completion.json()).choices[0].message.content, "OK");
  assert.equal((await proxy.api("/v1/models", "sk-invalid")).status, 401);
  const stored = (await administrator.query(`SELECT models, max_parallel_requests, metadata,
    expires AT TIME ZONE 'UTC' AS expires
    FROM public."LiteLLM_VerificationToken" WHERE token = $1`, [sha256(key)])).rows[0];
  assert.deepEqual(stored.models, [MODEL]);
  assert.equal(stored.max_parallel_requests, 1);
  assert.equal(stored.metadata.access_expires_at, active.expires_at.toISOString());
  assert.ok(Math.abs(stored.expires.getTime() - active.expires_at.getTime()) < 5_000,
    "LiteLLM's native key lifetime tracks the frozen access deadline");
  await alpha.getByRole("button", { name: "Clear API key" }).click();
  await alpha.getByRole("heading", { name: "API key cleared" }).waitFor();
  assert.ok(!(await alpha.content()).includes(key), "The cleared browser page no longer shows the API key");

  await administrator.query(`UPDATE tabehodai_cohort.cohorts
    SET expires_at = clock_timestamp() - interval '1 second' WHERE id = $1`, [cohort.id]);
  await administrator.query(`UPDATE public."LiteLLM_VerificationToken"
    SET expires = (clock_timestamp() AT TIME ZONE 'UTC') - interval '1 second' WHERE token = $1`, [sha256(key)]);
  assert.equal((await proxy.api("/v1/models", key)).status, 401, "An expired key stops working before worker cleanup");
  assert.equal(issued.size, 2, "The gateway denies the expired key while both keys still exist");
  await advanceJob("teardown");
  await beta.goto(claimBeta);
  const lateClaim = await clickAndReceive(beta, "Reveal API key", null);
  assert.ok(!lateClaim.ok(), "An expired cohort denies unused claim links");
  await worker.runOnce();
  assert.equal((await state()).state, "ended");
  assert.equal(controlled.calls.filter(({ action }) => action === "down").length, 1);
  assert.equal((await proxy.api("/v1/models", key)).status, 401, "Cleanup revokes the member key at the gateway");
  const { rows: [remaining] } = await administrator.query(`SELECT
    count(credential)::int AS credentials, count(claim_hash)::int AS claims FROM tabehodai_cohort.members`);
  assert.deepEqual(remaining, { credentials: 0, claims: 0 });
  assert.equal(await worker.runOnce(), null);
  assert.equal(issued.size, 0);
  assert.equal((await administrator.query("SELECT cohort_id FROM tabehodai_cohort.capacity")).rows[0].cohort_id, null);
  assert.ok(controlled.calls.every(({ requestId }) => requestId === cohort.id), "All runner actions use the same owned request");
  await beta.goto(memberStatus);
  await beta.getByRole("heading", { name: "This cohort has ended" }).waitFor();

  for (const privateValue of [fragment(invite), ...confirmationLinks.map(fragment), fragment(claimAlpha), fragment(claimBeta), key]) {
    assert.ok(requests.every(({ url, headers }) => !url.includes(privateValue) && !headers.referer?.includes(privateValue)),
      "Private values did not appear in request URLs or referrers");
    assert.ok(!portal.log().includes(privateValue) && !proxy.log().includes(privateValue), "Application logs exclude private values");
  }
});
