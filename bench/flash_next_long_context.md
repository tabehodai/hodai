# Flash-Next long-context comparison

Run NVIDIA's FP4-Local checkpoint against Qwen's official BF16 checkpoint.
Use the official FP8 checkpoint as an optional reference in a separate run.
The runner sends one request at a time, completes the FP4 arm first, and
uses the same prompts and generation settings in both arms.

| Arm | Checkpoint and revision |
| --- | --- |
| FP4 | [nvidia/Qwen3.8-Flash-Next-FP4-Local at b9ce18a](https://huggingface.co/nvidia/Qwen3.8-Flash-Next-FP4-Local/tree/b9ce18a6887e18c089fdea8509a33e63429a3300) |
| BF16 reference | [Qwen/Qwen3.8-Flash-Next at 812d96e](https://huggingface.co/Qwen/Qwen3.8-Flash-Next/tree/812d96e10a0dd82b69d749e68693698cf6c36daa) |
| FP8 reference | [Qwen/Qwen3.8-Flash-Next-FP8 at 7fb48d7](https://huggingface.co/Qwen/Qwen3.8-Flash-Next-FP8/tree/7fb48d708ca6cd8eeed8f4db0433be18af96984f) |

On November 28, 2026, the pinned BF16 config declared `bfloat16` with
no quantization config. The pinned Safetensors metadata reported
179,999,981,424 BF16 entries and 35 I64 entries. NVIDIA's checkpoint combines
NVFP4 experts with other precisions and uses quantization-aware distillation.
The comparison measures the two published checkpoints as served.
[BF16 config](https://huggingface.co/Qwen/Qwen3.8-Flash-Next/blob/812d96e10a0dd82b69d749e68693698cf6c36daa/config.json)
[BF16 tensor metadata](https://huggingface.co/api/models/Qwen/Qwen3.8-Flash-Next/revision/812d96e10a0dd82b69d749e68693698cf6c36daa?expand%5B%5D=safetensors)
[NVIDIA model card](https://huggingface.co/nvidia/Qwen3.8-Flash-Next-FP4-Local/blob/b9ce18a6887e18c089fdea8509a33e63429a3300/README.md)

## Run the comparison

Use two OpenAI-compatible Chat Completions routes that support non-streaming
responses, `chat_template_kwargs.enable_thinking`, and full token usage.
Use the shipped template for each checkpoint. The two templates render this
benchmark's single text message identically with thinking disabled. The
three checkpoints ship the same tokenizer. The report copies endpoint URLs
from the manifest. Use URLs with credential-free paths and put any API keys
in `HODAI_FP4_API_KEY` and `HODAI_REFERENCE_API_KEY`.

From the repository root, fetch the verified tokenizer asset and run with
Python 3.13. The runner reads the tokenizer from disk.

```bash
curl --fail --location --output /var/tmp/flash-next-tokenizer.json \
  https://huggingface.co/Qwen/Qwen3.8-Flash-Next/resolve/812d96e10a0dd82b69d749e68693698cf6c36daa/tokenizer.json

uv run --no-project --python 3.13 --with tokenizers==0.22.2 \
  python bench/flash_next_long_context.py \
  --manifest flash-next-endpoints.json \
  --tokenizer /var/tmp/flash-next-tokenizer.json \
  --report flash-next-bf16-results.json
```

Save a manifest using the endpoints, model aliases, and settings from both
actual deployments. Use the published weight precision for each arm.
Replace the `engine`, `hardware`, and `parallelism`
values with the runtime version or image, GPU models and counts, and
parallelism and offload settings. Record the effective KV dtype and cache
and speculative decoding settings. The manifest is an operator record.
The runner verifies the returned model alias and prompt length on every
request. Verify each route serves its declared checkpoint. DNS aliases and
proxy routing can send distinct URLs to the same backend.

```json
{
  "fp4": {
    "checkpoint": "nvidia/Qwen3.8-Flash-Next-FP4-Local",
    "revision": "b9ce18a6887e18c089fdea8509a33e63429a3300",
    "tokenizer_sha256": "0997f410c57a1f4e53b09e4be8f4a172d90edd9564368fb0847030937229b9f3",
    "chat_template_sha256": "c3cf9e34abf4f9e36c2d72165aa9c132d3e2a725b6c2586aaa3a8af9d7a81041",
    "served_model": "flash-next-fp4",
    "endpoint": "http://127.0.0.1:8000/v1/chat/completions",
    "engine": "engine version and image",
    "hardware": "GPU count and model",
    "parallelism": "parallelism and offload settings",
    "kv_cache_dtype": "bfloat16",
    "prefix_caching": false,
    "speculative_decoding": false,
    "context_limit": 262144,
    "rope_parameters": {
      "mrope_interleaved": true,
      "mrope_section": [11, 11, 10],
      "partial_rotary_factor": 0.25,
      "rope_theta": 10000000,
      "rope_type": "default"
    }
  },
  "reference": {
    "checkpoint": "Qwen/Qwen3.8-Flash-Next",
    "revision": "812d96e10a0dd82b69d749e68693698cf6c36daa",
    "tokenizer_sha256": "0997f410c57a1f4e53b09e4be8f4a172d90edd9564368fb0847030937229b9f3",
    "chat_template_sha256": "af16f654968d47d09a6c604e00370b12dbc21f76456f59c9e98b82e84d9f6375",
    "served_model": "flash-next-bf16",
    "endpoint": "http://127.0.0.1:8001/v1/chat/completions",
    "engine": "engine version and image",
    "hardware": "GPU count and model",
    "parallelism": "parallelism and offload settings",
    "kv_cache_dtype": "bfloat16",
    "prefix_caching": false,
    "speculative_decoding": false,
    "context_limit": 262144,
    "rope_parameters": {
      "mrope_interleaved": true,
      "mrope_section": [11, 11, 10],
      "partial_rotary_factor": 0.25,
      "rope_theta": 10000000,
      "rope_type": "default"
    }
  }
}
```

For FP8, set the reference checkpoint to `Qwen/Qwen3.8-Flash-Next-FP8`,
set its revision to `7fb48d708ca6cd8eeed8f4db0433be18af96984f`, and record
that deployment's alias and settings. It uses the same template hash as BF16.

## Read the report

The native targets are 49,152, 131,072, and 258,048 rendered input tokens,
each within 256 tokens of target. Every request reserves 768 output tokens.
Use `--buckets 49152` to run only the smallest bucket.

Each bucket uses three seeded versions of a synthetic freight ledger.
A case joins a current account crosswalk, a depot policy, and two journals.
It tests revision selection, cycle and depot filters, credits, arithmetic,
and source identification. It also asks for three seals copied verbatim
from separate records. The seals rotate across seven positions, from 7%
to 91% of the prompt.

The JSON report includes the prompt hash, local input token count, measured
positions, per-arm server token usage, and field-level scores. All-attempt
scores count failed requests as misses. Matched scores include cases where
both endpoints confirmed the expected input length and returned a scorable
response. Wrong answers and truncated output stay in the quality results.
A request failure makes the process exit 1 after writing results.

The report flags differences in endpoints, runtime, hardware, parallelism,
KV dtype, and caching settings. Client latency covers connection setup, the
full non-streaming request, and response parsing. Bucket medians use matched
attempts and can include different output lengths for the two arms. The
recorded timings cannot isolate prefill or decode throughput. Runtime
differences limit how much of an observed quality or latency difference can
be attributed to the checkpoint. Three cases per bucket provide a diagnostic
sample.

## Run above native context

Use a separate report and pass `--extended-input 393216`. Configure both
deployments with the same effective context limit and YaRN parameters.
For that input target, a 524,288-token server limit leaves room for the
same output budget. In each manifest entry, keep the four shared RoPE
fields, set `rope_type` to `yarn`, and add `factor: 2.0` and
`original_max_position_embeddings: 262144`. Set `context_limit` to
`524288` in both entries. Use the measured per-request lengths and scores
when reporting results. [Qwen long-context settings](https://huggingface.co/Qwen/Qwen3.8-Flash-Next/blob/812d96e10a0dd82b69d749e68693698cf6c36daa/README.md#best-practices)
