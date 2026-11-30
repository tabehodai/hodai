import type { ReactNode } from "react";
import { notFound } from "next/navigation";

import { pilotEnabled } from "../../lib/cohort-session";
import { PortalHeader } from "../pilot-ui";

export const dynamic = "force-dynamic";

export default function PilotLayout({ children }: { children: ReactNode }) {
  if (!pilotEnabled()) notFound();

  return (
    <div className="shell pilot-shell">
      <PortalHeader role="Cohort pilot" action={<a href="/member">Member access</a>} />
      <main>{children}</main>
    </div>
  );
}
