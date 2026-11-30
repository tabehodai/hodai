import { NextResponse, type NextRequest } from "next/server";

import { cohortLinkPrefix } from "../../../../../control/cohorts/link-paths.mjs";
import { createOrganizerAccount, newOrganizerInput, organizerSession, signInOrganizer } from "../../../lib/cohort-accounts";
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
type PublicRecord<T> = T & Pick<Cohort, "joinedCount">;

function publicRecord<T extends Invite | Member>(value: PublicRecord<T>) {
  const { joinedCount: _, ...safe } = value;
  return safe;
}

async function findInvite(token: string) {
  const invite = await cohortQuery<PublicRecord<Invite> | null>("invite_status($1::text)", [tokenHash(token)]);
  return invite && publicRecord(invite);
}

async function findMember(seed: string, cohortId: string) {
  const member = await cohortQuery<PublicRecord<Member> | null>("member_status($1::text)", [receiptHash(seed, cohortId)]);
  if (member?.testCheckout) member.testCheckoutEnabled = Boolean(stripeTestConfig());
  return member;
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
      if (size > 1024) {
        await reader.cancel();
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
    const body = JSON.parse(text + decoder.decode());
    return body && typeof body === "object" && !Array.isArray(body) ? body : null;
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

async function inviteRequest(request: NextRequest, body: Record<string, unknown>) {
  const { token, email } = body;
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
  const member = await cohortQuery<PublicRecord<Member>>("join_cohort($1::text, $2::text, $3::text)", [
    tokenHash(token), email.trim(), receiptHash(seed, invite.id),
  ]);
  const response = reply(publicRecord(member));
  markSignup(response, invite.id, seed);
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
      const updated = await findMember(seed, cohortId);
      return reply(updated && publicRecord(updated));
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
        return await organizerRequest(request, body);
      case "invite":
      case "join":
        return await inviteRequest(request, body);
      case "checkout":
      case "cancel-checkout":
        return await checkoutRequest(request, body);
      case "member": {
        const seed = memberSeed(request);
        const { cohortId } = body;
        if (seed && typeof cohortId === "string" && UUID.test(cohortId)) {
          const checkedAt = Date.now();
          const member = await findMember(seed, cohortId);
          if (member) {
            const status: FriendSignupStatus = publicRecord(member);
            // A changing count would reveal whether a submitted address was already on the list.
            if (member.fundingApproved === false && !member.testCheckout && Date.parse(member.joinExpiresAt) <= checkedAt) {
              status.interestCount = member.joinedCount;
            }
            return reply(status);
          }

          // A duplicate-address signup still gets a pending view. It never sees
          // the other receipt's confirmation, delivery, or claim state.
          if (submittedSignup(request, cohortId, seed)) {
            const invite = await findInvite(inviteToken(cohortId));
            if (invite) {
              const { id, ...facts } = invite;
              return reply({ ...facts, cohortId: id, confirmedAt: null, claimedAt: null, deliveryState: null } satisfies Member);
            }
          }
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
      case "TH409": return fail("This cohort cannot accept that request. Refresh the status and try again.", 409);
      case "TH410": return fail("This pilot link has expired or the cohort is closed.", 410);
      case "TH412": return fail("The test price changed or expired. Refresh status to review the current price.", 412);
      case "TH422": return fail("This model, duration, or limit is no longer available. Refresh the cohort options.", 422);
      case "23505": return fail("This request conflicts with an existing cohort or signup.", 409);
      default: return fail("The pilot is temporarily unavailable. Try again shortly.", 503);
    }
  }
}
