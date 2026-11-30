import type { WeeklyWindow } from "./cohort-peak";

export type CommitmentTierDraft = {
  name: string;
  spots: number;
  offPeakConcurrentRequests: number;
  peakConcurrentRequests: number;
  peakWindowIds: number[];
};

export type CommitmentTier = CommitmentTierDraft & {
  id: number;
  remainingSpots?: number;
  requestsReceived?: number;
  plannedConcurrentRequestsNow: number;
  nextOpeningAt: string | null;
};

export type CommitmentPlan = {
  schemaVersion: 1;
  status: "proposed";
  planId: string;
  timeZone: string | null;
  windows: Array<WeeklyWindow & { id: number }>;
  tiers: CommitmentTier[];
};

export const MAX_COMMITMENT_TIERS = 8;
export const MAX_COMMITMENT_INTEGER = 2147483647;

export function commitmentTierId(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= MAX_COMMITMENT_TIERS;
}
