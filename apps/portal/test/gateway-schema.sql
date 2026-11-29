-- Columns read by the adapter, plus sentinel-bearing fields it must never read.
CREATE TABLE public."LiteLLM_UserTable" (
  user_id text PRIMARY KEY,
  user_role text,
  models text[],
  max_parallel_requests integer,
  rpm_limit bigint,
  tpm_limit bigint
);

CREATE TABLE public."LiteLLM_VerificationToken" (
  token text PRIMARY KEY,
  user_id text,
  key_alias text,
  metadata jsonb,
  models text[],
  allowed_routes text[],
  expires timestamp(3),
  blocked boolean,
  max_parallel_requests integer,
  rpm_limit bigint,
  tpm_limit bigint
);

CREATE TABLE public."LiteLLM_SpendLogs" (
  request_id text PRIMARY KEY,
  api_key text,
  call_type text,
  "startTime" timestamp(3),
  prompt_tokens integer,
  completion_tokens integer,
  messages jsonb,
  response jsonb
);
