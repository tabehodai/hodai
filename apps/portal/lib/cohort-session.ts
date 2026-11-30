import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { NextRequest, NextResponse } from "next/server";

import { isMemberPortal, origin, sha256 } from "./config";

const SESSION_AGE = 12 * 60 * 60;
const RECEIPT_AGE = 30 * 24 * 60 * 60;
export const LEGACY_HANDLE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const ACCOUNT_PREFIX = "acct-";
export const ACCOUNT_SUBJECT = /^acct-[a-f0-9]{26}$/;
const HEX_KEY = /^[0-9a-f]{64}$/;
export const TOKEN = /^[A-Za-z0-9_-]{43}$/;
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type OrganizerIdentity = { ownerId: string; account: boolean };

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

function configuredOrganizers(): Record<string, unknown> {
  const entries = JSON.parse(process.env.TABEHODAI_PILOT_ORGANIZERS || "{}");
  if (!entries || typeof entries !== "object" || Array.isArray(entries)) {
    throw new Error("Invalid organizer credential configuration");
  }
  return entries;
}

export function configuredOrganizer(handle: string) {
  return Object.hasOwn(configuredOrganizers(), handle);
}

function organizerDigest(owner: string) {
  const entries = configuredOrganizers();
  const digest = entries[owner];
  return Object.hasOwn(entries, owner) && typeof digest === "string" && HEX_KEY.test(digest)
    ? digest
    : null;
}

export function authenticateLegacyOrganizer(handle: string, password: string) {
  if (password.length < 20) return false;
  const digest = organizerDigest(handle);
  const valid = timingSafeEqual(sha256(password), Buffer.from(digest ?? "0".repeat(64), "hex"));
  return Boolean(digest && valid);
}

function sessionSignature(payload: string) {
  return createHmac("sha256", sessionKey()).update(payload).digest();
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

export function setOrganizer(response: NextResponse, organizer: OrganizerIdentity | null) {
  if (!organizer) {
    response.cookies.set({ ...cookieSettings("organizer"), value: "", maxAge: 0 });
    return;
  }
  const { ownerId, account } = organizer;
  const expires = String(Math.floor(Date.now() / 1000) + SESSION_AGE);
  const scope = `${ownerId}.${expires}`;
  const prefix = account ? "account." + scope : scope;
  const payload = account ? prefix : `organizer.${scope}.${organizerDigest(ownerId)}`;
  const value = prefix + "." + sessionSignature(payload).toString("base64url");
  response.cookies.set({ ...cookieSettings("organizer"), value, maxAge: SESSION_AGE });
}

export function readOrganizerSession(request: NextRequest): OrganizerIdentity | null {
  const cookie = request.cookies.get(cookieSettings("organizer").name)?.value ?? "";
  if (cookie.length > 128) return null;
  const parts = cookie.split(".");
  const account = parts.length === 4 && parts[0] === "account";
  if (!account && parts.length !== 3) return null;

  const [ownerId, expires, signature] = account ? parts.slice(1) : parts;
  if (!(account ? ACCOUNT_SUBJECT : LEGACY_HANDLE).test(ownerId) || !TOKEN.test(signature) ||
      !/^\d{1,12}$/.test(expires) || Number(expires) <= Date.now() / 1000) return null;

  const digest = account ? null : organizerDigest(ownerId);
  if (!account && !digest) return null;
  const scope = `${ownerId}.${expires}`;
  const payload = account ? `account.${scope}` : `organizer.${scope}.${digest}`;
  const actual = Buffer.from(signature, "base64url");
  return timingSafeEqual(actual, sessionSignature(payload)) ? { ownerId, account } : null;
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

function preferencesSignature(cohortId: string, seed: string, choices: string) {
  return createHmac("sha256", sessionKey()).update(`signup-peaks.${cohortId}.${seed}.${choices}`).digest();
}

export function setSignupPreferences(response: NextResponse, cohortId: string, seed: string, preferences: number[]) {
  const choices = preferences.join("");
  const signature = preferencesSignature(cohortId, seed, choices).toString("base64url");
  response.cookies.set({ ...cookieSettings("signup-peaks-" + cohortId), value: signature + "." + choices, maxAge: RECEIPT_AGE });
}

export function signupPreferences(request: NextRequest, cohortId: string, seed: string): number[] {
  const cookie = request.cookies.get(cookieSettings("signup-peaks-" + cohortId).name)?.value ?? "";
  if (cookie.length > 48) return [];
  const [signature, choices, extra] = cookie.split(".");
  if (extra !== undefined || !TOKEN.test(signature) || !choices || !/^[1-4]{1,4}$/.test(choices) ||
      !timingSafeEqual(Buffer.from(signature, "base64url"), preferencesSignature(cohortId, seed, choices))) return [];
  return Array.from(choices, Number);
}

function commitmentSignature(cohortId: string, seed: string, planId: string, tierId: string) {
  return sessionSignature(`signup-tier.${cohortId}.${seed}.${planId}.${tierId}`);
}

export function setSignupTier(response: NextResponse, cohortId: string, seed: string, planId: string, tierId: number) {
  const signature = commitmentSignature(cohortId, seed, planId, String(tierId)).toString("base64url");
  response.cookies.set({ ...cookieSettings("signup-tier-" + cohortId), value: `${signature}.${tierId}`, maxAge: RECEIPT_AGE });
}

export function signupTier(request: NextRequest, cohortId: string, seed: string, planId: string) {
  const cookie = request.cookies.get(cookieSettings("signup-tier-" + cohortId).name)?.value ?? "";
  if (cookie.length !== 45) return null;
  const [signature, tierId, extra] = cookie.split(".");
  if (extra !== undefined || !TOKEN.test(signature) || !/^[1-8]$/.test(tierId) ||
      !timingSafeEqual(Buffer.from(signature, "base64url"), commitmentSignature(cohortId, seed, planId, tierId))) return null;
  return Number(tierId);
}
