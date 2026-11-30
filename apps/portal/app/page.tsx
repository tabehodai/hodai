import { notFound, redirect } from "next/navigation";

import { pilotEnabled } from "../lib/cohort-session";
import { isMemberPortal, isOperatorPortal } from "../lib/config";
import { MemberPortal } from "./member-portal";
import { PortalHeader } from "./pilot-ui";

export const dynamic = "force-dynamic";

export default function Home() {
  if (isOperatorPortal()) redirect("/operator");
  if (!isMemberPortal()) notFound();

  return (
    <div className="shell">
      <PortalHeader role="Member portal" action={pilotEnabled() ? <a href="/pilot">Organize a pilot</a> : undefined} />
      <main>
        <MemberPortal />
      </main>
    </div>
  );
}
