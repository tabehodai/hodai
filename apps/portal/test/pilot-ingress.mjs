import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { request as send } from "node:http";
import { join } from "node:path";
import { test } from "node:test";

import { createPilotActionLimiter } from "../lib/pilot-ingress.ts";
import { reservePort, scratch, startPortal, startProcess } from "./cohort-fixtures.mjs";

test("the rate limit and client capacity recover when a window expires", () => {
  let now = 1000;
  const consume = createPilotActionLimiter(2, 2, () => now);
  assert.equal(consume("alpha"), 0);
  assert.equal(consume("beta"), 0);
  assert.equal(consume("gamma"), 60);
  assert.equal(consume("alpha"), 0);
  assert.equal(consume("alpha"), 60);
  now += 59_001;
  assert.equal(consume("alpha"), 1);
  now += 999;
  assert.equal(consume("alpha"), 0);
  assert.equal(consume("gamma"), 0);
});

test("Caddy serves the public site and keeps each hostname's portal actions same-origin", async (t) => {
  const host = "tabehodai.example.test";
  const legacyHost = `pilot.${host}`;
  const origin = `https://${host}`;
  const legacyOrigin = `https://${legacyHost}`;
  const portal = await startPortal(t, {
    TABEHODAI_PILOT_INGRESS: "cloudflare",
    TABEHODAI_PORTAL_ORIGIN: origin,
    TABEHODAI_PORTAL_LEGACY_ORIGIN: legacyOrigin,
    TABEHODAI_COHORT_DATABASE_URL: "postgresql://unused@127.0.0.1:1/unused",
    TABEHODAI_STRIPE_TEST_SECRET_KEY: "sk_test_fixture",
    TABEHODAI_STRIPE_TEST_WEBHOOK_SECRET: "whsec_fixture",
    TABEHODAI_STRIPE_FIXTURE_ORIGIN: "http://127.0.0.1:1",
  });
  const directory = await scratch(t);
  const port = await reservePort();
  const caddyfile = await readFile("../../infra/cohort-pilot/Caddyfile", "utf8");
  const config = join(directory, "Caddyfile");
  await writeFile(config, caddyfile
    .replaceAll(":18308", `:${port}`)
    .replace(":18300", `:${new URL(portal.origin).port}`)
    .replace("/opt/tabehodai/apps/site", directory));
  await writeFile(join(directory, "index.html"), '<a href="/login">Sign in</a>\n');
  await writeFile(join(directory, "site.css"), "html { color-scheme: dark; }\n");
  const logo = await readFile("../site/tabehodai.svg", "utf8");
  await writeFile(join(directory, "tabehodai.svg"), logo);
  const hero = await readFile("../site/tabehodai-hero.svg", "utf8");
  const withoutFills = (svg) => svg.replace(/ fill="#[0-9a-f]{6}"/g, "");
  assert.equal(withoutFills(hero), withoutFills(logo), "Hero artwork changes only the fills");
  await writeFile(join(directory, "tabehodai-hero.svg"), hero);
  const ingress = `http://127.0.0.1:${port}`;
  const log = await startProcess(t, "caddy", ["run", "--adapter", "caddyfile", "--config", config], {
    env: {
      PATH: process.env.PATH,
      TABEHODAI_PUBLIC_HOST: host,
      TABEHODAI_PILOT_HOST: legacyHost,
      XDG_DATA_HOME: directory,
      XDG_CONFIG_HOME: directory,
    },
    label: "Caddy pilot origin",
    ready: /serving initial configuration/,
  });

  const request = (path, scheme, { hostname = host, method, headers, body } = {}) => new Promise((resolve, reject) => {
    const outgoing = send(ingress + path, {
      method,
      headers: { Host: hostname, ...(scheme && { "X-Forwarded-Proto": scheme }), ...headers },
    }, async (incoming) => {
      try {
        const chunks = [];
        for await (const chunk of incoming) chunks.push(chunk);
        resolve(new Response(chunks.length ? Buffer.concat(chunks) : null, { status: incoming.statusCode, headers: incoming.headers }));
      } catch (error) {
        reject(error);
      }
    });
    outgoing.on("error", reject);
    outgoing.end(body);
  });
  const landing = await request("/", "https");
  assert.equal(landing.status, 200);
  assert.match(await landing.text(), /href="\/login">Sign in/);
  assert.match((await request("/site.css", "https")).headers.get("Content-Type"), /^text\/css/);
  for (const hostname of [host, legacyHost]) {
    const image = await request("/tabehodai.svg", "https", { hostname });
    assert.equal(image.status, 200);
    assert.match(image.headers.get("Content-Type"), /^image\/svg\+xml/);
    assert.equal(await image.text(), logo);
    assert.equal((await request("/tabehodai.svg", "https", { hostname, method: "HEAD" })).status, 200);
    assert.equal((await request("/tabehodai.svg", "https", { hostname, method: "POST" })).status, 404);
  }
  assert.equal((await request("/tabehodai.svg", "https", { hostname: "unknown.example.test" })).status, 404);
  const heroImage = await request("/tabehodai-hero.svg", "https");
  assert.equal(heroImage.status, 200);
  assert.match(heroImage.headers.get("Content-Type"), /^image\/svg\+xml/);
  assert.equal(await heroImage.text(), hero);
  assert.equal((await request("/tabehodai-hero.svg", "https", { method: "HEAD" })).status, 200);
  assert.equal((await request("/tabehodai-hero.svg", "https", { method: "POST" })).status, 404);
  assert.equal((await request("/tabehodai-hero.svg", "https", { hostname: legacyHost })).status, 404);
  const cohortId = "01234567-89ab-4cde-8fff-0123456789ab";
  for (const path of ["/login", "/member", "/join", "/confirm", "/access", `/status/${cohortId}`]) {
    const page = await request(path, "https");
    assert.equal(page.status, 200, path);
    assert.match(page.headers.get("Cache-Control"), /no-store/);
    assert.equal(page.headers.get("Referrer-Policy"), "no-referrer");
  }
  for (const path of ["/pilot", "/pilot/join", "/pilot/confirm", "/pilot/access", `/pilot/status/${cohortId}`, `/status/${cohortId}`]) {
    const page = await request(path, "https", { hostname: legacyHost });
    assert.equal(page.status, 200, path);
    assert.match(page.headers.get("Cache-Control"), /no-store/);
    assert.equal(page.headers.get("Location"), null, "Old signed links stay on their original hostname");
  }

  const marker = "fixture-only-query";
  for (const [hostname, scheme, path, target] of [
    [host, "http", "/join", origin + "/join"],
    [legacyHost, "http", "/pilot/join", legacyOrigin + "/pilot/join"],
  ]) {
    const redirect = await request(`${path}?probe=${marker}`, scheme, { hostname });
    assert.equal(redirect.status, 308);
    assert.equal(redirect.headers.get("Location"), target);
    assert.match(redirect.headers.get("Cache-Control"), /no-store/);
  }
  for (const hostname of [host, legacyHost, "unknown.example.test"]) {
    for (const scheme of [null, "http", "https"]) {
      assert.equal((await request("/operator", scheme, { hostname })).status, 404);
    }
  }
  assert.equal((await request("/join", null)).status, 404);
  assert.equal((await request("/pilot/join", "https")).status, 404);
  assert.equal((await request("/pilot/status/private-marker", "http", { hostname: legacyHost })).status, 404);
  assert.equal((await request("/status/private-marker", "https")).status, 404);
  assert.equal((await request("/api/pilot", "https")).status, 404);
  const webhook = "/api/stripe/webhook";
  assert.equal((await request(webhook, "https", { hostname: "unknown.example.test", method: "POST", body: "{}" })).status, 404);
  const event = '{\n  "object": "event", "id": "evt_ingress", "livemode": false, "type": "payment_intent.created"\n}';
  const timestamp = Math.floor(Date.now() / 1000);
  const deliver = (hostname, body, time = timestamp) => {
    const digest = createHmac("sha256", "whsec_fixture").update(`${time}.${event}`).digest("hex");
    return request(webhook, "https", {
      hostname,
      method: "POST",
      headers: { "Stripe-Signature": `t=${time},v1=${digest}`, "Content-Type": "application/json" },
      body,
    });
  };
  for (const hostname of [host, legacyHost]) {
    assert.equal((await request(webhook, "https", { hostname })).status, 404);
    assert.equal((await request(webhook, "http", { hostname, method: "POST", body: "{}" })).status, 404);
    const unsigned = await request(webhook, "https", { hostname, method: "POST", body: "{}" });
    assert.equal(unsigned.status, 400);
    assert.match(unsigned.headers.get("Cache-Control"), /no-store/);
    assert.equal((await deliver(hostname, event)).status, 204);
    assert.equal((await deliver(hostname, JSON.stringify(JSON.parse(event)))).status, 400);
    assert.equal((await deliver(hostname, event, timestamp - 360)).status, 400);
  }

  const action = (path, client, scheme = "https", extra = {}, hostname = host) => request(path, scheme, {
    hostname,
    method: "POST",
    headers: {
      Origin: `https://${hostname}`,
      "Content-Type": "application/json",
      ...(client && { "CF-Connecting-IP": client }),
      ...extra,
    },
    body: path === "/api/pilot" ? '{"action":"sign-out"}' : "{}",
  });

  const plaintext = await action("/api/pilot", "192.0.2.1", "http");
  assert.equal(plaintext.status, 404);
  assert.equal(plaintext.headers.get("Location"), null);
  assert.equal((await action("/api/pilot", null, "https", { "X-Forwarded-For": "192.0.2.1" })).status, 403);
  assert.equal((await action("/api/pilot", ["192.0.2.1", "192.0.2.2"])).status, 403);
  for (const path of ["/api/pilot", "/api/member"]) {
    assert.equal((await action(path, "192.0.2.1", "https", { Origin: legacyOrigin }, host)).status, 403);
    assert.equal((await action(path, "192.0.2.1", "https", { Origin: origin, "X-Forwarded-Host": host }, legacyHost)).status, 403);
    const unknownHostAction = await action(path, "192.0.2.1", "https", {}, "unknown.example.test");
    assert.equal(unknownHostAction.status, 404);
    assert.equal(unknownHostAction.headers.get("Location"), null);
  }
  const legacyAction = await action("/api/pilot", "192.0.2.1", "https", {}, legacyHost);
  assert.equal(legacyAction.status, 200);
  const cookie = legacyAction.headers.get("Set-Cookie");
  assert.match(cookie, /^__Host-tabehodai-pilot-organizer=/);
  assert.match(cookie, /; Secure/i);
  assert.doesNotMatch(cookie, /; Domain=/i);
  assert.equal((await action("/api/member", "192.0.2.1", "https", {}, legacyHost)).status, 400);

  for (let index = 0; index < 15; index++) {
    const pilot = await action("/api/pilot", "2001:db8::1");
    assert.equal(pilot.status, 200);
    assert.deepEqual(await pilot.json(), { signedIn: false });
    const member = await action("/api/member", "2001:0db8:0:0:0:0:0:1");
    assert.equal(member.status, 400);
    await member.json();
  }
  const limited = await action("/api/pilot", "2001:db8::1", "https", { "X-Forwarded-For": "192.0.2.2" });
  assert.equal(limited.status, 429);
  assert.match(limited.headers.get("Cache-Control"), /no-store/);
  assert.ok(Number(limited.headers.get("Retry-After")) > 0);
  assert.equal((await action("/api/member", "2001:db8::1")).status, 429);
  assert.equal((await action("/api/pilot", "192.0.2.2")).status, 200);
  assert.ok(!log().includes(marker));
});
