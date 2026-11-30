#!/usr/bin/env python3
"""Compare two pinned Flash-Next checkpoints on matched long-context prompts."""

import argparse
from bisect import bisect_left
from collections import Counter
from dataclasses import dataclass
import hashlib
import http.client
import ipaddress
import json
import math
import os
from pathlib import Path
from random import Random
from statistics import median
from time import perf_counter
from urllib.parse import urlsplit


BF16 = "Qwen/Qwen3.8-Flash-Next"
FP4 = "nvidia/Qwen3.8-Flash-Next-FP4-Local"
FP8 = "Qwen/Qwen3.8-Flash-Next-FP8"
QWEN_TEMPLATE_SHA256 = (
    "af16f654968d47d09a6c604e00370b12dbc21f76456f59c9e98b82e84d9f6375"
)
CHECKPOINTS = {
    BF16: ("812d96e10a0dd82b69d749e68693698cf6c36daa", QWEN_TEMPLATE_SHA256),
    FP4: (
        "b9ce18a6887e18c089fdea8509a33e63429a3300",
        "c3cf9e34abf4f9e36c2d72165aa9c132d3e2a725b6c2586aaa3a8af9d7a81041",
    ),
    FP8: ("7fb48d708ca6cd8eeed8f4db0433be18af96984f", QWEN_TEMPLATE_SHA256),
}
TOKENIZER_SHA256 = "0997f410c57a1f4e53b09e4be8f4a172d90edd9564368fb0847030937229b9f3"
NATIVE_LIMIT = 262_144
BUCKETS = (49_152, 131_072, 258_048)
BUCKET_TOLERANCE = 256
MAX_OUTPUT = 768
SEEDS = (0, 2, 4)
MAX_RESPONSE_BYTES = 256 * 1024
BASE_ROPE = {
    "mrope_interleaved": True,
    "mrope_section": [11, 11, 10],
    "partial_rotary_factor": 0.25,
    "rope_theta": 10_000_000,
}
ARMS = ("fp4", "reference")
DIFFERENCE_FIELDS = (
    "endpoint",
    "engine",
    "hardware",
    "parallelism",
    "kv_cache_dtype",
    "prefix_caching",
    "speculative_decoding",
    "context_limit",
)
METADATA_FIELDS = {
    "checkpoint",
    "revision",
    "tokenizer_sha256",
    "chat_template_sha256",
    "served_model",
    "rope_parameters",
    *DIFFERENCE_FIELDS,
}
REQUEST_SETTINGS = {
    "stream": False,
    "temperature": 0,
    "max_tokens": MAX_OUTPUT,
    "chat_template_kwargs": {"enable_thinking": False},
}
CHAT_PREFIX = "<|im_start|>user\n"
CHAT_SUFFIX = "<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n\n"
HEADER = "Records from the fictional regional freight billing archive follow."
PHASES = ("intake", "inspection", "closeout")


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def endpoint_parts(endpoint):
    invalid_url = "provide a full Chat Completions URL without credentials or query"
    try:
        url = urlsplit(endpoint)
        host, port = url.hostname, url.port
    except ValueError:
        raise ValueError(invalid_url) from None
    if (
        not host
        or url.username is not None
        or url.query
        or url.fragment
        or not url.path.endswith("/chat/completions")
        or any(not 33 <= ord(char) <= 126 for char in endpoint)
    ):
        raise ValueError(invalid_url)

    try:
        address = ipaddress.ip_address(host)
    except ValueError:
        address = None
    if address is not None:
        host = str(address)
    if url.scheme == "https":
        connection = http.client.HTTPSConnection
    elif url.scheme == "http" and address is not None and address.is_loopback:
        connection = http.client.HTTPConnection
    else:
        raise ValueError("use HTTPS or HTTP on a numeric loopback address")
    return connection, host, connection.default_port if port is None else port, url.path


def validate_manifest(manifest, buckets, extended):
    if not isinstance(manifest, dict) or manifest.keys() != set(ARMS):
        raise ValueError("manifest requires fp4 and reference entries")
    choices = {"fp4": (FP4,), "reference": (BF16, FP8)}
    destinations = {}
    for label in ARMS:
        arm = manifest[label]
        if not isinstance(arm, dict) or arm.keys() != METADATA_FIELDS:
            raise ValueError(
                f"{label} metadata fields differ from the documented schema"
            )
        checkpoint = arm["checkpoint"]
        if checkpoint not in choices[label]:
            raise ValueError(f"{label} has the wrong checkpoint")
        revision, template = CHECKPOINTS[checkpoint]
        if (arm["revision"], arm["tokenizer_sha256"], arm["chat_template_sha256"]) != (
            revision,
            TOKENIZER_SHA256,
            template,
        ):
            raise ValueError(
                f"{label} revision, tokenizer, or template does not match the pin"
            )
        for field in (
            "served_model",
            "endpoint",
            "engine",
            "hardware",
            "parallelism",
            "kv_cache_dtype",
        ):
            if not isinstance(arm[field], str) or not arm[field].strip():
                raise ValueError(f"{label} needs a value for {field}")
        destinations[label] = (*endpoint_parts(arm["endpoint"]), arm["served_model"])
        for field in ("prefix_caching", "speculative_decoding"):
            if type(arm[field]) is not bool:
                raise ValueError(f"{label} {field} must be a boolean")
        limit = arm["context_limit"]
        if (
            type(limit) is not int
            or limit < max(buckets) + MAX_OUTPUT + BUCKET_TOLERANCE
        ):
            raise ValueError(
                f"{label} context limit must leave room for the output and bucket tolerance"
            )
        rope = arm["rope_parameters"]
        expected_rope = dict(BASE_ROPE, rope_type="default")
        if extended:
            factor = rope.get("factor") if isinstance(rope, dict) else None
            if (
                type(factor) not in (int, float)
                or not 1 < factor <= 4
                or not NATIVE_LIMIT < limit <= min(1_000_000, factor * NATIVE_LIMIT)
            ):
                raise ValueError(
                    f"{label} needs valid YaRN scaling and an extended context limit"
                )
            expected_rope.update(
                rope_type="yarn",
                factor=factor,
                original_max_position_embeddings=NATIVE_LIMIT,
            )
        elif limit > NATIVE_LIMIT:
            raise ValueError(f"{label} native run must cap context at {NATIVE_LIMIT}")
        if json.dumps(rope, sort_keys=True) != json.dumps(
            expected_rope, sort_keys=True
        ):
            raise ValueError(
                f"{label} needs the documented {'YaRN' if extended else 'native'} RoPE settings"
            )
    fp4, reference = (manifest[label] for label in ARMS)
    if fp4["rope_parameters"] != reference["rope_parameters"]:
        raise ValueError("the two arms must use matching RoPE settings")
    if extended and fp4["context_limit"] != reference["context_limit"]:
        raise ValueError("the two arms must use matching extended context limits")
    if destinations["fp4"] == destinations["reference"]:
        raise ValueError("the two arms cannot use the same endpoint and served model")


@dataclass(frozen=True)
class Case:
    bucket: int
    seed: int
    prompt: str
    input_tokens: int
    positions: dict
    expected: dict

    def identity(self):
        return {
            "target_input_tokens": self.bucket,
            "seed": self.seed,
            "estimated_input_tokens": self.input_tokens,
            "prompt_sha256": sha256(self.prompt.encode()),
            "evidence_start_tokens": self.positions,
        }


def evidence(seed):
    rng = Random(seed)
    alias = f"FRT-{rng.randrange(10000, 99999)}"
    account = f"AC-{rng.randrange(100000, 999999)}"
    cycle = f"{rng.randrange(2020, 2029)}-{rng.randrange(1, 13):02}"
    ids = {
        kind: f"R-{rng.getrandbits(40):010x}"
        for kind in (
            "crosswalk",
            "policy",
            "journal_a",
            "journal_b",
            *PHASES,
        )
    }
    first, correction, second, excluded, other_cycle, refund = rng.sample(
        range(20, 850), 6
    )
    seals = {phase: f"{rng.getrandbits(48):012X}" for phase in PHASES}
    extras = [rng.randrange(20, 850) for _ in range(seed // 2)]
    additional_entries = "".join(
        f" Order {70 + i} Kent revision 1 charge {units} units."
        for i, units in enumerate(extras)
    )
    documents = {
        "crosswalk": f"Crosswalk {ids['crosswalk']}. Status current. Alias {alias} maps to account {account} and cycle {cycle}.",
        "policy": f"Policy {ids['policy']}. Account {account}, cycle {cycle}. Eligible depots Kent and Mesa. Exclude Reno. Use the latest approved revision per order. Credit entries reduce the bill.",
        "journal_a": (
            f"Journal A {ids['journal_a']}. Account {account}, cycle {cycle}. Approved entries follow.\n"
            f"Order 17 Kent revision 1 charge {first} units. Order 29 Mesa revision 1 charge {second} units. "
            f"Order 41 Reno revision 1 charge {excluded} units."
            f"{additional_entries}"
        ),
        "journal_b": (
            f"Journal B {ids['journal_b']}. Account {account} for multiple cycles. Approved entries follow.\n"
            f"Cycle {cycle}: Order 17 Kent revision 2 charge {correction} units. Order 56 Mesa revision 1 credit {refund} units.\n"
            f"Cycle 2019-01: Order 64 Kent revision 1 charge {other_cycle} units."
        ),
    }
    for phase in PHASES:
        documents[phase] = (
            f"Audit {ids[phase]}. Account {account}, cycle {cycle}, phase {phase}. Seal {seals[phase]}."
        )
    question = (
        f"For alias {alias}, use the current crosswalk to find the canonical account and cycle. "
        "Use that account and cycle's policy and both journals to reconcile the net approved units. "
        "Count eligible orders after filtering by cycle and depot and retaining the latest revision per order. "
        "Count a credit as an order and subtract its units. Copy the seals from the three matching audit phases. "
        "Return only a JSON object with account, cycle, eligible_orders (integer), net_units (integer), "
        "crosswalk, policy, journal_a, journal_b (record IDs), and intake, inspection, closeout (seal strings)."
    )
    expected = {
        "account": account,
        "cycle": cycle,
        "eligible_orders": 3 + len(extras),
        "net_units": correction + second - refund + sum(extras),
        **{
            kind: ids[kind]
            for kind in ("crosswalk", "policy", "journal_a", "journal_b")
        },
        **seals,
    }
    return rng, documents, question, expected, alias


def archive_note(rng, index):
    depot = rng.choice(("Kent", "Mesa", "Reno", "Carson", "Dover", "Yuma", "Fresno"))
    account = rng.randrange(10000, 99999)
    month = rng.randrange(1, 13)
    units = rng.sample(range(20, 850), 6)
    return (
        f"Billing archive F-{index:07d}. Account AC-{account}, cycle 2025-{month:02}. Depot {depot}. "
        f"Crosswalk alias FRT-{account} is retired for this cycle. "
        f"Policy allows {depot} and excludes Newark for these orders. "
        f"An approved journal lists charge amounts {units[0]}, {units[1]}, and {units[2]} units. "
        f"The monthly inspection superseded {units[3]} with {units[4]} units. "
        f"A credit of {units[5]} units was entered after inspection. "
        f"Audit closeout seal {rng.getrandbits(48):012X}. "
        "The depot retained the dock receipt and sent a copy to the regional controller."
    )


def build_case(tokenizer, bucket, seed):
    rng, documents, question, expected, alias = evidence(seed)
    entries = list(documents)
    shift = seed % len(entries)
    entries = entries[shift:] + entries[:shift]
    decoys = (
        f"Crosswalk R-{rng.getrandbits(40):010x}. Status retired. Alias {alias} mapped to account AC-196310 and cycle 2018-01. "
        f"Policy R-{rng.getrandbits(40):010x}. Account {expected['account']}, cycle 2018-01. Kent was closed. Eligible depot Reno."
    )
    opening = HEADER + "\n\n" + decoys
    pieces = [opening]
    starts = {}
    planned_tokens = len(
        tokenizer.encode(CHAT_PREFIX + opening, add_special_tokens=False).ids
    )
    chars = len(CHAT_PREFIX + opening)
    index = 0

    def append(text):
        nonlocal planned_tokens, chars
        piece = "\n\n" + text
        pieces.append(piece)
        planned_tokens += len(tokenizer.encode(piece, add_special_tokens=False).ids)
        chars += len(piece)

    def fill_before(target):
        nonlocal index
        while planned_tokens < target:
            append(archive_note(rng, index))
            index += 1

    for kind, percent in zip(entries, (7, 21, 35, 49, 63, 77, 91)):
        fill_before(bucket * percent // 100)
        starts[kind] = chars + 2
        append(documents[kind])

    tail = "\n\n" + question + CHAT_SUFFIX
    fill_before(bucket - len(tokenizer.encode(tail, add_special_tokens=False).ids))
    prompt = "".join(pieces) + "\n\n" + question
    encoded = tokenizer.encode(
        CHAT_PREFIX + prompt + CHAT_SUFFIX, add_special_tokens=False
    )
    offsets = encoded.offsets
    positions = {
        kind: bisect_left(offsets, start, key=lambda offset: offset[0])
        for kind, start in starts.items()
    }
    if abs(len(offsets) - bucket) > BUCKET_TOLERANCE:
        raise ValueError(f"case {seed} missed the {bucket} token bucket")
    return Case(bucket, seed, prompt, len(offsets), positions, expected)


def score(expected, answer):
    def unique_fields(pairs):
        fields = dict(pairs)
        if len(fields) != len(pairs):
            raise ValueError("duplicate answer field")
        return fields

    try:
        value = json.loads(answer, object_pairs_hook=unique_fields)
    except (RecursionError, TypeError, ValueError):
        value = None
    valid = isinstance(value, dict) and value.keys() == expected.keys()
    correct = {
        field: isinstance(value, dict)
        and type(value.get(field)) is type(want)
        and value[field] == want
        for field, want in expected.items()
    }
    return correct, valid and all(correct.values()), valid


def request(arm, key, case, timeout):
    connection_class, host, port, path = endpoint_parts(arm["endpoint"])
    connection = connection_class(host, port, timeout=timeout)
    headers = {"Content-Type": "application/json", "Accept": "application/json"}
    if key:
        headers["Authorization"] = f"Bearer {key}"
    payload = json.dumps(
        {
            **REQUEST_SETTINGS,
            "model": arm["served_model"],
            "messages": [{"role": "user", "content": case.prompt}],
        }
    ).encode()
    start = perf_counter()
    error, data = None, None
    try:
        connection.request("POST", path, body=payload, headers=headers)
        with connection.getresponse() as response:
            if response.status != 200:
                error = f"http_{response.status}"
            else:
                body = response.read(MAX_RESPONSE_BYTES + 1)
                if len(body) > MAX_RESPONSE_BYTES:
                    error = "response_too_large"
                else:
                    data = json.loads(body)
    except TimeoutError:
        error = "timeout"
    except (http.client.HTTPException, OSError, RecursionError, ValueError):
        error = "invalid_response_or_connection_failure"
    finally:
        connection.close()
    return data, error, round(perf_counter() - start, 6)


def result(arm, case, data, error, elapsed):
    row = {
        "latency_seconds": elapsed,
        "server_input_tokens": None,
        "server_output_tokens": None,
        "request_failure": error,
        "answer_status": "unavailable",
        "answer": None,
        "exact_match": False,
        "correct": dict.fromkeys(case.expected, False),
    }
    if error:
        return row
    try:
        usage = data["usage"]
        prompt = usage["prompt_tokens"]
        completion = usage["completion_tokens"]
        row["server_input_tokens"] = prompt if type(prompt) is int else None
        row["server_output_tokens"] = completion if type(completion) is int else None
        if data["model"] != arm["served_model"]:
            row["request_failure"] = "response_model_mismatch"
            return row
        if type(prompt) is not int or prompt != case.input_tokens:
            row["request_failure"] = "input_token_mismatch"
            return row
        if type(completion) is not int or not 0 <= completion <= MAX_OUTPUT:
            row["request_failure"] = "invalid_output_token_count"
            return row
        (choice,) = data["choices"]
        message = choice["message"]
        if (
            message.get("reasoning")
            or message.get("reasoning_content")
            or message.get("tool_calls")
        ):
            row["request_failure"] = "unexpected_reasoning_or_tool_call"
            return row
        finish = choice["finish_reason"]
        if finish not in ("stop", "length"):
            row["request_failure"] = "unexpected_finish_reason"
            return row
        answer = message["content"]
        row["answer"] = answer if isinstance(answer, str) else None
        correct, exact, valid = score(case.expected, answer)
        row.update(correct=correct, exact_match=exact and finish == "stop")
        row["answer_status"] = "correct" if row["exact_match"] else "incorrect"
        if finish == "length":
            row["answer_status"] = "output_truncated"
        elif not valid:
            row["answer_status"] = "invalid_answer_shape"
    except (AttributeError, KeyError, TypeError, ValueError):
        row["request_failure"] = "missing_or_invalid_response_metadata"
    return row


def accuracy(rows):
    aggregate = [key for key in rows[0]["correct"] if key not in PHASES]
    return {
        "cases": len(rows),
        "exact_matches": sum(row["exact_match"] for row in rows),
        "aggregation_fields_correct": sum(
            row["correct"][key] for row in rows for key in aggregate
        ),
        "aggregation_fields_total": len(rows) * len(aggregate),
    }


def summarize(cases, rows):
    summary = {}
    for bucket in sorted({case.bucket for case in cases}):
        indices = [i for i, case in enumerate(cases) if case.bucket == bucket]
        paired = [
            i
            for i in indices
            if all(not rows[label][i]["request_failure"] for label in ARMS)
        ]
        stats = {}
        for label in ARMS:
            all_rows = [rows[label][i] for i in indices]
            matched_rows = [rows[label][i] for i in paired]
            retrieval = {}
            for i in paired:
                for phase in PHASES:
                    # Fixed insertion points stay well clear of a percent boundary.
                    percent = round(100 * cases[i].positions[phase] / bucket)
                    at_position = retrieval.setdefault(
                        percent, {"correct": 0, "total": 0}
                    )
                    at_position["correct"] += rows[label][i]["correct"][phase]
                    at_position["total"] += 1
            stats[label] = {
                "all_attempts": accuracy(all_rows),
                "matched_attempts": accuracy(matched_rows) if matched_rows else None,
                "matched_seal_retrieval_by_percent": retrieval,
                "server_input_tokens": sorted(
                    row["server_input_tokens"]
                    for row in all_rows
                    if row["server_input_tokens"] is not None
                ),
                "request_failures": dict(
                    Counter(
                        row["request_failure"]
                        for row in all_rows
                        if row["request_failure"]
                    )
                ),
                "matched_median_latency_seconds": median(
                    row["latency_seconds"] for row in matched_rows
                )
                if matched_rows
                else None,
            }
        summary[bucket] = dict(matched_cases=len(paired), **stats)
    return summary


def run(manifest, cases, timeout):
    rows = {}
    for label in ARMS:
        arm = manifest[label]
        key = os.environ.get(f"HODAI_{label.upper()}_API_KEY")
        rows[label] = [
            result(arm, case, *request(arm, key, case, timeout)) for case in cases
        ]
    return {
        "schema_version": 1,
        "arm_order": ARMS,
        "manifest": manifest,
        "request_settings": REQUEST_SETTINGS,
        "runtime_differences": [
            field
            for field in DIFFERENCE_FIELDS
            if manifest["fp4"][field] != manifest["reference"][field]
        ],
        "cases": [
            {
                **case.identity(),
                "expected": case.expected,
                **{label: rows[label][index] for label in ARMS},
            }
            for index, case in enumerate(cases)
        ],
        "buckets": summarize(cases, rows),
    }


def load_tokenizer(path):
    from tokenizers import Tokenizer

    data = path.read_bytes()
    if sha256(data) != TOKENIZER_SHA256:
        raise ValueError("tokenizer.json does not match the pinned SHA-256")
    return Tokenizer.from_str(data.decode())


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", type=Path, required=True)
    parser.add_argument(
        "--tokenizer", type=Path, required=True, help="pinned local tokenizer.json"
    )
    parser.add_argument(
        "--report", type=Path, required=True, help="new JSON results file"
    )
    parser.add_argument(
        "--timeout", type=float, default=600, help="socket timeout in seconds"
    )
    targets = parser.add_mutually_exclusive_group()
    targets.add_argument(
        "--buckets", nargs="+", type=int, choices=BUCKETS, default=BUCKETS
    )
    targets.add_argument(
        "--extended-input", type=int, help="one input bucket with both arms using YaRN"
    )
    args = parser.parse_args()
    extended = args.extended_input is not None
    if extended and args.extended_input <= NATIVE_LIMIT + BUCKET_TOLERANCE:
        parser.error(
            "extended input must exceed native context including bucket tolerance"
        )
    if not math.isfinite(args.timeout) or args.timeout <= 0:
        parser.error("timeout must be positive and finite")
    buckets = (args.extended_input,) if extended else sorted(set(args.buckets))
    try:
        manifest = json.loads(args.manifest.read_text())
        validate_manifest(manifest, buckets, extended)
        tokenizer = load_tokenizer(args.tokenizer)
        cases = [
            build_case(tokenizer, bucket, seed) for bucket in buckets for seed in SEEDS
        ]
        for case in cases:
            if case.input_tokens + MAX_OUTPUT > min(
                arm["context_limit"] for arm in manifest.values()
            ):
                raise ValueError(
                    "rendered input would exceed an arm's context limit with output"
                )
        with args.report.open("x") as handle:
            report = run(manifest, cases, args.timeout)
            json.dump(report, handle, indent=2)
            handle.write("\n")
    except (ImportError, OSError, ValueError, RuntimeError) as error:
        parser.exit(2, f"{error}\n")
    print(args.report)
    return int(
        any(
            bucket["matched_cases"] != len(SEEDS)
            for bucket in report["buckets"].values()
        )
    )


if __name__ == "__main__":
    raise SystemExit(main())
