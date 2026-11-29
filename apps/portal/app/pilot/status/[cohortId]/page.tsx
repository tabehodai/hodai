import { notFound } from "next/navigation";

import { UUID } from "../../../../lib/cohort-session";
import { SignupStatus } from "../../link-pages";

export default async function StatusPage({ params }: { params: Promise<{ cohortId: string }> }) {
  const { cohortId } = await params;
  if (!UUID.test(cohortId)) notFound();
  return <SignupStatus cohortId={cohortId} />;
}
