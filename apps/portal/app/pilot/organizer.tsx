"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";

import type { Cohort, Offering, Organizer, TestCheckoutQuote, TestCheckoutQuotes } from "../../lib/cohort-pilot";
import { OrganizerCommitments } from "./commitment-plan";
import { OrganizerPeakHours } from "./peak-hours";
import { CohortFacts, CohortStatus, CopyValue, DateTime, Intro, PilotError, canJoin, durationLabel, pilotAction, problem, testPriceLabel } from "./pilot-client";

function OrganizerLogin({ onSignIn }: { onSignIn: () => Promise<void> }) {
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    const form = event.currentTarget;
    const fields = new FormData(form);
    setError("");
    setSaving(true);
    try {
      await pilotAction(creating ? "create-account" : "sign-in", {
        ownerId: fields.get("ownerId"),
        password: fields.get("password"),
      });
      form.reset();
      await onSignIn();
    } catch (cause) {
      setError(problem(cause));
    } finally {
      setSaving(false);
    }
  }

  const label = creating ? "Create account" : "Sign in";
  return (
    <div className="narrow-view">
      <Intro title={label}>{creating
        ? "Choose an organizer ID and password to manage your cohorts."
        : "Organize a pilot for your friends or check who’s confirmed a seat."}</Intro>
      <form key={label} method="post" action="/api/pilot" className="panel pilot-form sign-in" onSubmit={submit} aria-busy={saving}>
        <div className="pilot-field">
          <label htmlFor="organizer-id">Organizer ID</label>
          <input id="organizer-id" name="ownerId" autoComplete="username" autoCapitalize="none" spellCheck={false}
            maxLength={creating ? 32 : 64} minLength={creating ? 3 : undefined}
            aria-describedby={creating ? "organizer-id-help" : undefined} required />
          {creating && <p className="small" id="organizer-id-help">
            Use 3–32 lowercase letters, digits, underscores or hyphens. Start with a letter or digit.
          </p>}
        </div>
        <div className="pilot-field">
          <label htmlFor="organizer-password">Password</label>
          <input id="organizer-password" name="password" type="password" autoComplete={creating ? "new-password" : "current-password"}
            maxLength={160} minLength={creating ? 15 : undefined}
            aria-describedby={creating ? "organizer-password-help" : undefined} required />
          {creating && <p className="small" id="organizer-password-help">Use at least 15 characters.</p>}
        </div>
        <div className="pilot-actions">
          <button disabled={saving}>{saving ? (creating ? "Creating account…" : "Signing in…") : label}</button>
          <button type="button" className="secondary" disabled={saving} onClick={() => {
            setCreating(!creating);
            setError("");
          }}>{creating ? "Sign in" : "Create account"}</button>
          {error && <p className="error" role="alert">{error}</p>}
        </div>
      </form>
    </div>
  );
}

function TestPriceAssumptions({ quote }: { quote: TestCheckoutQuote }) {
  const runpodPrice = new Intl.NumberFormat(undefined, { style: "currency", currency: "USD", maximumFractionDigits: 6 })
    .format(quote.runpodTotalMicros / 1_000_000);
  return (
    <>
      <p className="small">
        Runpod estimate {runpodPrice} for {quote.gpuCount} × {quote.gpuModel}.
        {" "}{durationLabel(quote.billableSeconds)} billed, including {durationLabel(quote.startupSeconds)} for startup
        and {durationLabel(quote.teardownSeconds)} for teardown. Split across {quote.seatCount} {quote.seatCount === 1 ? "seat" : "seats"}.
      </p>
      <p className="small">
        {quote.markupBps / 100}% markup. Estimated Stripe fee {testPriceLabel({ currency: "usd", amountMinor: quote.stripeFeeMinor })} per paid seat
        ({quote.stripeFeeBps / 100}% + {testPriceLabel({ currency: "usd", amountMinor: quote.stripeFeeFixedMinor })}).
      </p>
      <p className="small">Source {quote.source}, quoted <DateTime value={quote.quotedAt} />.</p>
    </>
  );
}

function CohortForm({ ownerId, offerings, recruitingOnly, testCheckoutQuotes, onCreate }: {
  ownerId: string;
  offerings: Offering[];
  recruitingOnly?: boolean;
  testCheckoutQuotes?: TestCheckoutQuotes;
  onCreate: (cohort: Cohort) => void;
}) {
  const [selectedModel, setSelectedModel] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [seats, setSeats] = useState("1");
  const [selectedDuration, setSelectedDuration] = useState(0);
  const [testCheckout, setTestCheckout] = useState(false);
  const request = useRef<{ cohortId: string; quoteId?: string } | null>(null);
  const offering = offerings.find(({ model }) => model === selectedModel) ?? offerings[0];
  const duration = offering?.durationOptionsSeconds.includes(selectedDuration)
    ? selectedDuration : offering?.durationOptionsSeconds[0];
  const quote = duration ? testCheckoutQuotes?.[duration]?.[Number(seats)] : undefined;
  const price = quote?.model === offering?.model ? quote : undefined;

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving || (testCheckout && !price)) return;
    const form = event.currentTarget;
    const fields = new FormData(form);
    setError("");
    setSaving(true);
    const quoteId = testCheckout ? price?.id : undefined;
    if (!request.current || request.current.quoteId !== quoteId) {
      request.current = { cohortId: crypto.randomUUID(), quoteId };
    }
    try {
      const cohort = await pilotAction<Cohort>("create", {
        ownerId,
        cohortId: request.current.cohortId,
        model: fields.get("model"),
        durationSeconds: Number(fields.get("duration")),
        memberCount: Number(fields.get("seats")),
        concurrency: Number(fields.get("concurrency")),
        ...(quoteId && { checkoutMode: "stripe-test", testQuoteId: quoteId }),
      });
      onCreate(cohort);
    } catch (cause) {
      setError(problem(cause));
    } finally {
      setSaving(false);
    }
  }

  if (!offering) return <p className="panel" role="status">No models are available for new cohorts.</p>;
  const maxSeats = Math.min(offering.maxMembers, offering.maxConcurrency);

  return (
    <form method="post" action="/api/pilot" className="panel pilot-form" onSubmit={create} aria-busy={saving}
        onChange={() => { request.current = null; }}>
      {recruitingOnly && !testCheckout && <p>Share a signup link to see who’s interested. Your group can arrange funding separately.</p>}
      <div className="pilot-field">
        <label htmlFor="pilot-model">Model</label>
        <select id="pilot-model" name="model" value={offering.model} onChange={(event) => {
          setSelectedModel(event.currentTarget.value);
          setSelectedDuration(0);
          setSeats("1");
        }}>
          {offerings.map(({ model }) => <option key={model}>{model}</option>)}
        </select>
      </div>
      <div className="pilot-field" key={offering.model + "-duration"}>
        <label htmlFor="pilot-duration">Duration</label>
        <select id="pilot-duration" name="duration" value={duration} aria-describedby="pilot-duration-help" onChange={(event) => {
          setSelectedDuration(Number(event.currentTarget.value));
        }}>
          {offering.durationOptionsSeconds.map((seconds) => <option key={seconds} value={seconds}>{durationLabel(seconds)}</option>)}
        </select>
        <p className="small" id="pilot-duration-help">{testCheckout ? "Planned cohort duration."
          : recruitingOnly ? "Planned access window after funding and capacity are approved." : "Time starts when access is ready."}</p>
      </div>
      {(price || testCheckout) && (
        <div className="pilot-field">
          <label htmlFor="pilot-payment">Seat payment</label>
          <select id="pilot-payment" name="checkoutMode" value={testCheckout ? "stripe-test" : ""} onChange={(event) => {
            setTestCheckout(event.currentTarget.value === "stripe-test");
          }} aria-describedby={testCheckout ? "pilot-payment-help" : undefined}>
            <option value="">{recruitingOnly ? "Arrange funding separately" : "Existing funded pilot"}</option>
            <option value="stripe-test">Stripe test checkout</option>
          </select>
          {testCheckout && <div id="pilot-payment-help" aria-live="polite">
            {price ? <>
              <p><strong>{testPriceLabel(price)} per test seat</strong>, including the Stripe fee.</p>
              <TestPriceAssumptions quote={price} />
              <p className="small">Quote valid until <DateTime value={price.expiresAt} />. Checkout testing only.</p>
            </> : <p className="small">No current test price for these options. Change the duration or seat count, or refresh status.</p>}
          </div>}
        </div>
      )}
      <div className="pilot-fields-pair" key={offering.model + "-limits"}>
        <div className="pilot-field">
          <label htmlFor="pilot-seats">Seats</label>
          <input id="pilot-seats" name="seats" type="number" min={1} max={maxSeats} aria-describedby="pilot-seats-max" value={seats}
              onChange={(event) => setSeats(event.currentTarget.value)} required />
          <p className="small" id="pilot-seats-max">Up to {maxSeats}</p>
        </div>
        <div className="pilot-field">
          <label htmlFor="pilot-concurrency">Concurrent requests</label>
          <input id="pilot-concurrency" name="concurrency" type="number" readOnly value={seats} aria-describedby="pilot-concurrency-help" />
          <p className="small" id="pilot-concurrency-help">One request per seat</p>
        </div>
      </div>
      <div className="pilot-actions">
        <button disabled={saving || (testCheckout && !price)}>{saving ? "Creating…" : "Create cohort"}</button>
        {error && <p className="error" role="alert">{error}</p>}
      </div>
    </form>
  );
}

function CohortDetails({ cohort, onUpdate }: { cohort: Cohort; onUpdate: (cohort: Cohort) => void }) {
  const testCheckout = cohort.testCheckout;
  const recruiting = cohort.fundingApproved === false && !testCheckout;
  return (
    <div className="pilot-detail">
      <section className="panel" aria-labelledby="pilot-cohort-heading">
        <div className="pilot-detail-heading">
          <h2 id="pilot-cohort-heading">Cohort status</h2>
          <CohortStatus cohort={cohort} />
        </div>
        <CohortFacts cohort={cohort} />
        {cohort.testQuote && <TestPriceAssumptions quote={cohort.testQuote} />}
        {recruiting && <p>{cohort.joinedCount} {cohort.joinedCount === 1 ? "signup" : "signups"} so far. Access requires separate funding and available capacity.</p>}
        {cohort.attentionCode && <p className="error">This cohort needs operator attention.</p>}
      </section>
      {canJoin(cohort) && (
        <section className="panel" aria-label="Share this cohort">
          <CopyValue label="Signup link" value={cohort.inviteUrl} />
        </section>
      )}
      {recruiting && (
        <OrganizerPeakHours cohort={cohort} canPublish={canJoin(cohort)} onUpdate={onUpdate} />
      )}
      {recruiting && <OrganizerCommitments cohort={cohort} onUpdate={onUpdate} />}
      {cohort.members.length > 0 && (
        <section className="panel" aria-labelledby="pilot-members-heading">
          <h2 id="pilot-members-heading">{recruiting ? "Interested friends" : testCheckout ? "Test seat signups" : "Who’s coming?"}</h2>
          {cohort.members.length < cohort.joinedCount && <p className="small">Showing the first {cohort.members.length} of {cohort.joinedCount} signups. See the tier summary for current availability.</p>}
          <table className="pilot-members">
            <thead><tr><th scope="col">Email address</th><th scope="col">{testCheckout ? "Test payment" : cohort.commitmentPlan ? "Tier request" : "Confirmation"}</th></tr></thead>
            <tbody>
              {cohort.members.map((member) => (
                <tr key={member.id}>
                  <td>{member.email}</td>
                  <td>{testCheckout
                    ? member.testPaymentState === "paid" ? "Recorded" : member.testPaymentState === "pending" ? "Pending" : "Awaiting checkout"
                    : cohort.commitmentPlan
                    ? member.commitmentAllocation
                      ? `${cohort.commitmentPlan.tiers.find((tier) => tier.id === member.requestedCommitmentTierId)?.name} · ${member.commitmentAllocation === "allocated" ? "Planning spot allocated" : "Waitlisted"}`
                      : "Awaiting tier request"
                    : member.confirmedAt ? <DateTime value={member.confirmedAt} /> : recruiting ? "Unverified" : "Pending"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
    </div>
  );
}

export function OrganizerPortal() {
  const [organizer, setOrganizer] = useState<Organizer | null>();
  const [active, setActive] = useState<string | null>();
  const [error, setError] = useState("");
  const [refreshing, setRefreshing] = useState(false);

  useEffect(() => {
    const restore = (event: PageTransitionEvent) => {
      if (event.persisted) window.location.reload();
    };
    window.addEventListener("pageshow", restore);
    return () => window.removeEventListener("pageshow", restore);
  }, []);

  const load = useCallback(async () => {
    setError("");
    setRefreshing(true);
    try {
      setOrganizer(await pilotAction<Organizer>("organizer"));
    } catch (cause) {
      if (cause instanceof PilotError && cause.status === 401) {
        setOrganizer(null);
        setActive(undefined);
      } else {
        setError(problem(cause));
      }
    } finally {
      setRefreshing(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  async function signOut() {
    try {
      await pilotAction("sign-out");
      setOrganizer(null);
      setActive(undefined);
      setError("");
    } catch (cause) {
      setError(problem(cause));
    }
  }

  if (organizer === undefined) {
    return (
      <div className="narrow-view">
        <Intro title="Sign in" />
        {error
          ? <section className="panel pilot-card"><p className="error" role="alert">{error}</p><button className="secondary" onClick={load} disabled={refreshing}>Try again</button></section>
          : <p role="status">Loading organizer access…</p>}
      </div>
    );
  }
  if (organizer === null) return <OrganizerLogin onSignIn={load} />;

  const selected = active === null ? null : organizer.cohorts.find(({ id }) => id === active) ?? organizer.cohorts[0];

  function onCreate(cohort: Cohort) {
    setOrganizer((old) => old && ({
      ...old,
      cohorts: [cohort, ...old.cohorts.filter(({ id }) => id !== cohort.id)],
    }));
    setActive(cohort.id);
  }

  function onUpdate(cohort: Cohort) {
    setOrganizer((old) => old && ({
      ...old,
      cohorts: old.cohorts.map((previous) => previous.id === cohort.id ? cohort : previous),
    }));
  }

  return (
    <>
      <div className="pilot-toolbar">
        <Intro title="Your cohorts">Signed in as {organizer.handle ?? organizer.ownerId}.</Intro>
        <div className="pilot-actions">
          <button className="secondary" onClick={load} disabled={refreshing}>{refreshing ? "Refreshing…" : "Refresh status"}</button>
          <button className="secondary" onClick={signOut} disabled={refreshing}>Sign out</button>
        </div>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
      <div className="pilot-board">
        <aside className="pilot-sidebar" aria-label="Your cohorts">
          <button type="button" className="pilot-choice" onClick={() => setActive(null)} aria-pressed={!selected}>New cohort</button>
          {organizer.cohorts.map((cohort) => (
            <button type="button" className="pilot-choice" key={cohort.id} onClick={() => setActive(cohort.id)}
                aria-pressed={selected?.id === cohort.id}>
              <span>{cohort.model}</span>
              <span className="small">{canJoin(cohort) ? "Signup closes" : "Signup deadline"} <DateTime value={cohort.joinExpiresAt} /></span>
              <CohortStatus cohort={cohort} />
            </button>
          ))}
        </aside>
        {selected
          ? <CohortDetails key={selected.id} cohort={selected} onUpdate={onUpdate} />
          : <section aria-labelledby="pilot-new-heading">
              <h2 className="pilot-new-heading" id="pilot-new-heading">New cohort</h2>
              <CohortForm key={organizer.ownerId} ownerId={organizer.ownerId} offerings={organizer.offerings} recruitingOnly={organizer.recruitingOnly}
                testCheckoutQuotes={organizer.testCheckoutQuotes} onCreate={onCreate} />
            </section>}
      </div>
    </>
  );
}
