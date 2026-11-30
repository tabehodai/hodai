import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const KEY_SLUG = /^p[a-z2-7]{26}-(?:[1-4]|s)$/;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const KEY_FILE = /^TABEHOD_API_KEY=(sk-[A-Za-z0-9_-]{22,256})\n?$/;
const RUNNER_STATES = new Set([
  "absent", "preparing", "provisioning", "ready", "expired", "closing", "closed", "failed",
]);
const MAX_JSON_BYTES = 256 * 1024;
const SMTP_SCRIPT = fileURLToPath(new URL("./smtp.py", import.meta.url));
const RUNNER_ENV = new Set([
  "GPU_RUNNER_NATS_PYTHON", "GPU_RUNNER_NATS_URL", "NATS_GPU_CLIENT_USER", "NATS_GPU_CLIENT_PASSWORD",
]);

export function commandEnvironment(allow = () => false, source = process.env) {
  const inherited = new Set(["HOME", "LANG", "LC_ALL", "PATH", "TMPDIR", "SSL_CERT_FILE", "SSL_CERT_DIR"]);
  return Object.fromEntries(Object.entries(source)
    .filter(([key]) => inherited.has(key) || allow(key)));
}

export function runCommand(program, args, { input, timeout, env } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(program, args, {
      encoding: "utf8", timeout, maxBuffer: MAX_JSON_BYTES, env,
    }, (error, stdout) => {
      if (error) reject(new Error("operator command failed"));
      else resolve(stdout);
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

export function createRunner({ gpuRun, command = runCommand }) {
  async function invoke(action, { owner, allowanceId, requestId }, terms) {
    const args = ["--timeout", "30", "cohort", action, "--owner", owner, "--allowance-id", allowanceId];
    if (action !== "offer") args.push("--request-id", requestId);
    if (action === "up") {
      args.push("--members", String(terms.members), "--minimum-expires-at", terms.minimumExpiresAt);
    }
    const output = await command(gpuRun, args, {
      timeout: 35_000,
      env: commandEnvironment((key) => RUNNER_ENV.has(key)),
    });
    const value = JSON.parse(output);
    if (value?.owner !== owner || value.allowance_id !== allowanceId) {
      throw new Error("runner response does not match the configured allowance");
    }
    if (action === "offer") {
      if (!["available", "bound", "expired", "blocked"].includes(value.state)) {
        throw new Error("runner offer is unrecognized");
      }
      return {
        state: value.state,
        model: value.model,
        leaseExpiresAt: value.lease_expires_at,
        maxHourlyUsd: value.max_usd_hourly,
        maxTotalUsd: value.max_total_usd,
        maxMembers: value.max_members,
      };
    }
    if (value.request_id !== requestId || !RUNNER_STATES.has(value.state)
      || (value.state === "ready" && (typeof value.pod_id !== "string" || !value.pod_id))) {
      throw new Error("runner response does not match the owned lease");
    }
    return {
      state: value.state,
      podId: value.pod_id,
      model: value.model,
      expiresAt: value.expires_at,
      rateUsdHourly: value.rate_usd_hourly,
      maxMembers: value.max_members,
    };
  }

  return {
    offer: (identity) => invoke("offer", identity),
    submit: (identity, terms) => invoke("up", identity, terms),
    status: (identity) => invoke("status", identity),
    down: (identity) => invoke("down", identity),
  };
}

async function readKeyFile(path) {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await handle.stat();
    if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o077) !== 0 || info.size > 1024) {
      throw new Error("cohort key file has unsafe ownership or permissions");
    }
    const key = (await handle.readFile("utf8")).match(KEY_FILE)?.[1];
    if (!key) throw new Error("cohort key file is invalid");
    return key;
  } finally {
    await handle?.close();
  }
}

async function gatewayJSON(url, key, timeout, body) {
  const headers = { Authorization: "Bearer " + key, Accept: "application/json" };
  if (body) headers["Content-Type"] = "application/json";
  const response = await fetch(url, {
    method: body ? "POST" : "GET",
    headers,
    body: body ? JSON.stringify(body) : undefined,
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(timeout),
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    return null;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_JSON_BYTES) {
        throw new Error("gateway response exceeded the probe limit");
      }
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
  } finally {
    await reader.cancel();
  }
}

export function createGateway({ apiOrigin, keyCli, keyDirectory, command = runCommand }) {
  function keyDeadline(expiresAt) {
    const deadline = typeof expiresAt === "string" ? Date.parse(expiresAt) : NaN;
    if (!Number.isFinite(deadline) || new Date(deadline).toISOString() !== expiresAt) {
      throw new Error("invalid cohort key deadline");
    }
    return deadline;
  }

  async function keyOperation(action, slug, options = []) {
    if (!KEY_SLUG.test(slug)) throw new Error("invalid cohort key slug");
    await command(keyCli, [action, slug, ...options], { timeout: 30_000, env: commandEnvironment() });
  }

  async function tierKeyOperation(action, requestId, memberId, options = [], input) {
    if (!UUID.test(requestId) || !UUID.test(memberId)) throw new Error("invalid cohort tier identity");
    await command(keyCli, [action, requestId, memberId, ...options], {
      input, timeout: 30_000, env: commandEnvironment(),
    });
  }

  return {
    async ensureKey(slug, expiresAt) {
      keyDeadline(expiresAt);
      await keyOperation("ensure-cohort", slug, ["--expires-at", expiresAt]);
      return readKeyFile(join(keyDirectory, slug + ".env"));
    },
    async revoke(slug) {
      await keyOperation("revoke-cohort", slug);
    },
    async ensureTierKey(approval, memberId, expiresAt) {
      const deadline = keyDeadline(expiresAt);
      if (!(deadline <= Date.parse(approval.expiresAt))
        || !approval.enrollments.some((member) => member.memberId === memberId)) {
        throw new Error("approval does not match cohort tier key");
      }
      const input = JSON.stringify(approval);
      if (Buffer.byteLength(input) > MAX_JSON_BYTES) throw new Error("cohort tier approval exceeded limit");
      await tierKeyOperation("ensure-cohort-tier", approval.requestId, memberId, ["--expires-at", expiresAt], input);
      return readKeyFile(join(keyDirectory, `tier-${approval.requestId}-${memberId}.env`));
    },
    async revokeTierKey(requestId, memberId) {
      await tierKeyOperation("revoke-cohort-tier", requestId, memberId);
    },
    async models(key, model) {
      const result = await gatewayJSON(apiOrigin + "/v1/models", key, 10_000);
      return Array.isArray(result?.data) && result.data.length === 1 && result.data[0]?.id === model;
    },
    async sample(key, model) {
      const result = await gatewayJSON(apiOrigin + "/v1/chat/completions", key, 115_000, {
        model, messages: [{ role: "user", content: "Reply with the single word READY." }],
        temperature: 0, max_tokens: 64, stream: false,
      });
      const choice = result?.choices?.[0];
      return choice?.message?.role === "assistant"
        && typeof choice.message.content === "string" && Boolean(choice.message.content.trim())
        && ["stop", "length"].includes(choice.finish_reason);
    },
  };
}

export function createMail({
  host, port, tlsMode, from, username, password, python = "/usr/bin/python3", command = runCommand,
}) {
  return {
    async send({ id, to, subject, text }) {
      const input = JSON.stringify({ host, port, tlsMode, from, username, password, id, to, subject, text });
      await command(python, [SMTP_SCRIPT], { input, timeout: 45_000, env: commandEnvironment() });
    },
  };
}
