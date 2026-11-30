"use client";

import { useId, useState, type FormEvent, type ReactNode } from "react";

import type { Cohort, Member } from "../../lib/cohort-pilot";
import type { FriendPeakPlan, PeakPlan, PeakWindow, WeeklyWindow } from "../../lib/cohort-peak";
import { pilotAction, problem } from "./pilot-client";

const weekdays = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

function browserTimeZone() {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

function formatMinute(minute: number) {
  return [Math.floor(minute / 60), minute % 60].map((value) => String(value).padStart(2, "0")).join(":");
}

function minuteOfDay(input: FormDataEntryValue | null) {
  const [hour, minute] = String(input).split(":").map(Number);
  return hour * 60 + minute;
}

export function WeeklyTime({ window }: { window: WeeklyWindow }) {
  return (
    <strong>
      {weekdays[window.weekday - 1]} {formatMinute(window.startMinute)}–{formatMinute(window.endMinute)}
      {window.endMinute < window.startMinute && " next day"}
    </strong>
  );
}

function Upcoming({ window, timeZone }: { window: PeakWindow; timeZone: string }) {
  if (!window.nextStartAt || !window.nextEndAt) return null;
  const format = new Intl.DateTimeFormat(undefined, {
    timeZone, weekday: "short", month: "short", day: "numeric", year: "numeric",
    hour: "numeric", minute: "numeric", timeZoneName: "shortOffset",
  });
  return (
    <p className="small">
      Next occurrence{" "}
      <time dateTime={window.nextStartAt}>{format.format(new Date(window.nextStartAt))}</time>{" to "}
      <time dateTime={window.nextEndAt}>{format.format(new Date(window.nextEndAt))}</time>
    </p>
  );
}

type CountedPlan = PeakPlan<PeakWindow & { votes?: number }>;

function PeakWindowList({ plan, showAll, label }: {
  plan: CountedPlan;
  showAll?: boolean;
  label?: (window: PeakWindow) => ReactNode;
}) {
  const timeZone = browserTimeZone();
  const chosen = plan.windows.filter((window) => window.chosen);
  const windows = showAll || !chosen.length ? plan.windows : chosen;
  return (
    <>
      <p className="small">Weekly times in {plan.timeZone}. Next occurrences in {timeZone}.</p>
      <ul className="peak-windows">
        {windows.map((window) => (
          <li key={window.id}>
            {label ? label(window) : <WeeklyTime window={window} />}
            {window.chosen && <span className="small"> · Chosen</span>}
            {window.votes !== undefined && <span className="small"> · {window.votes} {window.votes === 1 ? "vote" : "votes"}</span>}
            <Upcoming window={window} timeZone={timeZone} />
          </li>
        ))}
      </ul>
    </>
  );
}

export function PublicPeakHours({ plan }: { plan: PeakPlan }) {
  return (
    <section className="panel" aria-label="Peak hours">
      <h2>{plan.windows.some((window) => window.chosen) ? "Chosen peak hours" : "Proposed peak hours"}</h2>
      <PeakWindowList plan={plan} />
      <p className="small">These times help the group plan. Access requires separate funding and available capacity.</p>
    </section>
  );
}

function PublishPeakWindows({ cohort, onUpdate }: { cohort: Cohort; onUpdate: (cohort: Cohort) => void }) {
  const [count, setCount] = useState(2);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const zoneId = useId();
  const localZone = browserTimeZone();

  async function publish(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const windows: WeeklyWindow[] = Array.from({ length: count }, (_, i) => ({
      weekday: Number(form.get(`day-${i}`)),
      startMinute: minuteOfDay(form.get(`start-${i}`)),
      endMinute: minuteOfDay(form.get(`end-${i}`)),
    }));
    setSaving(true);
    setError("");
    try {
      onUpdate(await pilotAction<Cohort>("publish-peak-windows", {
        cohortId: cohort.id, timeZone: String(form.get("timeZone")).trim(), windows,
      }));
    } catch (cause) {
      setError(problem(cause));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form className="pilot-form" onSubmit={publish} aria-busy={saving}>
      <div className="pilot-field">
        <label htmlFor={zoneId}>Time zone</label>
        <input id={zoneId} name="timeZone" list={zoneId + "-zones"} defaultValue={localZone} maxLength={64} required />
        <datalist id={zoneId + "-zones"}>
          <option value="UTC" />
          {Intl.supportedValuesOf?.("timeZone").map((zone) => <option key={zone} value={zone} />)}
        </datalist>
      </div>
      <p className="small">Propose two to four weekly times before friends vote. An earlier end time means the next day.</p>
      {Array.from({ length: count }, (_, i) => (
        <fieldset className="peak-fields" key={i} disabled={saving}>
          <legend>Window {i + 1}</legend>
          <div className="pilot-field">
            <label htmlFor={`${zoneId}-day-${i}`}>Day</label>
            <select id={`${zoneId}-day-${i}`} name={`day-${i}`} defaultValue={i + 1}>
              {weekdays.map((day, index) => <option key={day} value={index + 1}>{day}</option>)}
            </select>
          </div>
          <div className="pilot-field">
            <label htmlFor={`${zoneId}-start-${i}`}>Starts</label>
            <input id={`${zoneId}-start-${i}`} name={`start-${i}`} type="time" required />
          </div>
          <div className="pilot-field">
            <label htmlFor={`${zoneId}-end-${i}`}>Ends</label>
            <input id={`${zoneId}-end-${i}`} name={`end-${i}`} type="time" required />
          </div>
        </fieldset>
      ))}
      <div className="pilot-actions">
        <button disabled={saving}>{saving ? "Publishing…" : "Publish proposed times"}</button>
        {count < 4 && <button type="button" className="secondary" disabled={saving} onClick={() => setCount(count + 1)}>Add a time</button>}
        {count > 2 && <button type="button" className="secondary" disabled={saving} onClick={() => setCount(count - 1)}>Remove last time</button>}
      </div>
      {error && <p className="error" role="alert">{error}</p>}
    </form>
  );
}

function PeakChoices({ plan, initial, limit, label, onSubmit }: {
  plan: CountedPlan;
  initial: number[];
  limit?: number;
  label: string;
  onSubmit: (ids: number[]) => Promise<void>;
}) {
  const [ids, setIds] = useState(initial);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSaving(true);
    setSaved(false);
    setError("");
    try {
      await onSubmit(ids);
      setSaved(true);
    } catch (cause) {
      setError(problem(cause));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form className="pilot-form" onSubmit={submit} aria-busy={saving}>
      <fieldset className="peak-choices" disabled={saving}>
        <legend>{limit ? "Select one or two times to finalize the poll" : "Select all the times that work for you"}</legend>
        <PeakWindowList plan={plan} label={(window) => (
          <label>
            <input type="checkbox" checked={ids.includes(window.id)}
              disabled={!!limit && ids.length >= limit && !ids.includes(window.id)}
              onChange={(event) => {
                setSaved(false);
                setIds(event.currentTarget.checked ? [...ids, window.id] : ids.filter((id) => id !== window.id));
              }} />
            {" "}<WeeklyTime window={window} />
          </label>
        )} />
      </fieldset>
      <div className="pilot-actions">
        <button disabled={saving || (!!limit && ids.length === 0)}>{saving ? "Saving…" : label}</button>
        {saved && <p className="small" role="status">Preferences saved.</p>}
        {error && <p className="error" role="alert">{error}</p>}
      </div>
    </form>
  );
}

export function OrganizerPeakHours({ cohort, canPublish, onUpdate }: {
  cohort: Cohort;
  canPublish: boolean;
  onUpdate: (cohort: Cohort) => void;
}) {
  const plan = cohort.peakPlan;
  const chosen = plan?.windows.some((window) => window.chosen);
  if (!plan && !canPublish) return null;
  return (
    <section className="panel" aria-label="Peak hours">
      <h2>{chosen ? "Chosen peak hours" : plan ? "Proposed peak hours" : "Plan peak hours"}</h2>
      {!plan ? <PublishPeakWindows cohort={cohort} onUpdate={onUpdate} />
        : chosen ? <PeakWindowList plan={plan} showAll />
        : <PeakChoices plan={plan} initial={[]} limit={2} label="Choose peak hours" onSubmit={async (windowIds) =>
          onUpdate(await pilotAction<Cohort>("choose-peak-windows", { cohortId: cohort.id, windowIds }))} />}
    </section>
  );
}

export function FriendPeakHours({ cohortId, plan, onUpdate }: {
  cohortId: string;
  plan: FriendPeakPlan;
  onUpdate: (member: Member) => void;
}) {
  const chosen = plan.windows.some((window) => window.chosen);
  return (
    <section className="panel" aria-label="Peak hours">
      <h2>{chosen ? "Chosen peak hours" : "Proposed peak hours"}</h2>
      <p className="small">These times help the group plan. Access requires separate funding and available capacity.</p>
      {plan.acceptingVotes && plan.preferredWindowIds ? <PeakChoices plan={plan}
        initial={plan.preferredWindowIds} label="Save preferences" onSubmit={async (windowIds) =>
          onUpdate(await pilotAction<Member>("save-peak-preferences", { cohortId, windowIds }))} />
        : <PeakWindowList plan={plan} />}
    </section>
  );
}
