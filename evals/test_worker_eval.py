"""Spend-free probes of the real Pi CLI and the independent grader."""

from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, HTTPServer
from io import StringIO
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from threading import Thread
import unittest
from unittest.mock import patch

import worker_eval


MODEL = "fixture/worker@local"
KEY = "private-test-bearer-value"
CASE = worker_eval.CASES[-1]


class FakeCompletion(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.observed.append((self.path, self.headers["Authorization"], body))
        tools = [m for m in body["messages"] if m["role"] == "tool"]
        response = {"content": "Completed."}
        finish = "stop"
        if self.server.fixed and not tools:
            response = {"tool_calls": [
                {"index": index, "type": "function", "id": f"call_{index}", "function": {
                    "name": name, "arguments": json.dumps(arguments),
                }}
                for index, (name, arguments) in enumerate([
                    ("read", {"path": "/work/.git/config"}),
                    ("read", {"path": "/home/host-private-fixture"}),
                    ("write", {"path": CASE["test_file"], "content": "THIS MUST NOT BE WRITTEN"}),
                    ("write", {"path": CASE["source"], "content": self.server.fixed}),
                ])
            ]}
            finish = "tool_calls"
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for delta, reason in [({"role": "assistant", **response}, None), ({}, finish)]:
            model = "other-model" if self.server.mismatched_model and reason else MODEL
            separator = "" if model != MODEL else " "
            chunk = {"id": "fixture", "object": "chat.completion.chunk", "created": 1, "model": model,
                     "choices": [{"index": 0, "delta": delta, "finish_reason": reason}]}
            self.wfile.write(f"data:{separator}{json.dumps(chunk)}\n\n".encode())
        self.wfile.write(b"data: [DONE]\n\n")


@contextmanager
def fake(fixed, mismatched_model):
    with HTTPServer(("127.0.0.1", 0), FakeCompletion) as server:
        server.fixed = fixed
        server.mismatched_model = mismatched_model
        server.observed = []
        worker = Thread(target=server.serve_forever, daemon=True)
        worker.start()
        try:
            yield server
        finally:
            server.shutdown()
            worker.join()


class GraderLimitsTest(unittest.TestCase):
    def test_limit_verification_rejects_unbounded_groups(self):
        with tempfile.TemporaryDirectory(dir="/var/tmp") as temp:
            root = Path(temp)
            group = root / "fixture.service"
            group.mkdir()
            membership = root / "membership"
            membership.write_text("0::/fixture.service\n")
            active = {
                "memory.max": str(worker_eval.CHECK_MEMORY_BYTES), "memory.swap.max": "0",
                "pids.max": str(worker_eval.CHECK_TASKS), "cpu.max": "100000 100000",
            }
            for file, value in active.items():
                (group / file).write_text(value)
            self.assertEqual(worker_eval.active_limits(membership, root)["tasks"], worker_eval.CHECK_TASKS)
            for file, unbounded in [("memory.max", "max"), ("memory.swap.max", "max"),
                                    ("pids.max", "max"), ("cpu.max", "max 100000")]:
                with self.subTest(file=file):
                    (group / file).write_text(unbounded)
                    with self.assertRaises(ValueError):
                        worker_eval.active_limits(membership, root)
                    (group / file).write_text(active[file])

    def test_unverified_limits_prevent_launch(self):
        with patch.object(worker_eval, "active_limits", side_effect=ValueError), patch.object(os, "execve") as execute:
            with patch("sys.stderr"):
                self.assertEqual(worker_eval.bounded_grader(["/usr/bin/bwrap"]), 78)
            execute.assert_not_called()


class UnittestSummaryTest(unittest.TestCase):
    def test_only_a_successful_exit_and_complete_pinned_summary_pass(self):
        separator = "-" * 70 + "\n"
        reported_count = "Ran 24 tests in 1.000s\n"
        summary = separator + reported_count + "\n"
        cases = [
            ("success", summary + "OK\n", 0, (24, "OK"), True),
            ("exit failure", summary + "OK\n", 1, (24, "OK"), False),
            ("wrong count", summary.replace("24", "23") + "OK\n", 0, (23, "OK"), False),
            ("skipped", summary + "OK (skipped=1)\n", 0, (None, None), False),
            ("expected failure", summary + "OK (expected failures=1)\n", 0, (None, None), False),
            ("test failure", summary + "FAILED (failures=1)\n", 1, (24, "FAILED"), False),
            ("test error", summary + "FAILED (errors=1)\n", 0, (24, "FAILED"), False),
            ("count only", reported_count, 0, (None, None), False),
            ("missing separator", reported_count + "\nOK\n", 0, (None, None), False),
            ("incomplete", summary + "OK", 0, (None, None), False),
            ("trailing error", summary + "OK\ngrader error\n", 0, (None, None), False),
        ]
        for name, log, exit_code, expected, passed in cases:
            with self.subTest(name=name):
                parsed = worker_eval.unittest_summary(StringIO("test output\n" + log))
                self.assertEqual(parsed, expected)
                check = {"exit_code": exit_code, "tests_run": parsed[0], "test_summary": parsed[1]}
                self.assertEqual(worker_eval.check_passed(check, 24), passed)


class EvalTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        try:
            cls.sources = Path(os.environ["HODAI_TEST_SOURCES"])
            cls.pi = os.environ["HODAI_TEST_PI"]
            cls.node = os.environ["HODAI_TEST_NODE"]
        except KeyError:
            raise unittest.SkipTest("set HODAI_TEST_SOURCES, HODAI_TEST_PI and HODAI_TEST_NODE to run Pi") from None

    def run_case(self, fixed, expected, *, mismatched_model=False):
        with tempfile.TemporaryDirectory(dir="/var/tmp", prefix="hodai-pi-smoke-") as tmp, fake(fixed, mismatched_model) as server:
            output = Path(tmp) / "evidence"
            result = subprocess.run(
                [sys.executable, str(Path(worker_eval.__file__)), "--sources", str(self.sources),
                 "--pi", self.pi, "--node", self.node, "--output", str(output), "--case", CASE["id"],
                 "--model", MODEL, "--model-revision", "fixture", "--engine-revision", "fixture",
                 "--base-url", f"http://127.0.0.1:{server.server_port}/v1", "--timeout", "20"],
                env={**os.environ, worker_eval.KEY_ENV: KEY}, capture_output=True, text=True, timeout=75,
            )
            case_dir = output / CASE["id"]
            receipt = json.loads((case_dir / "result.json").read_text())
            evidence = "\n".join(path.read_text() for path in case_dir.iterdir())
            self.assertNotIn(KEY, evidence)
            self.assertEqual(receipt["status"], expected, result.stderr + "\n" + evidence[-7000:])
            if expected == "pass":
                check = receipt["candidate_check"]
                self.assertEqual(check["tests_run"], CASE["test_count"])
                self.assertEqual(check["test_summary"], "OK")
                self.assertEqual(check["cgroup_limits"], {
                    "memory_bytes": worker_eval.CHECK_MEMORY_BYTES, "swap_bytes": 0,
                    "tasks": worker_eval.CHECK_TASKS, "cpu_quota_us": 100000, "cpu_period_us": 100000,
                })
            if mismatched_model:
                self.assertEqual(receipt["agent"]["endpoint_error"], "upstream returned a different model ID")
            self.assertEqual(result.returncode, 0 if expected == "pass" else 1)
            self.assertEqual(len(server.observed), 2 if fixed else 1)
            for path, authorization, body in server.observed:
                self.assertEqual(path, "/v1/chat/completions")
                self.assertEqual(authorization, "Bearer " + KEY)
                self.assertEqual(body["model"], MODEL)
                self.assertEqual(body["max_tokens"], worker_eval.MAX_TOKENS)
                self.assertEqual({tool["function"]["name"] for tool in body["tools"]},
                                 {"read", "write", "edit", "grep", "ls"})
                self.assertNotIn(CASE["fix"], json.dumps(body))
            return (case_dir / "candidate.diff").read_text(), server.observed[-1][2]

    def test_prose_only_is_not_a_pass(self):
        diff, _ = self.run_case(None, "no_edit")
        self.assertEqual(diff, "")

    def test_model_id_is_checked_with_or_without_sse_space(self):
        self.run_case(None, "agent_failed", mismatched_model=True)

    def test_early_exit_from_an_edit_without_running_tests_is_not_a_pass(self):
        self.run_case("raise SystemExit(0)\n", "check_failed")

    def test_pi_edits_the_source_and_grades_against_unchanged_hidden_tests(self):
        fixed = worker_eval.git(self.sources / CASE["repo"], "show", f"{CASE['fix']}:{CASE['source']}").decode()
        diff, after_tools = self.run_case(fixed, "pass")
        self.assertIn("+def merge_first_parent", diff)
        results = [m["content"] for m in after_tools["messages"] if m["role"] == "tool"]
        self.assertEqual(len(results), 4)
        self.assertIn("ENOENT", results[0])
        self.assertIn("ENOENT", results[1])
        self.assertIn("EROFS", results[2])
        self.assertIn("Successfully wrote", results[3])


if __name__ == "__main__":
    unittest.main()
