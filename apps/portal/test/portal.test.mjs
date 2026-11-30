import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import pg from "pg";
import { chromium } from "playwright";

const MODEL = "swift-flash-next";
const ALPHA_KEY = "sk-" + "A".repeat(24);
const BETA_KEY = "sk-" + "B".repeat(24);
const MASTER_KEY = "sk-" + "M".repeat(32);
const DECOY_KEY = "sk-" + "D".repeat(24);
const PRIVATE_TARGET = "http://100.64.42.78:8000/v1";
const password = "fixture-" + "private-console-9b6cfc10";
const auth = "Basic " + Buffer.from("operator:" + password).toString("base64");
const dbPassword = "fixture-db-j719h";
const hash = (text) => createHash("sha256").update(text).digest("hex");

function psql(...args) {
  return execFileSync("psql", ["-X", "-q", "--set=ON_ERROR_STOP=1", ...args]);
}

function dsn(role) {
  const user = role ? "tabehodai_portal_" + role : process.env.PGUSER;
  const secret = role ? dbPassword : process.env.PGPASSWORD;
  return `postgresql://${user}:${secret}@127.0.0.1:${process.env.PGPORT}/${process.env.PGDATABASE}`;
}

async function serve(t, handler) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t?.after(() => new Promise((resolve) => server.close(resolve)));
  return server;
}

async function startPortal(t, role, fixtureOrigin, databaseUrl = dsn(role)) {
  const reservation = await serve();
  const { port } = reservation.address();
  await new Promise((resolve) => reservation.close(resolve));
  const browserOrigin = `http://127.0.0.1:${port}`;
  let log = "";
  const portal = spawn(process.execPath, [
    "node_modules/next/dist/bin/next", "start", "--hostname", "127.0.0.1", "--port", String(port),
  ], {
    env: {
      ...process.env,
      TABEHODAI_ROLE: role,
      TABEHODAI_DATABASE_URL: databaseUrl,
      TABEHODAI_PORTAL_ORIGIN: browserOrigin,
      TABEHODAI_GATEWAY_ORIGIN: fixtureOrigin,
      TABEHODAI_DISCOVERY_ORIGIN: fixtureOrigin,
      TABEHODAI_API_ORIGIN: "https://api.example.org",
      TABEHODAI_OPERATOR_PASSWORD_SHA256: role === "operator" ? hash(password) : "",
      NEXT_TELEMETRY_DISABLED: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  const exited = once(portal, "exit");
  t.after(async () => {
    if (portal.exitCode === null) portal.kill("SIGTERM");
    await exited;
    for (const secret of [ALPHA_KEY, BETA_KEY, hash(ALPHA_KEY), hash(BETA_KEY), password, PRIVATE_TARGET]) {
      assert.ok(!log.includes(secret), "portal logs include private data");
    }
  });
  await new Promise((resolve, reject) => {
    portal.on("error", reject);
    portal.on("exit", () => reject(new Error("Portal exited before ready: " + log)));
    portal.stderr.on("data", (chunk) => { log += chunk; });
    portal.stdout.on("data", (chunk) => {
      log += chunk;
      if (log.includes("Ready in")) resolve();
    });
  });
  return browserOrigin;
}

async function seed(admin) {
  for (const [slug, key] of [["alpha", ALPHA_KEY], ["beta", BETA_KEY], ["retired", null], ["decoy", DECOY_KEY]]) {
    const user = "inference-friend-" + slug;
    await admin.query(
      `INSERT INTO public."LiteLLM_UserTable" VALUES ($1, 'internal_user', ARRAY[$2], 0, 20, 1000000)`,
      [user, MODEL],
    );
    if (key === null) continue;

    await admin.query(
      `INSERT INTO public."LiteLLM_VerificationToken"
       VALUES ($1, $2, $3, jsonb_build_object('owner', $4::text, 'purpose', 'inference'),
               ARRAY[$5], ARRAY['/v1/models', '/models', '/v1/chat/completions', '/chat/completions'],
               NULL, false, 1, 30, 1200000)`,
      [hash(key), user, key === DECOY_KEY ? "unmanaged-alias" : user, slug, MODEL],
    );
  }

  await admin.query(
    `INSERT INTO public."LiteLLM_UserTable" (user_id, user_role, models) VALUES
       ('inference-unrelated', 'internal_user', ARRAY[$1]),
       ('inference-friend-admin', 'internal_user', ARRAY[$1]),
       ('inference-eric', 'internal_user', ARRAY[$1])`,
    [MODEL],
  );

  for (const [id, key, kind, days, prompt, completion] of [
    ["alpha-chat", ALPHA_KEY, "acompletion", 0, 400, 69],
    ["alpha-old", ALPHA_KEY, "acompletion", 8, 9999, 9999],
    ["alpha-list", ALPHA_KEY, "model_list", 0, 9999, 9999],
    ["beta-chat", BETA_KEY, "completion", 0, 776, 52],
  ]) {
    await admin.query(
      `INSERT INTO public."LiteLLM_SpendLogs"
       VALUES ($1, $2, $3, (now() AT TIME ZONE 'UTC') - ($4 * interval '1 day'), $5, $6,
               '{"sentinel": "private-fixture-prompt"}', '{"sentinel": "private-fixture-response"}')`,
      [id, hash(key), kind, days, prompt, completion],
    );
  }
}

test("pilot membership, discovery and role boundaries", { timeout: 60_000 }, async (t) => {
  assert.match(process.env.PGSYSCONFDIR ?? "", /\/pg_virtualenv\.[^/]+\/postgresql-common$/,
    "Run the test with npm test in a disposable PostgreSQL cluster.");
  psql("-f", "test/gateway-schema.sql");
  psql("-f", "sql/install.sql");
  psql("-f", "sql/install.sql");
  psql("-c", `ALTER ROLE tabehodai_portal_member LOGIN PASSWORD '${dbPassword}';
              ALTER ROLE tabehodai_portal_operator LOGIN PASSWORD '${dbPassword}';`);

  const admin = new pg.Pool({ connectionString: dsn() });
  const member = new pg.Pool({ connectionString: dsn("member") });
  const operator = new pg.Pool({ connectionString: dsn("operator") });
  t.after(() => Promise.all([admin.end(), member.end(), operator.end()]));
  await seed(admin);

  await t.test("each database login can execute only its own projection", async () => {
    for (const setting of ["log_parameter_max_length", "log_parameter_max_length_on_error"]) {
      const { rows } = await member.query("SHOW " + setting);
      assert.equal(rows[0][setting], "0");
    }
    for (const role of [member, operator]) {
      for (const query of [
        'SELECT token FROM public."LiteLLM_VerificationToken"',
        'SELECT messages FROM public."LiteLLM_SpendLogs"',
        'DELETE FROM public."LiteLLM_SpendLogs"',
        "SELECT token FROM tabehodai_portal.pilot_keys",
      ]) {
        await assert.rejects(role.query(query), { code: "42501" });
      }
    }
    await assert.rejects(member.query("SELECT * FROM tabehodai_portal.pilot_roster()"), { code: "42501" });
    await assert.rejects(operator.query("SELECT tabehodai_portal.member_snapshot('')"), { code: "42501" });
  });

  let gatewayStatus = 200;
  let discoveryStatus = 503;
  let discoveryDelay = 0;
  const requested = [];
  const fixture = await serve(t, async (req, res) => {
    requested.push([req.method, req.url]);
    res.setHeader("Content-Type", "application/json");
    if (req.method === "GET" && req.url === "/v1/models") {
      const known = [ALPHA_KEY, BETA_KEY].some((key) => req.headers.authorization === "Bearer " + key);
      res.statusCode = known ? gatewayStatus : 401;
      res.end(JSON.stringify(res.statusCode === 200 ? { data: [{ id: MODEL }] } : { error: "upstream error" }));
    } else if (req.method === "GET" && req.url === "/inference/targets") {
      if (discoveryDelay) await delay(discoveryDelay);
      res.statusCode = discoveryStatus;
      res.end(JSON.stringify(discoveryStatus === 200
        ? { model: MODEL, upstream_model: "swift1.5-qwen3.8-flash-next", api_base: PRIVATE_TARGET,
            expires_at: new Date(Date.now() + 3600_000).toISOString() }
        : { error: { code: discoveryStatus === 503 ? "inference_offline" : "gateway_error" } }));
    } else {
      res.statusCode = 404;
      res.end("{}");
    }
  });
  const upstream = `http://127.0.0.1:${fixture.address().port}`;
  const [memberOrigin, operatorOrigin] = await Promise.all([
    startPortal(t, "member", upstream),
    startPortal(t, "operator", upstream),
  ]);

  function check(key, extra = {}, origin = memberOrigin) {
    return fetch(memberOrigin + "/api/member", {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify({ key, ...extra }),
    });
  }

  await t.test("member identity derives from the key and usage is scoped", async () => {
    const alpha = await check(ALPHA_KEY, { member: "beta", role: "operator" });
    assert.equal(alpha.status, 200);
    assert.match(alpha.headers.get("cache-control"), /no-store/);
    assert.deepEqual(await alpha.json(), {
      member: "alpha", parallelRequests: "1", requestsPerMinute: "20",
      tokensPerMinute: "1000000", calls: "1", inputTokens: "400", outputTokens: "69",
      availability: "offline", apiBase: "https://api.example.org/v1",
    });
    discoveryStatus = 200;
    const beta = await check(BETA_KEY);
    assert.equal(beta.status, 200);
    assert.deepEqual(await beta.json(), {
      member: "beta", parallelRequests: "1", requestsPerMinute: "20",
      tokensPerMinute: "1000000", calls: "1", inputTokens: "776", outputTokens: "52",
      availability: "serving", apiBase: "https://api.example.org/v1",
    });
    assert.equal((await check(MASTER_KEY)).status, 401);
    assert.equal((await check(DECOY_KEY)).status, 401);
    assert.equal((await check(ALPHA_KEY, {}, "https://untrusted.example.org")).status, 403);
    assert.equal((await check(ALPHA_KEY, { ignored: "x".repeat(513) })).status, 400);
  });

  await t.test("gateway and discovery outages are distinct", async () => {
    gatewayStatus = 503;
    const unavailable = await check(ALPHA_KEY);
    assert.equal(unavailable.status, 503);
    assert.deepEqual(await unavailable.json(), { error: "The gateway could not verify your key. Try again shortly." });
    gatewayStatus = 200;
    discoveryStatus = 502;
    const unknown = await check(ALPHA_KEY);
    assert.equal(unknown.status, 200);
    assert.equal((await unknown.json()).availability, "unknown");
    discoveryStatus = 503;

    await admin.query("REVOKE EXECUTE ON FUNCTION tabehodai_portal.member_snapshot(text) FROM tabehodai_portal_member");
    const usageUnavailable = await check(ALPHA_KEY);
    assert.equal(usageUnavailable.status, 503);
    assert.deepEqual(await usageUnavailable.json(), { error: "Usage is temporarily unavailable. Try again shortly." });
    await admin.query("GRANT EXECUTE ON FUNCTION tabehodai_portal.member_snapshot(text) TO tabehodai_portal_member");
  });

  await t.test("discovery can complete after one target probe times out", async () => {
    discoveryDelay = 5000;
    discoveryStatus = 200;
    try {
      const response = await check(ALPHA_KEY);
      assert.equal(response.status, 200);
      assert.equal((await response.json()).availability, "serving");
    } finally {
      discoveryDelay = 0;
      discoveryStatus = 503;
    }
  });

  await t.test("operator access is private and separate from member credentials", async () => {
    assert.equal((await fetch(memberOrigin + "/operator", { headers: { authorization: auth } })).status, 404);
    const unauthorized = await fetch(operatorOrigin + "/operator", { headers: { authorization: "Bearer " + ALPHA_KEY } });
    assert.equal(unauthorized.status, 401);
    assert.match(unauthorized.headers.get("www-authenticate"), /Basic/);
    const operatorResponse = await fetch(operatorOrigin + "/operator", { headers: { authorization: auth } });
    assert.equal(operatorResponse.status, 200);
    assert.match(operatorResponse.headers.get("cache-control"), /no-store/);
    const html = await operatorResponse.text();
    assert.match(html, /Gateway roster/);
    assert.deepEqual((await operator.query("SELECT member FROM tabehodai_portal.pilot_roster()")).rows,
      ["alpha", "beta", "decoy", "eric", "retired"].map((member) => ({ member })));
    for (const secret of [ALPHA_KEY, BETA_KEY, hash(ALPHA_KEY), PRIVATE_TARGET, "private-fixture-prompt"]) {
      assert.ok(!html.includes(secret), "operator page includes private data");
    }
    assert.equal((await fetch(operatorOrigin + "/api/member", { method: "POST" })).status, 404);
  });

  await t.test("Chromium drives both portal roles", async () => {
    const browser = await chromium.launch({
      executablePath: process.env.TABEHODAI_TEST_CHROMIUM || undefined,
    });
    try {
      const page = await browser.newPage({ viewport: { width: 375, height: 812 } });
      await page.goto(memberOrigin);
      await page.getByLabel("Pilot inference key").fill(DECOY_KEY);
      await page.getByRole("button", { name: "Check access" }).click();
      await page.getByRole("alert").getByText("This pilot key is invalid or inactive.").waitFor();
      await page.getByLabel("Pilot inference key").fill(ALPHA_KEY);
      await page.getByRole("button", { name: "Check access" }).click();
      await page.getByRole("heading", { name: "Your pilot access" }).waitFor();
      await page.getByText("Offline", { exact: true }).waitFor();
      assert.ok((await page.locator("body").innerText()).includes("400"));
      assert.equal(await page.locator("body").evaluate((body) => body.scrollWidth), 375);
      await page.getByRole("button", { name: "Clear snapshot" }).click();
      assert.equal(await page.getByLabel("Pilot inference key").inputValue(), "");

      await admin.query('DELETE FROM public."LiteLLM_SpendLogs" WHERE api_key = $1', [hash(BETA_KEY)]);
      await page.getByLabel("Pilot inference key").fill(BETA_KEY);
      await page.getByRole("button", { name: "Check access" }).click();
      await page.getByText("No calls have been recorded", { exact: false }).waitFor();

      const operatorPage = await browser.newPage({ httpCredentials: { username: "operator", password } });
      await operatorPage.goto(operatorOrigin + "/operator");
      await operatorPage.getByRole("heading", { name: "Pilot cohort" }).waitFor();
      const row = await operatorPage.getByRole("row").filter({ hasText: "retired" }).innerText();
      assert.match(row, /Inactive/);
    } finally {
      await browser.close();
    }
  });

  await t.test("deletion, expiry and blocking take effect before the next view", async () => {
    await admin.query('DELETE FROM public."LiteLLM_VerificationToken" WHERE token = $1', [hash(ALPHA_KEY)]);
    assert.equal((await check(ALPHA_KEY)).status, 401);
    assert.equal((await check(BETA_KEY)).status, 200);
    await admin.query(
      `UPDATE public."LiteLLM_VerificationToken" SET expires = (now() AT TIME ZONE 'UTC') - interval '1 second'
       WHERE token = $1`, [hash(BETA_KEY)],
    );
    assert.equal((await check(BETA_KEY)).status, 401);
    await admin.query(
      'UPDATE public."LiteLLM_VerificationToken" SET expires = NULL, blocked = true WHERE token = $1',
      [hash(BETA_KEY)],
    );
    assert.equal((await check(BETA_KEY)).status, 401);
  });

  assert.deepEqual(new Set(requested.map((request) => request.join(" "))), new Set([
    "GET /v1/models", "GET /inference/targets",
  ]));
});
