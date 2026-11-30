import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { createServer as createTlsServer } from "node:tls";
import { setTimeout as delay } from "node:timers/promises";

export const MODEL = "swift-flash-next-cohort";
export const DECOY_MODEL = "pilot-acceptance-decoy";
const UPSTREAM_MODEL = "pilot-acceptance-model";
const HOST = "127.0.0.1";
const GATEWAY_VERSION = "1.101.2";
const UPSTREAM_KEY = `sk-${randomBytes(24).toString("hex")}`;
const MASTER_KEY = `sk-${randomBytes(24).toString("hex")}`;

export function psql(...args) {
  databaseUrl();
  execFileSync("psql", ["-X", "-q", "--set=ON_ERROR_STOP=1",
    "-h", HOST, "-p", process.env.PGPORT, "-U", process.env.PGUSER, "-d", process.env.PGDATABASE, ...args]);
}

export function databaseUrl(role = process.env.PGUSER, password = process.env.PGPASSWORD) {
  assert.match(process.env.PGSYSCONFDIR ?? "", /\/pg_virtualenv\.[^/]+\/postgresql-common$/,
    "Run the acceptance under pg_virtualenv in a disposable PostgreSQL cluster.");
  assert.match(process.env.PGPORT ?? "", /^\d+$/);
  const database = encodeURIComponent(process.env.PGDATABASE);
  return `postgresql://${encodeURIComponent(role)}:${encodeURIComponent(password)}@${HOST}:${process.env.PGPORT}/${database}`;
}

export async function scratch(t) {
  const directory = await mkdtemp("/var/tmp/tabehodai-cohort-acceptance-");
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function listen(server, t) {
  server.listen(0, HOST);
  await once(server, "listening");
  t?.after(() => new Promise((resolve) => server.close(resolve)));
  return server.address().port;
}

export async function reservePort() {
  const server = createServer();
  const port = await listen(server);
  await new Promise((resolve) => server.close(resolve));
  return port;
}

export async function startProcess(t, bin, args, { cwd, env, label, ready, probe }) {
  const child = spawn(bin, args, { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  const exited = new Promise((resolve) => {
    child.once("close", resolve);
    child.once("error", resolve);
  });
  let log = "";
  t.after(async () => {
    if (child.pid) {
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
      }
    }
    await exited;
  });
  const output = new Promise((resolve) => {
    const collect = (chunk) => {
      log = (log + chunk).slice(-256_000);
      if (ready?.test(log)) resolve();
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
  });
  const startup = AbortSignal.timeout(90_000);
  async function waitForProbe() {
    while (!startup.aborted) {
      if (await probe()) return;
      await delay(250, undefined, { signal: startup });
    }
  }
  try {
    await Promise.race([
      probe ? waitForProbe() : output,
      exited.then(() => { throw new Error("process exited before startup"); }),
      new Promise((_, reject) => startup.addEventListener("abort", () => reject(startup.reason), { once: true })),
    ]);
  } catch (error) {
    const localLog = [MASTER_KEY, UPSTREAM_KEY, env.DATABASE_URL, env.LITELLM_SALT_KEY]
      .filter(Boolean).reduce((value, secret) => value.replaceAll(secret, "(fixture secret)"), log.slice(-8_000));
    throw new Error(`${label} startup failed: ${error.message}\n${localLog}`);
  }
  return () => log;
}

export async function startPortal(t, env) {
  const port = await reservePort();
  const origin = `http://${HOST}:${port}`;
  const log = await startProcess(t, process.execPath, [
    "node_modules/next/dist/bin/next", "start", "--hostname", HOST, "--port", String(port),
  ], {
    env: {
      PATH: process.env.PATH,
      NEXT_TELEMETRY_DISABLED: "1",
      TABEHODAI_ROLE: "member",
      TABEHODAI_PORTAL_ORIGIN: origin,
      ...env,
    },
    label: "Next.js portal",
    ready: /Ready in/,
  });
  return { origin, log };
}

export async function startUpstream(t) {
  const requests = [];
  let serving = false;
  let onRequest = async () => {};
  const server = createServer(async (request, response) => {
    try {
      assert.equal(request.headers.authorization, `Bearer ${UPSTREAM_KEY}`);
      assert.equal(request.url, "/v1/chat/completions");
      assert.equal(request.method, "POST");
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks));
      assert.equal(body.model, UPSTREAM_MODEL);
      requests.push(body);
      response.setHeader("Content-Type", "application/json");
      if (!serving) {
        response.writeHead(503).end(JSON.stringify({ error: { message: "Fixture model warming" } }));
        return;
      }
      await onRequest();
      response.end(JSON.stringify({
        id: "chatcmpl-pilot-fixture",
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: UPSTREAM_MODEL,
        choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 },
      }));
    } catch {
      response.writeHead(500).end(JSON.stringify({ error: { message: "Unexpected upstream request" } }));
    }
  });
  const port = await listen(server, t);
  return {
    origin: `http://${HOST}:${port}`,
    requests,
    serve() { serving = true; },
    onRequest(fn) { onRequest = fn; },
  };
}

export async function startGateway(t, directory, upstream) {
  const executable = process.env.TABEHODAI_TEST_LITELLM;
  assert.ok(executable?.startsWith("/"), "Set TABEHODAI_TEST_LITELLM to the absolute pinned LiteLLM binary path.");
  const venvBin = dirname(executable);
  const config = join(directory, "litellm.yaml");
  const env = {
    CONFIG_FILE_PATH: config,
    PATH: `${venvBin}:${dirname(process.execPath)}:/usr/bin:/bin`,
    HOME: directory,
    HTTPS_PROXY: "http://127.0.0.1:1",
    HTTP_PROXY: "http://127.0.0.1:1",
    NO_PROXY: "127.0.0.1,localhost,::1",
    PYTHONUNBUFFERED: "1",
    PRISMA_BINARY_CACHE_DIR: process.env.PRISMA_BINARY_CACHE_DIR ?? `${process.env.HOME}/.cache/prisma-python/binaries`,
    DATABASE_URL: databaseUrl(),
    LITELLM_MASTER_KEY: MASTER_KEY,
    LITELLM_SALT_KEY: `sk-${randomBytes(24).toString("hex")}`,
    LITELLM_LOCAL_MODEL_COST_MAP: "True",
    LITELLM_TELEMETRY: "False",
    LITELLM_LOG: "INFO",
    LITELLM_MODE: "PRODUCTION",
    DO_NOT_TRACK: "1",
  };
  const version = execFileSync(join(venvBin, "python"), [
    "-c", "from importlib.metadata import version; print(version('litellm'))",
  ], { cwd: directory, env, encoding: "utf8" });
  assert.equal(version.trim(), GATEWAY_VERSION, "LiteLLM fixture version");
  // The configured virtualenv supplies SQL generated from this exact LiteLLM schema.
  // Apply it before startup so Prisma schema discovery does not need network access.
  psql("-f", join(venvBin, "..", "cohort-fixture-schema.sql"));
  // JSON is a YAML subset. Use a disposable config with a single loopback model.
  await writeFile(config, JSON.stringify({
    model_list: [MODEL, DECOY_MODEL].map((model_name) => ({ model_name, litellm_params: {
      model: `openai/${UPSTREAM_MODEL}`, api_base: `${upstream}/v1`, api_key: UPSTREAM_KEY,
      timeout: 10, max_retries: 0,
    } })),
    general_settings: {
      master_key: "os.environ/LITELLM_MASTER_KEY", database_url: "os.environ/DATABASE_URL",
      user_api_key_cache_ttl: 0, allow_requests_on_db_unavailable: false, store_prompts_in_spend_logs: false,
    },
    litellm_settings: { telemetry: false, turn_off_message_logging: true, num_retries: 0 },
  }), { mode: 0o600 });
  const port = await reservePort();
  const origin = `http://${HOST}:${port}`;
  async function probe() {
    try {
      const response = await fetch(origin + "/v1/models", {
        headers: { Authorization: `Bearer ${MASTER_KEY}` }, signal: AbortSignal.timeout(1000),
      });
      if (!response.ok) return false;
      return (await response.json()).data.some(({ id }) => id === MODEL);
    } catch {
      return false;
    }
  }
  const log = await startProcess(t, join(venvBin, "python"), [
    "-m", "uvicorn", "litellm.proxy.proxy_server:app", "--host", HOST, "--port", String(port),
  ], { cwd: directory, env, label: "LiteLLM", probe });

  function api(path, key, body) {
    return fetch(origin + path, {
      method: body === undefined ? "GET" : "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  async function manage(path, body) {
    const response = await api(path, MASTER_KEY, body);
    assert.ok(response.ok, `LiteLLM ${path} returned HTTP ${response.status}`);
    return response.json();
  }

  return { origin, api, manage, log };
}

export async function startSmtp(t, directory) {
  const cert = join(directory, "smtp.crt");
  const key = join(directory, "smtp.key");
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", `/CN=${HOST}`,
    "-addext", `subjectAltName=IP:${HOST}`, "-keyout", key, "-out", cert,
  ], { stdio: "ignore" });
  const messages = [];
  const server = createTlsServer({ key: await readFile(key), cert: await readFile(cert) }, (socket) => {
    let buffer = "";
    let recipient;
    let lines;
    socket.setEncoding("utf8");
    const reply = (line) => socket.write(`${line}\r\n`);
    reply("220 localhost SMTP fixture");
    socket.on("data", (chunk) => {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf("\r\n")) !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 2);
        if (lines && line === ".") {
          messages.push({ recipient, text: lines.join("\r\n") });
          lines = undefined;
          reply("250 Accepted");
        } else if (lines) {
          lines.push(line.replace(/^\.\./, "."));
        } else if (/^EHLO |^HELO |^MAIL FROM:/i.test(line)) {
          reply("250 localhost");
        } else if (/^RCPT TO:/i.test(line)) {
          recipient = line.match(/<([^>]+)>/)?.[1];
          reply("250 Recipient accepted");
        } else if (/^DATA$/i.test(line)) {
          lines = [];
          reply("354 End with a dot");
        } else if (/^QUIT$/i.test(line)) {
          reply("221 Bye");
          socket.end();
        } else {
          reply("500 Unsupported fixture command");
        }
      }
    });
  });
  const port = await listen(server, t);
  return { host: HOST, port, cert, messages };
}

export function mailLink(smtp, recipient, origin, kind) {
  const fragmentName = kind === "access" ? "claim" : kind;
  const prefix = `${origin}/${kind}#${fragmentName}=`;
  const links = smtp.messages.filter((mail) => mail.recipient === recipient).flatMap(({ text }) => {
    const separator = text.indexOf("\r\n\r\n");
    const header = text.slice(0, separator);
    let body = text.slice(separator + 4);
    if (/^Content-Transfer-Encoding: quoted-printable$/mi.test(header)) {
      body = body.replace(/=\r\n/g, "").replace(/=([\dA-F]{2})/g, (_, byte) => String.fromCharCode(parseInt(byte, 16)));
    }
    assert.ok(!/sk-[\w-]{20,}/.test(body), "SMTP message contains no API key");
    return body.split(/\s+/).filter((word) => word.startsWith(prefix));
  });
  assert.equal(links.length, 1, `One ${kind} message reaches each address`);
  return links[0];
}

export async function clickAndReceive(page, button, expected = 200, action) {
  const [response] = await Promise.all([
    page.waitForResponse((entry) => entry.url().endsWith("/api/pilot") && entry.request().method() === "POST"
      && (!action || entry.request().postDataJSON()?.action === action)),
    page.getByRole("button", { name: button, exact: true }).click(),
  ]);
  if (typeof expected === "number") assert.equal(response.status(), expected, `${button} HTTP status`);
  return response;
}
