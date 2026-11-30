import type { CommitmentPlan } from "./cohort-commitment";
import type { FriendPeakPlan, OrganizerPeakPlan, PeakPlan } from "./cohort-peak";

export type CohortState = "open" | "queued" | "starting" | "active" | "ending" | "ended" | "failed";

export type Offering = {
  model: string;
  durationOptionsSeconds: number[];
  maxMembers: number;
  maxConcurrency: number;
  joinWindowSeconds: number;
};

export type TestCheckoutPrice = { currency: "usd" | "eur" | "gbp"; amountMinor: number };
export type TestCheckoutQuote = TestCheckoutPrice & {
  id: string;
  model: string;
  durationSeconds: number;
  seatCount: number;
  gpuModel: string;
  gpuCount: number;
  startupSeconds: number;
  teardownSeconds: number;
  billableSeconds: number;
  runpodTotalMicros: number;
  source: string;
  quotedAt: string;
  expiresAt: string;
  markupBps: number;
  stripeFeeBps: number;
  stripeFeeFixedMinor: number;
  stripeFeeMinor: number;
};
export type TestCheckoutQuotes = Record<number, Record<number, TestCheckoutQuote>>;
export type TestPaymentState = "available" | "pending" | "paid";

type TierServiceState = Exclude<CohortState, "open"> | "verifying";

type CohortFacts = {
  model: string;
  durationSeconds: number;
  memberCount: number;
  concurrency: number;
  interestLimit?: number;
  commitmentPlan?: CommitmentPlan;
  tierVerificationUntil?: string;
  tierServiceState?: TierServiceState;
  tierAccessUntil?: string | null;
  state: CohortState;
  fundingApproved?: boolean;
  testCheckout?: TestCheckoutPrice & { paidCount: number };
  joinExpiresAt: string;
  startsAt: string | null;
  expiresAt: string | null;
  confirmedCount: number;
};

export type Invite = CohortFacts & { id: string; peakPlan?: PeakPlan };

export type Cohort = Invite & {
  peakPlan?: OrganizerPeakPlan;
  joinedCount: number;
  members: {
    id: string;
    email: string;
    confirmedAt: string | null;
    testPaymentState?: TestPaymentState;
    requestedCommitmentTierId?: number;
    commitmentAllocation?: "allocated" | "waitlisted";
  }[];
  inviteUrl: string;
  attentionCode?: string | null;
  testQuote?: TestCheckoutQuote;
};

export type Member = CohortFacts & {
  peakPlan?: FriendPeakPlan;
  selectedCommitmentTierId?: number | null;
  cohortId: string;
  confirmedAt: string | null;
  claimedAt: string | null;
  deliveryState: "pending" | "sent" | "needs_attention" | null;
  testCheckoutEnabled?: boolean;
  testPaymentState?: TestPaymentState;
};

export type FriendSignupStatus = Member & { interestCount?: number };

export type Organizer = {
  ownerId: string;
  handle: string;
  offerings: Offering[];
  cohorts: Cohort[];
  recruitingOnly?: boolean;
  testCheckoutQuotes?: TestCheckoutQuotes;
};
export type Claim = { apiBase: string; model: string; key: string };
