import { origin } from "./config";
import { MODEL, UPSTREAM_MODEL, type Availability } from "./pilot";

export function publicApiBase() {
  return origin(process.env.TABEHODAI_API_ORIGIN) + "/v1";
}

export async function checkMemberKey(key: string): Promise<"accepted" | "denied" | "unavailable"> {
  try {
    const gatewayOrigin = origin(process.env.TABEHODAI_GATEWAY_ORIGIN);
    const response = await fetch(gatewayOrigin + "/v1/models", {
      headers: { Authorization: "Bearer " + key, Accept: "application/json" },
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return response.status === 401 || response.status === 403 ? "denied" : "unavailable";
    }
    const models = (await response.json())?.data;
    return Array.isArray(models) && models.some((model) => model?.id === MODEL)
      ? "accepted"
      : "unavailable";
  } catch {
    return "unavailable";
  }
}

export async function servingAvailability(): Promise<Availability> {
  try {
    const discoveryOrigin = origin(process.env.TABEHODAI_DISCOVERY_ORIGIN);
    const response = await fetch(discoveryOrigin + "/inference/targets", {
      headers: { Accept: "application/json" },
      cache: "no-store",
      redirect: "error",
      // The runner probes up to two targets sequentially, allowing five seconds each.
      signal: AbortSignal.timeout(12000),
    });
    const data = await response.json();
    if (response.status === 503 && data?.error?.code === "inference_offline") {
      return "offline";
    }
    if (
      response.status === 200 &&
      data?.model === MODEL &&
      data.upstream_model === UPSTREAM_MODEL &&
      typeof data.expires_at === "string" &&
      Date.parse(data.expires_at) > Date.now() &&
      typeof data.api_base === "string" &&
      /^http:\/\/100\.(?:6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.[0-9]{1,3}\.[0-9]{1,3}:8000\/v1$/.test(data.api_base) &&
      new URL(data.api_base).href === data.api_base
    ) {
      return "serving";
    }
  } catch {
    // Keep upstream addresses and error bodies inside the private boundary.
  }
  return "unknown";
}
