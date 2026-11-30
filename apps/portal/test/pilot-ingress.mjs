import assert from "node:assert/strict";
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

test("Caddy and the production portal share the limit across both public actions", async (t) => {
  const host = "pilot.example.test";
  const origin = `https://${host}`;
  const portal = await startPortal(t, {
    TABEHODAI_PILOT_INGRESS: "cloudflare",
    TABEHODAI_PORTAL_ORIGIN: origin,
    TABEHODAI_COHORT_DATABASE_URL: "postgresql://unused@127.0.0.1:1/unused",
  });
  const directory = await scratch(t);
  const port = await reservePort();
  const caddyfile = await readFile("../../infra/cohort-pilot/Caddyfile", "utf8");
  const config = join(directory, "Caddyfile");
  await writeFile(config, caddyfile
    .replaceAll(":18308", `:${port}`)
    .replace(":18300", `:${new URL(portal.origin).port}`));
  const ingress = `http://127.0.0.1:${port}`;
  const log = await startProcess(t, "caddy", ["run", "--adapter", "caddyfile", "--config", config], {
    env: {
      PATH: process.env.PATH,
      TABEHODAI_PILOT_HOST: host,
      XDG_DATA_HOME: directory,
      XDG_CONFIG_HOME: directory,
    },
    label: "Caddy pilot origin",
    ready: /serving initial configuration/,
  });

  const request = (path, scheme, { method, headers, body } = {}) => new Promise((resolve, reject) => {
    const outgoing = send(ingress + path, {
      method,
      headers: { Host: host, ...(scheme && { "X-Forwarded-Proto": scheme }), ...headers },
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
    outgoing.end(body);
  });
  const page = await request("/pilot/join", "https");
  assert.equal(page.status, 200);
  assert.match(page.headers.get("Cache-Control"), /no-store/);

  const marker = "fixture-only-query";
  const redirect = await request(`/pilot/join?probe=${marker}`, "http");
  assert.equal(redirect.status, 308);
  assert.equal(redirect.headers.get("Location"), origin + "/pilot/join");
  assert.match(redirect.headers.get("Cache-Control"), /no-store/);
  for (const scheme of [null, "http", "https"]) {
    assert.equal((await request("/operator", scheme)).status, 404);
  }
  assert.equal((await request("/pilot/join", null)).status, 404);
  assert.equal((await request("/pilot/status/private-marker", "http")).status, 404);

  const action = (path, client, scheme = "https", extra = {}) => request(path, scheme, {
    method: "POST",
    headers: {
      Origin: origin,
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
