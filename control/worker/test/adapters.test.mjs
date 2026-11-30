import assert from "node:assert/strict";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { commandEnvironment, createGateway, createMail, createRunner, runCommand } from "../adapters.mjs";
import { PILOT_MODEL, pilotKeySlug } from "../worker.mjs";

const identity = {
  owner: "pilot",
  allowanceId: "a0000000-0000-4000-9000-000000000001",
  requestId: "b0000000-0000-4000-9000-000000000001",
};

test("runner uses bounded owned commands and verifies the reply identity", async () => {
  const calls = [];
  const offer = {
    owner: identity.owner,
    allowance_id: identity.allowanceId,
    state: "available",
    model: PILOT_MODEL,
    lease_expires_at: "2026-11-28T23:00:00Z",
    max_usd_hourly: 7,
    max_total_usd: 21,
    max_members: 3,
  };
  const lease = {
    owner: identity.owner,
    allowance_id: identity.allowanceId,
    request_id: identity.requestId,
    state: "ready",
    model: PILOT_MODEL,
    expires_at: "2026-11-28T23:00:00Z",
    pod_id: "pod-a",
    rate_usd_hourly: 7,
    max_members: 3,
  };
  const runner = createRunner({
    gpuRun: "local-runner-fixture",
    async command(binary, args) {
      calls.push([binary, ...args]);
      return JSON.stringify(args[3] === "offer" ? offer : lease);
    },
  });

  assert.deepEqual(await runner.offer(identity), {
    state: "available", model: PILOT_MODEL, leaseExpiresAt: offer.lease_expires_at,
    maxHourlyUsd: 7, maxTotalUsd: 21, maxMembers: 3,
  });
  assert.deepEqual(await runner.status(identity), {
    state: "ready", model: PILOT_MODEL, expiresAt: lease.expires_at,
    podId: "pod-a", rateUsdHourly: 7, maxMembers: 3,
  });
  const minimumExpiresAt = "2026-11-28T22:00:00.000Z";
  assert.equal((await runner.submit(identity, { members: 3, minimumExpiresAt })).state, "ready");
  assert.deepEqual(calls, [
    ["local-runner-fixture", "--timeout", "30", "cohort", "offer", "--owner", identity.owner,
      "--allowance-id", identity.allowanceId],
    ["local-runner-fixture", "--timeout", "30", "cohort", "status", "--owner", identity.owner,
      "--allowance-id", identity.allowanceId, "--request-id", identity.requestId],
    ["local-runner-fixture", "--timeout", "30", "cohort", "up", "--owner", identity.owner,
      "--allowance-id", identity.allowanceId, "--request-id", identity.requestId, "--members", "3",
      "--minimum-expires-at", minimumExpiresAt],
  ]);
  lease.request_id = "some-unrelated-lease";
  await assert.rejects(runner.down(identity), /does not match the owned lease/);
});

test("gateway sends authenticated model and sample requests through the member ingress", async (t) => {
  const requests = [];
  const key = "sk-" + "m".repeat(24);
  const overbroadKey = "sk-" + "o".repeat(24);
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString("utf8");
    requests.push({
      url: request.url, method: request.method, authorization: request.headers.authorization,
      body: body ? JSON.parse(body) : undefined,
    });
    const bearer = request.headers.authorization;
    if (![key, overbroadKey].some((candidate) => bearer === "Bearer " + candidate)) {
      response.writeHead(401).end();
      return;
    }
    const visibleModels = [{ id: PILOT_MODEL }];
    if (bearer === "Bearer " + overbroadKey) visibleModels.push({ id: "swift-flash-next" });
    const result = request.url === "/v1/models"
      ? { data: visibleModels }
      : { choices: [{ message: { role: "assistant", content: "READY" }, finish_reason: "stop" }] };
    response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(result));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const gateway = createGateway({ apiOrigin: `http://127.0.0.1:${server.address().port}` });
  assert.equal(await gateway.models(key, PILOT_MODEL), true);
  assert.equal(await gateway.models("unrelated", PILOT_MODEL), false);
  assert.equal(await gateway.sample(key, PILOT_MODEL), true);
  assert.deepEqual(requests[0], {
    url: "/v1/models", method: "GET", authorization: "Bearer " + key, body: undefined,
  });
  assert.deepEqual(requests[2], {
    url: "/v1/chat/completions", method: "POST", authorization: "Bearer " + key,
    body: {
      model: PILOT_MODEL, messages: [{ role: "user", content: "Reply with the single word READY." }],
      temperature: 0, max_tokens: 64, stream: false,
    },
  });
  assert.equal(await gateway.models(overbroadKey, PILOT_MODEL), false);
});

test("gateway reads only private cohort files and uses only fixed operator verbs", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "tabehodai-worker-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const slug = pilotKeySlug(identity.requestId, 1);
  const key = "sk-" + "x".repeat(24);
  const calls = [];
  const gateway = createGateway({
    keyCli: "local-gateway-fixture",
    keyDirectory: directory,
    async command(binary, args) { calls.push([binary, ...args]); },
  });

  const path = join(directory, slug + ".env");
  const expiresAt = "2026-11-28T22:00:00.000Z";
  await writeFile(path, "TABEHOD_API_KEY=" + key + "\n", { mode: 0o600 });
  assert.equal(await gateway.ensureKey(slug, expiresAt), key);
  await gateway.revoke(slug);
  assert.deepEqual(calls, [
    ["local-gateway-fixture", "ensure-cohort", slug, "--expires-at", expiresAt],
    ["local-gateway-fixture", "revoke-cohort", slug],
  ]);

  const other = pilotKeySlug(identity.requestId, "s");
  await symlink(path, join(directory, other + ".env"));
  await assert.rejects(gateway.ensureKey(other, expiresAt));
  await assert.rejects(gateway.ensureKey(slug, "invalid"), /invalid cohort key deadline/);
  await assert.rejects(gateway.revoke("../owner"), /invalid cohort key slug/);
});

test("mailer passes private content through stdin and command errors omit child output", async () => {
  const sends = [];
  const mail = createMail({
    host: "smtp.example.test", port: 465, tlsMode: "implicit",
    from: "pilot@example.test", username: "account", password: "fixture-secret",
    async command(program, args, options) { sends.push({ program, args, options }); },
  });
  await mail.send({ id: "job-id", to: "member@example.test", subject: "Subject", text: "private-link" });
  assert.equal(sends[0].args.length, 1);
  assert.equal(sends[0].args[0].endsWith("/smtp.py"), true);
  assert.equal(JSON.parse(sends[0].options.input).password, "fixture-secret");
  assert.deepEqual(commandEnvironment((key) => key === "NATS_GPU_CLIENT_USER", {
    HOME: "/operator", NATS_GPU_CLIENT_USER: "fixture-user", INFERENCE_RELAY_API_KEY: "relay-secret",
  }), { HOME: "/operator", NATS_GPU_CLIENT_USER: "fixture-user" });
  await assert.rejects(
    runCommand(process.execPath, ["-e", "console.error('sensitive'); process.exit(1)"]),
    (error) => error.message === "operator command failed" && !JSON.stringify(error).includes("sensitive"),
  );
});

test("authored gateway operations bind a private file to an approved member UUID", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "tabehodai-tier-worker-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const key = "sk-" + "k".repeat(24);
  const memberId = "d0000000-0000-4000-9000-000000000002";
  const approval = { requestId: identity.requestId, expiresAt: "2026-11-29T00:00:00+00:00",
    enrollments: [{ memberId, tierId: 1 }] };
  const expiresAt = "2026-11-28T23:00:00.000Z";
  const calls = [];
  const gateway = createGateway({
    keyCli: "local-gateway-fixture",
    keyDirectory: directory,
    async command(binary, args, { input }) { calls.push([binary, ...args, input]); },
  });
  await writeFile(join(directory, `tier-${identity.requestId}-${memberId}.env`), `TABEHOD_API_KEY=${key}\n`, { mode: 0o600 });
  assert.equal(await gateway.ensureTierKey(approval, memberId, expiresAt), key);
  await gateway.revokeTierKey(identity.requestId, memberId);
  await assert.rejects(gateway.ensureTierKey(approval, identity.allowanceId, expiresAt), /approval does not match/);
  await assert.rejects(gateway.ensureTierKey(approval, memberId, "2026-11-29T00:00:00.001Z"), /approval does not match/);
  await assert.rejects(gateway.revokeTierKey(identity.requestId, "../owner"), /invalid cohort tier identity/);
  assert.deepEqual(calls, [
    ["local-gateway-fixture", "ensure-cohort-tier", identity.requestId, memberId,
      "--expires-at", expiresAt, JSON.stringify(approval)],
    ["local-gateway-fixture", "revoke-cohort-tier", identity.requestId, memberId, undefined],
  ]);
});
