import { pilotEnabled } from "../../../../lib/cohort-session";
import {
  recordStripeTestEvent,
  signedStripeTestEvent,
  stripeTestConfig,
  stripeWebhookMaxBytes,
} from "../../../../lib/stripe-test-checkout";

export const runtime = "nodejs";

function reply(status: number) {
  return new Response(null, { status, headers: { "Cache-Control": "private, no-store" } });
}

async function rawBody(request: Request) {
  const reader = request.body?.getReader();
  if (!reader) return null;
  try {
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, size);
      size += value.byteLength;
      if (size > stripeWebhookMaxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}

export async function POST(request: Request) {
  const config = stripeTestConfig();
  if (!pilotEnabled() || !config) return reply(404);
  const signature = request.headers.get("stripe-signature");
  if (!signature || signature.length > 2048) return reply(400);

  let event;
  try {
    const body = await rawBody(request);
    if (!body) return reply(413);
    event = signedStripeTestEvent(config, body, signature);
  } catch {
    return reply(400);
  }

  try {
    await recordStripeTestEvent(event);
    return reply(204);
  } catch {
    return reply(503);
  }
}
