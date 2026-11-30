import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import type { NextRequest } from "next/server";

import {
  ACCOUNT_PREFIX, ACCOUNT_SUBJECT, LEGACY_HANDLE, authenticateLegacyOrganizer, configuredOrganizer, readOrganizerSession,
} from "./cohort-session";
import { cohortQuery } from "./cohort-store";

const HANDLE = /^[a-z0-9][a-z0-9_-]{2,31}$/;
const PASSWORD_HASH = /^scrypt-v1\.([0-9a-f]{32})\.([0-9a-f]{64})$/;
const DUMMY_HASH = `scrypt-v1.${"0".repeat(32)}.${"0".repeat(64)}`;
type OrganizerSession = { ownerId: string; handle: string; account: boolean };
type Credentials = { ownerId: string; passwordHash: string };

function deriveKey(password: string, salt: Buffer) {
  // The verifier format fixes these costs for both real and dummy attempts.
  const cost = { N: 2 ** 15, r: 8, p: 3, maxmem: 40 * 1024 ** 2 };
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(password, salt, 32, cost, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}

function passwordLength(password: unknown): password is string {
  return typeof password === "string" && password.length >= 15 && password.length <= 160;
}

export function newOrganizerInput(handle: unknown, password: unknown) {
  if (typeof handle !== "string" || !HANDLE.test(handle) || !passwordLength(password) || !password.isWellFormed()) {
    return null;
  }
  return { handle, password };
}

function accountHandle(ownerId: string) {
  return cohortQuery<string | null>("organizer_account_handle($1::text)", [ownerId]);
}

async function legacySubjectAvailable(ownerId: string) {
  // Old configured subjects still work. A configured credential cannot take
  // ownership of a subject already assigned to an account.
  return !ACCOUNT_SUBJECT.test(ownerId) || !await accountHandle(ownerId);
}

export async function createOrganizerAccount(handle: string, password: string): Promise<OrganizerSession | null> {
  if (handle.startsWith(ACCOUNT_PREFIX) || configuredOrganizer(handle)) return null;

  const ownerId = ACCOUNT_PREFIX + randomBytes(13).toString("hex");
  if (configuredOrganizer(ownerId)) return null;

  const salt = randomBytes(16);
  const key = await deriveKey(password, salt);
  const encoded = `scrypt-v1.${salt.toString("hex")}.${key.toString("hex")}`;
  const inserted = await cohortQuery<boolean>("create_organizer_account($1::text, $2::text, $3::text)", [
    ownerId, handle, encoded,
  ]);
  return inserted ? { ownerId, handle, account: true } : null;
}

export async function signInOrganizer(handle: unknown, password: unknown): Promise<OrganizerSession | null> {
  if (typeof handle !== "string" || !LEGACY_HANDLE.test(handle) || !passwordLength(password)) return null;
  if (authenticateLegacyOrganizer(handle, password) && await legacySubjectAvailable(handle)) {
    return { ownerId: handle, handle, account: false };
  }
  if (!password.isWellFormed()) return null;

  const account = HANDLE.test(handle) && !handle.startsWith(ACCOUNT_PREFIX)
    ? await cohortQuery<Credentials | null>("organizer_account_credentials($1::text)", [handle])
    : null;
  const verifier = PASSWORD_HASH.exec(account?.passwordHash ?? DUMMY_HASH);
  if (!verifier) throw new Error("Invalid organizer password verifier");
  const [, salt, key] = verifier;
  const actual = await deriveKey(password, Buffer.from(salt, "hex"));
  const valid = timingSafeEqual(actual, Buffer.from(key, "hex"));
  return account && valid ? { ownerId: account.ownerId, handle, account: true } : null;
}

export async function organizerSession(request: NextRequest): Promise<OrganizerSession | null> {
  const identity = readOrganizerSession(request);
  if (!identity) return null;
  const { ownerId, account } = identity;
  if (account) {
    const handle = await accountHandle(ownerId);
    return handle ? { ...identity, handle } : null;
  }
  return await legacySubjectAvailable(ownerId) ? { ...identity, handle: ownerId } : null;
}
