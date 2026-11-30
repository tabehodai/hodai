"use client";

import { useEffect, useState, type ReactNode } from "react";

import type { CohortState, FriendSignupStatus, Invite, Member, TestCheckoutPrice } from "../../lib/cohort-pilot";

export class PilotError extends Error {
  constructor(message: string, public status: number) {
    super(message);
  }
}

export async function pilotAction<T>(action: string, data: Record<string, unknown> = {}): Promise<T> {
  const response = await fetch("/api/pilot", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...data, action }),
    cache: "no-store",
  });
  const result = await response.json();
  if (!response.ok) throw new PilotError(result.error, response.status);
  return result;
}

export function problem(error: unknown) {
  return error instanceof PilotError ? error.message : "The pilot is temporarily unavailable. Try again shortly.";
}

type LinkToken = { token: string | null; generation: number };

export function useLinkToken(field: "invite" | "confirm" | "claim") {
  const [link, setLink] = useState<LinkToken>();

  useEffect(() => {
    function readFragment() {
      const fragment = window.location.hash;
      if (!fragment) {
        setLink((previous) => previous ?? { token: null, generation: 0 });
        return;
      }

      window.history.replaceState(window.history.state, "", window.location.pathname);
      const value = new URLSearchParams(fragment.slice(1)).get(field);
      const token = value && /^[A-Za-z0-9_-]{43}$/.test(value) ? value : null;
      setLink((previous) => ({ token, generation: (previous?.generation ?? 0) + 1 }));
    }

    readFragment();
    window.addEventListener("hashchange", readFragment);
    return () => window.removeEventListener("hashchange", readFragment);
  }, [field]);

  return link;
}

export function Intro({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="intro pilot-intro">
      <h1 aria-live="polite">{title}</h1>
      {children && <p>{children}</p>}
    </div>
  );
}

export function durationLabel(seconds: number) {
  const [amount, unit] = seconds % 3600 === 0 ? [seconds / 3600, "hour"]
    : seconds % 60 === 0 ? [seconds / 60, "minute"] : [seconds, "second"];
  return `${amount} ${unit}${amount === 1 ? "" : "s"}`;
}

export function testPriceLabel({ amountMinor, currency }: TestCheckoutPrice) {
  return new Intl.NumberFormat(undefined, {
    style: "currency", currency, currencyDisplay: "code",
  }).format(amountMinor / 100);
}

export function DateTime({ value }: { value: string }) {
  return (
    <time dateTime={value}>
      {new Date(value).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}
    </time>
  );
}

const statusLabels: Record<CohortState, { label: string; className?: string }> = {
  open: { label: "Waiting for confirmations", className: "pending" },
  queued: { label: "Waiting for capacity", className: "pending" },
  starting: { label: "Starting", className: "pending" },
  active: { label: "Ready", className: "serving" },
  ending: { label: "Ending" },
  ended: { label: "Ended" },
  failed: { label: "Unavailable", className: "offline" },
};

type SignupWindow = Pick<Invite, "state" | "joinExpiresAt">;
type AccessWindow = Pick<Invite, "state" | "expiresAt">;

export function canJoin(cohort: SignupWindow) {
  return cohort.state === "open" && Date.parse(cohort.joinExpiresAt) > Date.now();
}

// New Sessions must allow Stripe's 30-minute minimum plus time for creation.
export function canStartTestCheckout(cohort: SignupWindow) {
  return cohort.state === "open" && Date.parse(cohort.joinExpiresAt) - Date.now() >= 32 * 60 * 1000;
}

function accessExpired(cohort: AccessWindow) {
  return cohort.state === "active" && Boolean(cohort.expiresAt && Date.parse(cohort.expiresAt) <= Date.now());
}

export function CohortStatus({ cohort }: { cohort: SignupWindow & AccessWindow & Pick<Invite, "fundingApproved" | "testCheckout"> }) {
  const { label, className } = accessExpired(cohort)
    ? { label: "Access ended", className: "unknown" }
    : cohort.state !== "open" ? statusLabels[cohort.state]
    : !canJoin(cohort)
    ? { label: "Signup closed", className: "unknown" }
    : cohort.testCheckout
      ? { label: "Stripe test checkout", className: "pending" }
      : cohort.fundingApproved === false
      ? { label: "Recruiting", className: "pending" }
        : statusLabels.open;
  return <span className={`status ${className ?? "unknown"}`}>{label}</span>;
}

export function CohortFacts({ cohort, progress }: {
  cohort: Omit<Invite, "id">;
  progress?: Pick<FriendSignupStatus, "interestCount">;
}) {
  const checkout = cohort.testCheckout;
  const recruiting = cohort.fundingApproved === false && !checkout && !cohort.tierAccessUntil;
  return (
    <dl className="pilot-facts">
      <div><dt>{recruiting ? "Planned model" : "Model"}</dt><dd><code>{cohort.model}</code></dd></div>
      <div><dt>{recruiting ? "Planned duration" : "Duration"}</dt><dd>{durationLabel(cohort.durationSeconds)}</dd></div>
      {!cohort.tierAccessUntil && <div><dt>{cohort.commitmentPlan ? "Existing pilot seats" : recruiting ? "Target seats" : "Seats"}</dt><dd>{checkout
        ? `${checkout.paidCount} of ${cohort.memberCount} test payments recorded`
        : recruiting ? cohort.memberCount : `${cohort.confirmedCount} of ${cohort.memberCount} confirmed`}</dd></div>}
      {cohort.interestLimit !== undefined && <div><dt>Planning signup limit</dt><dd>{cohort.interestLimit}</dd></div>}
      {recruiting && cohort.commitmentPlan && <div><dt>Proposed planning spots</dt><dd>{cohort.commitmentPlan.tiers.reduce((sum, tier) => sum + tier.spots, 0)}</dd></div>}
      {recruiting && progress?.interestCount !== undefined && (
        <div><dt>Interest signups</dt><dd>{progress.interestCount}</dd></div>
      )}
      {checkout && <div><dt>Test price per seat</dt><dd>{testPriceLabel(checkout)}</dd></div>}
      {!cohort.tierAccessUntil && <div><dt>{cohort.commitmentPlan ? "Existing pilot concurrent requests" : recruiting ? "Planned concurrent requests" : "Concurrent requests"}</dt><dd>{cohort.concurrency}</dd></div>}
      {progress ? (
        <div><dt>Signup deadline</dt><dd><DateTime value={cohort.joinExpiresAt} /></dd></div>
      ) : cohort.state === "open" && (
        <div><dt>{canJoin(cohort) ? "Signup closes" : "Signup closed"}</dt><dd><DateTime value={cohort.joinExpiresAt} /></dd></div>
      )}
      {progress && cohort.startsAt && (
        <div><dt>Access started</dt><dd><DateTime value={cohort.startsAt} /></dd></div>
      )}
      {cohort.expiresAt && (
        <div><dt>{progress ? "Access deadline" : "Access ends"}</dt><dd><DateTime value={cohort.expiresAt} /></dd></div>
      )}
    </dl>
  );
}

export function CopyValue({ label, value }: { label: string; value: string }) {
  const [feedback, setFeedback] = useState("");

  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setFeedback(label + " copied.");
    } catch {
      setFeedback("Select the value and copy it.");
    }
  }

  return (
    <div className="pilot-field">
      <label>
        {label}
        <input
          aria-label={label}
          className="pilot-code-field"
          value={value}
          readOnly
          autoComplete="off"
          spellCheck={false}
          onFocus={(event) => event.currentTarget.select()}
        />
      </label>
      <div className="copy-actions">
        <button className="secondary" type="button" onClick={copy}>Copy {label.toLowerCase()}</button>
        <span className="small" role="status">{feedback}</span>
      </div>
    </div>
  );
}

function memberLabel(member: Member) {
  if (member.testPaymentState === "paid") return "Test payment recorded";
  if (member.state === "ended") return "This cohort has ended";
  if (accessExpired(member)) return "Access has ended";
  if (member.state === "failed") return "This cohort is unavailable";
  if (member.state === "ending") return "This cohort is ending";
  if (member.testPaymentState === "pending") return "Test checkout pending";
  if (member.testCheckout) return canJoin(member) ? "Your test checkout" : "Signups are closed";
  if (member.tierServiceState === "active") return "Tier access is ready";
  if (member.tierServiceState === "queued") return "Preparing your tier access";
  if (member.selectedCommitmentTierId) return "Tier request received";
  if (member.fundingApproved === false) return "Interest registered";
  if (member.state === "active" && !member.confirmedAt) return "This cohort is full";
  if (member.state === "active") return "Access is ready";
  if (member.confirmedAt) return "Your seat is confirmed";
  return canJoin(member) ? "Check your email to confirm" : "Signups are closed";
}

function memberDetail(member: Member) {
  if (member.testCheckout) {
    if (member.testPaymentState === "paid") return "Stripe confirmed your test payment. This test seat does not start GPU access.";
    if (!member.testPaymentState) return "Open signup status in the browser where you first joined.";
    if (!member.testCheckoutEnabled) return "Stripe test checkout is currently unavailable.";
    if (!canJoin(member)) return null;
    if (member.testPaymentState === "pending") return "You can resume your checkout or refresh to check for a test payment.";
    if (member.testCheckout.paidCount >= member.memberCount) return "All test seats have been taken.";
    if (!canStartTestCheckout(member)) return "The window for new test checkouts has closed.";
    return "Try checkout with a Stripe test card. This seat is for checkout testing only.";
  }
  if (accessExpired(member) || member.state === "ending" || member.state === "ended" || member.state === "failed") return null;
  if (member.commitmentPlan && member.tierServiceState !== "active") {
    return member.confirmedAt ? "Your email is confirmed for this tier." : null;
  }
  if (member.fundingApproved === false && !member.tierServiceState) return canJoin(member)
    ? "Your organizer can see your signup. Access depends on funding and available capacity."
    : "Your organizer can see your signup.";
  if (member.state === "open" && !canJoin(member)) {
    return member.confirmedAt ? "Signup closed before all seats were confirmed." : null;
  }
  if (!member.confirmedAt && member.state === "open") return "Open the confirmation link in your email to claim a seat. Pending signups don’t hold a seat.";
  if (member.state === "open") return "The cohort moves forward when all seats are confirmed.";
  if (member.state === "queued" || member.state === "starting") {
    return member.confirmedAt ? "We’ll email your private key link when access is ready." : "All seats have been confirmed.";
  }
  if (member.state !== "active" || !member.confirmedAt) return null;
  if (member.claimedAt) return "Your private key link has been used.";
  if (member.deliveryState === "needs_attention") return "Your key email could not be sent. Contact your organizer.";
  return member.deliveryState === "sent" ? "Open the private key link in your email." : "Your private key link will arrive by email.";
}

export function MemberView({ member, children }: { member: FriendSignupStatus; children?: ReactNode }) {
  const detail = memberDetail(member);
  return (
    <>
      <Intro title={memberLabel(member)}>{detail}</Intro>
      <section className="panel pilot-card" aria-labelledby="cohort-progress">
        <div className="pilot-detail-heading">
          <h2 id="cohort-progress">Cohort progress</h2>
          <CohortStatus cohort={member} />
        </div>
        <CohortFacts cohort={member} progress={member} />
        {children}
      </section>
    </>
  );
}
