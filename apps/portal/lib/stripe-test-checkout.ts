import Stripe from "stripe";

import { UUID } from "./cohort-session";
import { cohortQuery } from "./cohort-store";

export const stripeWebhookMaxBytes = 65_536;

type StripeTestConfig = {
  key: string;
  webhookSecret: string;
  fixture?: URL;
};

type Reservation = {
  id: string;
  cohortId: string;
  memberId: string;
  amountMinor: number;
  currency: string;
  expiresAt: number;
  returnUrl: string;
  sessionId: string | null;
};

const TEST_SESSION = /^cs_test_[a-zA-Z0-9_]{1,128}$/;

export function stripeTestConfig(): StripeTestConfig | null {
  const key = process.env.TABEHODAI_STRIPE_TEST_SECRET_KEY ?? "";
  const webhookSecret = process.env.TABEHODAI_STRIPE_TEST_WEBHOOK_SECRET ?? "";
  if (!/^(sk|rk)_test_[a-zA-Z0-9_]+$/.test(key) || !/^whsec_[a-zA-Z0-9_]+$/.test(webhookSecret)) return null;

  const fixtureOrigin = process.env.TABEHODAI_STRIPE_FIXTURE_ORIGIN;
  const fixtureKeys = key.startsWith("sk_test_fixture") && webhookSecret.startsWith("whsec_fixture");
  if (!fixtureOrigin) return fixtureKeys ? null : { key, webhookSecret };
  if (!/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(fixtureOrigin) ||
      !fixtureKeys) return null;
  try {
    return { key, webhookSecret, fixture: new URL(fixtureOrigin) };
  } catch {
    return null;
  }
}

function stripeClient(config: StripeTestConfig) {
  return new Stripe(config.key, {
    telemetry: false,
    timeout: 6500,
    maxNetworkRetries: 0,
    ...(config.fixture && {
      host: config.fixture.hostname,
      port: Number(config.fixture.port || "80"),
      protocol: "http",
    }),
  });
}

function conflict(message: string) {
  return Object.assign(new Error(message), { code: "TH409" });
}

function matchesTestSession(session: Stripe.Checkout.Session): boolean {
  return session?.object === "checkout.session" && session.livemode === false &&
    session.mode === "payment" && typeof session.id === "string" && TEST_SESSION.test(session.id);
}

function assertMatchesReservation(session: Stripe.Checkout.Session, reservation: Reservation) {
  if (!matchesTestSession(session) || (reservation.sessionId && session.id !== reservation.sessionId) ||
      session.client_reference_id !== reservation.id ||
      session.metadata?.cohort_id !== reservation.cohortId || session.metadata?.member_id !== reservation.memberId ||
      session.amount_total !== reservation.amountMinor || session.currency !== reservation.currency) {
    throw new Error("Stripe returned a session that does not match the reservation");
  }
}

function checkoutUrl(config: StripeTestConfig, session: Stripe.Checkout.Session, reservation: Reservation) {
  if (session.status !== "open" || session.payment_status !== "unpaid" ||
      session.expires_at !== reservation.expiresAt || session.expires_at <= Date.now() / 1000 || !session.url) {
    throw conflict("Stripe checkout is no longer open. Refresh your signup status.");
  }
  const url = new URL(session.url);
  if (url.origin !== (config.fixture?.origin ?? "https://checkout.stripe.com") || url.username || url.password) {
    throw new Error("Unexpected Stripe Checkout URL");
  }
  return url.href;
}

function settleStripeTestCheckout(session: Stripe.Checkout.Session, status: "paid" | "expired", eventId: string | null) {
  return cohortQuery<boolean>(
    "settle_stripe_test_checkout($1::uuid, $2::uuid, $3::uuid, $4::text, $5::int, $6::text, $7::text, $8::text)",
    [session.client_reference_id, session.metadata?.cohort_id, session.metadata?.member_id,
      session.id, session.amount_total, session.currency, status, eventId],
  );
}

export async function startStripeTestCheckout(config: StripeTestConfig, receipt: string, returnUrl: string) {
  const stripe = stripeClient(config);
  // One retry lets an explicitly expired Session release its seat and be replaced.
  for (let attempt = 0; attempt < 2; attempt++) {
    const reservation = await cohortQuery<Reservation>("reserve_stripe_test_checkout($1::text, $2::text)", [receipt, returnUrl]);
    if (reservation.sessionId) {
      const session = await stripe.checkout.sessions.retrieve(reservation.sessionId);
      assertMatchesReservation(session, reservation);
      if (session.status === "expired" && session.payment_status === "unpaid") {
        await settleStripeTestCheckout(session, "expired", null);
        continue;
      }
      return checkoutUrl(config, session, reservation);
    }

    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      allowed_payment_method_types: ["card"],
      adaptive_pricing: { enabled: false },
      automatic_tax: { enabled: false },
      line_items: [{
        quantity: 1,
        price_data: {
          currency: reservation.currency,
          unit_amount: reservation.amountMinor,
          product_data: { name: "Tabehodai cohort seat (test)" },
        },
      }],
      client_reference_id: reservation.id,
      metadata: { cohort_id: reservation.cohortId, member_id: reservation.memberId },
      expires_at: reservation.expiresAt,
      success_url: reservation.returnUrl,
      cancel_url: reservation.returnUrl,
    }, { idempotencyKey: reservation.id });

    assertMatchesReservation(session, reservation);
    const url = checkoutUrl(config, session, reservation);
    // The provider URL becomes payable by a visitor only after its binding commits.
    const bound = await cohortQuery<boolean>("bind_stripe_test_checkout($1::uuid, $2::text)", [reservation.id, session.id]);
    if (!bound) throw conflict("Checkout changed. Refresh your signup status.");
    return url;
  }
  throw conflict("Checkout changed. Refresh your signup status.");
}

export async function cancelStripeTestCheckout(config: StripeTestConfig, receipt: string) {
  const reservation = await cohortQuery<Reservation | null>("find_stripe_test_checkout($1::text)", [receipt]);
  if (!reservation) return;
  if (!reservation.sessionId) {
    const canceled = await cohortQuery<boolean>("cancel_unbound_stripe_test_checkout($1::uuid)", [reservation.id]);
    if (!canceled) throw conflict("Checkout changed. Refresh your signup status.");
    return;
  }

  const stripe = stripeClient(config);
  let session;
  try {
    session = await stripe.checkout.sessions.expire(reservation.sessionId);
  } catch (error) {
    if (!(error instanceof Stripe.errors.StripeInvalidRequestError)) throw error;
    session = await stripe.checkout.sessions.retrieve(reservation.sessionId);
  }
  assertMatchesReservation(session, reservation);
  if (session.status !== "expired" || session.payment_status !== "unpaid") {
    throw conflict("Stripe checkout could not be canceled. Refresh your signup status.");
  }
  await settleStripeTestCheckout(session, "expired", null);
}

export function signedStripeTestEvent(config: StripeTestConfig, body: Buffer, signature: string) {
  return stripeClient(config).webhooks.constructEvent(body, signature, config.webhookSecret);
}

export async function recordStripeTestEvent(event: Stripe.Event) {
  if (event?.object !== "event" || event.livemode !== false ||
      typeof event.id !== "string" || !/^evt_[a-zA-Z0-9_]{1,128}$/.test(event.id) ||
      (event.type !== "checkout.session.completed" && event.type !== "checkout.session.expired")) return;

  const session = event.data?.object;
  if (!matchesTestSession(session) || !UUID.test(session.client_reference_id ?? "") ||
      !UUID.test(session.metadata?.cohort_id ?? "") || !UUID.test(session.metadata?.member_id ?? "") ||
      session.amount_total === null || !Number.isInteger(session.amount_total) ||
      session.amount_total < 50 || session.amount_total > 99_999_999 ||
      !["usd", "eur", "gbp"].includes(session.currency ?? "")) return;

  if (event.type === "checkout.session.completed" && session.status === "complete" && session.payment_status === "paid") {
    await settleStripeTestCheckout(session, "paid", event.id);
  } else if (event.type === "checkout.session.expired" && session.status === "expired" && session.payment_status === "unpaid") {
    await settleStripeTestCheckout(session, "expired", event.id);
  }
}
