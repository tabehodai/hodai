import { createHash, createHmac } from "node:crypto";

import { cohortLinkPrefix } from "../cohorts/link-paths.mjs";

export const PILOT_MODEL = "swift-flash-next-cohort";
const LEASE_SECONDS = 180;
const MAX_SEATS = 4;
const CHECK_AGAIN_SECONDS = 15;
const CLEANUP_RETRY_SECONDS = 30;
const SMOKE_LIFETIME_MS = 180_000;
const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;

export function pilotKeySlug(cohortId, position) {
  const memberPosition = Number.isSafeInteger(position) && position >= 1 && position <= MAX_SEATS;
  if (!UUID.test(cohortId) || (!memberPosition && position !== "s")) {
    throw new Error("invalid pilot key identity");
  }
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  let request = BigInt("0x" + cohortId.replaceAll("-", "")) << 2n;
  let encoded = "";
  for (let index = 0; index < 26; index += 1) {
    encoded = alphabet[Number(request & 31n)] + encoded;
    request >>= 5n;
  }
  return `p${encoded}-${position}`;
}

function scopedLink(secret, purpose, cohortId, memberId) {
  const token = createHmac("sha256", Buffer.from(secret, "hex"))
    .update(JSON.stringify(["tabehodai-pilot-v1", purpose, cohortId, memberId]))
    .digest("base64url");
  const hash = createHash("sha256").update(token).digest("hex");
  return { token, hash };
}

export function createWorker({ store, runner, gateway, mail, sealCredential, config, now = Date.now }) {
  function ownership(job) {
    return {
      owner: job.cohort.ownerId, allowanceId: job.runnerAllowanceId ?? config.allowanceId,
      requestId: job.cohort.id,
    };
  }

  async function renew(job) {
    return store.renewLease(job.id, job.leaseToken, LEASE_SECONDS);
  }

  async function retry(job, code, delay = CHECK_AGAIN_SECONDS) {
    return await store.retryJob(job.id, job.leaseToken, code, delay) ? "retry" : "released";
  }

  async function fail(job, code) {
    return await store.failActivation(job.id, job.leaseToken, code) ? "failed" : "released";
  }

  async function quarantine(job, code = "runner_submission_uncertain") {
    return await store.quarantineJob(job.id, job.leaseToken, code)
      ? "quarantined" : "released";
  }

  function unresolvedAtDeadline(job) {
    return job.probePodId ? fail(job, "runner_status_unavailable") : quarantine(job);
  }

  function activationDeadlineReached(job) {
    return now() >= Date.parse(job.submittedAt) + config.readinessTimeoutSeconds * 1_000;
  }

  function canServe(lease, cohort, accessUntil) {
    const ends = accessUntil ? Date.parse(accessUntil) : now() + cohort.durationSeconds * 1_000;
    return lease.model === cohort.model
      && lease.maxMembers === cohort.memberCount
      && Number.isFinite(lease.rateUsdHourly)
      && lease.rateUsdHourly > 0
      && lease.rateUsdHourly <= config.maximumHourlyUsd
      && ends > now()
      && Date.parse(lease.expiresAt) >= ends + config.teardownGraceSeconds * 1_000;
  }

  function allowanceFits(allowance, cohort, minimumExpiresAt) {
    return allowance.model === cohort.model
      && Number.isSafeInteger(allowance.maxMembers)
      && allowance.maxMembers >= cohort.memberCount
      && allowance.maxMembers <= MAX_SEATS
      && Number.isFinite(allowance.maxHourlyUsd)
      && allowance.maxHourlyUsd > 0
      && allowance.maxHourlyUsd <= config.maximumHourlyUsd
      && Number.isFinite(allowance.maxTotalUsd)
      && allowance.maxTotalUsd > 0
      && allowance.maxTotalUsd <= config.maximumTotalUsd
      && Date.parse(allowance.leaseExpiresAt) > Date.parse(minimumExpiresAt);
  }

  async function activate(job) {
    const { cohort } = job;
    if (cohort.model !== PILOT_MODEL
      || !Number.isSafeInteger(cohort.memberCount) || cohort.memberCount < 1
      || cohort.memberCount > MAX_SEATS || cohort.concurrency !== cohort.memberCount
      || !Number.isSafeInteger(cohort.durationSeconds) || cohort.durationSeconds < 1
      || job.members.length !== cohort.memberCount
      || new Set(job.members.map(({ id }) => id)).size !== cohort.memberCount) {
      return fail(job, "unsupported_pilot_offer");
    }
    if (!job.submittedAt && cohort.ownerId !== config.owner) {
      return fail(job, "runner_owner_outside_offer");
    }
    if (job.submittedAt && !job.runnerAllowanceId) {
      return quarantine(job, "runner_allowance_missing");
    }

    const identity = ownership(job);
    let lease;
    if (!job.submittedAt) {
      if (!config.allowLaunch) {
        return retry(job, "launch_disabled", 60);
      }
      if (!await renew(job)) return "released";
      let allowance;
      try {
        allowance = await runner.offer(identity);
      } catch {
        return retry(job, "runner_offer_unavailable", 60);
      }
      if (["bound", "expired"].includes(allowance.state)) {
        return fail(job, "runner_allowance_unavailable");
      }
      if (allowance.state !== "available") {
        return retry(job, "runner_offer_unavailable", 60);
      }
      const requiredSeconds = config.readinessTimeoutSeconds + cohort.durationSeconds + config.teardownGraceSeconds;
      const minimumExpiresAt = new Date(now() + requiredSeconds * 1_000).toISOString();
      if (!allowanceFits(allowance, cohort, minimumExpiresAt)) {
        return fail(job, "runner_allowance_outside_offer");
      }
      const submittedAt = new Date(now()).toISOString();
      if (!await renew(job) || !await store.recordActivationSubmission(
        job.id, job.leaseToken, identity.allowanceId,
      )) {
        return "released";
      }
      job = { ...job, submittedAt };
      // A crash or lost reply after this point can only lead to lookup of this identity.
      try {
        lease = await runner.submit(identity, { members: cohort.memberCount, minimumExpiresAt });
      } catch {
        return retry(job, "runner_submission_uncertain");
      }
    } else {
      if (!await renew(job)) return "released";
      try {
        lease = await runner.status(identity);
      } catch {
        if (activationDeadlineReached(job)) return unresolvedAtDeadline(job);
        return retry(job, "runner_status_unavailable");
      }
    }

    if (lease.state === "absent") {
      if (activationDeadlineReached(job)) return unresolvedAtDeadline(job);
      return retry(job, "runner_submission_uncertain");
    }
    if (["failed", "expired", "closing", "closed"].includes(lease.state)) {
      return fail(job, "runner_unavailable");
    }
    if (activationDeadlineReached(job)) {
      return fail(job, "readiness_deadline");
    }
    if (lease.state !== "ready") {
      return retry(job, "runner_starting");
    }
    if ((job.probePodId && !job.probeAccessUntil) || !canServe(lease, cohort, job.probeAccessUntil)) {
      return fail(job, "runner_lease_outside_offer");
    }
    if (job.probePodId && job.probePodId !== lease.podId) {
      return fail(job, "runner_target_changed");
    }

    const credentials = [];
    let accessUntil = job.probeAccessUntil;
    try {
      if (!job.probePodId) {
        const smokeSlug = pilotKeySlug(cohort.id, "s");
        if (!await renew(job)) return "released";
        await gateway.revoke(smokeSlug);
        if (!await renew(job)) return "released";
        const smokeExpiresAt = new Date(Math.min(now() + SMOKE_LIFETIME_MS, Date.parse(lease.expiresAt)));
        const smokeKey = await gateway.ensureKey(smokeSlug, smokeExpiresAt.toISOString());
        if (!await renew(job)) return "released";
        let samplePassed = false;
        try {
          samplePassed = await gateway.sample(smokeKey, cohort.model);
        } finally {
          if (await renew(job)) {
            await gateway.revoke(smokeSlug);
          }
        }
        if (!samplePassed) return retry(job, "gateway_sample_unverified");
        const probe = await store.recordActivationProbe(
          job.id, job.leaseToken, lease.podId, lease.expiresAt, config.teardownGraceSeconds,
        );
        if (!probe) return "released";
        if (probe.podId !== lease.podId) return fail(job, "runner_target_changed");
        accessUntil = probe.accessUntil;
      }

      if (!accessUntil || !canServe(lease, cohort, accessUntil)) {
        return fail(job, "runner_lease_outside_offer");
      }
      const credentialExpiry = new Date(accessUntil).toISOString();
      const members = [...job.members].sort((left, right) => left.id.localeCompare(right.id));
      for (const [position, member] of members.entries()) {
        if (!await renew(job)) return "released";
        if (now() >= Date.parse(credentialExpiry)) return fail(job, "runner_lease_outside_offer");
        const key = await gateway.ensureKey(pilotKeySlug(cohort.id, position + 1), credentialExpiry);
        if (!await renew(job)) return "released";
        if (!await gateway.models(key, cohort.model)) return retry(job, "gateway_key_unverified");
        credentials.push({ memberId: member.id, key });
      }

      if (!await renew(job)) return "released";
      const current = await runner.status(identity);
      if (current.state !== "ready" || current.podId !== lease.podId) {
        return retry(job, "runner_target_changed");
      }
      lease = current;
    } catch (error) {
      if (error.code === "TH422") return fail(job, "runner_lease_outside_offer");
      return retry(job, "readiness_unavailable");
    }

    if (activationDeadlineReached(job)) return fail(job, "readiness_deadline");
    if (!canServe(lease, cohort, accessUntil)) return fail(job, "runner_lease_outside_offer");
    const results = credentials.map(({ memberId, key }) => ({
      memberId,
      credential: sealCredential({ cohortId: cohort.id, memberId, key }),
      claimHash: scopedLink(config.linkSecret, "claim", cohort.id, memberId).hash,
    }));
    try {
      return await store.completeActivation(
        job.id, job.leaseToken, results, lease.expiresAt, config.teardownGraceSeconds,
      ) ? "active" : "released";
    } catch (error) {
      if (error.code === "TH422") return fail(job, "runner_lease_outside_offer");
      throw error;
    }
  }

  async function activateCommitment(job) {
    const { approval, accessUntil } = job.commitment;
    const identity = ownership(job);
    const deadline = Date.parse(accessUntil);
    const grace = config.teardownGraceSeconds;
    const membersById = new Map(job.members.map(({ id, tierId }) => [id, tierId]));
    if (approval.requestId !== identity.requestId || approval.owner !== identity.owner
      || approval.allowanceId !== identity.allowanceId || job.cohort.model !== PILOT_MODEL
      || approval.enrollments.length === 0 || membersById.size !== approval.enrollments.length
      || membersById.size !== job.members.length
      || !approval.enrollments.every(({ memberId, tierId }) => membersById.get(memberId) === tierId)) {
      return quarantine(job, "tier_scope_mismatch");
    }
    try {
      if (!await renew(job)) return "released";
      const lease = await runner.status(identity);
      const leaseEnds = Date.parse(lease.expiresAt);
      if (lease.state !== "ready" || lease.model !== job.cohort.model || lease.podId !== approval.podId
        || Date.parse(approval.expiresAt) !== leaseEnds || leaseEnds < deadline + grace * 1000
        || !Number.isFinite(lease.rateUsdHourly) || lease.rateUsdHourly <= 0
        || lease.rateUsdHourly > config.maximumHourlyUsd
        || !Number.isSafeInteger(lease.maxMembers) || approval.enrollments.length > lease.maxMembers
        || now() >= deadline) {
        return retry(job, "tier_lease_unverified");
      }
      const credentials = [];
      for (const { memberId } of approval.enrollments) {
        if (!await renew(job)) return "released";
        if (now() >= deadline) return retry(job, "tier_window_elapsed");
        const key = await gateway.ensureTierKey(approval, memberId, new Date(deadline).toISOString());
        if (!await renew(job)) return "released";
        if (!await gateway.models(key, job.cohort.model)) return retry(job, "tier_key_unverified");
        credentials.push({
          memberId,
          credential: sealCredential({ cohortId: job.cohort.id, memberId, key }),
          claimHash: scopedLink(config.linkSecret, "claim", job.cohort.id, memberId).hash,
        });
      }
      if (!await renew(job)) return "released";
      const latest = await runner.status(identity);
      if (latest.state !== "ready" || latest.podId !== approval.podId || Date.parse(latest.expiresAt) !== leaseEnds) {
        return retry(job, "tier_lease_changed");
      }
      return await store.completeActivation(job.id, job.leaseToken, credentials, latest.expiresAt, grace)
        ? "active" : "released";
    } catch {
      return retry(job, "tier_readiness_unavailable");
    }
  }

  async function teardownCommitment(job) {
    const { approval } = job.commitment;
    let revoked = true;
    for (const { memberId } of approval.enrollments) {
      if (!await renew(job)) return "released";
      try {
        await gateway.revokeTierKey(approval.requestId, memberId);
      } catch {
        revoked = false;
      }
    }
    if (!revoked) return retry(job, "tier_cleanup_unconfirmed", CLEANUP_RETRY_SECONDS);
    return await store.completeJob(job.id, job.leaseToken) ? "closed" : "released";
  }

  async function deliver(job) {
    const { cohort, members: [member] } = job;
    const confirmation = job.kind === "confirm";
    if (!await renew(job)) return "released";
    const validUntil = Date.parse(job.validUntil);
    if (!Number.isFinite(validUntil) || now() >= validUntil) {
      return await store.retryJob(job.id, job.leaseToken, "delivery_expired", 0) ? "expired" : "released";
    }

    const { token, hash } = scopedLink(
      config.linkSecret, confirmation ? "confirm" : "claim", cohort.id, member.id,
    );
    if (confirmation && !await store.recordVerificationHash(job.id, job.leaseToken, hash)) {
      return "released";
    }

    const path = confirmation ? "/confirm#confirm=" : "/access#claim=";
    const link = config.portalOrigin + cohortLinkPrefix(config.portalOrigin) + path + encodeURIComponent(token);
    const subject = job.tierConfirmation ? "Confirm your tabehodai tier request"
      : job.commitment ? "Your tabehodai tier is ready"
      : confirmation ? "Confirm your tabehodai pilot seat" : "Your tabehodai pilot is ready";
    const text = confirmation
      ? `${job.tierConfirmation ? "Confirm this email address for your proposed tabehodai tier."
        : "Confirm this email address to take a seat in the tabehodai pilot."}\n\n${link}\n\nThis link expires at ${job.validUntil}.\n`
      : `Your tabehodai ${job.commitment ? "tier" : "pilot"} is ready until ${job.validUntil}. Open your private link to claim your API key.\n\n${link}\n`;
    try {
      await mail.send({ id: job.id, to: member.email, subject, text });
    } catch {
      return retry(job, "mail_delivery_unconfirmed", 60);
    }
    return await store.completeJob(job.id, job.leaseToken) ? "sent" : "released";
  }

  async function teardown(job) {
    if (!job.runnerAllowanceId) return quarantine(job, "runner_allowance_missing");
    if (!await renew(job)) return "released";
    let closed = false;
    try {
      closed = (await runner.down(ownership(job))).state === "closed";
    } catch {
      // Keep the job and capacity open until the controller confirms cleanup.
    }
    let revoked = true;
    // Only names within this cohort namespace can be affected, even after a partial activation.
    for (const position of ["s", 1, 2, 3, 4]) {
      if (!await renew(job)) return "released";
      try {
        await gateway.revoke(pilotKeySlug(job.cohort.id, position));
      } catch {
        revoked = false;
      }
    }
    if (!closed || !revoked) {
      return retry(job, "cleanup_unconfirmed", CLEANUP_RETRY_SECONDS);
    }
    return await store.completeJob(job.id, job.leaseToken) ? "closed" : "released";
  }

  return {
    async runOnce() {
      const job = await store.claimJob(config.workerId, LEASE_SECONDS, config.allowAuthoredService === true);
      if (!job) return null;
      let outcome;
      switch (job.kind) {
        case "activate":
          outcome = job.commitment ? await activateCommitment(job) : await activate(job);
          break;
        case "confirm":
        case "notify":
          outcome = await deliver(job);
          break;
        case "teardown":
          outcome = job.commitment ? await teardownCommitment(job) : await teardown(job);
          break;
        default:
          throw new Error("unknown worker job");
      }
      return { kind: job.kind, outcome };
    },
  };
}
