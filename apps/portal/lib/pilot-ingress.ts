import { isIP, SocketAddress } from "node:net";

const WINDOW_MS = 60_000;

export function createPilotActionLimiter(limit = 30, capacity = 4096, now = () => performance.now()) {
  const requests = new Map<string, number>();
  let windowEndsAt = 0;

  return (client: string) => {
    const currentTime = now();
    if (currentTime >= windowEndsAt) {
      requests.clear();
      windowEndsAt = currentTime + WINDOW_MS;
    }

    const count = requests.get(client);
    if (count === limit || (count === undefined && requests.size >= capacity)) {
      return Math.ceil((windowEndsAt - currentTime) / 1000);
    }

    requests.set(client, (count ?? 0) + 1);
    return 0;
  };
}

// The two Next route bundles share one counter in the public portal process.
const state = globalThis as typeof globalThis & {
  tabehodaiPilotActionLimiter?: ReturnType<typeof createPilotActionLimiter>;
};

export function guardPilotIngress(request: Request) {
  if (process.env.TABEHODAI_PILOT_INGRESS !== "cloudflare") return;

  // The public app and Caddy listen on loopback. Cloudflare supplies this header
  // on the tunnel; a combined value from repeated headers fails IP validation.
  const client = request.headers.get("cf-connecting-ip");
  const family = client && !client.includes("%") ? isIP(client) : 0;
  if (!client || !family) {
    return Response.json({ error: "Pilot ingress unavailable." }, {
      status: 403,
      headers: { "Cache-Control": "private, no-store" },
    });
  }

  const { address } = new SocketAddress({ address: client, family: family === 4 ? "ipv4" : "ipv6" });
  const consume = state.tabehodaiPilotActionLimiter ??= createPilotActionLimiter();
  const retryAfter = consume(address.replace(/^::ffff:/, ""));
  if (retryAfter > 0) {
    return Response.json({ error: "Too many requests. Try again shortly." }, {
      status: 429,
      headers: { "Cache-Control": "private, no-store", "Retry-After": String(retryAfter) },
    });
  }
}
