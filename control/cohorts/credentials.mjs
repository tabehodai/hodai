import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const version = "v1";
const nonceLength = 12;
const tagLength = 16;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const token = /^[!-~]{1,512}$/;

function keyBytes(wrappingKey) {
  if (typeof wrappingKey !== "string" || !/^[0-9a-fA-F]{64}$/.test(wrappingKey)) {
    throw new Error("Invalid cohort credential configuration");
  }
  return Buffer.from(wrappingKey, "hex");
}

function context({ cohortId, memberId }) {
  if (!uuid.test(cohortId) || !uuid.test(memberId)) {
    throw new Error("Invalid cohort credential context");
  }
  return Buffer.from(`tabehodai-member-key/${version}/${cohortId}/${memberId}`, "ascii");
}

export function sealCredential(wrappingKey, { cohortId, memberId, key }) {
  if (typeof key !== "string" || !token.test(key)) throw new Error("Invalid member credential");

  const nonce = randomBytes(nonceLength);
  const cipher = createCipheriv("aes-256-gcm", keyBytes(wrappingKey), nonce);
  cipher.setAAD(context({ cohortId, memberId }));
  const ciphertext = Buffer.concat([cipher.update(key, "ascii"), cipher.final()]);
  return `${version}.${Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString("base64url")}`;
}

export function openCredential(wrappingKey, { cohortId, memberId, credential }) {
  if (typeof credential !== "string" || !/^v1\.[a-zA-Z0-9_-]{39,720}$/.test(credential)) {
    throw new Error("Invalid member credential envelope");
  }
  const wrappingBytes = keyBytes(wrappingKey);
  const aad = context({ cohortId, memberId });
  const encoded = credential.slice(version.length + 1);
  const packed = Buffer.from(encoded, "base64url");
  if (packed.toString("base64url") !== encoded || packed.length <= nonceLength + tagLength) {
    throw new Error("Invalid member credential envelope");
  }

  try {
    const decipher = createDecipheriv("aes-256-gcm", wrappingBytes, packed.subarray(0, nonceLength));
    decipher.setAAD(aad);
    decipher.setAuthTag(packed.subarray(nonceLength, nonceLength + tagLength));
    const clear = Buffer.concat([decipher.update(packed.subarray(nonceLength + tagLength)), decipher.final()]);
    const key = clear.toString("latin1");
    if (!token.test(key)) throw new Error("Invalid member credential");
    return key;
  } catch {
    throw new Error("Unable to open member credential envelope");
  }
}
