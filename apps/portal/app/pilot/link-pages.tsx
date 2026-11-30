"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { flushSync } from "react-dom";

import { cohortLinkPrefix } from "../../../../control/cohorts/link-paths.mjs";
import type { Claim, FriendSignupStatus, Invite, Member } from "../../lib/cohort-pilot";
import { FriendCommitmentPlan, PlanSummary, SelectTier } from "./commitment-plan";
import { FriendPeakHours, PublicPeakHours } from "./peak-hours";
import { CohortFacts, CopyValue, DateTime, Intro, MemberView, PilotError, canJoin, canStartTestCheckout, pilotAction, problem, useLinkToken } from "./pilot-client";

type Signup = { invite: Invite; hasSignup: boolean };

function signupStatusPath(cohortId: string) {
  return cohortLinkPrefix(window.location.origin) + "/status/" + cohortId;
}

export function JoinPilot() {
  const link = useLinkToken("invite");
  return <SignupLink key={link?.generation} token={link?.token} />;
}

function SignupLink({ token }: { token?: string | null }) {
  const [signup, setSignup] = useState<Signup | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    if (!token) return;
    setLoading(true);
    setError("");
    try {
      setSignup(await pilotAction<Signup>("invite", { token }));
    } catch (cause) {
      setError(problem(cause));
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => { void load(); }, [load]);

  async function join(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    const fields = new FormData(event.currentTarget);
    const plan = signup?.invite.commitmentPlan;
    setSaving(true);
    setError("");
    try {
      const member = await pilotAction<Member>("join", { token, email: fields.get("email"),
        ...(plan && { planId: plan.planId, tierId: Number(fields.get("tier")) }),
      });
      window.location.assign(signupStatusPath(member.cohortId));
    } catch (cause) {
      if (!plan && cause instanceof PilotError && cause.status === 409) await load();
      setError(problem(cause));
    } finally {
      setSaving(false);
    }
  }

  const testCheckout = signup?.invite.testCheckout;
  const plan = signup?.invite.commitmentPlan;
  const open = signup && (testCheckout ? canStartTestCheckout(signup.invite) : canJoin(signup.invite));
  const recruiting = signup?.invite.fundingApproved === false && !testCheckout;
  return (
    <>
      <Intro title="Join a pilot cohort">
        {signup && open && !signup.hasSignup && (testCheckout
          ? "Reserve one seat and try Stripe checkout with a test card."
          : recruiting
          ? plan ? "Choose one of your organizer’s proposed tiers." : signup.invite.peakPlan?.acceptingVotes
            ? "Register your interest to tell the organizer which weekly times work for you."
            : "Register your interest. Access depends on funding and available capacity."
          : "Want in? Confirm your email to claim a seat.")}
      </Intro>
      {token === null && <p className="panel pilot-card">Reopen the signup link from your organizer.</p>}
      {token !== null && loading && <p role="status">Loading your signup link…</p>}
      {!signup && error && (
        <section className="panel pilot-card">
          <p className="error" role="alert">{error}</p>
          <button className="secondary" onClick={load} disabled={loading}>Try again</button>
        </section>
      )}
      {signup && (
        <div className="pilot-join-grid">
          <section className="panel" aria-labelledby="pilot-invitation">
            <h2 id="pilot-invitation">Cohort details</h2>
            <CohortFacts cohort={signup.invite} />
          </section>
          {signup.hasSignup ? (
            <section className="panel" aria-label="Your signup">
              <a className="pilot-button" href={signupStatusPath(signup.invite.id)}>View signup status</a>
            </section>
          ) : open ? (
            <form method="post" action="/api/pilot" className="panel pilot-form" onSubmit={join} aria-busy={saving}>
              <div className="pilot-field">
                <label htmlFor="signup-email">Email address</label>
                <input id="signup-email" name="email" type="email" autoComplete="email" maxLength={254} required aria-describedby="signup-email-help" />
                <p className="small" id="signup-email-help">{recruiting || testCheckout ? "Your organizer can see this address." : "We’ll send a confirmation link to this address."}</p>
              </div>
              {plan && <SelectTier plan={plan} />}
              <div className="pilot-actions">
                <button disabled={saving}>{saving ? "Submitting…" : testCheckout ? "Continue to test checkout" : plan ? "Register for this tier" : recruiting ? "Register interest" : "Join pilot"}</button>
                {error && <p className="error" role="alert">{error}</p>}
              </div>
            </form>
          ) : <p className="panel">This cohort is closed to new signups.</p>}
          {signup.invite.peakPlan && <PublicPeakHours plan={signup.invite.peakPlan} />}
          {plan && <PlanSummary plan={plan} />}
        </div>
      )}
    </>
  );
}

export function SignupStatus({ cohortId }: { cohortId: string }) {
  const [snapshot, setSnapshot] = useState<{ member: FriendSignupStatus; checkedAt: string } | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [checkoutBusy, setCheckoutBusy] = useState(false);

  const load = useCallback(async () => {
    setError("");
    setLoading(true);
    try {
      const member = await pilotAction<FriendSignupStatus>("member", { cohortId });
      setSnapshot({ member, checkedAt: new Date().toISOString() });
    } catch (cause) {
      if (cause instanceof PilotError && (cause.status === 401 || cause.status === 404)) setSnapshot(null);
      setError(problem(cause));
    } finally {
      setLoading(false);
    }
  }, [cohortId]);

  useEffect(() => { void load(); }, [load]);

  async function checkout(cancel: boolean) {
    if (checkoutBusy) return;
    setError("");
    setCheckoutBusy(true);
    try {
      if (cancel) {
        const member = await pilotAction<Member | null>("cancel-checkout", { cohortId });
        if (member) setSnapshot({ member, checkedAt: new Date().toISOString() });
        else await load();
      } else {
        const { url } = await pilotAction<{ url: string }>("checkout", { cohortId });
        window.location.assign(url);
      }
    } catch (cause) {
      setError(problem(cause));
    } finally {
      setCheckoutBusy(false);
    }
  }

  const refresh = <button className="secondary" onClick={load} disabled={loading || checkoutBusy}>{loading ? "Refreshing…" : "Refresh status"}</button>;

  if (snapshot?.member.cohortId === cohortId) {
    const { member, checkedAt } = snapshot;
    const checkoutPending = member.testPaymentState === "pending";
    const canCheckout = member.testCheckout && member.testCheckoutEnabled && (checkoutPending
      ? canJoin(member)
      : member.testPaymentState === "available" && canStartTestCheckout(member) && member.testCheckout.paidCount < member.memberCount);
    return (
      <div className="narrow-view">
        <MemberView member={member}>
          <div className="pilot-actions">
            {canCheckout && (
              <button onClick={() => void checkout(false)} disabled={loading || checkoutBusy}>
                {checkoutPending ? "Resume Stripe test checkout" : "Open Stripe test checkout"}
              </button>
            )}
            {checkoutPending && member.testCheckoutEnabled && (
              <button className="secondary" onClick={() => void checkout(true)} disabled={loading || checkoutBusy}>
                Cancel test checkout
              </button>
            )}
            {refresh}
            {error && <p className="error" role="alert">{error}</p>}
          </div>
          <p className="small">Last checked <DateTime value={checkedAt} /></p>
        </MemberView>
        <FriendCommitmentPlan member={member} onUpdate={(member) => setSnapshot({ member, checkedAt: new Date().toISOString() })} />
        {member.peakPlan && <FriendPeakHours cohortId={cohortId} plan={member.peakPlan}
          onUpdate={(member) => setSnapshot({ member, checkedAt: new Date().toISOString() })} />}
      </div>
    );
  }
  return (
    <div className="narrow-view">
      <Intro title="Your signup status" />
      {loading && <p role="status">Loading your signup status…</p>}
      {error && <section className="panel pilot-card"><p className="error" role="alert">{error}</p>{refresh}</section>}
    </div>
  );
}

export function ConfirmEmail() {
  const link = useLinkToken("confirm");
  return <div className="narrow-view"><ConfirmationLink key={link?.generation} token={link?.token} /></div>;
}

function ConfirmationLink({ token }: { token?: string | null }) {
  const [member, setMember] = useState<Member | null>(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  async function confirm() {
    if (!token || saving) return;
    setSaving(true);
    setError("");
    try {
      setMember(await pilotAction<Member>("confirm-contact", { token }));
    } catch (cause) {
      setError(problem(cause));
    } finally {
      setSaving(false);
    }
  }

  if (member) return <MemberView member={member} />;
  return (
    <>
      <Intro title="Confirm your email">Confirm this address to count your seat in the pilot.</Intro>
      <section className="panel pilot-card" aria-label="Email confirmation">
        {token === undefined && <p role="status">Opening your confirmation link…</p>}
        {token === null && <p>Reopen the confirmation link from your email.</p>}
        {token && <button onClick={confirm} disabled={saving}>{saving ? "Confirming…" : "Confirm email"}</button>}
        {error && <p className="error" role="alert">{error}</p>}
      </section>
    </>
  );
}

export function AccessPilot() {
  const link = useLinkToken("claim");
  return <div className="narrow-view"><KeyLink key={link?.generation} token={link?.token} /></div>;
}

function KeyLink({ token }: { token?: string | null }) {
  const [claim, setClaim] = useState<Claim | null>(null);
  const [closed, setClosed] = useState(false);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!claim) return;
    function clearOnLeave() {
      flushSync(() => { setClaim(null); setClosed(true); });
    }
    window.addEventListener("pagehide", clearOnLeave);
    return () => window.removeEventListener("pagehide", clearOnLeave);
  }, [claim]);

  async function reveal() {
    if (!token || saving) return;
    setSaving(true);
    setError("");
    try {
      setClaim(await pilotAction<Claim>("claim", { token }));
    } catch (cause) {
      setError(problem(cause));
    } finally {
      setSaving(false);
    }
  }

  if (closed) {
    return (
      <Intro title="API key cleared">Use your saved copy in your OpenAI-compatible client.</Intro>
    );
  }

  if (claim) {
    return (
      <>
        <Intro title="Your API access">Copy these settings to your OpenAI-compatible client. Keep the API key in your secret store.</Intro>
        <section className="panel pilot-form" aria-label="Client settings">
          <CopyValue label="OpenAI base URL" value={claim.apiBase} />
          <CopyValue label="Model" value={claim.model} />
          <CopyValue label="API key" value={claim.key} />
          <div className="pilot-actions">
            <button className="secondary" onClick={() => { setClaim(null); setClosed(true); }}>Clear API key</button>
          </div>
        </section>
      </>
    );
  }

  return (
    <>
      <Intro title="Get your pilot API key">You can reveal this key once. Have somewhere private to save it before you continue.</Intro>
      <section className="panel pilot-card" aria-label="Private API key link">
        {token === undefined && <p role="status">Opening your key link…</p>}
        {token === null && <p>Reopen the private key link from your email.</p>}
        {token && <button onClick={reveal} disabled={saving}>{saving ? "Revealing…" : "Reveal API key"}</button>}
        {error && <p className="error" role="alert">{error}</p>}
      </section>
    </>
  );
}
