import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const entry = fileURLToPath(new URL("../run.mjs", import.meta.url));
const settings = {
  TABEHODAI_COHORT_WORKER_DATABASE_URL: "postgresql://worker:fixture-password@127.0.0.1:1/hodai",
  TABEHODAI_PILOT_CREDENTIAL_KEY: "a".repeat(64),
  TABEHODAI_PILOT_LINK_SECRET: "b".repeat(64),
  TABEHODAI_PORTAL_ORIGIN: "https://portal.example.invalid",
  TABEHODAI_API_ORIGIN: "https://api.example.invalid",
  TABEHODAI_PILOT_OWNER: "pilot-fixture",
  TABEHODAI_PILOT_ALLOWANCE_ID: "a0000000-0000-4000-9000-000000000001",
  TABEHODAI_PILOT_ALLOW_LAUNCH: "no",
  TABEHODAI_PILOT_MAXIMUM_HOURLY_USD: "7",
  TABEHODAI_PILOT_MAXIMUM_TOTAL_USD: "21",
  TABEHODAI_PILOT_READINESS_TIMEOUT_SECONDS: "600",
  TABEHODAI_PILOT_TEARDOWN_GRACE_SECONDS: "30",
  TABEHODAI_PILOT_SMTP_HOST: "127.0.0.1",
  TABEHODAI_PILOT_SMTP_PORT: "1",
  TABEHODAI_PILOT_SMTP_TLS: "starttls",
  TABEHODAI_PILOT_SMTP_FROM: "pilot@example.invalid",
  TABEHODAI_PILOT_GPU_RUN: "/nonexistent/hodai-fixture-gpu-run",
  TABEHODAI_PILOT_GATEWAY_KEY: "/nonexistent/hodai-fixture-gateway-key",
};

function run(args, overrides = {}) {
  const result = spawnSync(process.execPath, [entry, ...args], {
    env: { ...settings, ...overrides },
    encoding: "utf8",
    timeout: 3_000,
  });
  assert.ifError(result.error);
  return result;
}

test("config check succeeds with launch explicitly enabled or disabled", () => {
  for (const [setting, launch] of [["no", "disabled"], ["yes", "enabled"]]) {
    const result = run(["--check-config"], { TABEHODAI_PILOT_ALLOW_LAUNCH: setting });
    assert.equal(result.status, 0);
    assert.equal(result.stdout, `Pilot worker configuration valid (launch ${launch})\n`);
    assert.equal(result.stderr, "");
  }
});

test("config check reports independent problems without disclosing values", () => {
  const result = run(["--check-config"], {
    TABEHODAI_COHORT_WORKER_DATABASE_URL: "",
    TABEHODAI_PILOT_LINK_SECRET: "A".repeat(64),
    TABEHODAI_PILOT_ALLOWANCE_ID: "",
    TABEHODAI_API_ORIGIN: "https://fixture-user:fixture-password@api.example.invalid",
    TABEHODAI_PILOT_SMTP_PASSWORD: "fixture-password",
  });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.deepEqual(result.stderr.trimEnd().split("\n").sort(), [
    "Incomplete worker SMTP credentials",
    "Invalid or missing worker setting TABEHODAI_API_ORIGIN",
    "Invalid or missing worker setting TABEHODAI_COHORT_WORKER_DATABASE_URL",
    "Invalid or missing worker setting TABEHODAI_PILOT_ALLOWANCE_ID",
    "Worker link and credential keys must differ",
  ].sort());
});

test("config check requires an explicit yes or no for launch", () => {
  for (const setting of [undefined, "fixture-typo"]) {
    const result = run(["--check-config"], { TABEHODAI_PILOT_ALLOW_LAUNCH: setting });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, "Set TABEHODAI_PILOT_ALLOW_LAUNCH to yes or no\n");
  }
});

test("config check and once are mutually exclusive", () => {
  const result = run(["--check-config", "--once"]);
  assert.equal(result.status, 2);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, "Usage: node control/worker/run.mjs [--once | --check-config]\n");
});

test("normal invocation and once still report the first startup error", () => {
  for (const args of [[], ["--once"]]) {
    const result = run(args, {
      TABEHODAI_PILOT_CREDENTIAL_KEY: "invalid-fixture-key",
      TABEHODAI_PILOT_SMTP_HOST: "",
    });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, "Invalid or missing worker setting TABEHODAI_PILOT_CREDENTIAL_KEY\n");
  }
});
