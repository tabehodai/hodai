#!/usr/bin/env python3
"""Check a member key against a streaming Chat Completions endpoint."""

import argparse
from dataclasses import dataclass, field
import http.client
import ipaddress
import json
import os
from secrets import token_hex
from urllib.parse import urlsplit


KEY_ENV = "HODAI_API_KEY"
TIMEOUT_SECONDS = 30
MAX_TOKENS = 256
MAX_STREAM_BYTES = 256 * 1024
TOOL_NAME = "lookup_fixture"
TOOL_LABEL = "member-smoke"
TOOLS = [
    {
        "type": "function",
        "function": {
            "name": TOOL_NAME,
            "description": "Get the value of a local test fixture by label.",
            "parameters": {
                "type": "object",
                "properties": {"label": {"type": "string"}},
                "required": ["label"],
                "additionalProperties": False,
            },
        },
    }
]


class SmokeError(Exception):
    """A failure with no endpoint, credential, or server output in its message."""


def endpoint_parts(endpoint):
    try:
        url = urlsplit(endpoint)
        port = url.port
    except ValueError:
        raise SmokeError("invalid endpoint URL") from None
    if (
        not url.hostname
        or url.username is not None
        or url.query
        or url.fragment
        or not url.path.endswith("/chat/completions")
        or any(not 33 <= ord(char) <= 126 for char in endpoint)
    ):
        raise SmokeError("supply a full Chat Completions endpoint URL")
    if url.scheme == "https":
        port = 443 if port is None else port
        return http.client.HTTPSConnection, url.hostname, port, url.path
    if url.scheme == "http":
        try:
            address = ipaddress.ip_address(url.hostname)
        except ValueError:
            address = None
        if address is not None and address.is_loopback:
            port = 80 if port is None else port
            return http.client.HTTPConnection, url.hostname, port, url.path
    raise SmokeError("HTTPS is required except for numeric loopback addresses")


def sse_data(response):
    remaining = MAX_STREAM_BYTES
    data = []
    while remaining:
        line = response.readline(remaining + 1)
        if not line:
            raise SmokeError("stream closed before [DONE]")
        remaining -= len(line)
        if remaining < 0:
            break
        line = line.rstrip(b"\r\n")
        if not line and data:
            payload = b"\n".join(data)
            if payload == b"[DONE]":
                return
            yield payload
            data.clear()
        elif line == b"data":
            data.append(b"")
        elif line.startswith(b"data:"):
            data.append(line[5:].removeprefix(b" "))
    raise SmokeError("stream exceeded the size limit")


def text_fragment(value):
    if value is None:
        return ""
    if not isinstance(value, str):
        raise SmokeError("invalid stream delta")
    return value


@dataclass
class ToolCall:
    id: str = ""
    name: str = ""
    arguments: str = ""
    type: str = ""

    def add_delta(self, delta):
        if not isinstance(delta, dict) or delta.get("index") != 0:
            raise SmokeError("expected one tool call at index 0")
        kind = delta.get("type")
        if kind is not None:
            if kind != "function":
                raise SmokeError("unexpected tool call type")
            self.type = kind
        function = delta.get("function", {})
        if not isinstance(function, dict):
            raise SmokeError("invalid function delta")
        self.id += text_fragment(delta.get("id"))
        self.name += text_fragment(function.get("name"))
        self.arguments += text_fragment(function.get("arguments"))

    def run_fixture(self):
        if not self.id.strip() or self.type != "function" or self.name != TOOL_NAME:
            raise SmokeError("expected a call to the fixture tool")
        try:
            arguments = json.loads(self.arguments)
        except (ValueError, RecursionError):
            raise SmokeError("invalid fixture tool arguments") from None
        if arguments != {"label": TOOL_LABEL}:
            raise SmokeError("unexpected fixture tool arguments")
        return token_hex(16)

    def as_message(self):
        return {
            "id": self.id,
            "type": self.type,
            "function": {"name": self.name, "arguments": self.arguments},
        }


@dataclass
class Completion:
    content: list[str] = field(default_factory=list)
    tool_call: ToolCall | None = None
    finish_reason: str | None = None

    def add_event(self, payload):
        try:
            choices = json.loads(payload)["choices"]
        except (ValueError, TypeError, KeyError, RecursionError):
            raise SmokeError("invalid Chat Completions stream event") from None
        if choices == []:
            return
        if (
            not isinstance(choices, list)
            or len(choices) != 1
            or not isinstance(choices[0], dict)
            or choices[0].get("index") != 0
        ):
            raise SmokeError("expected a single streamed completion")
        choice = choices[0]
        delta = choice.get("delta")
        if self.finish_reason is not None or not isinstance(delta, dict):
            raise SmokeError("unexpected completion delta")
        if delta.get("function_call") is not None:
            raise SmokeError("unexpected legacy function call delta")
        self.content.append(text_fragment(delta.get("content")))
        calls = delta.get("tool_calls")
        if calls is not None:
            if not isinstance(calls, list) or len(calls) > 1:
                raise SmokeError("expected at most one tool call per delta")
            if calls:
                if self.tool_call is None:
                    self.tool_call = ToolCall()
                self.tool_call.add_delta(calls[0])
        self.finish_reason = choice.get("finish_reason")


def chat(endpoint, key, model, messages):
    connection_class, host, port, path = endpoint
    connection = connection_class(host, port, timeout=TIMEOUT_SECONDS)
    request = {
        "model": model,
        "messages": messages,
        "tools": TOOLS,
        "stream": True,
        "max_tokens": MAX_TOKENS,
        "temperature": 0,
    }
    try:
        connection.request(
            "POST",
            path,
            body=json.dumps(request).encode(),
            headers={
                "Authorization": f"Bearer {key}",
                "Content-Type": "application/json",
                "Accept": "text/event-stream",
            },
        )
        with connection.getresponse() as response:
            if response.status != 200:
                raise SmokeError(f"endpoint returned HTTP {response.status}")
            content_type = response.getheader("Content-Type", "")
            if content_type.split(";", 1)[0].strip().lower() != "text/event-stream":
                raise SmokeError("expected a text/event-stream response")
            completion = Completion()
            for payload in sse_data(response):
                completion.add_event(payload)
            return completion
    except TimeoutError:
        raise SmokeError("endpoint timed out") from None
    except (OSError, http.client.HTTPException, ValueError):
        raise SmokeError("endpoint connection failed") from None
    finally:
        connection.close()


def run(endpoint, key, model):
    endpoint = endpoint_parts(endpoint)
    messages = [
        {
            "role": "user",
            "content": (
                f"Call {TOOL_NAME} with label {TOOL_LABEL}. "
                "Reply with exactly the value returned by the tool."
            ),
        }
    ]
    first = chat(endpoint, key, model, messages)
    if first.finish_reason != "tool_calls" or first.tool_call is None:
        raise SmokeError("first completion did not finish with a tool call")
    call = first.tool_call
    result = call.run_fixture()
    messages.extend(
        [
            {
                "role": "assistant",
                "content": "".join(first.content) or None,
                "tool_calls": [call.as_message()],
            },
            {"role": "tool", "tool_call_id": call.id, "content": result},
        ]
    )
    final = chat(endpoint, key, model, messages)
    if final.finish_reason != "stop" or final.tool_call is not None:
        raise SmokeError("second completion did not finish with a text answer")
    if "".join(final.content).strip() != result:
        raise SmokeError("final answer did not match the fixture value")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--endpoint", required=True, help="full Chat Completions URL")
    parser.add_argument(
        "--model", required=True, help="model ID accepted by the gateway"
    )
    args = parser.parse_args()
    key = os.environ.get(KEY_ENV)
    if not key:
        parser.exit(1, f"FAIL: set {KEY_ENV} to a member key\n")
    try:
        run(args.endpoint, key, args.model)
    except SmokeError as error:
        parser.exit(1, f"FAIL: {error}\n")
    print("PASS: streamed a fixture tool call and verified the final answer")


if __name__ == "__main__":
    main()
