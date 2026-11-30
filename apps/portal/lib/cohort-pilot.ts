export type CohortState = "open" | "queued" | "starting" | "active" | "ending" | "ended" | "failed";

export type Offering = {
  model: string;
  durationOptionsSeconds: number[];
  maxMembers: number;
  maxConcurrency: number;
  joinWindowSeconds: number;
};

type CohortFacts = {
  model: string;
  durationSeconds: number;
  memberCount: number;
  concurrency: number;
  state: CohortState;
  fundingApproved?: boolean;
  joinExpiresAt: string;
  startsAt: string | null;
  expiresAt: string | null;
  confirmedCount: number;
};

export type Invite = CohortFacts & { id: string };

export type Cohort = Invite & {
  joinedCount: number;
  members: { id: string; email: string; confirmedAt: string | null }[];
  inviteUrl: string;
  attentionCode?: string | null;
};

export type Member = CohortFacts & {
  cohortId: string;
  confirmedAt: string | null;
  claimedAt: string | null;
  deliveryState: "pending" | "sent" | "needs_attention" | null;
};

export type Organizer = { ownerId: string; handle: string; offerings: Offering[]; cohorts: Cohort[]; recruitingOnly?: boolean };
export type Claim = { apiBase: string; model: string; key: string };
