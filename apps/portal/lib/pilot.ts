export const MODEL = "swift-flash-next";
export const UPSTREAM_MODEL = "swift1.5-qwen3.8-flash-next";
export const SHARED_REQUESTS = 4;
export const MAX_OUTPUT_TOKENS = 8192;

export type Availability = "serving" | "offline" | "unknown";

export interface MemberSnapshot {
  member: string;
  parallelRequests: string | null;
  requestsPerMinute: string | null;
  tokensPerMinute: string | null;
  calls: string;
  inputTokens: string;
  outputTokens: string;
}

export interface MemberReport extends MemberSnapshot {
  availability: Availability;
  apiBase: string;
}
