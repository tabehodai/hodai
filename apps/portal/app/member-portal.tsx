"use client";

import { useRef, useState, type FormEvent } from "react";

import { MAX_OUTPUT_TOKENS, MODEL, SHARED_REQUESTS, type MemberReport } from "../lib/pilot";
import { ModelStatus } from "./pilot-ui";

const number = new Intl.NumberFormat("en-US");

function formatLimit(value: string | null) {
  return value === null ? "Not configured" : number.format(BigInt(value));
}

export function MemberPortal() {
  const field = useRef<HTMLInputElement>(null);
  const [report, setReport] = useState<MemberReport>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  async function readUsage(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!field.current || loading) return;
    const key = field.current.value.trim();
    field.current.value = "";
    setLoading(true);
    setError("");

    try {
      const response = await fetch("/api/member", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key }),
        cache: "no-store",
        credentials: "omit",
      });
      const data = await response.json();
      if (response.ok) {
        setReport(data);
      } else {
        setError(data.error ?? "Usage is temporarily unavailable.");
        field.current?.focus();
      }
    } catch {
      setError("Usage is temporarily unavailable. Try again shortly.");
      field.current?.focus();
    } finally {
      setLoading(false);
    }
  }

  if (!report) {
    return (
      <div className="narrow-view">
        <div className="intro">
          <h1>Existing key portal</h1>
          <p>Check your usage, request limits and model availability.</p>
        </div>
        <section className="panel login">
          <form action="/api/member" method="post" onSubmit={readUsage} aria-busy={loading}>
            <label htmlFor="pilot-key">Pilot inference key</label>
            <p id="key-hint" className="small">Enter the key your operator issued for <code>swift-flash-next</code>.</p>
            <div className="form-row">
              <input ref={field} id="pilot-key" type="password" required maxLength={259}
                autoComplete="off" spellCheck={false} aria-describedby="key-hint" />
              <button type="submit" disabled={loading}>{loading ? "Checking access…" : "Check access"}</button>
            </div>
            {error && <p className="error" role="alert">{error}</p>}
          </form>
        </section>
      </div>
    );
  }

  return (
    <>
      <div className="intro dashboard-intro">
        <div>
          <h1>Your pilot access</h1>
          <p>Member <code>{report.member}</code></p>
        </div>
        <button className="secondary" type="button" onClick={() => setReport(undefined)}>Clear snapshot</button>
      </div>
      <div className="dashboard">
        <section className="panel usage" aria-labelledby="usage">
          <h2 id="usage">Usage in the last 7 UTC days</h2>
          <dl className="stats">
            <div><dt>Recorded calls</dt><dd>{number.format(BigInt(report.calls))}</dd></div>
            <div><dt>Input tokens</dt><dd>{number.format(BigInt(report.inputTokens))}</dd></div>
            <div><dt>Output tokens</dt><dd>{number.format(BigInt(report.outputTokens))}</dd></div>
          </dl>
          <p className="small">
            {report.calls === "0" ? "No calls have been recorded for this key in this period. " : ""}
            Completed log entries can take time to appear.
          </p>
        </section>
        <ModelStatus status={report.availability} />
        <section className="panel" aria-labelledby="client">
          <h2 id="client">Connect your coding client</h2>
          <dl className="details">
            <div><dt>OpenAI-compatible base URL</dt><dd><code>{report.apiBase}</code></dd></div>
            <div><dt>Model</dt><dd><code>{MODEL}</code></dd></div>
            <div><dt>API key</dt><dd>Use the key your operator sent.</dd></div>
          </dl>
        </section>
        <section className="panel" aria-labelledby="limits">
          <h2 id="limits">Request limits</h2>
          <dl className="limits">
            <div><dt>Concurrent requests</dt><dd>{formatLimit(report.parallelRequests)}</dd></div>
            <div><dt>Requests per minute</dt><dd>{formatLimit(report.requestsPerMinute)}</dd></div>
            <div><dt>Tokens per minute</dt><dd>{formatLimit(report.tokensPerMinute)}</dd></div>
            <div><dt>Output tokens per request</dt><dd>{number.format(MAX_OUTPUT_TOKENS)}</dd></div>
          </dl>
          <p className="small">
            The cohort shares {SHARED_REQUESTS} concurrent requests. Retry when a slot is free if the gateway returns a rate limit.
          </p>
        </section>
      </div>
    </>
  );
}
