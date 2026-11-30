import type { ReactNode } from "react";

import { MODEL, type Availability } from "../lib/pilot";

export function PortalHeader({ role, action }: {
  role?: "Member portal" | "Operator console" | "Cohort pilot";
  action?: ReactNode;
}) {
  const brand = (
    <>
      <img className="brand-icon" src="/tabehodai.svg" alt="" width={40} height={42} />
      tabehodai
    </>
  );

  return (
    <header className="masthead">
      <div className="masthead-brand">
        {role === "Operator console"
          ? <span className="brand">{brand}</span>
          : <a className="brand" href="/" aria-label="Tabehodai home">{brand}</a>}
        <span className="brand-name" lang="ja">食べ放題</span>
      </div>
      {role === "Operator console" && <span className="role">{role}</span>}
      {action && <nav className="masthead-actions" aria-label={role ?? "Portal navigation"}>{action}</nav>}
    </header>
  );
}

const availabilityCopy = {
  serving: {
    title: "Serving target found",
    detail: "The runner found a healthy target for this model.",
  },
  offline: {
    title: "Offline",
    detail: "The runner found no healthy serving target. Try again later.",
  },
  unknown: {
    title: "Status unavailable",
    detail: "The portal could not verify that a serving target is online.",
  },
};

export function ModelStatus({ status }: { status: Availability }) {
  const copy = availabilityCopy[status];
  return (
    <section className="panel" aria-labelledby="model-status">
      <h2 id="model-status">Model availability</h2>
      <div className="model-name"><code>{MODEL}</code></div>
      <p className={"status " + status}>{copy.title}</p>
      <p className="small">{copy.detail}</p>
    </section>
  );
}
