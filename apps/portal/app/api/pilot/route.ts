import { NextResponse, type NextRequest } from "next/server";

import { cohortLinkPrefix } from "../../../../../control/cohorts/link-paths.mjs";
import { createOrganizerAccount, newOrganizerInput, organizerSession, signInOrganizer } from "../../../lib/cohort-accounts";
import { commitmentTierId, MAX_COMMITMENT_TIERS } from "../../../lib/cohort-commitment";
import { peakWindowDraft, peakWindowIds } from "../../../lib/cohort-peak";
import type { Cohort, FriendSignupStatus, Invite, Member, Offering, TestCheckoutQuotes } from "../../../lib/cohort-pilot";
import {
  inviteToken,
  issueMemberSeed,
  markSignup,
  memberSeed,
  pilotEnabled,
  pilotOrigin,
  receiptHash,
  setOrganizer,
  setSignupPreferences,
  setSignupTier,
  signupPreferences,
  signupTier,
  submittedSignup,
  TOKEN,
  tokenHash,
  UUID,
} from "../../../lib/cohort-session";
import { cohortQuery, redeemClaim } from "../../../lib/cohort-store";
import { matchesPortalOrigin } from "../../../lib/config";
import { guardPilotIngress, withOrganizerAuth } from "../../../lib/pilot-ingress";
import { cancelStripeTestCheckout, startStripeTestCheckout, stripeTestConfig } from "../../../lib/stripe-test-checkout";

type PrivateCohort = Omit<Cohort, "inviteUrl">;
type PublicRecord<T> = T & Pick<Cohort, "joinedCount"> & { joinedCountSettled?: boolean };

function publicRecord<T extends Invite | Member>(value: PublicRecord<T>) {
  const { joinedCount: _, joinedCountSettled: __, ...safe } = value;
  return safe;
}

async function findInvite(token: string) {
  const invite = await cohortQuery<PublicRecord<Invite> | null>("invite_status($1::text)", [tokenHash(token)]);
  return invite && publicRecord(invite);
}

async function findMember(seed: string, cohortId: string) {
  const member = await cohortQuery<PublicRecord<Member> | null>("member_status($1::text)", [receiptHash(seed, cohortId)]);
  if (!member) return null;
  const status: FriendSignupStatus = publicRecord(member);
  if (status.testCheckout) status.testCheckoutEnabled = Boolean(stripeTestConfig());
  // A changing count would reveal whether a submitted address was already on the list.
  if (member.joinedCountSettled) status.interestCount = member.joinedCount;
  return status;
}

function reply(data: unknown, status = 200) {
  return NextResponse.json(data, { status, headers: { "Cache-Control": "private, no-store" } });
}

function fail(error: string, status: number) {
  return reply({ error }, status);
}

async function input(request: Request): Promise<Record<string, unknown> | null> {
  const reader = request.body?.getReader();
  if (!reader) return null;

  try {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let size = 0;
    let text = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 6144) {
        await reader.cancel();
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
    const body = JSON.parse(text + decoder.decode());
    return body && typeof body === "object" && !Array.isArray(body)
      && (size <= 1024 || body.action === "publish-commitment-plan") ? body : null;
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}

function shareLink(cohort: PrivateCohort): Cohort {
  const origin = pilotOrigin();
  return { ...cohort, inviteUrl: origin + cohortLinkPrefix(origin) + "/join#invite=" + inviteToken(cohort.id) };
}

function boundedInteger(value: unknown) {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value < 2 ** 31;
}

async function organizerRequest(request: NextRequest, body: Record<string, unknown>) {
  const organizer = await organizerSession(request);
  if (!organizer) return fail("Sign in to manage your cohorts.", 401);
  const { ownerId: owner, handle, account: recruitingOnly } = organizer;

  if (body.action === "organizer") {
    const [offerings, cohorts, testCheckoutQuotes] = await Promise.all([
      cohortQuery<Offering[]>(recruitingOnly ? "recruiting_offerings()" : "offerings()"),
      cohortQuery<PrivateCohort[]>("list_cohorts($1::text)", [owner]),
      stripeTestConfig() ? cohortQuery<TestCheckoutQuotes>("stripe_test_quotes()") : undefined,
    ]);
    return reply({ ownerId: owner, handle, recruitingOnly, offerings, cohorts: cohorts.map(shareLink), testCheckoutQuotes });
  }

  if (body.action === "publish-peak-windows" || body.action === "choose-peak-windows") {
    return await organizerPeakRequest(owner, body);
  }
  if (body.action === "publish-commitment-plan") {
    const { cohortId, tiers } = body;
    if (typeof cohortId !== "string" || !UUID.test(cohortId) || !Array.isArray(tiers)
        || tiers.length < 1 || tiers.length > MAX_COMMITMENT_TIERS) {
      return fail("Choose a cohort and add at least one tier.", 400);
    }
    const cohort = await cohortQuery<PrivateCohort>("publish_commitment_plan($1::text, $2::uuid, $3::jsonb)", [
      owner, cohortId, JSON.stringify(tiers),
    ]);
    return reply(shareLink(cohort));
  }

  const { ownerId, cohortId, model, durationSeconds, memberCount, concurrency, checkoutMode, testQuoteId } = body;
  if (ownerId !== owner) return fail("The signed-in organizer changed. Refresh status before creating a cohort.", 409);
  if (typeof cohortId !== "string" || !UUID.test(cohortId) ||
      typeof model !== "string" || !/^[a-zA-Z0-9_.:/-]{1,128}$/.test(model) ||
      ![durationSeconds, memberCount, concurrency].every(boundedInteger)) {
    return fail("Choose an offered model, duration, seat count, and concurrency.", 400);
  }
  if (checkoutMode !== undefined && checkoutMode !== "stripe-test") return fail("Choose an available seat payment option.", 400);
  const testCheckout = checkoutMode === "stripe-test";
  if (testCheckout) {
    if (!stripeTestConfig()) return fail("Stripe test checkout is unavailable.", 404);
    if (typeof testQuoteId !== "string" || !/^[0-9a-f]{64}$/.test(testQuoteId)) {
      return fail("Refresh status to review the current test price.", 412);
    }
  }

  const createFunction = testCheckout ? "create_stripe_test_cohort"
    : recruitingOnly ? "create_recruiting_cohort" : "create_cohort";
  const created = await cohortQuery<PrivateCohort>(
    `${createFunction}($1::text, $2::uuid, $3::text, $4::int, $5::int, $6::int, $7::text${testCheckout ? ", $8::text" : ""})`,
    [owner, cohortId, model, durationSeconds, memberCount, concurrency, tokenHash(inviteToken(cohortId)),
      ...(testCheckout ? [testQuoteId] : [])],
  );
  return reply(shareLink(created), 201);
}

async function organizerPeakRequest(owner: string, body: Record<string, unknown>) {
  const { cohortId, timeZone, windows, windowIds } = body;
  if (typeof cohortId !== "string" || !UUID.test(cohortId)) return fail("Choose a cohort.", 400);

  let updated: PrivateCohort;
  if (body.action === "publish-peak-windows") {
    if (typeof timeZone !== "string" || timeZone.length > 64) return fail("Enter a time zone such as America/New_York.", 400);
    if (!Array.isArray(windows) || windows.length < 2 || windows.length > 4 || !windows.every(peakWindowDraft)) {
      return fail("Enter two to four weekly windows.", 400);
    }
    updated = await cohortQuery<PrivateCohort>(
      "publish_peak_windows($1::text, $2::uuid, $3::text, $4::int[], $5::int[], $6::int[])",
      [owner, cohortId, timeZone, windows.map((w) => w.weekday), windows.map((w) => w.startMinute), windows.map((w) => w.endMinute)],
    );
  } else {
    if (!peakWindowIds(windowIds, 2) || !windowIds.length) return fail("Choose one or two proposed times.", 400);
    updated = await cohortQuery<PrivateCohort>("choose_peak_windows($1::text, $2::uuid, $3::int[])", [owner, cohortId, windowIds]);
  }
  return reply(shareLink(updated));
}

async function inviteRequest(request: NextRequest, body: Record<string, unknown>) {
  const { token, email, planId, tierId } = body;
  if (typeof token !== "string" || !TOKEN.test(token)) return fail("This signup link is unavailable.", 404);

  const invite = await findInvite(token);
  if (!invite) return fail("This signup link is unavailable.", 404);

  const seed = memberSeed(request);
  if (body.action === "invite") {
    const hasSignup = seed && (submittedSignup(request, invite.id, seed) || await findMember(seed, invite.id));
    const response = reply({ invite, hasSignup: Boolean(hasSignup) });
    if (!seed) issueMemberSeed(response);
    return response;
  }
  if (!seed) return fail("Reopen your signup link with cookies enabled.", 400);
  if (typeof email !== "string" || email.trim().length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
    return fail("Enter a valid email address.", 400);
  }
  if (invite.commitmentPlan && (planId !== invite.commitmentPlan.planId || !commitmentTierId(tierId))) {
    return fail("Choose a tier from the published plan.", 409);
  }
  if (invite.commitmentPlan && typeof planId === "string" && commitmentTierId(tierId)) {
    const retry = await commitmentRetry(request, invite.id, seed, planId, tierId);
    if (retry) return retry;
  }
  const signup = [tokenHash(token), email.trim(), receiptHash(seed, invite.id)];
  const member = publicRecord(invite.commitmentPlan
    ? await cohortQuery<PublicRecord<Member>>(
      "join_cohort($1::text, $2::text, $3::text, $4::uuid, $5::integer)", [...signup, planId, tierId])
    : await cohortQuery<PublicRecord<Member>>("join_cohort($1::text, $2::text, $3::text)", signup));
  const response = commitmentReply(member, invite.id, seed);
  markSignup(response, invite.id, seed);
  return response;
}

async function pendingMember(request: NextRequest, seed: string, cohortId: string): Promise<Member | null> {
  if (!submittedSignup(request, cohortId, seed)) return null;
  const invite = await findInvite(inviteToken(cohortId));
  if (!invite) return null;

  const { id, peakPlan, ...facts } = invite;
  return {
    ...facts, cohortId: id, confirmedAt: null, claimedAt: null, deliveryState: null,
    ...(peakPlan && { peakPlan: { ...peakPlan, preferredWindowIds: signupPreferences(request, cohortId, seed) } }),
    ...(facts.commitmentPlan && { selectedCommitmentTierId: signupTier(request, cohortId, seed, facts.commitmentPlan.planId) }),
  };
}

function commitmentReply(member: Member, cohortId: string, seed: string) {
  const response = reply(member);
  if (member.commitmentPlan && member.selectedCommitmentTierId) {
    setSignupTier(response, cohortId, seed, member.commitmentPlan.planId, member.selectedCommitmentTierId);
  }
  return response;
}

async function commitmentRetry(request: NextRequest, cohortId: string, seed: string, planId: string, tierId: number) {
  if (!signupTier(request, cohortId, seed, planId)) return null;
  const prior = await findMember(seed, cohortId) ?? await pendingMember(request, seed, cohortId);
  if (!prior || prior.commitmentPlan?.planId !== planId || !prior.selectedCommitmentTierId) return null;
  return prior.selectedCommitmentTierId === tierId ? commitmentReply(prior, cohortId, seed)
    : fail("Your signup already has a tier.", 409);
}

async function commitmentChoice(request: NextRequest, body: Record<string, unknown>) {
  const { cohortId, planId, tierId } = body;
  const seed = memberSeed(request);
  if (!seed || typeof cohortId !== "string" || !UUID.test(cohortId)) return fail("Open your signup status to continue.", 404);
  if (typeof planId !== "string" || !UUID.test(planId) || !commitmentTierId(tierId)) {
    return fail("Choose a tier from the published plan.", 400);
  }
  const retry = await commitmentRetry(request, cohortId, seed, planId, tierId);
  if (retry) return retry;
  const member = publicRecord(await cohortQuery<PublicRecord<Member>>(
    "choose_commitment_tier($1::uuid, $2::text, $3::uuid, $4::integer, $5::text)", [
      cohortId, receiptHash(seed, cohortId), planId, tierId,
      submittedSignup(request, cohortId, seed) ? tokenHash(inviteToken(cohortId)) : null,
    ],
  ));
  // A masked duplicate has the same private preference view as its own receipt page.
  if (member.peakPlan && !member.peakPlan.preferredWindowIds) {
    member.peakPlan.preferredWindowIds = signupPreferences(request, cohortId, seed);
  }
  return commitmentReply(member, cohortId, seed);
}

async function peakPreferenceRequest(request: NextRequest, body: Record<string, unknown>) {
  const { cohortId, windowIds } = body;
  const seed = memberSeed(request);
  if (!seed || typeof cohortId !== "string" || !UUID.test(cohortId)) return fail("Open your signup status to continue.", 404);
  if (!peakWindowIds(windowIds, 4)) return fail("Choose from the proposed times.", 400);

  let result: Member;
  try {
    result = publicRecord(await cohortQuery<PublicRecord<Member>>("save_peak_preferences($1::text, $2::int[])", [
      receiptHash(seed, cohortId), windowIds,
    ]));
  } catch (error) {
    if (dbCode(error) !== "TH404") throw error;
    // Duplicate-address submissions see the same receipt UI without changing the actual signup.
    const pending = await pendingMember(request, seed, cohortId);
    const peakPlan = pending?.peakPlan;
    if (!peakPlan) return fail("This pilot link is unavailable.", 404);
    if (!peakPlan.acceptingVotes) return fail("This pilot link has expired or the cohort is closed.", 410);
    if (!windowIds.every((id) => peakPlan.windows.some((window) => window.id === id))) {
      return fail("Check the form fields and try again.", 400);
    }
    result = { ...pending, peakPlan: { ...peakPlan, preferredWindowIds: [...windowIds].sort() } };
  }
  const response = reply(result);
  setSignupPreferences(response, cohortId, seed, result.peakPlan?.preferredWindowIds ?? []);
  return response;
}

async function checkoutRequest(request: NextRequest, body: Record<string, unknown>) {
  const config = stripeTestConfig();
  if (!config) return fail("Stripe test checkout is unavailable.", 404);
  const seed = memberSeed(request);
  const { cohortId } = body;
  if (!seed || typeof cohortId !== "string" || !UUID.test(cohortId)) {
    return fail("Open the signup status in the browser where you first joined.", 404);
  }
  const member = await findMember(seed, cohortId);
  if (!member?.testCheckout) return fail("Stripe test checkout is unavailable for this signup.", 404);
  const receipt = receiptHash(seed, cohortId);

  try {
    if (body.action === "cancel-checkout") {
      await cancelStripeTestCheckout(config, receipt);
      return reply(await findMember(seed, cohortId));
    }
    // POST already verified this origin against the configured public hosts.
    const origin = request.headers.get("origin") ?? pilotOrigin();
    const returnUrl = origin + cohortLinkPrefix(origin) + "/status/" + cohortId;
    return reply({ url: await startStripeTestCheckout(config, receipt, returnUrl) });
  } catch (error) {
    const code = dbCode(error);
    if (code === "TH409") return fail("A test checkout seat is unavailable. Refresh your signup status.", 409);
    if (code === "TH410") return fail("The test checkout window has closed.", 410);
    throw error;
  }
}

function dbCode(error: unknown): string {
  return error && typeof error === "object" && "code" in error && typeof error.code === "string"
    ? error.code
    : "";
}

async function organizerAuth(body: Record<string, unknown>) {
  const registering = body.action === "create-account";
  if (registering) {
    const input = newOrganizerInput(body.ownerId, body.password);
    if (!input) return fail("Check the organizer ID and password requirements.", 400);
    const organizer = await createOrganizerAccount(input.handle, input.password);
    if (!organizer) return fail("Choose a different organizer ID.", 409);
    const response = reply({ signedIn: true }, 201);
    setOrganizer(response, organizer);
    return response;
  }

  const organizer = await signInOrganizer(body.ownerId, body.password);
  if (!organizer) return fail("The organizer ID or password is incorrect.", 401);
  const response = reply({ signedIn: true });
  setOrganizer(response, organizer);
  return response;
}

export async function POST(request: NextRequest) {
  if (!pilotEnabled()) return fail("The cohort pilot is unavailable.", 404);
  const rejected = guardPilotIngress(request);
  if (rejected) return rejected;

  try {
    if (!matchesPortalOrigin(request, pilotOrigin())) return fail("Open the pilot portal to continue.", 403);
    if (request.headers.get("content-type") !== "application/json") return fail("Open the pilot portal to continue.", 415);

    const body = await input(request);
    if (!body) return fail("The pilot form could not be read.", 400);

    switch (body.action) {
      case "create-account":
      case "sign-in":
        return await withOrganizerAuth(request, () => organizerAuth(body));
      case "sign-out": {
        const response = reply({ signedIn: false });
        setOrganizer(response, null);
        return response;
      }
      case "organizer":
      case "create":
      case "publish-peak-windows":
      case "choose-peak-windows":
      case "publish-commitment-plan":
        return await organizerRequest(request, body);
      case "invite":
      case "join":
        return await inviteRequest(request, body);
      case "checkout":
      case "cancel-checkout":
        return await checkoutRequest(request, body);
      case "save-peak-preferences":
        return await peakPreferenceRequest(request, body);
      case "choose-commitment-tier":
        return await commitmentChoice(request, body);
      case "member": {
        const seed = memberSeed(request);
        const { cohortId } = body;
        if (seed && typeof cohortId === "string" && UUID.test(cohortId)) {
          const member = await findMember(seed, cohortId);
          if (member) return reply(member);

          // A duplicate-address signup still gets a pending view. It never sees
          // the other receipt's confirmation, delivery, or claim state.
          const pending = await pendingMember(request, seed, cohortId);
          if (pending) return reply(pending);
        }
        return fail("Open the signup status in the browser where you first joined.", 404);
      }
      case "confirm-contact": {
        const { token } = body;
        if (typeof token !== "string" || !TOKEN.test(token)) return fail("This confirmation link is unavailable.", 404);
        const member = await cohortQuery<PublicRecord<Member> | null>("confirm_contact($1::text)", [tokenHash(token)]);
        return member ? reply(publicRecord(member)) : fail("This confirmation link is unavailable or has expired.", 404);
      }
      case "claim": {
        const { token } = body;
        if (typeof token !== "string" || !TOKEN.test(token)) return fail("This key link is unavailable.", 404);
        const claim = await redeemClaim(tokenHash(token));
        return claim ? reply(claim) : fail("This key link has expired or has already been used.", 404);
      }
      default:
        return fail("The pilot action is unavailable.", 400);
    }
  } catch (error) {
    switch (dbCode(error)) {
      case "TH400": return fail("Check the form fields and try again.", 400);
      case "TH404": return fail("This pilot link is unavailable.", 404);
      case "TH406": return fail("Enter a supported time zone such as America/New_York.", 400);
      case "TH409": return fail("This cohort cannot accept that request. Refresh the status and try again.", 409);
      case "TH410": return fail("This pilot link has expired or the cohort is closed.", 410);
      case "TH411": return fail("All spots in that tier have been taken. Choose another tier.", 409);
      case "TH412": return fail("The test price changed or expired. Refresh status to review the current price.", 412);
      case "TH422": return fail("This model, duration, or limit is no longer available. Refresh the cohort options.", 422);
      case "TH428": return fail("The plan has changed. Refresh to choose a tier from the current plan.", 409);
      case "23505": return fail("This request conflicts with an existing cohort or signup.", 409);
      default: return fail("The pilot is temporarily unavailable. Try again shortly.", 503);
    }
  }
}
