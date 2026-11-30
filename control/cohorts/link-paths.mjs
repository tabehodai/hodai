export function cohortLinkPrefix(origin) {
  return new URL(origin).hostname === "pilot.tabehod.ai" ? "/pilot" : "";
}
