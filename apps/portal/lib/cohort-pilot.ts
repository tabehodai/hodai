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

type CohortFacts = {
  model: string;
  durationSeconds: number;
  memberCount: number;
  concurrency: number;
  state: CohortState;
  fundingApproved?: boolean;
  testCheckout?: TestCheckoutPrice & { paidCount: number };
  joinExpiresAt: string;
  startsAt: string | null;
  expiresAt: string | null;
  confirmedCount: number;
};

export type Invite = CohortFacts & { id: string };

export type Cohort = Invite & {
  joinedCount: number;
  members: { id: string; email: string; confirmedAt: string | null; testPaymentState?: TestPaymentState }[];
  inviteUrl: string;
  attentionCode?: string | null;
  testQuote?: TestCheckoutQuote;
};

export type Member = CohortFacts & {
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
