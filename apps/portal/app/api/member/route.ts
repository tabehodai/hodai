import { isMemberPortal, matchesPortalOrigin, origin, sha256 } from "../../../lib/config";
import { checkMemberKey, publicApiBase, servingAvailability } from "../../../lib/gateway";
import { guardPilotIngress } from "../../../lib/pilot-ingress";
import { memberSnapshot } from "../../../lib/store";

const KEY = /^sk-[a-zA-Z0-9_-]{22,256}$/;
const MAX_BODY_BYTES = 512;

function reply(data: unknown, status: number) {
  return Response.json(data, { status, headers: { "Cache-Control": "private, no-store" } });
}

async function readKey(request: Request) {
  const reader = request.body?.getReader();
  if (!reader) return null;

  try {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let size = 0;
    let text = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) {
        await reader.cancel();
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
    const { key } = JSON.parse(text + decoder.decode());
    return typeof key === "string" && KEY.test(key) ? key : null;
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}

export async function POST(request: Request) {
  if (!isMemberPortal()) return reply({ error: "Member portal unavailable." }, 404);
  const rejected = guardPilotIngress(request);
  if (rejected) return rejected;

  try {
    if (!matchesPortalOrigin(request, origin(process.env.TABEHODAI_PORTAL_ORIGIN))) {
      return reply({ error: "Open the member portal to check usage." }, 403);
    }
    if (request.headers.get("content-type") !== "application/json") {
      return reply({ error: "Open the member portal to check usage." }, 415);
    }

    const key = await readKey(request);
    if (!key) return reply({ error: "Enter a valid inference key." }, 400);

    const snapshot = await memberSnapshot(sha256(key).toString("hex"));
    if (!snapshot) return reply({ error: "This pilot key is invalid or inactive." }, 401);

    const gateway = await checkMemberKey(key);
    if (gateway === "denied") {
      return reply({ error: "This pilot key is invalid or inactive." }, 401);
    }
    if (gateway === "unavailable") {
      return reply({ error: "The gateway could not verify your key. Try again shortly." }, 503);
    }

    const availability = await servingAvailability();
    return reply({
      member: snapshot.member,
      parallelRequests: snapshot.parallelRequests,
      requestsPerMinute: snapshot.requestsPerMinute,
      tokensPerMinute: snapshot.tokensPerMinute,
      calls: snapshot.calls,
      inputTokens: snapshot.inputTokens,
      outputTokens: snapshot.outputTokens,
      availability,
      apiBase: publicApiBase(),
    }, 200);
  } catch {
    return reply({ error: "Usage is temporarily unavailable. Try again shortly." }, 503);
  }
}
