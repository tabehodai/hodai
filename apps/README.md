# Apps

[`apps/site`](site/) serves the static tabehodai landing page.
[`apps/portal`](portal/) is the self-hosted Next.js portal for the inference
pilot. Members check their usage, key limits, and model availability.
Operators use the private console to check membership and use the gateway
host's CLI to issue and revoke keys. The pilot uses the existing LiteLLM
gateway and PostgreSQL instance.

See the [portal runbook](portal/README.md) for hosting, local verification,
and cohort operations.
