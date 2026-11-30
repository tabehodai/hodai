export type WeeklyWindow = {
  weekday: number;
  startMinute: number;
  endMinute: number;
};

export type PeakWindow = WeeklyWindow & {
  id: number;
  chosen: boolean;
  nextStartAt: string | null;
  nextEndAt: string | null;
};

export type PeakPlan<Window extends PeakWindow = PeakWindow> = {
  timeZone: string;
  acceptingVotes: boolean;
  windows: Window[];
};

export type OrganizerPeakPlan = PeakPlan<PeakWindow & { votes: number }>;
export type FriendPeakPlan = PeakPlan & { preferredWindowIds?: number[] };

export function peakWindowDraft(value: unknown): value is WeeklyWindow {
  if (!value || typeof value !== "object") return false;
  const { weekday, startMinute, endMinute } = value as Partial<WeeklyWindow>;
  return typeof weekday === "number" && Number.isInteger(weekday) && weekday >= 1 && weekday <= 7
    && typeof startMinute === "number" && Number.isInteger(startMinute) && startMinute >= 0 && startMinute <= 1439
    && typeof endMinute === "number" && Number.isInteger(endMinute) && endMinute >= 0 && endMinute <= 1439
    && startMinute !== endMinute;
}

export function peakWindowIds(value: unknown, max: number): value is number[] {
  return Array.isArray(value) && value.length <= max
    && value.every((id) => typeof id === "number" && Number.isInteger(id) && id >= 1 && id <= 4)
    && new Set(value).size === value.length;
}
