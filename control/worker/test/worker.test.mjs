import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { createWorker, PILOT_MODEL, pilotKeySlug } from "../worker.mjs";

const cohortId = "f5e4d3c2-b1a0-4321-8888-0123456789ab";
const allowanceId = "a0000000-0000-4000-9000-000000000001";
const members = [
  { id: "b0000000-0000-4000-9000-000000000001", email: "a@example.test" },
  { id: "b0000000-0000-4000-9000-000000000002", email: "b@example.test" },
];
const config = {
  workerId: "worker",
  owner: "pilot",
  allowanceId,
  allowLaunch: true,
  readinessTimeoutSeconds: 300,
  teardownGraceSeconds: 60,
  maximumHourlyUsd: 8,
  maximumTotalUsd: 30,
  portalOrigin: "https://portal.example.test",
  linkSecret: "ab".repeat(32),
};
const identity = { owner: "pilot", allowanceId, requestId: cohortId };
const baseTime = 1795935600000;
const iso = (offset) => new Date(baseTime + offset * 1_000).toISOString();
const cohort = {
  id: cohortId, ownerId: "pilot", memberCount: 2, concurrency: 2, model: PILOT_MODEL, durationSeconds: 600,
};
const offer = {
  state: "available", model: PILOT_MODEL, leaseExpiresAt: iso(1_800), maxHourlyUsd: 7, maxTotalUsd: 20, maxMembers: 2,
};
const ready = {
  state: "ready", podId: "pod-a", model: PILOT_MODEL, expiresAt: iso(1_800), rateUsdHourly: 7, maxMembers: 2,
};

function fixture(overrides = {}) {
  const events = [];
  let time = baseTime;
  let job = {
    id: "job-id", leaseToken: "lease-token", cohort, kind: "activate", members,
    runnerAllowanceId: overrides.job?.submittedAt ? allowanceId : null,
    ...overrides.job,
  };
  function record(name, result) {
    return async (...args) => {
      events.push([name, ...args]);
      return typeof result === "function" ? result(...args) : result;
    };
  }
  const worker = createWorker({
    store: {
      claimJob: async () => job,
      renewLease: async () => true,
      recordActivationSubmission: record("submission", (_id, _token, runnerAllowanceId) => {
        job = { ...job, submittedAt: new Date(time).toISOString(), runnerAllowanceId };
        return true;
      }),
      recordActivationProbe: record("probe", (_id, _token, probePodId) => {
        const probeAccessUntil = new Date(time + job.cohort.durationSeconds * 1_000).toISOString();
        job = { ...job, probePodId, probeAccessUntil };
        return { podId: probePodId, accessUntil: probeAccessUntil };
      }),
      recordVerificationHash: record("verification", true),
      retryJob: record("retry", true),
      failActivation: record("failure", true),
      completeActivation: record("active", true),
      quarantineJob: record("quarantine", true),
      completeJob: record("complete", true),
      ...overrides.store,
    },
    runner: {
      offer: record("offer", offer),
      submit: record("submit", { state: "preparing" }),
      status: record("status", ready),
      down: record("down", { state: "closed" }),
      ...overrides.runner,
    },
    gateway: {
      ensureKey: record("issue", (slug) => `sk-key-for-${slug}`),
      models: record("models", true),
      sample: record("sample", true),
      revoke: record("revoke", undefined),
      ...overrides.gateway,
    },
    mail: { send: record("email", undefined), ...overrides.mail },
    config: { ...config, ...overrides.config },
    sealCredential: ({ memberId }) => "sealed:" + memberId,
    now: () => time,
  });
  return { worker, events, setJob: (next) => { job = { ...job, ...next }; }, tick: (seconds) => { time += seconds * 1_000; } };
}

test("submits once after recording intent and does not start access on a booting pod", async () => {
  const { worker, events } = fixture();
  assert.deepEqual(await worker.runOnce(), { kind: "activate", outcome: "retry" });
  assert.deepEqual(events.map(([type]) => type), ["offer", "submission", "submit", "retry"]);
  assert.deepEqual(events[2], ["submit", identity, { members: 2, minimumExpiresAt: iso(960) }]);

  events.length = 0;
  assert.deepEqual(await worker.runOnce(), { kind: "activate", outcome: "active" });
  assert.deepEqual(events.map(([type]) => type), [
    "status", "revoke", "issue", "sample", "revoke", "probe", "issue", "models", "issue", "models", "status", "active",
  ]);
  const smokeSlug = pilotKeySlug(cohortId, "s");
  assert.deepEqual(events[2], ["issue", smokeSlug, iso(180)]);
  assert.deepEqual(events[3], ["sample", "sk-key-for-" + smokeSlug, PILOT_MODEL]);
  assert.equal(events[4][1], smokeSlug);
  assert.deepEqual(events[5], ["probe", "job-id", "lease-token", ready.podId, ready.expiresAt, 60]);
  assert.equal(events[6][2], iso(cohort.durationSeconds));
  assert.equal(events[8][2], iso(cohort.durationSeconds));
  const active = events.at(-1);
  const results = active[3];
  assert.equal(active[4], ready.expiresAt);
  assert.equal(active[5], config.teardownGraceSeconds);
  assert.deepEqual(results.map(({ memberId }) => memberId), members.map(({ id }) => id));
  assert.ok(results.every(({ memberId, credential }) => credential === "sealed:" + memberId));
  assert.ok(results.every(({ claimHash }) => /^[a-f0-9]{64}$/.test(claimHash)));
  assert.notEqual(results[0].claimHash, results[1].claimHash);
});

test("addresses issued keys consistently using canonical RFC4648 base32 and sorted roster", async () => {
  assert.equal(pilotKeySlug("00000000-0000-0000-0000-000000000000", 1), "p" + "a".repeat(26) + "-1");
  assert.equal(pilotKeySlug("ffffffff-ffff-ffff-ffff-ffffffffffff", 4), "p" + "7".repeat(25) + "4-4");
  assert.throws(() => pilotKeySlug(cohortId, 5));
  const first = fixture({ job: { submittedAt: iso(0), members: [...members].reverse() } });
  const second = fixture({ job: { submittedAt: iso(0) } });
  await first.worker.runOnce();
  await second.worker.runOnce();
  assert.deepEqual(first.events, second.events);
});

test("a backed tier issues stable scoped keys without a new rental and cleans up only that roster", async () => {
  const tierMembers = members.map((member, index) => ({ ...member, tierId: index + 1 }));
  const approval = {
    requestId: cohortId, owner: config.owner, allowanceId,
    podId: ready.podId, expiresAt: ready.expiresAt,
    enrollments: tierMembers.map(({ id: memberId, tierId }) => ({ memberId, tierId })),
  };
  const accessUntil = iso(600);
  const { worker, events, setJob } = fixture({
    config: { allowLaunch: false, allowAuthoredService: true },
    job: { runnerAllowanceId: allowanceId, commitment: { approval, accessUntil }, members: tierMembers },
    gateway: {
      ensureTierKey: async (policy, memberId, expiry) => {
        assert.equal(policy, approval);
        assert.equal(expiry, accessUntil);
        return "sk-fixture-" + memberId;
      },
      revokeTierKey: async (requestId, memberId) => events.push(["revoke-tier", requestId, memberId]),
    },
  });
  assert.deepEqual(await worker.runOnce(), { kind: "activate", outcome: "active" });
  assert.deepEqual(events.map(([name]) => name), ["status", "models", "models", "status", "active"]);
  assert.deepEqual(events.at(-1)[3].map(({ memberId }) => memberId), tierMembers.map(({ id }) => id));
  events.length = 0;
  setJob({ kind: "teardown" });
  assert.deepEqual(await worker.runOnce(), { kind: "teardown", outcome: "closed" });
  assert.deepEqual(events, [...tierMembers.map(({ id }) => ["revoke-tier", cohortId, id]),
    ["complete", "job-id", "lease-token"]]);

  const wrongPod = fixture({
    job: { runnerAllowanceId: allowanceId, commitment: { approval: { ...approval, podId: "replacement" }, accessUntil },
      members: tierMembers },
  });
  assert.deepEqual(await wrongPod.worker.runOnce(), { kind: "activate", outcome: "retry" });
  assert.deepEqual(wrongPod.events.map(([name]) => name), ["status", "retry"]);
});

test("lost submit reply can adopt the exact lease without another submit", async () => {
  let attempts = 0;
  const { worker, events } = fixture({
    runner: { async submit(received) {
      assert.deepEqual(received, identity);
      attempts += 1;
      throw new Error("reply lost");
    } },
  });
  assert.equal((await worker.runOnce()).outcome, "retry");
  assert.equal((await worker.runOnce()).outcome, "active");
  assert.equal(attempts, 1);
  assert.deepEqual(events.find(([type]) => type === "status"), ["status", identity]);
});

test("a superseded worker cannot submit even if it read the same available allowance", async () => {
  const { worker, events } = fixture({ store: { recordActivationSubmission: async () => false } });
  assert.equal((await worker.runOnce()).outcome, "released");
  assert.deepEqual(events.map(([type]) => type), ["offer"]);
});

test("uncertain exact lease stays quarantined without a second launch", async () => {
  const { worker, events, tick } = fixture({
    job: { submittedAt: iso(0) },
    runner: { status: async () => ({ state: "absent" }) },
  });
  assert.equal((await worker.runOnce()).outcome, "retry");
  tick(301);
  assert.equal((await worker.runOnce()).outcome, "quarantined");
  assert.deepEqual(events.map(([type]) => type), ["retry", "quarantine"]);
});

test("an unreachable or absent previously probed lease enters scoped cleanup at deadline", async () => {
  for (const status of [
    async () => { throw new Error("status unavailable"); },
    async () => ({ state: "absent" }),
  ]) {
    const { worker, events, tick } = fixture({
      job: { submittedAt: iso(0), probePodId: ready.podId, probeAccessUntil: iso(600) },
      runner: { status },
    });
    tick(301);
    assert.equal((await worker.runOnce()).outcome, "failed");
    assert.deepEqual(events, [["failure", "job-id", "lease-token", "runner_status_unavailable"]]);
  }
});

test("operator disable prevents new launch without preventing existing reconciliation", async () => {
  const { worker, events, setJob } = fixture({ config: { allowLaunch: false } });
  assert.equal((await worker.runOnce()).outcome, "retry");
  assert.deepEqual(events.map(([type]) => type), ["retry"]);
  setJob({ submittedAt: iso(0), runnerAllowanceId: allowanceId });
  assert.equal((await worker.runOnce()).outcome, "active");
  assert.equal(events.some(([type]) => type === "submit"), false);
});

test("unsupported concurrency, price, and allowance runway all fail before submission", async () => {
  const cases = [
    [{ job: { cohort: { ...cohort, concurrency: 4 } } }, "unsupported_pilot_offer"],
    [{ job: { cohort: { ...cohort, ownerId: "other-owner" } } }, "runner_owner_outside_offer"],
    [{ config: { maximumHourlyUsd: 6 } }, "runner_allowance_outside_offer"],
    [{ config: { maximumTotalUsd: 15 } }, "runner_allowance_outside_offer"],
    [{ runner: { offer: async () => ({ ...offer, maxMembers: 1 }) } }, "runner_allowance_outside_offer"],
    [{ runner: { offer: async () => ({ ...offer, leaseExpiresAt: iso(950) }) } }, "runner_allowance_outside_offer"],
  ];
  for (const [options, code] of cases) {
    const { worker, events } = fixture(options);
    assert.equal((await worker.runOnce()).outcome, "failed");
    assert.equal(events.at(-1)[3], code);
    assert.equal(events.some(([type]) => type === "submission"), false);
  }
});

test("failed sample revokes temporary key before retry and cannot issue member access", async () => {
  const { worker, events, tick } = fixture({
    job: { submittedAt: iso(0) }, gateway: { sample: async () => false },
  });
  assert.equal((await worker.runOnce()).outcome, "retry");
  assert.deepEqual(events.map(([type]) => type), ["status", "revoke", "issue", "revoke", "retry"]);
  assert.equal(events.at(-1)[3], "gateway_sample_unverified");
  tick(301);
  assert.equal((await worker.runOnce()).outcome, "failed");
  assert.equal(events.at(-1)[3], "readiness_deadline");
});

test("loss of route identity after sample cannot start the member clock", async () => {
  let statusChecks = 0;
  const { worker, events } = fixture({
    job: { submittedAt: iso(0) },
    runner: { status: async () => (++statusChecks === 1 ? ready : { ...ready, podId: "pod-b" }) },
  });
  assert.equal((await worker.runOnce()).outcome, "retry");
  assert.equal(events.at(-1)[3], "runner_target_changed");
  assert.equal(events.some(([type]) => type === "active"), false);
});

test("partial member issuance resumes with stored allowance and smoke proof", async () => {
  let modelsCalls = 0;
  const { worker, events, tick } = fixture({
    job: { submittedAt: iso(0) },
    config: { allowanceId: "a0000000-0000-4000-9000-000000000002" },
    runner: { status: async (received) => {
      assert.deepEqual(received, identity);
      return { ...ready, expiresAt: iso(731) };
    } },
    gateway: { models: async () => ++modelsCalls !== 2 },
  });
  assert.equal((await worker.runOnce()).outcome, "retry");
  assert.equal(events.some(([type]) => type === "probe"), true);
  events.length = 0;
  tick(100);
  assert.equal((await worker.runOnce()).outcome, "active");
  assert.deepEqual(
    events.filter(([type]) => type === "issue"),
    [1, 2].map((slot) => ["issue", pilotKeySlug(cohortId, slot), iso(600)]),
  );
});

test("insufficient runner lifetime at DB clock starts failure cleanup", async () => {
  const { worker, events } = fixture({
    job: { submittedAt: iso(0) },
    store: { completeActivation: async () => { throw Object.assign(new Error(), { code: "TH422" }); } },
  });
  assert.equal((await worker.runOnce()).outcome, "failed");
  assert.equal(events.at(-1)[3], "runner_lease_outside_offer");
});

test("private claims and confirmations are member-bound and stable across mail retries", async () => {
  const mailAttempts = [];
  const { worker, events, setJob } = fixture({
    job: { kind: "confirm", validUntil: iso(180), members: [members[0]] },
    mail: { async send(message) {
      mailAttempts.push(message);
      if (mailAttempts.length === 1) throw new Error("unknown SMTP acceptance");
    } },
  });
  assert.equal((await worker.runOnce()).outcome, "retry");
  assert.equal((await worker.runOnce()).outcome, "sent");
  assert.deepEqual(mailAttempts[0], mailAttempts[1]);
  const confirmation = /\/confirm#confirm=(\S+)/.exec(mailAttempts[0].text)[1];
  assert.doesNotMatch(mailAttempts[0].text, /\/pilot\/confirm/);
  assert.equal(events[0][3], createHash("sha256").update(confirmation).digest("hex"));
  assert.equal(mailAttempts[0].to, members[0].email);

  setJob({ kind: "notify", id: "notify", validUntil: iso(180), members: [members[0]] });
  assert.equal((await worker.runOnce()).outcome, "sent");
  const firstClaim = /\/access#claim=(\S+)/.exec(mailAttempts[2].text)[1];
  assert.doesNotMatch(mailAttempts[2].text, /\/pilot\/access/);
  assert.notEqual(confirmation, firstClaim);
  setJob({ members: [members[1]] });
  await worker.runOnce();
  const secondClaim = /\/access#claim=(\S+)/.exec(mailAttempts[3].text)[1];
  assert.notEqual(firstClaim, secondClaim);
  assert.equal(mailAttempts.some(({ text }) => text.includes("sk-key-for-")), false);
});

test("mail issued on the legacy host keeps the rollback-compatible paths", async () => {
  const { worker, events, setJob } = fixture({
    config: { portalOrigin: "https://pilot.tabehod.ai" },
    job: { kind: "confirm", validUntil: iso(180), members: [members[0]] },
  });
  assert.equal((await worker.runOnce()).outcome, "sent");
  setJob({ kind: "notify", id: "notify" });
  assert.equal((await worker.runOnce()).outcome, "sent");
  const messages = events.filter(([type]) => type === "email").map(([, message]) => message.text);
  assert.match(messages[0], /https:\/\/pilot\.tabehod\.ai\/pilot\/confirm#confirm=/);
  assert.match(messages[1], /https:\/\/pilot\.tabehod\.ai\/pilot\/access#claim=/);
});

test("expired notices leave no receipt claiming delivery", async () => {
  const { worker, events } = fixture({
    job: { kind: "notify", validUntil: iso(-1), members: [members[0]] },
  });
  assert.equal((await worker.runOnce()).outcome, "expired");
  assert.deepEqual(events.map(([type]) => type), ["retry"]);
  assert.equal(events[0][3], "delivery_expired");
});

test("expiry teardown requires confirmed rental close and every scoped key revoked", async () => {
  let revokeAttempts = 0;
  const { worker, events } = fixture({
    job: { kind: "teardown", id: "teardown", runnerAllowanceId: allowanceId },
    gateway: { async revoke(slug) {
      events.push(["revoke", slug]);
      if (++revokeAttempts === 1) throw new Error("revocation receipt unavailable");
    } },
  });
  assert.equal((await worker.runOnce()).outcome, "retry");
  assert.deepEqual(events[0], ["down", identity]);
  assert.deepEqual(
    events.slice(1, 6).map(([, slug]) => slug),
    ["s", 1, 2, 3, 4].map((slot) => pilotKeySlug(cohortId, slot)),
  );
  assert.equal(events.some(([type]) => type === "complete"), false);
  assert.equal((await worker.runOnce()).outcome, "closed");
  assert.equal(events.at(-1)[0], "complete");
});
