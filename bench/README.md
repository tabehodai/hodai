# bench

Agent-shaped load generator and sweep configs for benchmark day: 300-500
concurrent streams, think-act-wait loops (~30% decode duty), 20:1
prefill:decode, 16k/48k/128k/700k contexts, cold and warm cache, tier
eviction, recovery. Acceptance criteria: docs/design/cohort.md section 11
plus the review's item 5 list. Dated results land in results/.

## Member gateway smoke test

Use Python 3.10 or later. Set `HODAI_API_KEY` in your environment to a member
key. Pass the full Chat Completions URL and the model ID the gateway serves.

```sh
python3 bench/member_smoke.py \
  --endpoint https://gateway.example/v1/chat/completions \
  --model served-model
```

The test makes two streamed requests. It reconstructs a call to the local
fixture tool, sends a fresh result with the same tool call ID, and checks the
model's final text against that result. Each request caps generation at 256
tokens and has a 30-second network inactivity timeout. Remote endpoints
require HTTPS. The client permits HTTP on numeric loopback addresses and
rejects redirects.

A pass verifies this Chat Completions exchange for the chosen endpoint, member
key, and model. Validate any coding client separately by running the intended
workflow through that client.

Run the local tests without a gateway or member key.

```sh
python3 -B -m unittest discover -s bench -p test_member_smoke.py
```
