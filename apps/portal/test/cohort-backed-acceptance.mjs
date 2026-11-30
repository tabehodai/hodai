import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import pg from "pg";
import { chromium } from "playwright";

import { sealCredential } from "../../../control/cohorts/credentials.mjs";
import { createGateway, createMail } from "../../../control/worker/adapters.mjs";
import { createWorkerStore } from "../../../control/worker/store.mjs";
import { createWorker } from "../../../control/worker/worker.mjs";
import {
  MODEL, clickAndReceive, databaseUrl, mailLink, psql, scratch, startGateway, startPortal, startSmtp, startUpstream,
} from "./cohort-fixtures.mjs";

const ALPHA = "alpha@example.test";
const WAITLIST = "waiting@example.test";
const secret = () => randomBytes(32).toString("hex");
const sha256 = (value) => createHash("sha256").update(value).digest("hex");

test("verified sponsored tier friend redeems real gateway key and can lose access", { timeout: 210_000 }, async (t) => {
  const admin = new pg.Pool({ connectionString: databaseUrl() });
  t.after(() => admin.end());
  const rolePassword = secret();
  psql("-f", "../../control/cohorts/install.sql");
  psql("-c", `CREATE ROLE backed_fixture_web LOGIN IN ROLE tabehodai_cohort_web PASSWORD '${rolePassword}';
    CREATE ROLE backed_fixture_worker LOGIN IN ROLE tabehodai_cohort_worker PASSWORD '${rolePassword}';`);
  const pool = new pg.Pool({ connectionString: databaseUrl("backed_fixture_worker", rolePassword) });
  t.after(() => pool.end());
  const directory = await scratch(t);
  const upstream = await startUpstream(t);
  upstream.serve();
  const proxy = await startGateway(t, directory, upstream.origin);
  const smtp = await startSmtp(t, directory);
  const credentialKey = secret();
  const portal = await startPortal(t, {
    TABEHODAI_COHORT_DATABASE_URL: databaseUrl("backed_fixture_web", rolePassword),
    TABEHODAI_PILOT_SESSION_KEY: secret(), TABEHODAI_PILOT_CREDENTIAL_KEY: credentialKey,
    TABEHODAI_API_ORIGIN: proxy.origin,
  });
  const browser = await chromium.launch({ executablePath: process.env.TABEHODAI_TEST_CHROMIUM || undefined });
  t.after(() => browser.close());
  const lastCa = process.env.SSL_CERT_FILE;
  process.env.SSL_CERT_FILE = smtp.cert;
  t.after(() => {
    if (lastCa === undefined) delete process.env.SSL_CERT_FILE;
    else process.env.SSL_CERT_FILE = lastCa;
  });
  const organizer = await browser.newPage();
  await organizer.goto(portal.origin + "/login");
  await organizer.getByRole("button", { name: "Create account", exact: true }).click();
  await organizer.getByLabel("Organizer ID").fill("backed-fixture");
  await organizer.getByLabel("Password", { exact: true }).fill("fixture organizer password");
  await clickAndReceive(organizer, "Create account", 201);
  const created = await (await clickAndReceive(organizer, "Create cohort", 201, "create")).json();
  const invite = await organizer.getByLabel("Signup link", { exact: true }).inputValue();
  await organizer.getByLabel("Tier name").fill("Two at a time");
  await organizer.getByLabel("Available spots").fill("1");
  await organizer.getByLabel("Simultaneous requests per friend").fill("2");
  const { commitmentPlan: { planId } } = await (await clickAndReceive(organizer, "Publish proposed tiers")).json();
  const { rows: [{ owner }] } = await admin.query("SELECT owner_id AS owner FROM tabehodai_cohort.cohorts WHERE id = $1", [created.id]);
  const requestId = created.id;
  const allowanceId = randomUUID();
  const podId = "gpu-cohort-swift-authored-fixture";
  const expiresAt = new Date(Date.now() + 900_000).toISOString();
  const accessUntil = new Date(Date.now() + 420_000).toISOString();
  let protectedApproval;
  let issued;
  const calls = [];
  const gateway = createGateway({ apiOrigin: proxy.origin, keyCli: "/fixture/tier-key", keyDirectory: directory,
    async command(binary, [action, request, member, ...args], { input }) {
      assert.equal(binary, "/fixture/tier-key");
      const [{ memberId }] = protectedApproval.enrollments;
      assert.deepEqual([request, member], [requestId, memberId]);
      const file = join(directory, `tier-${request}-${member}.env`);
      if (action === "revoke-cohort-tier") {
        assert.deepEqual(args, []);
        if (issued) {
          await proxy.manage("/key/delete", { keys: [sha256(issued)] });
          await rm(file);
          issued = undefined;
        }
        return;
      }
      assert.equal(action, "ensure-cohort-tier");
      assert.deepEqual(JSON.parse(input), protectedApproval);
      assert.deepEqual(args, ["--expires-at", accessUntil]);
      if (issued) return;
      const user = `inference-tier-${request}-${member}`;
      const limits = { models: [MODEL], max_parallel_requests: 2, rpm_limit: 20, tpm_limit: 1_000_000 };
      await proxy.manage("/user/new", { ...limits, user_id: user, user_role: "internal_user", auto_create_key: false });
      ({ key: issued } = await proxy.manage("/key/generate", { ...limits, user_id: user, key_alias: user,
        allowed_routes: ["/v1/models", "/models", "/v1/chat/completions", "/chat/completions"],
        duration: `${Math.ceil((Date.parse(accessUntil) - Date.now()) / 1000)}s`, metadata: {
          purpose: "cohort-tier-inference", request_id: request, member_id: member, access_expires_at: accessUntil,
        } }));
      await writeFile(file, `TABEHOD_API_KEY=${issued}\n`, { mode: 0o600 });
    },
  });
  const runner = { async status(identity) {
    calls.push(identity);
    assert.deepEqual(identity, { owner, requestId, allowanceId });
    return { state: "ready", model: MODEL, podId, expiresAt, rateUsdHourly: 1, maxMembers: 1 };
  } };
  const workerOptions = { runner, gateway, store: createWorkerStore(pool),
    sealCredential: (fields) => sealCredential(credentialKey, fields),
    mail: createMail({ host: smtp.host, port: smtp.port, tlsMode: "implicit", from: "pilot@example.test" }),
    config: { workerId: "backed-fixture", allowLaunch: false, allowAuthoredService: true, owner, allowanceId,
      maximumHourlyUsd: 1, teardownGraceSeconds: 60, portalOrigin: portal.origin, linkSecret: secret() },
  };
  const worker = createWorker(workerOptions);
  async function value(query, args) {
    return (await admin.query(query, args)).rows[0].result;
  }
  const [friend, waiting, duplicate] = await Promise.all([browser.newPage(), browser.newPage(), browser.newPage()]);
  for (const [page, email] of [[friend, ALPHA], [waiting, WAITLIST], [duplicate, ALPHA.toUpperCase()]]) {
    await page.goto(invite);
    await page.getByLabel("Email address").fill(email);
    await page.getByLabel("Choose a tier").selectOption("1");
    await clickAndReceive(page, "Request this tier");
  }
  assert.equal(await worker.runOnce(), null);
  await admin.query("UPDATE tabehodai_cohort.cohorts SET join_expires_at = now() - interval '1 minute' WHERE id = $1", [requestId]);
  assert.equal(await value(`SELECT tabehodai_cohort.prepare_commitment_service($1, $2, $3, now() + interval '5 minutes') AS result`,
    [owner, requestId, planId]), true);
  for (const page of [friend, waiting, duplicate]) {
    await clickAndReceive(page, "Refresh status");
    assert.deepEqual(await (await clickAndReceive(page, "Request confirmation email")).json(), { received: true });
  }
  assert.deepEqual(await worker.runOnce(), { kind: "confirm", outcome: "sent" });
  assert.equal(await worker.runOnce(), null);
  assert.equal(smtp.messages.length, 1);
  const statusUrl = friend.url();
  await friend.goto(mailLink(smtp, ALPHA, portal.origin, "confirm"));
  await clickAndReceive(friend, "Confirm email");
  assert.equal(await worker.runOnce(), null);
  await admin.query("UPDATE tabehodai_cohort.cohort_commitment_service SET verification_until = clock_timestamp() WHERE cohort_id = $1", [requestId]);
  const candidate = await value("SELECT tabehodai_cohort.verified_commitment_candidate($1, $2, $3) AS result", [owner, requestId, planId]);
  assert.equal(candidate.enrollments.length, 1);
  const fixtureManifest = JSON.stringify({ podId, model: MODEL });
  const fixtureEvidence = JSON.stringify({ profile: "loopback", maxConcurrentRequests: 2 });
  protectedApproval = { schemaVersion: 1, ...candidate, allowanceId, podId, expiresAt, capacity: {
    maxConcurrentRequests: 2, manifestSha256: sha256(fixtureManifest), evidenceSha256: sha256(fixtureEvidence),
  } };
  assert.equal(await value("SELECT tabehodai_cohort.approve_commitment_service($1, $2, $3::jsonb, $4, $5) AS result",
    [owner, requestId, protectedApproval, accessUntil, "fixture/sponsor"]), true);
  assert.deepEqual(await worker.runOnce(), { kind: "activate", outcome: "active" });
  assert.deepEqual(await worker.runOnce(), { kind: "notify", outcome: "sent" });
  assert.equal(smtp.messages.length, 2);
  await friend.goto(statusUrl);
  await friend.getByRole("heading", { name: "Tier access is ready" }).waitFor();
  await clickAndReceive(waiting, "Refresh status");
  assert.equal(await waiting.getByRole("heading", { name: "Tier access is ready" }).count(), 0);
  const accessLink = mailLink(smtp, ALPHA, portal.origin, "access");
  await friend.goto(accessLink);
  await clickAndReceive(friend, "Reveal API key");
  const key = await friend.getByLabel("API key", { exact: true }).inputValue();
  assert.equal(key, issued);
  await duplicate.goto(accessLink);
  await clickAndReceive(duplicate, "Reveal API key", 404);
  const completion = await proxy.api("/v1/chat/completions", key, { model: MODEL, messages: [{ role: "user", content: "test" }], max_tokens: 8 });
  assert.equal(completion.status, 200);
  assert.equal((await completion.json()).choices[0].message.content, "OK");
  assert.equal(await value("SELECT tabehodai_cohort.revoke_commitment_service($1, $2) AS result", [owner, requestId]), true);
  const pausedWorker = createWorker({ ...workerOptions, config: { ...workerOptions.config, allowAuthoredService: false } });
  assert.deepEqual(await pausedWorker.runOnce(), { kind: "teardown", outcome: "closed" });
  assert.equal((await proxy.api("/v1/models", key)).status, 401);
  assert.equal(await worker.runOnce(), null);
  assert.deepEqual(calls, [ { owner, requestId, allowanceId }, { owner, requestId, allowanceId } ]);
});
