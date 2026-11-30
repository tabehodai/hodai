import { createHash, timingSafeEqual } from "node:crypto";

export function isMemberPortal() {
  return (process.env.TABEHODAI_ROLE ?? "member") === "member";
}

export function isOperatorPortal() {
  return process.env.TABEHODAI_ROLE === "operator";
}

export function isOperatorAuthorized(header: string | null) {
  const digest = process.env.TABEHODAI_OPERATOR_PASSWORD_SHA256;
  if (!digest || !/^[a-f0-9]{64}$/.test(digest)) return false;

  const encoded = header?.match(/^Basic ([a-z0-9+/]{1,192}={0,2})$/i)?.[1];
  if (!encoded) return false;
  const credential = Buffer.from(encoded, "base64").toString("utf8");
  if (!credential.startsWith("operator:")) return false;

  const actual = sha256(credential.slice("operator:".length));
  return timingSafeEqual(actual, Buffer.from(digest, "hex"));
}

export function sha256(value: string) {
  return createHash("sha256").update(value, "utf8").digest();
}

export function origin(value: string | undefined): string {
  const url = new URL(value ?? "");
  if (!["http:", "https:"].includes(url.protocol) || url.href !== url.origin + "/") {
    throw new Error("Invalid portal origin configuration");
  }
  return url.origin;
}

export function matchesPortalOrigin(request: Request, canonicalOrigin: string) {
  const browserOrigin = request.headers.get("origin");
  if (process.env.TABEHODAI_PILOT_INGRESS !== "cloudflare") return browserOrigin === canonicalOrigin;

  // Caddy accepts only the configured public hosts and forwards their original Host.
  const host = request.headers.get("host");
  if (!host || request.headers.get("x-forwarded-proto") !== "https") return false;
  const routedOrigin = `https://${host.toLowerCase()}`;
  return browserOrigin === routedOrigin &&
    (routedOrigin === canonicalOrigin || routedOrigin === process.env.TABEHODAI_PORTAL_LEGACY_ORIGIN);
}
