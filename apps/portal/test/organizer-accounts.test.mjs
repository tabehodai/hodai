import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { request } from "node:http";
import { test } from "node:test";

import pg from "pg";

import { databaseUrl, MODEL, psql, startPortal } from "./cohort-fixtures.mjs";

const canonicalOrigin = "https://tabehod.ai";
const password = "fixture organizer password";
const legacy = "legacy-organizer";
const digest = createHash("sha256").update(password).digest("hex");
const sessionKey = randomBytes(32);

test("organizer accounts authorize separate cohorts and preserve legacy sign-in", async (t) => {
  const databasePassword = randomBytes(24).toString("hex");
  psql("-f", "../../control/cohorts/install.sql");
  psql("-f", "../../control/cohorts/install.sql");
  psql("-c", `
    CREATE ROLE organizer_test_web LOGIN IN ROLE tabehodai_cohort_web PASSWORD '${databasePassword}';
    INSERT INTO tabehodai_cohort.offer
      (model, duration_options_seconds, max_members, max_concurrency, join_window_seconds)
    VALUES ('${MODEL}', ARRAY[3600], 4, 4, 86400);
    INSERT INTO tabehodai_cohort.stripe_test_runpod_quotes
      (model, duration_seconds, gpu_model, gpu_count, startup_seconds, teardown_seconds, runpod_total_micros,
       source, quoted_at, expires_at, markup_bps, stripe_fee_bps, stripe_fee_fixed_minor)
      VALUES ('${MODEL}', 3600, 'Fixture GPU', 1, 0, 0, 5000000, 'Fixture quote', now(), now() + interval '1 hour', 0, 0, 0);
  `);
  const { origin, log } = await startPortal(t, {
    TABEHODAI_COHORT_DATABASE_URL: databaseUrl("organizer_test_web", databasePassword),
    TABEHODAI_PILOT_INGRESS: "cloudflare",
    TABEHODAI_PORTAL_ORIGIN: canonicalOrigin,
    TABEHODAI_PILOT_SESSION_KEY: sessionKey.toString("hex"),
    TABEHODAI_PILOT_ORGANIZERS: JSON.stringify({ [legacy]: digest }),
  });
  const db = new pg.Client({ connectionString: databaseUrl() });
  await db.connect();
  t.after(() => db.end());

  let client = 1;
  function action(action, fields = {}, { cookie, address = "192.0.2." + client++, source = canonicalOrigin } = {}) {
    return new Promise((resolve, reject) => {
      const outgoing = request(origin + "/api/pilot", {
        method: "POST",
        headers: {
          Host: "tabehod.ai",
          Origin: source,
          "Content-Type": "application/json",
          "X-Forwarded-Proto": "https",
          "CF-Connecting-IP": address,
          ...(cookie && { Cookie: cookie }),
        },
      }, async (incoming) => {
        try {
          const chunks = [];
          for await (const chunk of incoming) chunks.push(chunk);
          resolve(new Response(Buffer.concat(chunks), { status: incoming.statusCode, headers: incoming.headers }));
        } catch (error) {
          reject(error);
        }
      });
      outgoing.on("error", reject);
      outgoing.end(JSON.stringify({ action, ...fields }));
    });
  }

  const accountFields = (ownerId) => ({ ownerId, password });
  const data = async (response, status) => {
    assert.equal(response.status, status);
    assert.match(response.headers.get("cache-control"), /no-store/);
    return response.json();
  };
  const cookieFrom = (response) => {
    const cookie = response.headers.get("set-cookie") ?? "";
    assert.match(cookie, /^__Host-tabehodai-pilot-organizer=/);
    assert.match(cookie, /; Secure/);
    assert.match(cookie, /; HttpOnly/);
    assert.match(cookie, /; SameSite=strict/i);
    return cookie.split(";")[0];
  };
  const view = async (cookie) => data(await action("organizer", {}, { cookie }), 200);

  const expires = Math.floor(Date.now() / 1000) + 60;
  const signature = createHmac("sha256", sessionKey).update(`organizer.${legacy}.${expires}.${digest}`).digest("base64url");
  const priorLegacyCookie = `__Host-tabehodai-pilot-organizer=${legacy}.${expires}.${signature}`;
  assert.equal((await view(priorLegacyCookie)).ownerId, legacy);

  const cohortOptions = {
    cohortId: randomUUID(),
    model: MODEL,
    durationSeconds: 3600,
    memberCount: 2,
    concurrency: 2,
  };
  const legacyCohort = await data(await action("create", { ...cohortOptions, ownerId: legacy }, { cookie: priorLegacyCookie }), 201);
  assert.equal(legacyCohort.id, cohortOptions.cohortId);
  const legacyLogin = await action("sign-in", accountFields(legacy));
  await data(legacyLogin, 200);
  assert.equal((await view(cookieFrom(legacyLogin))).cohorts[0].id, legacyCohort.id);

  await data(await action("create-account", accountFields("wrong-origin"), { source: "https://cross-origin.example.test" }), 403);
  await data(await action("create-account", accountFields("uppercase-Name")), 400);
  await data(await action("create-account", { ...accountFields("short-pass"), password: "short" }), 400);
  await data(await action("create-account", { ...accountFields("invalid-pass"), password: "sufficient length \ud800" }), 400);
  await data(await action("create-account", { ...accountFields("long-pass"), padding: "x".repeat(1024) }), 400);
  const reserved = await data(await action("create-account", accountFields(legacy)), 409);
  assert.deepEqual(await data(await action("create-account", accountFields("acct-reserved")), 409), reserved);

  const duplicates = await Promise.all(Array.from({ length: 2 }, () => action("create-account", accountFields("new-organizer"))));
  const created = duplicates.find((response) => response.status === 201);
  assert.ok(created, "exactly one racing registration should create the account");
  assert.deepEqual(await data(duplicates.find((response) => response !== created), 409), reserved);
  assert.deepEqual(await data(created, 201), { signedIn: true });
  const newCookie = cookieFrom(created);
  const organizer = await view(newCookie);
  assert.equal(organizer.handle, "new-organizer");
  assert.match(organizer.ownerId, /^acct-[a-f0-9]{26}$/);
  assert.deepEqual(organizer.cohorts, []);
  assert.equal(organizer.testCheckoutQuotes, undefined);

  const privateCohortOptions = { ...cohortOptions, cohortId: randomUUID() };
  await data(await action("create", { ...privateCohortOptions, ownerId: legacy }, { cookie: newCookie }), 409);
  await data(await action("create", {
    ...privateCohortOptions, ownerId: organizer.ownerId, checkoutMode: "stripe-test",
  }, { cookie: newCookie }), 404);
  const ownCohort = await data(await action("create", { ...privateCohortOptions, ownerId: organizer.ownerId }, { cookie: newCookie }), 201);
  assert.equal(ownCohort.id, privateCohortOptions.cohortId);
  assert.equal(ownCohort.testCheckout, undefined);
  assert.deepEqual((await view(priorLegacyCookie)).cohorts.map(({ id }) => id), [legacyCohort.id]);

  const secondAccount = await action("create-account", accountFields("second-organizer"));
  const secondCookie = cookieFrom(secondAccount);
  await data(secondAccount, 201);
  const secondView = await view(secondCookie);
  assert.notEqual(secondView.ownerId, organizer.ownerId);
  assert.deepEqual(secondView.cohorts, []);
  await data(await action("create", { ...privateCohortOptions, ownerId: secondView.ownerId }, { cookie: secondCookie }), 409);

  const differentSignature = newCookie.replace(/\.([^.])([^.]+)$/, (_, first, rest) =>
    "." + (first === "a" ? "b" : "a") + rest);
  await data(await action("organizer", {}, { cookie: differentSignature }), 401);
  const signOut = await action("sign-out", {}, { cookie: newCookie });
  assert.match(signOut.headers.get("set-cookie"), /Max-Age=0/);
  await data(await action("organizer"), 401);
  const login = await action("sign-in", accountFields("new-organizer"));
  await data(login, 200);
  assert.deepEqual((await view(cookieFrom(login))).cohorts.map(({ id }) => id), [ownCohort.id]);
  const invalid = await data(await action("sign-in", { ownerId: "new-organizer", password: "wrong fixture password" }), 401);
  assert.deepEqual(await data(await action("sign-in", accountFields("unknown-organizer")), 401), invalid);
  assert.deepEqual(await data(await action("sign-in", accountFields(organizer.ownerId)), 401), invalid);

  const { rows } = await db.query(
    "SELECT owner_id, handle, password_hash FROM tabehodai_cohort.organizer_accounts ORDER BY handle",
  );
  assert.deepEqual(rows.map(({ handle }) => handle), ["new-organizer", "second-organizer"]);
  assert.equal(rows[0].owner_id, organizer.ownerId);
  for (const { password_hash: verifier } of rows) {
    assert.match(verifier, /^scrypt-v1\.[0-9a-f]{32}\.[0-9a-f]{64}$/);
    assert.ok(!log().includes(verifier));
  }
  assert.notEqual(rows[0].password_hash.split(".")[1], rows[1].password_hash.split(".")[1]);
  assert.ok(!log().includes(password));

  for (const role of ["web", "worker"]) {
    await db.query(`SET ROLE tabehodai_cohort_${role}`);
    await assert.rejects(db.query("SELECT * FROM tabehodai_cohort.organizer_accounts"), { code: "42501" });
    if (role === "worker") {
      await assert.rejects(db.query("SELECT tabehodai_cohort.organizer_account_credentials('new-organizer')"), { code: "42501" });
    }
    await db.query("RESET ROLE");
  }

  const address = "192.0.2.200";
  for (let attempt = 0; attempt < 8; attempt++) {
    await data(await action("sign-in", { ownerId: "unknown" }, { address }), 401);
  }
  const throttled = await action("create-account", accountFields("throttled"), { address });
  await data(throttled, 429);
  assert.match(throttled.headers.get("retry-after") ?? "", /^[1-9][0-9]*$/);
  assert.equal((await db.query("SELECT count(*) FROM tabehodai_cohort.organizer_accounts")).rows[0].count, "2");
});
