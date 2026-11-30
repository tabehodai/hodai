"""Loopback HTTP fixtures for the member gateway smoke test."""

from collections import deque
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import subprocess
import sys
import threading
import unittest
from unittest.mock import patch

import member_smoke
from member_smoke import SmokeError, endpoint_parts


SCRIPT = Path(__file__).with_name("member_smoke.py")
KEY = "test-member-secret"
VALUE = "amber-river-47"
PATH = "/v1/chat/completions"
HEADERS = {"Content-Type": "text/event-stream; charset=utf-8"}
DONE = b"data: [DONE]\r\n\r\n"


def event(delta, finish=None):
    choice = {"index": 0, "delta": delta, "finish_reason": finish}
    data = json.dumps({"choices": [choice]}, indent=2).encode()
    return b"".join(b"data: " + line + b"\r\n" for line in data.splitlines()) + b"\r\n"


def tool_stream(arguments='{"label":"member-smoke"}', name="fixture", index=0):
    return (
        b": keepalive\r\n\r\n"
        + event({"role": "assistant"})
        + event(
            {
                "tool_calls": [
                    {
                        "index": 0,
                        "id": "call_",
                        "type": "function",
                        "function": {"name": "lookup_", "arguments": arguments[:10]},
                    }
                ]
            }
        )
        + event(
            {
                "tool_calls": [
                    {
                        "index": index,
                        "id": "42",
                        "function": {"name": name, "arguments": arguments[10:]},
                    }
                ]
            }
        )
        + event({}, "tool_calls")
        + b'data: {"choices":[],"usage":{"completion_tokens":25}}\n\n'
        + DONE
    )


def text_stream(value=VALUE, finish="stop"):
    return (
        event({"content": value[:5]})
        + event({"content": value[5:]})
        + event({}, finish)
        + DONE
    )


@contextmanager
def fixture(*responses):
    pending = deque(responses)
    requests = []

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def do_POST(self):
            request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            requests.append((self.path, self.headers["Authorization"], request))
            status, headers, body = pending.popleft() if pending else (500, {}, b"")
            self.send_response(status)
            self.send_header("Connection", "close")
            self.send_header("Transfer-Encoding", "chunked")
            for name, value in headers.items():
                self.send_header(name, value)
            self.end_headers()
            if isinstance(body, threading.Event):
                body.wait()
                return
            if callable(body):
                body = body(request)
            chunks = [body[offset : offset + 17] for offset in range(0, len(body), 17)]
            wire_body = b"".join(
                f"{len(chunk):x}\r\n".encode() + chunk + b"\r\n" for chunk in chunks
            )
            self.wfile.write(wire_body + b"0\r\n\r\n")

        def log_message(self, *args):
            pass

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, args=(0.01,))
        thread.start()
        try:
            yield f"http://127.0.0.1:{port}{PATH}", requests
        finally:
            server.shutdown()
            thread.join()


class MemberSmokeTest(unittest.TestCase):
    def invoke(self, endpoint, key=KEY):
        env = os.environ.copy()
        env["HODAI_API_KEY"] = key
        result = subprocess.run(
            [
                sys.executable,
                "-B",
                str(SCRIPT),
                "--endpoint",
                endpoint,
                "--model",
                "test",
            ],
            env=env,
            capture_output=True,
            text=True,
            timeout=5,
        )
        self.assertNotIn(KEY, result.stdout + result.stderr)
        return result

    def test_two_streams_replay_tool_call_and_verify_answer(self):
        def echo_tool_result(request):
            return text_stream(request["messages"][-1]["content"])

        with fixture(
            (200, HEADERS, tool_stream()), (200, HEADERS, echo_tool_result)
        ) as (endpoint, requests):
            result = self.invoke(endpoint)

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("PASS", result.stdout)
        self.assertEqual(len(requests), 2)
        for path, authorization, body in requests:
            self.assertEqual(path, PATH)
            self.assertEqual(authorization, f"Bearer {KEY}")
            self.assertEqual(body["model"], "test")
            self.assertIs(body["stream"], True)
            self.assertEqual(body["max_tokens"], 256)
            self.assertEqual(len(body["tools"]), 1)
        first, second = (request[2]["messages"] for request in requests)
        self.assertEqual(len(first), 1)
        value = second[-1]["content"]
        self.assertRegex(value, r"^[0-9a-f]{32}$")
        self.assertNotIn(value, json.dumps(requests[0][2]))
        self.assertEqual(first, second[:1])
        self.assertEqual(
            second[1:],
            [
                {
                    "role": "assistant",
                    "content": None,
                    "tool_calls": [
                        {
                            "id": "call_42",
                            "type": "function",
                            "function": {
                                "name": "lookup_fixture",
                                "arguments": '{"label":"member-smoke"}',
                            },
                        }
                    ],
                },
                {"role": "tool", "tool_call_id": "call_42", "content": value},
            ],
        )

    def test_first_completion_failures_stop_before_tool_result(self):
        cases = [
            (401, {}, KEY.encode(), "HTTP 401"),
            (200, {"Content-Type": "application/json"}, b"{}", "text/event-stream"),
            (200, HEADERS, tool_stream().removesuffix(DONE), "before [DONE]"),
            (200, HEADERS, b"data: " + KEY.encode() + b"\n\n" + DONE, "stream event"),
            (200, HEADERS, text_stream(), "did not finish with a tool call"),
            (
                200,
                HEADERS,
                tool_stream(name=KEY),
                "expected a call to the fixture tool",
            ),
            (200, HEADERS, tool_stream(index=1), "expected one tool call at index 0"),
            (200, HEADERS, tool_stream(KEY), "invalid fixture tool arguments"),
            (200, HEADERS, tool_stream("{}"), "unexpected fixture tool arguments"),
        ]
        for status, headers, body, error in cases:
            with (
                self.subTest(error=error),
                fixture((status, headers, body)) as (
                    endpoint,
                    requests,
                ),
            ):
                result = self.invoke(endpoint)
                self.assertEqual(result.returncode, 1)
                self.assertIn(error, result.stderr)
                self.assertEqual(len(requests), 1)

    def test_second_completion_requires_expected_value_and_stop(self):
        cases = [
            (text_stream(KEY), "did not match the fixture value"),
            (text_stream(finish="length"), "did not finish with a text answer"),
            (tool_stream(), "did not finish with a text answer"),
            (
                event({"function_call": {"name": "lookup_fixture"}}) + text_stream(),
                "unexpected legacy function call delta",
            ),
            (
                text_stream().removesuffix(DONE) + event({"content": "extra"}) + DONE,
                "unexpected completion delta",
            ),
        ]
        for body, error in cases:
            with (
                self.subTest(error=error),
                fixture((200, HEADERS, tool_stream()), (200, HEADERS, body)) as (
                    endpoint,
                    requests,
                ),
            ):
                result = self.invoke(endpoint)
                self.assertEqual(result.returncode, 1)
                self.assertIn(error, result.stderr)
                self.assertEqual(len(requests), 2)

    def test_redirect_sends_no_request_to_other_origin(self):
        with (
            fixture() as (destination, destination_requests),
            fixture((307, {"Location": destination}, b"")) as (endpoint, requests),
        ):
            result = self.invoke(endpoint)

        self.assertEqual(result.returncode, 1)
        self.assertIn("HTTP 307", result.stderr)
        self.assertEqual(len(requests), 1)
        self.assertEqual(destination_requests, [])

    def test_rejects_a_canned_answer_from_an_earlier_run(self):
        with fixture((200, HEADERS, tool_stream()), (200, HEADERS, text_stream())) as (
            endpoint,
            requests,
        ):
            result = self.invoke(endpoint)

        self.assertEqual(result.returncode, 1)
        self.assertIn("did not match the fixture value", result.stderr)
        self.assertEqual(len(requests), 2)

    def test_stalled_response_body_times_out(self):
        release_response = threading.Event()
        with fixture((200, HEADERS, release_response)) as (endpoint, requests):
            try:
                with (
                    patch.object(member_smoke, "TIMEOUT_SECONDS", 0.2),
                    self.assertRaisesRegex(SmokeError, "endpoint timed out"),
                ):
                    member_smoke.run(endpoint, KEY, "test")
            finally:
                release_response.set()
        self.assertEqual(len(requests), 1)

    def test_missing_key_sends_no_request(self):
        with fixture() as (endpoint, requests):
            result = self.invoke(endpoint, key="")

        self.assertEqual(result.returncode, 1)
        self.assertIn("HODAI_API_KEY", result.stderr)
        self.assertEqual(requests, [])

    def test_bracketed_ipv6_loopback_uses_the_default_port(self):
        _, host, port, path = endpoint_parts("http://[::1]" + PATH)
        self.assertEqual((host, port, path), ("::1", 80, PATH))

    def test_non_loopback_http_and_url_credentials_are_rejected(self):
        for endpoint in (
            "http://192.0.2.1" + PATH,
            "http://127.0.0.1.example" + PATH,
            "https://user:pass@127.0.0.1" + PATH,
        ):
            with self.subTest(endpoint=endpoint), self.assertRaises(SmokeError):
                endpoint_parts(endpoint)


if __name__ == "__main__":
    unittest.main()
