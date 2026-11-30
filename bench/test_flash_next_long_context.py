import copy
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
from threading import Thread
import unittest
from unittest.mock import patch

import flash_next_long_context as bench


def arm(checkpoint, endpoint="https://model.example/v1/chat/completions"):
    revision, template = bench.CHECKPOINTS[checkpoint]
    return {
        "checkpoint": checkpoint,
        "revision": revision,
        "tokenizer_sha256": bench.TOKENIZER_SHA256,
        "chat_template_sha256": template,
        "served_model": checkpoint,
        "endpoint": endpoint,
        "engine": "fixture engine 1",
        "hardware": "fixture accelerator",
        "parallelism": "1 worker",
        "kv_cache_dtype": "bfloat16",
        "prefix_caching": False,
        "speculative_decoding": False,
        "context_limit": bench.NATIVE_LIMIT,
        "rope_parameters": dict(bench.BASE_ROPE, rope_type="default"),
    }


def reply(model, case):
    return {
        "model": model,
        "usage": {"prompt_tokens": case.input_tokens, "completion_tokens": 50},
        "choices": [
            {"finish_reason": "stop", "message": {"content": json.dumps(case.expected)}}
        ],
    }


class LongContextTests(unittest.TestCase):
    def setUp(self):
        self.manifest = {"fp4": arm(bench.FP4), "reference": arm(bench.BF16)}
        self.case = bench.Case(
            49_152,
            0,
            "Matched synthetic prompt",
            49_210,
            {"intake": 3440, "inspection": 24_080, "closeout": 44_730},
            {
                "intake": "AA42",
                "inspection": "BD02",
                "closeout": "CC73",
                "net_units": 42,
            },
        )

    def test_exact_pair_and_optional_fp8(self):
        bench.validate_manifest(self.manifest, bench.BUCKETS, False)
        self.manifest["reference"] = arm(bench.FP8)
        bench.validate_manifest(self.manifest, bench.BUCKETS, False)
        self.manifest["fp4"] = arm(bench.FP8)
        with self.assertRaisesRegex(ValueError, "wrong checkpoint"):
            bench.validate_manifest(self.manifest, bench.BUCKETS, False)

    def test_rejects_unpinned_runtime_metadata_and_alias_collision(self):
        for field, value, message in (
            ("revision", "main", "does not match the pin"),
            ("chat_template_sha256", "different", "does not match the pin"),
            ("tokenizer_sha256", "different", "does not match the pin"),
            ("served_model", bench.FP4, "same endpoint and served model"),
            ("context_limit", max(bench.BUCKETS), "leave room"),
            ("endpoint", "http://model.example/v1/chat/completions", "use HTTPS"),
        ):
            with self.subTest(field=field), self.assertRaisesRegex(ValueError, message):
                manifest = copy.deepcopy(self.manifest)
                manifest["reference"][field] = value
                bench.validate_manifest(manifest, bench.BUCKETS, False)

    def test_rejects_normalized_endpoint_collision_for_the_same_alias(self):
        for fp4_url, reference_url in (
            ("https://MODEL.EXAMPLE/v1", "https://model.example:443/v1"),
            ("http://[0:0:0:0:0:0:0:1]/v1", "http://[::1]:80/v1"),
        ):
            with self.subTest(fp4_url=fp4_url, reference_url=reference_url):
                self.manifest["fp4"]["endpoint"] = fp4_url + "/chat/completions"
                self.manifest["reference"]["endpoint"] = (
                    reference_url + "/chat/completions"
                )
                self.manifest["reference"]["served_model"] = bench.FP4
                with self.assertRaisesRegex(ValueError, "same endpoint and served model"):
                    bench.validate_manifest(self.manifest, bench.BUCKETS, False)

                self.manifest["reference"]["endpoint"] = (
                    reference_url + "/reference/chat/completions"
                )
                bench.validate_manifest(self.manifest, bench.BUCKETS, False)

    def test_invalid_endpoint_errors_omit_credential_material(self):
        for url in (
            "https://fixture-secret@model.example/v1/chat/completions",
            "https://model.example:fixture-secret/v1/chat/completions",
            "https://model.example/v1/chat/completions?key=fixture-secret",
        ):
            with self.assertRaisesRegex(ValueError, "provide a full") as error:
                bench.endpoint_parts(url)
            self.assertNotIn("fixture-secret", str(error.exception))

    def test_extended_run_requires_matching_yarn_and_context_limits(self):
        buckets = (300_000,)
        with self.assertRaisesRegex(ValueError, "leave room"):
            bench.validate_manifest(self.manifest, buckets, True)
        for arm_config in self.manifest.values():
            arm_config["context_limit"] = 400_000
            arm_config["rope_parameters"] = dict(
                bench.BASE_ROPE,
                rope_type="yarn",
                factor=2.0,
                original_max_position_embeddings=bench.NATIVE_LIMIT,
            )
        bench.validate_manifest(self.manifest, buckets, True)
        with self.assertRaisesRegex(ValueError, "native run"):
            bench.validate_manifest(self.manifest, bench.BUCKETS, False)
        self.manifest["fp4"]["context_limit"] = 400_001
        with self.assertRaisesRegex(ValueError, "matching extended context limits"):
            bench.validate_manifest(self.manifest, buckets, True)
        self.manifest["fp4"]["rope_parameters"]["factor"] = 3.0
        with self.assertRaisesRegex(ValueError, "matching RoPE"):
            bench.validate_manifest(self.manifest, buckets, True)

    def test_score_distinguishes_wrong_fields_and_truncation(self):
        data = reply(bench.FP4, self.case)
        data["choices"][0]["message"]["content"] = json.dumps(
            self.case.expected | {"net_units": "42"}
        )
        row = bench.result(self.manifest["fp4"], self.case, data, None, 3)
        self.assertEqual(row["answer_status"], "incorrect")
        self.assertFalse(row["correct"]["net_units"])
        self.assertTrue(row["correct"]["closeout"])
        self.assertIsNone(row["request_failure"])
        data["choices"][0]["finish_reason"] = "length"
        row = bench.result(self.manifest["fp4"], self.case, data, None, 3)
        self.assertEqual(row["answer_status"], "output_truncated")
        self.assertFalse(row["exact_match"])

    def test_duplicate_field_is_an_invalid_answer_even_if_the_last_value_is_right(self):
        data = reply(bench.FP4, self.case)
        answer = data["choices"][0]["message"]["content"]
        data["choices"][0]["message"]["content"] = '{"net_units": -1, ' + answer[1:]
        row = bench.result(self.manifest["fp4"], self.case, data, None, 3)
        self.assertEqual(row["answer_status"], "invalid_answer_shape")
        self.assertFalse(row["exact_match"])
        self.assertFalse(row["correct"]["net_units"])
        self.assertIsNone(row["request_failure"])

    def test_mismatched_or_missing_usage_and_wrong_model(self):
        for update, failure in (
            (
                {"usage": {"prompt_tokens": 100, "completion_tokens": 60}},
                "input_token_mismatch",
            ),
            ({"usage": None}, "missing_or_invalid_response_metadata"),
            ({"model": bench.FP8}, "response_model_mismatch"),
        ):
            with self.subTest(update=update):
                data = reply(bench.BF16, self.case) | update
                row = bench.result(self.manifest["reference"], self.case, data, None, 3)
                self.assertEqual(row["request_failure"], failure)
                self.assertFalse(row["exact_match"])

    def test_loopback_serial_pair_and_failed_request_still_reports_scores(self):
        calls = []
        case = self.case

        class Fixture(BaseHTTPRequestHandler):
            def do_POST(self):
                payload = json.loads(
                    self.rfile.read(int(self.headers["Content-Length"]))
                )
                calls.append((self.path, self.headers.get("Authorization"), payload))
                if self.path == "/failure/chat/completions":
                    self.send_response(503)
                    self.end_headers()
                    return
                body = json.dumps(reply(payload["model"], case)).encode()
                self.send_response(200)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args):
                pass

        with HTTPServer(("127.0.0.1", 0), Fixture) as server:
            thread = Thread(target=server.serve_forever)
            thread.start()
            try:
                base = f"http://127.0.0.1:{server.server_port}"
                self.manifest["fp4"]["endpoint"] = base + "/v1/chat/completions"
                self.manifest["reference"]["endpoint"] = (
                    base + "/failure/chat/completions"
                )
                with patch.dict(
                    os.environ,
                    {
                        "HODAI_FP4_API_KEY": "fixture-fp4",
                        "HODAI_REFERENCE_API_KEY": "fixture-reference",
                    },
                ):
                    report = bench.run(self.manifest, [case], 3)
            finally:
                server.shutdown()
                thread.join()

        self.assertEqual(
            [auth for _, auth, _ in calls],
            ["Bearer fixture-fp4", "Bearer fixture-reference"],
        )
        self.assertEqual(
            [payload.pop("model") for _, _, payload in calls], [bench.FP4, bench.BF16]
        )
        self.assertEqual(calls[0][2], calls[1][2])
        self.assertNotIn("fixture-reference", json.dumps(report))
        self.assertIn("endpoint", report["runtime_differences"])
        summary = report["buckets"][case.bucket]
        self.assertEqual(summary["matched_cases"], 0)
        self.assertEqual(summary["fp4"]["all_attempts"]["exact_matches"], 1)
        self.assertEqual(summary["reference"]["all_attempts"]["exact_matches"], 0)
        self.assertEqual(summary["reference"]["request_failures"], {"http_503": 1})
        self.assertIsNone(summary["fp4"]["matched_attempts"])
        self.assertIsNone(summary["fp4"]["matched_median_latency_seconds"])
        self.assertEqual(summary["fp4"]["server_input_tokens"], [case.input_tokens])

    @unittest.skipUnless(
        os.getenv("FLASH_NEXT_TOKENIZER"), "set local pinned tokenizer path"
    )
    def test_native_ladder_packs_and_rotates_evidence(self):
        tokenizer = bench.load_tokenizer(Path(os.environ["FLASH_NEXT_TOKENIZER"]))
        for bucket in bench.BUCKETS:
            seal_positions = set()
            digests = set()
            for seed in bench.SEEDS:
                case = bench.build_case(tokenizer, bucket, seed)
                self.assertLessEqual(
                    abs(case.input_tokens - bucket), bench.BUCKET_TOLERANCE
                )
                self.assertLessEqual(
                    case.input_tokens + bench.MAX_OUTPUT, bench.NATIVE_LIMIT
                )
                self.assertEqual(len(case.positions), 7)
                seal_positions.update(
                    round(100 * case.positions[phase] / case.input_tokens)
                    for phase in bench.PHASES
                )
                digest = case.identity()["prompt_sha256"]
                if (bucket, seed) == (49_152, 0):
                    self.assertEqual(
                        digest,
                        "147d847053422a136b0c657f2d52010eb41504963bc8da645f3e222db872819f",
                    )
                digests.add(digest)
            self.assertEqual(len(digests), 3)
            self.assertEqual(seal_positions, {7, 21, 35, 49, 63, 77, 91})
