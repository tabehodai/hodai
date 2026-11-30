"use client";

import { useId, useState, type FormEvent } from "react";

import { MAX_COMMITMENT_INTEGER, MAX_COMMITMENT_TIERS, type CommitmentPlan, type CommitmentTier } from "../../lib/cohort-commitment";
import type { Cohort, Member } from "../../lib/cohort-pilot";
import { WeeklyTime } from "./peak-hours";
import { canJoin, DateTime, pilotAction, problem } from "./pilot-client";

function ProposedTerms() {
  return <p>These are proposed terms. Service requires approved funding and verified capacity. Caps apply only to requests in flight. Session duration and context limits are separate.</p>;
}

function LocalTime({ date }: { date: string }) {
  const formatted = new Intl.DateTimeFormat(undefined, {
    weekday: "short", month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "numeric", timeZoneName: "shortOffset",
  }).format(new Date(date));
  return <time dateTime={date}>{formatted}</time>;
}

function TierTerms({ tier, plan }: { tier: CommitmentTier; plan: CommitmentPlan }) {
  const limit = (value: number) => value === 0 ? "Closed to new requests" : `${value} per friend`;
  const varies = tier.peakWindowIds.length > 0;
  const windows = plan.windows.filter(({ id }) => tier.peakWindowIds.includes(id));
  return (
    <>
      <dl className="pilot-facts">
        <div><dt>Planning spots</dt><dd>{tier.spots}</dd></div>
        {tier.remainingSpots !== undefined && <div><dt>Spots remaining</dt><dd>{tier.remainingSpots}</dd></div>}
        {tier.requestsReceived !== undefined && tier.remainingSpots !== undefined &&
          <div><dt>Waitlisted requests</dt><dd>{tier.requestsReceived - (tier.spots - tier.remainingSpots)}</dd></div>}
        <div><dt>{varies ? "Simultaneous requests outside peak" : "Simultaneous requests"}</dt><dd>{limit(tier.offPeakConcurrentRequests)}</dd></div>
        {varies && <div><dt>Simultaneous requests during peak</dt><dd>{limit(tier.peakConcurrentRequests)}</dd></div>}
        {varies && <div><dt>Current cap under this plan</dt><dd>{limit(tier.plannedConcurrentRequestsNow)}</dd></div>}
      </dl>
      {varies && (
        <>
          <p className="small">Weekly peak times in {plan.timeZone}</p>
          <ul className="peak-windows">{windows.map((window) => <li key={window.id}><WeeklyTime window={window} /></li>)}</ul>
          {tier.nextOpeningAt && <p className="small">Next opening under this plan in your local time <LocalTime date={tier.nextOpeningAt} />.</p>}
        </>
      )}
    </>
  );
}

export function PlanSummary({ plan }: { plan: CommitmentPlan }) {
  return (
    <section className="panel" aria-label="Proposed service tiers">
      <h2>Proposed service tiers</h2>
      <ProposedTerms />
      <ul className="commitment-tiers">
        {plan.tiers.map((tier) => <li key={tier.id}><h3>{tier.name}</h3><TierTerms tier={tier} plan={plan} /></li>)}
      </ul>
    </section>
  );
}

export function SelectTier({ plan }: { plan: CommitmentPlan }) {
  const id = useId();
  return (
    <div className="pilot-field">
      <label htmlFor={id}>Choose a tier</label>
      <select id={id} name="tier" defaultValue="" required>
        <option value="" disabled>Select a tier</option>
        {plan.tiers.map(({ id, name }) => <option value={id} key={id}>{name}</option>)}
      </select>
    </div>
  );
}

export function FriendCommitmentPlan({ member, onUpdate }: { member: Member; onUpdate: (member: Member) => void }) {
  const plan = member.commitmentPlan;
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [confirmationRequested, setConfirmationRequested] = useState(false);
  if (!plan) return null;
  const selected = plan.tiers.find(({ id }) => id === member.selectedCommitmentTierId);

  async function enroll(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    setSaving(true);
    setError("");
    try {
      onUpdate(await pilotAction<Member>("choose-commitment-tier", {
        cohortId: member.cohortId, planId: plan?.planId, tierId: Number(new FormData(event.currentTarget).get("tier")),
      }));
    } catch (cause) {
      setError(problem(cause));
    } finally {
      setSaving(false);
    }
  }

  async function requestConfirmation() {
    setSaving(true);
    setError("");
    try {
      await pilotAction<{ received: true }>("request-tier-confirmation", { cohortId: member.cohortId });
      setConfirmationRequested(true);
    } catch (cause) {
      setError(problem(cause));
    } finally {
      setSaving(false);
    }
  }

  if (!selected) {
    return (
      <>
        <PlanSummary plan={plan} />
        {canJoin(member) && <form className="panel pilot-form" onSubmit={enroll} aria-busy={saving}>
          <SelectTier plan={plan} />
          <button disabled={saving}>{saving ? "Saving…" : "Request this tier"}</button>
          {error && <p className="error" role="alert">{error}</p>}
        </form>}
      </>
    );
  }
  return (
    <section className="panel" aria-label="Your tier request">
      <h2>Your tier request</h2>
      {!member.tierServiceState && <p>Request received. Your organizer can confirm whether you have a planning spot.</p>}
      <h3>{selected.name}</h3>
      <TierTerms tier={selected} plan={plan} />
      {member.tierServiceState === "active" && member.tierAccessUntil
        ? <p>Your tier is active until <DateTime value={member.tierAccessUntil} />.</p>
        : <ProposedTerms />}
      {member.tierVerificationUntil && Date.parse(member.tierVerificationUntil) > Date.now() && !member.confirmedAt &&
        (confirmationRequested
          ? <p role="status">Email request received. Check your inbox for a confirmation link if your organizer has a spot for you.</p>
          : <div>
              <p>Opt in to email confirmation for this tier before <DateTime value={member.tierVerificationUntil} />.</p>
              <button disabled={saving} onClick={() => void requestConfirmation()}>
                {saving ? "Requesting…" : "Request confirmation email"}
              </button>
            </div>)}
      {error && <p className="error" role="alert">{error}</p>}
    </section>
  );
}

export function OrganizerCommitments({ cohort, onUpdate }: { cohort: Cohort; onUpdate: (cohort: Cohort) => void }) {
  const [tierCount, setTierCount] = useState(1);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const id = useId();
  const windows = cohort.peakPlan?.windows.filter(({ chosen }) => chosen) ?? [];

  async function publish(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    const form = new FormData(event.currentTarget);
    const tiers = Array.from({ length: tierCount }, (_, i) => {
      const offPeakConcurrentRequests = Number(form.get(`outside-${i}`));
      const peakConcurrentRequests = windows.length ? Number(form.get(`inside-${i}`)) : offPeakConcurrentRequests;
      return {
        name: String(form.get(`name-${i}`)).trim(), spots: Number(form.get(`spots-${i}`)),
        offPeakConcurrentRequests, peakConcurrentRequests,
        peakWindowIds: peakConcurrentRequests === offPeakConcurrentRequests ? [] : form.getAll(`windows-${i}`).map(Number),
      };
    });
    if (tiers.some((tier) => (tier.offPeakConcurrentRequests === 0 && tier.peakConcurrentRequests === 0)
        || (tier.peakConcurrentRequests !== tier.offPeakConcurrentRequests && tier.peakWindowIds.length === 0))) {
      setError("Each tier needs a positive cap for at least one period. Choose peak times for a tier whose cap varies.");
      return;
    }
    setSaving(true);
    setError("");
    try {
      onUpdate(await pilotAction<Cohort>("publish-commitment-plan", { cohortId: cohort.id, tiers }));
    } catch (cause) {
      setError(problem(cause));
    } finally {
      setSaving(false);
    }
  }

  if (cohort.commitmentPlan) return (
    <>
      <PlanSummary plan={cohort.commitmentPlan} />
      {cohort.tierServiceState && <section className="panel">
        <h2>Tier service</h2>
        <p>{cohort.tierServiceState === "verifying" && cohort.tierVerificationUntil
          ? <>Email confirmation closes <DateTime value={cohort.tierVerificationUntil} />.</>
          : <>Service is {cohort.tierServiceState}{cohort.tierAccessUntil && <> through <DateTime value={cohort.tierAccessUntil} /></>}.</>}</p>
      </section>}
    </>
  );
  if (!canJoin(cohort)) return null;
  return (
    <section className="panel" aria-label="Author service tiers">
      <h2>Author service tiers</h2>
      <p>Give each tier a name, a number of spots, and a per-friend request cap. Choose peak hours first if any limit should vary during the week. Published tiers stay fixed.</p>
      <form className="pilot-form" onSubmit={publish} aria-busy={saving}>
        {Array.from({ length: tierCount }, (_, i) => (
          <fieldset className="commitment-fields" key={i} disabled={saving}>
            <legend>Tier {i + 1}</legend>
            <div className="pilot-field">
              <label htmlFor={`${id}-name-${i}`}>Tier name</label>
              <input id={`${id}-name-${i}`} name={`name-${i}`} maxLength={48} required />
            </div>
            <div className="pilot-field">
              <label htmlFor={`${id}-spots-${i}`}>Available spots</label>
              <input id={`${id}-spots-${i}`} name={`spots-${i}`} type="number" min={1} max={MAX_COMMITMENT_INTEGER} required />
            </div>
            <div className="pilot-field">
              <label htmlFor={`${id}-outside-${i}`}>{windows.length ? "Simultaneous requests outside peak" : "Simultaneous requests per friend"}</label>
              <input id={`${id}-outside-${i}`} name={`outside-${i}`} type="number" min={windows.length ? 0 : 1} max={MAX_COMMITMENT_INTEGER} required />
            </div>
            {windows.length > 0 && <>
              <div className="pilot-field">
                <label htmlFor={`${id}-inside-${i}`}>Simultaneous requests during peak</label>
                <input id={`${id}-inside-${i}`} name={`inside-${i}`} type="number" min={0} max={MAX_COMMITMENT_INTEGER} required />
              </div>
              <fieldset className="peak-choices commitment-windows">
                <legend>Peak windows for this tier</legend>
                {windows.map((window) => <label key={window.id}>
                  <input name={`windows-${i}`} type="checkbox" value={window.id} /> <WeeklyTime window={window} />
                </label>)}
              </fieldset>
            </>}
          </fieldset>
        ))}
        {windows.length > 0 && <p className="small">Enter a total cap for each period. Zero closes that period to new requests. Equal caps apply all week.</p>}
        <div className="pilot-actions">
          <button disabled={saving}>{saving ? "Publishing…" : "Publish proposed tiers"}</button>
          {tierCount < MAX_COMMITMENT_TIERS && <button type="button" className="secondary" disabled={saving} onClick={() => setTierCount(tierCount + 1)}>Add a tier</button>}
          {tierCount > 1 && <button type="button" className="secondary" disabled={saving} onClick={() => setTierCount(tierCount - 1)}>Remove last tier</button>}
        </div>
        {error && <p className="error" role="alert">{error}</p>}
      </form>
    </section>
  );
}
