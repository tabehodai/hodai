#!/usr/bin/env python3
"""Run pinned implementation briefs against one private Chat Completions endpoint."""

import argparse
from collections import deque
from contextlib import contextmanager
import difflib
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import ipaddress
import json
import os
from pathlib import Path
import re
from secrets import token_hex
import shutil
import subprocess
import sys
import tarfile
import tempfile
from threading import Lock, Thread
import time
from urllib.parse import urlsplit


CASES = json.loads(Path(__file__).with_name("cases.json").read_text())
MAX_REQUESTS = 24
MAX_TOKENS = 4096
MAX_BYTES = 8 * 1024 * 1024
CHECK_TIMEOUT = 90
CHECK_MEMORY_BYTES = 512 * 1024 * 1024
CHECK_TASKS = 32
LIMITS_PREFIX = "worker eval cgroup limits "
KEY_ENV = "HODAI_WORKER_API_KEY"
CLEAN_ENV = {"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8", "TZ": "UTC"}


class EvalError(Exception):
    pass


def endpoint(value):
    try:
        url = urlsplit(value)
        port = url.port
        try:
            loopback = ipaddress.ip_address(url.hostname or "").is_loopback
        except ValueError:
            loopback = False
        if (url.scheme == "https" or (url.scheme == "http" and loopback)) and (
            url.hostname and url.username is None and not url.query and not url.fragment
            and url.path.endswith("/v1") and all(33 <= ord(char) <= 126 for char in value)
        ):
            return url, port
    except ValueError:
        pass
    raise argparse.ArgumentTypeError("use an HTTPS API base ending in /v1 or a numeric HTTP loopback base")


class ModelProxy(ThreadingHTTPServer):
    def __init__(self, args, key):
        super().__init__(("127.0.0.1", 0), ProxyHandler)
        self.upstream, self.port = args.base_url
        self.model = args.model
        self.key = key
        self.gate = token_hex(16)
        self.deadline = time.monotonic() + args.timeout
        self.requests = 0
        self.lock = Lock()
        self.error = None
        self.observed_model = None


class ProxyHandler(BaseHTTPRequestHandler):
    """Forward only bounded requests to the configured model. Keep the key host-side."""

    def setup(self):
        self.request.settimeout(5)
        super().setup()

    def log_message(self, *_args):
        pass

    def do_POST(self):
        server = self.server
        if self.path != "/v1/chat/completions" or self.headers.get("Authorization") != f"Bearer {server.gate}":
            self.send_error(404)
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= MAX_BYTES:
                raise ValueError()
            body = json.loads(self.rfile.read(length))
            if body.get("model") != server.model or body.get("stream") is not True:
                raise ValueError()
        except (ValueError, AttributeError, RecursionError, OSError):
            server.error = "invalid model request"
            self.send_error(400)
            return
        with server.lock:
            if server.requests >= MAX_REQUESTS or time.monotonic() >= server.deadline:
                server.error = "request budget exhausted"
                self.send_error(429)
                return
            server.requests += 1
        body.pop("max_completion_tokens", None)
        body["max_tokens"] = MAX_TOKENS
        headers = {"Content-Type": "application/json", "Accept": "text/event-stream"}
        if server.key:
            headers["Authorization"] = f"Bearer {server.key}"
        conn_type = http.client.HTTPSConnection if server.upstream.scheme == "https" else http.client.HTTPConnection
        remaining = max(0.1, server.deadline - time.monotonic())
        connection = conn_type(server.upstream.hostname, server.port, timeout=remaining)
        streaming = False
        try:
            connection.request("POST", server.upstream.path + "/chat/completions", json.dumps(body), headers)
            response = connection.getresponse()
            if response.status != 200 or not response.getheader("Content-Type", "").startswith("text/event-stream"):
                server.error = f"upstream HTTP {response.status} or missing event stream"
                self.send_error(502)
                return
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            streaming = True
            remaining = MAX_BYTES
            model_seen = False
            while remaining and time.monotonic() < server.deadline:
                line = response.readline(remaining + 1)
                if not line or len(line) > remaining:
                    break
                remaining -= len(line)
                data = line.removeprefix(b"data:").strip() if line.startswith(b"data:") else None
                if data == b"[DONE]":
                    if not model_seen:
                        server.error = "event stream omitted the served model ID"
                        return
                    self.wfile.write(b"data: [DONE]\n\n")
                    return
                if data:
                    served_model = json.loads(data).get("model")
                    if served_model is not None and served_model != server.model:
                        server.error = "upstream returned a different model ID"
                        return
                    if served_model:
                        model_seen = True
                        server.observed_model = served_model
                if server.key:
                    line = line.replace(server.key.encode(), b"[redacted]")
                self.wfile.write(line)
            server.error = "incomplete or oversized event stream"
        except (http.client.HTTPException, OSError, AttributeError, ValueError, RecursionError):
            server.error = "upstream connection or stream failed"
            if not streaming:
                self.send_error(502)
        finally:
            connection.close()


@contextmanager
def proxy(args, key):
    server = ModelProxy(args, key)
    worker = Thread(target=server.serve_forever, daemon=True)
    worker.start()
    try:
        yield server
    finally:
        server.shutdown()
        server.server_close()
        worker.join()


def git(repo, *command):
    result = subprocess.run(
        ["/usr/bin/git", "--no-replace-objects", "-C", repo, *command],
        env={**CLEAN_ENV, "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_NO_LAZY_FETCH": "1"},
        capture_output=True, timeout=30,
    )
    if result.returncode:
        raise EvalError(f"cannot read pinned Git objects in {repo}")
    return result.stdout


def snapshot(repo, ref, dest):
    dest.mkdir()
    with tempfile.TemporaryFile(dir=dest.parent) as archive:
        # Keep all Git metadata and other revisions outside the sandbox.
        archive.write(git(repo, "archive", "--format=tar", ref))
        archive.seek(0)
        with tarfile.open(fileobj=archive) as tree:
            tree.extractall(dest, filter="data")


def sandbox(*, shared_net=False):
    command = [
        "bwrap", "--unshare-all", "--unshare-user", "--disable-userns", "--die-with-parent", "--new-session",
        "--clearenv", "--dev", "/dev", "--size", str(64 * 1024 * 1024), "--tmpfs", "/tmp",
        "--dir", "/tmp/home", "--setenv", "HOME", "/tmp/home", "--chdir", "/work",
    ]
    for name, value in CLEAN_ENV.items():
        command += ["--setenv", name, value]
    if shared_net:
        command += ["--share-net"]
    return command


def execute(command, stdout, stderr, timeout, *, env=CLEAN_ENV):
    started = time.monotonic()
    with stdout.open("wb") as output, stderr.open("wb") as errors:
        try:
            result = subprocess.run(
                ["/usr/bin/prlimit", f"--fsize={MAX_BYTES}:{MAX_BYTES}", "--", *command],
                env=env, stdin=subprocess.DEVNULL, stdout=output, stderr=errors,
                timeout=timeout,
            )
            return {"exit_code": result.returncode, "seconds": seconds_since(started), "timed_out": False}
        except subprocess.TimeoutExpired:
            return {"exit_code": None, "seconds": seconds_since(started), "timed_out": True}


def seconds_since(started):
    return round(time.monotonic() - started, 3)


def run_pi(args, case, work, settings, result_dir, key):
    settings.mkdir()
    (settings / "auth.json").write_text("{}\n")
    (settings / "settings.json").write_text(json.dumps({
        "compaction": {"enabled": False},
        "retry": {"enabled": False, "provider": {"maxRetries": 0}},
    }))
    with proxy(args, key) as server:
        (settings / "models.json").write_text(json.dumps({"providers": {"worker-eval": {
            "baseUrl": f"http://127.0.0.1:{server.server_port}/v1", "apiKey": server.gate,
            "api": "openai-completions",
            "compat": {
                "supportsStore": False, "supportsDeveloperRole": False, "maxTokensField": "max_tokens",
                "thinkingFormat": "qwen-chat-template",
            },
            "models": [{"id": args.model, "contextWindow": 32768, "maxTokens": MAX_TOKENS, "reasoning": True}],
        }}}))
        source = case["source"]
        pi_package = args.pi.parent.parent
        command = sandbox(shared_net=True) + [
            "--ro-bind", "/usr/lib/x86_64-linux-gnu", "/lib/x86_64-linux-gnu",
            "--ro-bind", "/usr/lib/x86_64-linux-gnu/ld-linux-x86-64.so.2", "/lib64/ld-linux-x86-64.so.2",
            "--ro-bind", "/usr/bin/rg", "/usr/bin/rg",
            "--ro-bind", str(args.node), "/node", "--ro-bind", str(pi_package), "/pi",
            "--ro-bind", str(work), "/work", "--bind", str(work / source), f"/work/{source}",
            "--dir", "/settings",
            "--ro-bind", str(settings / "settings.json"), "/settings/settings.json",
            "--ro-bind", str(settings / "models.json"), "/settings/models.json",
            "--ro-bind", str(settings / "auth.json"), "/settings/auth.json",
            "--setenv", "PI_CODING_AGENT_DIR", "/settings",
            "--setenv", "PI_TELEMETRY", "0", "--",
            "/node", f"/pi/{args.pi.relative_to(pi_package)}", "--offline", "--print", "--mode", "json",
            "--no-session", "--no-approve", "--no-extensions", "--no-skills", "--no-prompt-templates",
            "--no-context-files", "--no-themes", "--provider", "worker-eval", "--model", args.model,
            "--tools", "read,edit,write,grep,ls", "--thinking", "off",
            "--system-prompt", "Implement the brief in the checkout using the provided tools. "
            "Only the named source file is writable. A separate runner checks the result.",
            case["brief"],
        ]
        trace = result_dir / "pi.jsonl"
        result = execute(command, trace, result_dir / "pi.stderr", args.timeout)
        result.update(requests=server.requests, endpoint_error=server.error, observed_model=server.observed_model)
    last = None
    usage = dict.fromkeys(("input", "output", "cacheRead", "cacheWrite"), 0)
    with trace.open(errors="replace") as events:
        for line in events:
            try:
                event = json.loads(line)
            except ValueError:
                continue
            if event.get("type") == "message_end" and event["message"].get("role") == "assistant":
                last = event["message"]
                for field in usage:
                    count = last.get("usage", {}).get(field)
                    if type(count) is int and count >= 0:
                        usage[field] += count
    result["pi_reported_tokens"] = usage
    result["stop_reason"] = last.get("stopReason") if last else None
    result["reported_model"] = last.get("model") if last else None
    return result


def grader_service(command):
    return [
        "/usr/bin/systemd-run", "--user", "--quiet", "--wait", "--pipe", "--collect", "--service-type=exec",
        f"--property=MemoryMax={CHECK_MEMORY_BYTES}", "--property=MemorySwapMax=0", "--property=CPUQuota=100%",
        f"--property=TasksMax={CHECK_TASKS}", f"--property=RuntimeMaxSec={CHECK_TIMEOUT}s",
        "--property=OOMPolicy=kill", "--property=KillMode=control-group", "--property=TimeoutStopSec=2s",
        f"--property=LimitFSIZE={MAX_BYTES}", "--",
        sys.executable, "-I", str(Path(__file__).resolve()), "_bounded-grader", *command,
    ]


def manager_env():
    return {**CLEAN_ENV, "XDG_RUNTIME_DIR": f"/run/user/{os.getuid()}"}


def active_limits(membership=Path("/proc/self/cgroup"), hierarchy=Path("/sys/fs/cgroup")):
    """Read effective limits set on the current cgroup before running candidate code."""
    entry = next(line for line in membership.read_text().splitlines() if line.startswith("0::"))
    group = hierarchy / Path(entry[3:]).relative_to("/")
    memory = int((group / "memory.max").read_text())
    swap = int((group / "memory.swap.max").read_text())
    tasks = int((group / "pids.max").read_text())
    quota, period = map(int, (group / "cpu.max").read_text().split())
    if not (0 < memory <= CHECK_MEMORY_BYTES and swap == 0 and 0 < tasks <= CHECK_TASKS and 0 < quota <= period):
        raise ValueError("unsafe grader limits")
    return {"memory_bytes": memory, "swap_bytes": swap, "tasks": tasks, "cpu_quota_us": quota, "cpu_period_us": period}


def bounded_grader(command):
    try:
        limits = active_limits()
    except (OSError, ValueError, StopIteration):
        print("worker eval could not verify the required cgroup v2 limits", file=sys.stderr)
        return 78
    print(LIMITS_PREFIX + json.dumps(limits), file=sys.stderr, flush=True)
    if command:
        os.execve(command[0], command, CLEAN_ENV)
    return 0


def limits_from_log(line):
    if line.startswith(LIMITS_PREFIX):
        return json.loads(line.removeprefix(LIMITS_PREFIX))
    return None


def unittest_summary(log):
    tail = deque(log, maxlen=4)
    if len(tail) != 4:
        return None, None
    separator, count_line, blank, result = tail
    count = re.fullmatch(r"Ran (\d+) tests? in \d+\.\d+s\n", count_line)
    if separator != "-" * 70 + "\n" or not count or blank != "\n":
        return None, None
    if result == "OK\n":
        return int(count[1]), "OK"
    if re.fullmatch(r"FAILED \((?:failures=\d+(?:, errors=\d+)?|errors=\d+)\)\n", result):
        return int(count[1]), "FAILED"
    return None, None


def check_passed(check, expected_test_count):
    return (check["exit_code"] == 0 and check["tests_run"] == expected_test_count
            and check["test_summary"] == "OK")


def grade(case, tree, result_dir, label):
    command = ["/usr/bin/bwrap", *sandbox()[1:]] + [
        "--ro-bind", "/usr", "/usr", "--symlink", "usr/bin", "/bin",
        "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64",
        "--ro-bind", str(tree), "/work", "--setenv", "PYTHONPATH", "/work:/work/src",
        "--ro-bind", str(Path(__file__).with_name("regression_checks.py").resolve()), "/regression_checks.py",
        "--setenv", "PYTHONDONTWRITEBYTECODE", "1", "--setenv", "GIT_CONFIG_NOSYSTEM", "1",
        "--", "/usr/bin/python3", *case["test"],
    ]
    stderr = result_dir / f"{label}.stderr"
    result = execute(grader_service(command), result_dir / f"{label}.stdout", stderr, CHECK_TIMEOUT + 10,
                     env=manager_env())
    with stderr.open(errors="replace") as log:
        result["cgroup_limits"] = limits_from_log(log.readline())
        result["tests_run"], result["test_summary"] = unittest_summary(log)
    if result["cgroup_limits"] is None:
        raise EvalError("could not verify the grader cgroup limits")
    return result


def diff(before, after, path):
    return "".join(difflib.unified_diff(
        before.decode().splitlines(keepends=True), after.decode().splitlines(keepends=True),
        fromfile=f"a/{path}", tofile=f"b/{path}",
    ))


def run_case(args, case, result_dir, key):
    result_dir.mkdir()
    result = {field: case[field] for field in ("id", "pr", "base", "fix")}
    started = time.monotonic()
    try:
        repo = args.sources / case["repo"]
        parent = git(repo, "rev-parse", f"{case['fix']}^1").decode().strip()
        if parent != case["base"]:
            raise EvalError("reference commit does not have the pinned parent")
        with tempfile.TemporaryDirectory(prefix="checkout-", dir=result_dir) as temporary:
            temp = Path(temporary)
            candidate, grader = temp / "candidate", temp / "grader"
            snapshot(repo, case["base"], grader)
            source = case["source"]
            original = (grader / source).read_bytes()
            hidden = case["test_file"]
            # Overlay the upstream test file only in the separate grader tree.
            (grader / hidden).write_bytes(git(repo, "show", f"{case['fix']}:{hidden}"))
            if args.controls:
                result["base_check"] = grade(case, grader, result_dir, "base")
                (grader / source).write_bytes(git(repo, "show", f"{case['fix']}:{source}"))
                result["reference_check"] = grade(case, grader, result_dir, "reference")
                result["status"] = (
                    "controls_pass" if result["base_check"]["exit_code"] == 1
                    and result["base_check"]["test_summary"] == "FAILED"
                    and result["base_check"]["tests_run"] == case["test_count"]
                    and check_passed(result["reference_check"], case["test_count"])
                    else "controls_fail"
                )
            else:
                snapshot(repo, case["base"], candidate)
                result["agent"] = run_pi(args, case, candidate, temp / "settings", result_dir, key)
                edited = (candidate / source).read_bytes()
                (result_dir / "candidate.diff").write_text(diff(original, edited, source))
                agent = result["agent"]
                if (agent["exit_code"] != 0 or agent["endpoint_error"] or agent["stop_reason"] != "stop"
                        or agent["reported_model"] != args.model or agent["observed_model"] != args.model):
                    result["status"] = "agent_failed"
                elif edited == original:
                    result["status"] = "no_edit"
                else:
                    (grader / source).write_bytes(edited)
                    result["candidate_check"] = grade(case, grader, result_dir, "candidate")
                    check = result["candidate_check"]
                    result["status"] = "pass" if check_passed(check, case["test_count"]) else "check_failed"
    except (EvalError, OSError, ValueError, subprocess.TimeoutExpired, tarfile.TarError) as error:
        result["status"] = "runner_error"
        result["error"] = str(error) if isinstance(error, EvalError) else type(error).__name__
    result["seconds"] = seconds_since(started)
    (result_dir / "result.json").write_text(json.dumps(result, indent=2) + "\n")
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sources", required=True, type=Path, help="directory with local nenpi and ptpsim clones")
    parser.add_argument("--output", required=True, type=Path, help="new directory for private run evidence")
    parser.add_argument("--case", action="append", choices=[case["id"] for case in CASES])
    parser.add_argument("--controls", action="store_true", help="grade the parent and reference fix without Pi")
    parser.add_argument("--base-url", type=endpoint)
    parser.add_argument("--model", help="exact served model ID")
    parser.add_argument("--model-revision", help="operator-supplied artifact revision")
    parser.add_argument("--engine-revision", help="operator-supplied serving image digest or engine revision")
    parser.add_argument("--timeout", type=int, default=600, help="per-case agent timeout in seconds")
    parser.add_argument("--pi", type=Path, help="path to the Pi npm CLI entry point or its bin symlink")
    parser.add_argument("--node", type=Path, help="path to the Node.js binary used to launch Pi")
    args = parser.parse_args()
    if not args.controls:
        if not all((args.base_url, args.model, args.model_revision, args.engine_revision, args.pi, args.node)):
            parser.error("agent runs require --base-url, --model, --model-revision, --engine-revision, --pi and --node")
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_./@-]{0,199}", args.model) or not 1 <= args.timeout <= 3600:
            parser.error("use an exact model ID and a timeout between 1 and 3600 seconds")
        args.pi, args.node = args.pi.resolve(), args.node.resolve()
        if not (args.pi.is_file() and args.node.is_file() and args.pi.parent.parent.joinpath("package.json").is_file()):
            parser.error("supply the installed Pi CLI and Node binary")
    if not shutil.which("bwrap", path=CLEAN_ENV["PATH"]):
        parser.error("bubblewrap is required")
    key = os.environ.get(KEY_ENV, "") if not args.controls else ""
    if key and not all(33 <= ord(char) <= 126 for char in key):
        parser.error(f"invalid {KEY_ENV}")
    args.sources, args.output = args.sources.resolve(), args.output.resolve()
    try:
        preflight = subprocess.run(grader_service([]), env=manager_env(), capture_output=True, text=True, timeout=10)
    except (OSError, subprocess.TimeoutExpired):
        parser.error("a running systemd user manager with cgroup v2 is required for the grader")
    if preflight.returncode or not limits_from_log(preflight.stderr):
        parser.error("the systemd user manager must apply memory, swap, CPU, and task limits to the grader")
    args.output.mkdir(mode=0o700)
    results = []
    for case in CASES:
        if args.case and case["id"] not in args.case:
            continue
        result = run_case(args, case, args.output / case["id"], key)
        results.append(result)
        print(case["id"], result["status"], flush=True)
    summary = {"controls": args.controls, "check_timeout": CHECK_TIMEOUT, "cases": results}
    if not args.controls:
        summary.update(model=args.model, model_revision=args.model_revision, engine_revision=args.engine_revision,
                       timeout=args.timeout, max_requests=MAX_REQUESTS, max_output_tokens_per_request=MAX_TOKENS,
                       pi_version=json.loads(args.pi.parent.parent.joinpath("package.json").read_text())["version"])
    (args.output / "summary.json").write_text(json.dumps(summary, indent=2) + "\n")
    expected = "controls_pass" if args.controls else "pass"
    return 0 if all(result["status"] == expected for result in results) else 1


if __name__ == "__main__":
    if sys.argv[1:2] == ["_bounded-grader"]:
        raise SystemExit(bounded_grader(sys.argv[2:]))
    raise SystemExit(main())
