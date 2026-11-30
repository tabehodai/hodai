import { createRequire } from "node:module";
import { hostname, homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createGateway, createMail, createRunner } from "./adapters.mjs";
import { createWorkerStore } from "./store.mjs";
import { createWorker } from "./worker.mjs";

function isSecureOrigin(candidate) {
  try {
    const url = new URL(candidate);
    const local = ["127.0.0.1", "[::1]"].includes(url.hostname);
    return (url.protocol === "https:" || (local && url.protocol === "http:"))
      && (candidate === url.origin || candidate === url.origin + "/");
  } catch {
    return false;
  }
}

function loadConfig(env, { checkOnly }) {
  const errors = [];
  function setting(name, valid) {
    const value = env[name];
    if (!value || !valid(value)) {
      errors.push("Invalid or missing worker setting " + name);
      return undefined;
    }
    return value;
  }

  const any = (value) => Boolean(value.trim());
  const secret = (value) => /^[a-fA-F0-9]{64}$/.test(value);
  const uuid = (value) => /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value);
  const settingWithPrefix = (suffix, valid) => setting("TABEHODAI_PILOT_" + suffix, valid);
  const secureOrigin = (name) => setting(name, isSecureOrigin)?.replace(/\/$/, "");
  const integer = (name, min, max) => Number(settingWithPrefix(
    name, (value) => /^\d+$/.test(value) && Number(value) >= min && Number(value) <= max,
  ));
  const amount = (name) => Number(settingWithPrefix(
    name, (value) => /^\d{1,5}(?:\.\d{1,6})?$/.test(value) && Number(value) > 0,
  ));
  const wrappingKey = settingWithPrefix("CREDENTIAL_KEY", secret)?.toLowerCase();
  const linkSecret = settingWithPrefix("LINK_SECRET", secret)?.toLowerCase();
  if (wrappingKey && wrappingKey === linkSecret) errors.push("Worker link and credential keys must differ");

  const username = env.TABEHODAI_PILOT_SMTP_USERNAME || undefined;
  const password = env.TABEHODAI_PILOT_SMTP_PASSWORD || undefined;
  if (Boolean(username) !== Boolean(password)) errors.push("Incomplete worker SMTP credentials");

  const launch = env.TABEHODAI_PILOT_ALLOW_LAUNCH;
  if (checkOnly && !["yes", "no"].includes(launch)) {
    errors.push("Set TABEHODAI_PILOT_ALLOW_LAUNCH to yes or no");
  }

  const config = {
    databaseUrl: setting("TABEHODAI_COHORT_WORKER_DATABASE_URL", any),
    wrappingKey,
    worker: {
      workerId: env.TABEHODAI_PILOT_WORKER_ID
        ? settingWithPrefix("WORKER_ID", (value) => /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/.test(value))
        : `pilot:${hostname().replace(/[^A-Za-z0-9.-]/g, "-").slice(0, 60)}:${process.pid}`,
      owner: settingWithPrefix("OWNER", (value) => /^[a-z0-9][a-z0-9_-]{0,31}$/.test(value)),
      allowanceId: settingWithPrefix("ALLOWANCE_ID", uuid),
      allowLaunch: launch === "yes",
      allowAuthoredService: env.TABEHODAI_PILOT_ALLOW_AUTHORED_SERVICE === "yes",
      readinessTimeoutSeconds: integer("READINESS_TIMEOUT_SECONDS", 15, 21_600),
      teardownGraceSeconds: integer("TEARDOWN_GRACE_SECONDS", 1, 3_600),
      maximumHourlyUsd: amount("MAXIMUM_HOURLY_USD"),
      maximumTotalUsd: amount("MAXIMUM_TOTAL_USD"),
      portalOrigin: secureOrigin("TABEHODAI_PORTAL_ORIGIN"),
      linkSecret,
    },
    runner: { gpuRun: env.TABEHODAI_PILOT_GPU_RUN || "gpu-run" },
    gateway: {
      apiOrigin: secureOrigin("TABEHODAI_API_ORIGIN"),
      keyCli: env.TABEHODAI_PILOT_GATEWAY_KEY || "inference-gateway-key",
      keyDirectory: join(homedir(), ".config/inference-gateway/cohort-keys"),
    },
    mail: {
      host: settingWithPrefix("SMTP_HOST", (value) => /^[a-zA-Z0-9.-]{1,253}$/.test(value)),
      port: integer("SMTP_PORT", 1, 65_535),
      tlsMode: settingWithPrefix("SMTP_TLS", (value) => ["implicit", "starttls"].includes(value)),
      from: settingWithPrefix("SMTP_FROM", (value) => /^[A-Za-z0-9.!%+_-]+@[A-Za-z0-9.-]+$/.test(value)),
      username,
      password,
    },
  };
  return { config, errors };
}

function reportConfigCheck(config, errors) {
  if (errors.length) {
    for (const error of errors) console.error(error);
    return 1;
  }
  const launch = config.worker.allowLaunch ? "enabled" : "disabled";
  console.log(`Pilot worker configuration valid (launch ${launch})`);
  return 0;
}

async function main(config, once) {
  const require = createRequire(new URL("../../apps/portal/package.json", import.meta.url));
  const { Pool } = require("pg");
  const { sealCredential } = await import("../cohorts/credentials.mjs");
  const pool = new Pool({
    connectionString: config.databaseUrl, application_name: "tabehodai-pilot-worker",
    max: 1, connectionTimeoutMillis: 5_000, query_timeout: 15_000,
  });
  pool.on("error", () => console.error("Pilot worker database connection was interrupted"));

  const worker = createWorker({
    store: createWorkerStore(pool),
    runner: createRunner(config.runner),
    gateway: createGateway(config.gateway),
    mail: createMail(config.mail),
    sealCredential: (data) => sealCredential(config.wrappingKey, data),
    config: config.worker,
  });

  let stopping = false;
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => { stopping = true; });
  try {
    do {
      try {
        const result = await worker.runOnce();
        if (result && result.outcome !== "retry") {
          console.log(`Pilot worker ${result.kind} ${result.outcome}`);
        }
        if (!result && !once && !stopping) await sleep(2_000);
      } catch {
        console.error("Pilot worker job did not complete");
        if (once) return 1;
        if (!stopping) await sleep(5_000);
      }
    } while (!once && !stopping);
  } finally {
    await pool.end();
  }
  return 0;
}

const options = process.argv.slice(2);
if (options.length > 1 || (options.length === 1 && !["--once", "--check-config"].includes(options[0]))) {
  console.error("Usage: node control/worker/run.mjs [--once | --check-config]");
  process.exitCode = 2;
} else {
  try {
    const checkOnly = options[0] === "--check-config";
    const { config, errors } = loadConfig(process.env, { checkOnly });
    if (checkOnly) {
      process.exitCode = reportConfigCheck(config, errors);
    } else if (errors.length) {
      console.error(errors[0]);
      process.exitCode = 1;
    } else {
      process.exitCode = await main(config, options[0] === "--once");
    }
  } catch {
    console.error("Pilot worker startup failed");
    process.exitCode = 1;
  }
}
