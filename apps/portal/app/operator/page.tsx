import { headers } from "next/headers";
import { notFound } from "next/navigation";

import { isOperatorAuthorized, isOperatorPortal } from "../../lib/config";
import { servingAvailability } from "../../lib/gateway";
import { MAX_OUTPUT_TOKENS, SHARED_REQUESTS } from "../../lib/pilot";
import { pilotRoster } from "../../lib/store";
import { ModelStatus, PortalHeader } from "../pilot-ui";

export const dynamic = "force-dynamic";

export default async function Operator() {
  if (!isOperatorPortal() || !isOperatorAuthorized((await headers()).get("authorization"))) notFound();

  const [roster, availability] = await Promise.all([
    pilotRoster().catch(() => null),
    servingAvailability(),
  ]);

  return (
    <div className="shell">
      <PortalHeader role="Operator console" />
      <main>
        <div className="intro">
          <h1>Pilot cohort</h1>
          <p>Review pilot membership, key status and serving capacity.</p>
        </div>
        <div className="dashboard">
          <section className="panel" aria-labelledby="roster">
            <h2 id="roster">Gateway roster</h2>
            {roster === null ? <p role="status">The roster is temporarily unavailable.</p>
              : roster.length === 0 ? <p>No pilot members are provisioned.</p>
              : (
                <table>
                  <thead><tr><th scope="col">Member ID</th><th scope="col">Managed key</th></tr></thead>
                  <tbody>
                    {roster.map((row) => (
                      <tr key={row.member}>
                        <td><code>{row.member}</code></td>
                        <td>{row.active_key ? "Active" : "Inactive"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
          </section>
          <ModelStatus status={availability} />
          <section className="panel" aria-labelledby="invites">
            <h2 id="invites">Invite and revoke access</h2>
            <p>Decide who to admit. On the gateway host, create a key for a unique member ID.</p>
            <pre><code>inference-gateway-key create friend-name</code></pre>
            <p>Share the member portal URL and deliver the key from the CLI&apos;s private output file through a secure channel.</p>
            <p>To remove access, run the revoke command on the gateway host.</p>
            <pre><code>inference-gateway-key revoke friend-name</code></pre>
            <p className="small">Reload this page to confirm the managed key is inactive.</p>
          </section>
          <section className="panel" aria-labelledby="admission">
            <h2 id="admission">Admission policy</h2>
            <dl className="limits">
              <div><dt>Cohort concurrent requests</dt><dd>{SHARED_REQUESTS}</dd></div>
              <div><dt>Output tokens per request</dt><dd>{MAX_OUTPUT_TOKENS.toLocaleString("en-US")}</dd></div>
            </dl>
            <p className="small">The gateway applies client limits. This pilot has no queue or billing ledger.</p>
          </section>
        </div>
      </main>
    </div>
  );
}
