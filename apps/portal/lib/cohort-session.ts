import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { NextRequest, NextResponse } from "next/server";

import { isMemberPortal, origin, sha256 } from "./config";

const SESSION_AGE = 12 * 60 * 60;
const RECEIPT_AGE = 30 * 24 * 60 * 60;
const OWNER = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const HEX_KEY = /^[0-9a-f]{64}$/;
export const TOKEN = /^[A-Za-z0-9_-]{43}$/;
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function pilotEnabled() {
  return isMemberPortal() && Boolean(process.env.TABEHODAI_COHORT_DATABASE_URL);
}

export function pilotOrigin() {
  const value = origin(process.env.TABEHODAI_PORTAL_ORIGIN);
  const url = new URL(value);
  if (url.protocol !== "https:" && !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)) {
    throw new Error("Pilot browser origin requires HTTPS");
  }
  return value;
}

function sessionKey() {
  const key = process.env.TABEHODAI_PILOT_SESSION_KEY ?? "";
  if (!HEX_KEY.test(key)) throw new Error("Invalid pilot session key");
  return Buffer.from(key, "hex");
}

export function credentialKey() {
  const key = process.env.TABEHODAI_PILOT_CREDENTIAL_KEY ?? "";
  if (!HEX_KEY.test(key) || key === process.env.TABEHODAI_PILOT_SESSION_KEY) {
    throw new Error("Invalid pilot credential wrapping key");
  }
  return key;
}

function organizerDigest(owner: string) {
  const entries = JSON.parse(process.env.TABEHODAI_PILOT_ORGANIZERS ?? "{}");
  if (!entries || typeof entries !== "object" || Array.isArray(entries)) {
    throw new Error("Invalid organizer credential configuration");
  }
  const digest = entries[owner];
  return OWNER.test(owner) && Object.hasOwn(entries, owner) && typeof digest === "string" && HEX_KEY.test(digest)
    ? digest
    : null;
}

export function authenticateOrganizer(input: unknown, password: unknown) {
  if (typeof input !== "string" || !OWNER.test(input) || typeof password !== "string" ||
      password.length < 20 || password.length > 160) return null;
  const digest = organizerDigest(input);
  const valid = timingSafeEqual(sha256(password), Buffer.from(digest ?? "0".repeat(64), "hex"));
  return digest && valid ? input : null;
}

function sessionSignature(owner: string, expires: string, digest: string) {
  return createHmac("sha256", sessionKey()).update(`organizer.${owner}.${expires}.${digest}`).digest();
}

function cookieSettings(type: string) {
  const secure = pilotOrigin().startsWith("https:");
  return {
    name: `${secure ? "__Host-" : ""}tabehodai-pilot-${type}`,
    secure,
    httpOnly: true as const,
    sameSite: "strict" as const,
    path: "/",
  };
}

export function setOrganizer(response: NextResponse, owner: string | null) {
  const digest = owner ? organizerDigest(owner) : null;
  const expires = String(Math.floor(Date.now() / 1000) + SESSION_AGE);
  const value = owner && digest ? `${owner}.${expires}.${sessionSignature(owner, expires, digest).toString("base64url")}` : "";
  response.cookies.set({ ...cookieSettings("organizer"), value, maxAge: digest ? SESSION_AGE : 0 });
}

export function organizerId(request: NextRequest) {
  const cookie = request.cookies.get(cookieSettings("organizer").name)?.value ?? "";
  const [owner, expires, signature, extra] = cookie.split(".");
  if (extra !== undefined || !expires || !signature || !TOKEN.test(signature) ||
      !/^\d{1,12}$/.test(expires) || Number(expires) <= Date.now() / 1000) return null;

  const digest = organizerDigest(owner);
  if (!digest) return null;
  const actual = Buffer.from(signature, "base64url");
  return timingSafeEqual(actual, sessionSignature(owner, expires, digest)) ? owner : null;
}

export function inviteToken(cohortId: string) {
  return createHmac("sha256", sessionKey()).update("invite." + cohortId).digest("base64url");
}

export function memberSeed(request: NextRequest) {
  const value = request.cookies.get(cookieSettings("member").name)?.value ?? "";
  return TOKEN.test(value) ? value : null;
}

export function issueMemberSeed(response: NextResponse) {
  response.cookies.set({ ...cookieSettings("member"), value: randomBytes(32).toString("base64url"), maxAge: RECEIPT_AGE });
}

export function tokenHash(token: string) {
  return sha256(token).toString("hex");
}

export function receiptHash(seed: string, cohortId: string) {
  return createHmac("sha256", Buffer.from(seed, "base64url")).update("receipt." + cohortId).digest("hex");
}

function signupSignature(cohortId: string, seed: string) {
  return createHmac("sha256", sessionKey()).update(`signup.${cohortId}.${seed}`).digest();
}

export function markSignup(response: NextResponse, cohortId: string, seed: string) {
  const value = signupSignature(cohortId, seed).toString("base64url");
  response.cookies.set({ ...cookieSettings("signup-" + cohortId), value, maxAge: RECEIPT_AGE });
}

export function submittedSignup(request: NextRequest, cohortId: string, seed: string) {
  const cookie = request.cookies.get(cookieSettings("signup-" + cohortId).name)?.value ?? "";
  return TOKEN.test(cookie) && timingSafeEqual(Buffer.from(cookie, "base64url"), signupSignature(cohortId, seed));
}
