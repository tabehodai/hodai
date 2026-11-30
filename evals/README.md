# Worker eval

Run the same three implementation briefs against Qwen3.8-27B and Qwen3.6-27B for [ADR 003](../docs/decisions/003-worker-repoint.md). The briefs in [cases.json](cases.json) describe fixes that landed in public Nenpi and ptpsim pull requests. They pin the first parent, reference fix, source file, and test entry point for each case.

| Case | Work | Source |
| --- | --- | --- |
| `nenpi-export-coverage` | Keep native accounting moving across accounts when classification work or source data is incomplete. | [Nenpi PR 47](https://github.com/epsalmond/nenpi/pull/47) |
| `nenpi-resumed-rollouts` | Include recent events in older rollouts and report cumulative attributed drain alongside peak use. | [Nenpi PR 42](https://github.com/epsalmond/nenpi/pull/42) |
| `ptpsim-pr-docs-base` | Use the tested merge checkout when choosing the docs comparison base. | [ptpsim PR 589](https://github.com/epsalmond/ptpsim/pull/589) |

## Verify the cases

Use x86-64 Linux with Python 3.12, Git, ripgrep, Bubblewrap with user namespaces enabled, and a running systemd user manager with cgroup v2 memory, CPU, and task controllers. Put local clones of `epsalmond/nenpi` and `epsalmond/ptpsim` under the same parent directory, with the pinned commit objects available. The runner reads Git objects from those clones without network access or checkout changes.

```bash
python3 evals/worker_eval.py --sources "$HOME/git" --controls \
  --output /var/tmp/hodai-worker-controls
```

Each control runs the same tests on the parent and on the reference source file. The parent should fail the pinned regressions and the reference should pass. The runner exits nonzero if a control fails.

## Run a model

Use the Node binary and Pi npm CLI from a trusted local install. The runner was tested with Node 24.13.0 and Pi 0.84.2. The endpoint must stream OpenAI Chat Completions tool calls and return the exact served model ID in its response. Supply a trusted endpoint that serves the pinned artifact without fallback. The runner records the operator-supplied model and engine revisions and checks the response model ID. For an authenticated endpoint, set `HODAI_WORKER_API_KEY` in the runner's environment.

```bash
python3 evals/worker_eval.py --sources "$HOME/git" \
  --base-url http://127.0.0.1:30000/v1 --model "$SERVED_MODEL_ID" \
  --model-revision "$MODEL_REVISION" --engine-revision "$ENGINE_REVISION" \
  --node "$NODE_BINARY" --pi "$PI_CLI" --output /var/tmp/hodai-worker-candidate
```

Omit `--case` to run all three cases. `--case` can be repeated to run a subset. Use a new output directory for every run and the same client, endpoint settings, and budgets for both models. Each case gets 600 seconds by default, at most 24 inference requests, and at most 4,096 generated tokens per request. Pi uses a 32K context and thinking is off. Each check has 90 seconds in a separate transient user service. Its whole process tree gets 512 MiB of memory, zero swap, a one-CPU quota, and up to 32 tasks. The grader verifies the kernel limits before it starts. The runner aborts before inference if it cannot verify those limits on the host.

Pi receives an isolated snapshot and can inspect files and edit the named source file. It has no shell tool. A loopback proxy forwards to one endpoint with the requested model ID and holds the bearer key outside Pi. The grader copies the changed source into a fresh snapshot with the reference tests and runs those tests in an offline sandbox. Added CLI checks cover the docs merge-base output and the terminal drain display. A pass requires a completed agent run, an actual source edit, a successful test exit, and a terminal unittest summary with the pinned count and a plain `OK`. Skipped tests and incomplete summaries fail the check. The runner exits nonzero if any selected case fails.

`summary.json` records provenance, outcomes, timings, and the token counts Pi reported. Each case directory also holds the patch, private Pi trace, and check output. A pass is provisional because the edited source shares the test process and can influence its output. Review each candidate patch alongside the test output before reporting worker quality or changing worker routing. Keep the evidence directories private.

## Test the client and grader locally

A synthetic loopback endpoint exercises real Pi tool calls. It checks that a tool edit can pass the grader, that attempts to read host or Git files and overwrite tests fail, that a prose response or an edit that exits before the tests earns no pass, and that the grader runs with the recorded cgroup limits.

```bash
HODAI_TEST_SOURCES="$HOME/git" HODAI_TEST_NODE="$NODE_BINARY" HODAI_TEST_PI="$PI_CLI" \
  python3 -B evals/test_worker_eval.py -v
```
