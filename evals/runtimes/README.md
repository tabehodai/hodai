# Qwen3.8-27B NVFP4 QAD on SGLang

This profile serves the worker evaluation on one NVIDIA Blackwell GPU. It
uses one active request and a 32,768-token context, including output tokens.

| Input | Pin |
| --- | --- |
| Checkpoint | `nvidia/Qwen3.8-27B-NVFP4-QAD@cd46ab575a5a687f0bc3e54251016fc2cc1a6aef` |
| SGLang v0.5.23-cu130, Linux amd64 | `docker.io/lmsysorg/sglang@sha256:f7876bef696ccf9cf75a2bf7ccb82970f5fac577f082fb8ca95c9a59d2160eb5` |
| SGLang source | `297e54fd105e974cdf401e5b4d20253a22c16f90` |

NVIDIA lists Linux and Blackwell and reports testing on one GB300. The
checkpoint has about 18.5 GiB of weight files. Use the least expensive
already approved Linux x86-64 Blackwell host with enough free VRAM for
weights, runtime overhead, and the context above. Peak VRAM and driver
compatibility for the chosen GPU need a serving trial. SGLang reads
ModelOpt mixed precision from the checkpoint config. The reasoning parser
is `qwen3`. The `qwen3_coder` tool parser matches the nested function and
parameter tags in the pinned tokenizer template.
[Model card](https://huggingface.co/nvidia/Qwen3.8-27B-NVFP4-QAD/blob/cd46ab575a5a687f0bc3e54251016fc2cc1a6aef/README.md),
[GB300 serving report](https://huggingface.co/nvidia/Qwen3.8-27B-NVFP4-QAD/discussions/1),
[tokenizer config](https://huggingface.co/nvidia/Qwen3.8-27B-NVFP4-QAD/blob/cd46ab575a5a687f0bc3e54251016fc2cc1a6aef/tokenizer_config.json),
[SGLang tool parser](https://github.com/sgl-project/sglang/blob/297e54fd105e974cdf401e5b4d20253a22c16f90/python/sglang/srt/function_call/qwen3_coder_detector.py).

## Stage the artifacts

Use an authorized host and disk-backed cache. For a managed GPU rental,
follow the runner's CPU/S3 staging, approval, and teardown workflow. This
recipe assumes a provisioned eval host with a local Docker Engine 28 or
newer, the default NAT bridge with direct routing disabled, and NVIDIA
Container Toolkit with a driver compatible with CUDA 13.0. The Docker
version matters for loopback-only port publishing. Use a trusted eval host
and trusted containers on its default bridge. Bridge peers can reach the
container directly.
[Docker port publishing](https://docs.docker.com/engine/network/port-publishing/).

Use a Hugging Face CLI with `hf cache verify` (checked with 1.15.0). Stage
the full snapshot and image in the cache and image store the eval host will
use. Keep the cache writable only by trusted operators. Staging verifies
every snapshot file against the pinned revision and writes a checksum file
next to the snapshots. Serving rechecks those sums locally before loading
the model. The recheck reads the full snapshot from disk.

```bash
evals/runtimes/qad-sglang stage /var/tmp/hodai-qad-hf
```

## Serve and check

On the GPU host, record the GPU UUID, memory, and driver. Use the UUID of
the one GPU assigned to the eval.

```bash
nvidia-smi --query-gpu=name,uuid,memory.total,memory.free,driver_version --format=csv
```

On the eval client, set `gpu_host`, `remote_repo`, and `gpu_uuid` to the
SSH host, checkout path (without spaces), and assigned GPU UUID. Generate a
fresh key and pass it over SSH on stdin. Leave the launch session open.
The container serves the verified snapshot read-only and uses the staged
image. Its only published port is on the GPU host's IPv4 loopback.

```bash
umask 077
key_file=$(mktemp /var/tmp/hodai-qad-key.XXXXXXXX)
openssl rand -hex 32 >"$key_file"
ssh -T "$gpu_host" "cd '$remote_repo' && exec evals/runtimes/qad-sglang serve /var/tmp/hodai-qad-hf '$gpu_uuid'" <"$key_file"
```

On the eval client in another terminal, open a loopback SSH forward. Keep
it open for the run.

```bash
ssh -NT -o ExitOnForwardFailure=yes -L 127.0.0.1:30000:127.0.0.1:30000 "$gpu_host"
```

When the server is ready, run the check from the client checkout with
`key_file` pointing to the file created above. It tests health, bearer
authentication, model ID, context, and an OpenAI chat response with a
parsed tool call. The server parses the call. The eval client is
responsible for executing tools.

```bash
evals/runtimes/qad-sglang check <"$key_file"
```

Use the [worker eval](../README.md) with the exact runtime pins. Run from
the client checkout and set `sources`, `output`, `pi`, and `node` as
described there. The command passes the key via the process environment.

```bash
HODAI_WORKER_API_KEY="$(cat -- "$key_file")" python3 evals/worker_eval.py \
  --sources "$sources" --output "$output" --pi "$pi" --node "$node" \
  --base-url http://127.0.0.1:30000/v1 \
  --model nvidia/Qwen3.8-27B-NVFP4-QAD@cd46ab575a5a687f0bc3e54251016fc2cc1a6aef \
  --model-revision cd46ab575a5a687f0bc3e54251016fc2cc1a6aef \
  --engine-revision sha256:f7876bef696ccf9cf75a2bf7ccb82970f5fac577f082fb8ca95c9a59d2160eb5
```

SGLang includes resolved configuration and the API key in authenticated
`/server_info` responses. Keep that endpoint out of run evidence.
[SGLang server info](https://github.com/sgl-project/sglang/blob/297e54fd105e974cdf401e5b4d20253a22c16f90/python/sglang/srt/entrypoints/http_server.py#L863-L892).

On the GPU host, retain the configured image digest and port mapping
alongside the staging verification and check result. The model name is
an API identifier. The staged-file check and image digest establish the
artifacts behind it.

```bash
docker inspect --format '{{.Config.Image}}' hodai-qad-eval
docker port hodai-qad-eval 30000/tcp
```

Record cold start time, peak VRAM, and whether the worker receives streamed
reasoning and parsed tool calls and can continue after a tool result. Save
request sizes, generated tokens, failures, and timing with the task results.

## Stop

Stop the container on the GPU host even if the launch SSH session has
disconnected. The launch script removes its temporary key config on exit.
Close the client SSH forward with Ctrl-C, then remove the client key file.

```bash
ssh "$gpu_host" 'docker stop hodai-qad-eval'
rm -f -- "$key_file"
```
