-- Run as the DBA against the existing inference gateway database.
\set ON_ERROR_STOP on

BEGIN;
SET LOCAL lock_timeout = '5s';

DO $roles$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'tabehodai_portal_reader') THEN
    CREATE ROLE tabehodai_portal_reader NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'tabehodai_portal_member') THEN
    CREATE ROLE tabehodai_portal_member NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'tabehodai_portal_operator') THEN
    CREATE ROLE tabehodai_portal_operator NOLOGIN;
  END IF;
END;
$roles$;

ALTER ROLE tabehodai_portal_member IN DATABASE :"DBNAME" SET log_parameter_max_length = 0;
ALTER ROLE tabehodai_portal_member IN DATABASE :"DBNAME" SET log_parameter_max_length_on_error = 0;

CREATE SCHEMA IF NOT EXISTS tabehodai_portal AUTHORIZATION tabehodai_portal_reader;
REVOKE ALL ON SCHEMA tabehodai_portal FROM PUBLIC;
GRANT USAGE ON SCHEMA tabehodai_portal TO tabehodai_portal_member, tabehodai_portal_operator;
GRANT CONNECT ON DATABASE :"DBNAME" TO tabehodai_portal_member, tabehodai_portal_operator;

GRANT USAGE ON SCHEMA public TO tabehodai_portal_reader;
GRANT SELECT (user_id, user_role, models, rpm_limit, tpm_limit)
  ON public."LiteLLM_UserTable" TO tabehodai_portal_reader;
GRANT SELECT (token, user_id, key_alias, metadata, models, allowed_routes, expires, blocked,
              max_parallel_requests, rpm_limit, tpm_limit)
  ON public."LiteLLM_VerificationToken" TO tabehodai_portal_reader;
GRANT SELECT (api_key, call_type, "startTime", prompt_tokens, completion_tokens)
  ON public."LiteLLM_SpendLogs" TO tabehodai_portal_reader;

SET LOCAL ROLE tabehodai_portal_reader;

-- A revoked key disappears, while the underlying internal user stays.
CREATE OR REPLACE VIEW tabehodai_portal.pilot_keys AS
SELECT
  owner.slug,
  k.token,
  k.max_parallel_requests AS parallel_requests,
  LEAST(u.rpm_limit, k.rpm_limit) AS requests_per_minute,
  LEAST(u.tpm_limit, k.tpm_limit) AS tokens_per_minute
FROM public."LiteLLM_UserTable" u
CROSS JOIN LATERAL (
  SELECT CASE WHEN u.user_id LIKE 'inference-friend-%' THEN substring(u.user_id FROM 18)
         ELSE substring(u.user_id FROM 11) END AS slug
) owner
LEFT JOIN public."LiteLLM_VerificationToken" k
  ON k.user_id = u.user_id
 AND k.key_alias = u.user_id
 AND k.metadata = jsonb_build_object('owner', owner.slug, 'purpose', 'inference')
 AND k.models = ARRAY['swift-flash-next']
 AND k.allowed_routes @> ARRAY['/v1/models', '/models', '/v1/chat/completions', '/chat/completions']
 AND cardinality(k.allowed_routes) = 4
 AND k.blocked IS NOT TRUE
 AND (k.expires IS NULL OR k.expires > (statement_timestamp() AT TIME ZONE 'UTC'))
WHERE u.user_role = 'internal_user'
  AND u.models = ARRAY['swift-flash-next']
  AND (u.user_id = 'inference-eric' OR (
    u.user_id ~ '^inference-friend-[a-z0-9][a-z0-9_-]{0,31}$'
    AND owner.slug NOT IN ('eric', 'owner', 'admin')
  ));

CREATE OR REPLACE FUNCTION tabehodai_portal.member_snapshot(key_hash text)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $member$
  SELECT jsonb_build_object(
    'member', k.slug,
    'parallelRequests', k.parallel_requests::text,
    'requestsPerMinute', k.requests_per_minute::text,
    'tokensPerMinute', k.tokens_per_minute::text,
    'calls', usage.calls::text,
    'inputTokens', usage.input_tokens::text,
    'outputTokens', usage.output_tokens::text
  )
  FROM tabehodai_portal.pilot_keys k
  CROSS JOIN LATERAL (
    SELECT count(*) AS calls,
           coalesce(sum(s.prompt_tokens), 0) AS input_tokens,
           coalesce(sum(s.completion_tokens), 0) AS output_tokens
    FROM public."LiteLLM_SpendLogs" s
    WHERE s.api_key = k.token
      AND s.call_type IN ('completion', 'acompletion')
      AND s."startTime" >= date_trunc('day', statement_timestamp() AT TIME ZONE 'UTC') - interval '6 days'
      AND s."startTime" <= (statement_timestamp() AT TIME ZONE 'UTC')
  ) usage
  WHERE k.token = key_hash AND key_hash ~ '^[0-9a-f]{64}$'
$member$;

CREATE OR REPLACE FUNCTION tabehodai_portal.pilot_roster()
RETURNS TABLE(member text, active_key boolean)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $roster$
  SELECT k.slug, bool_or(k.token IS NOT NULL)
  FROM tabehodai_portal.pilot_keys k
  GROUP BY k.slug
  ORDER BY k.slug
$roster$;

REVOKE ALL ON tabehodai_portal.pilot_keys FROM PUBLIC, tabehodai_portal_member, tabehodai_portal_operator;
REVOKE ALL ON FUNCTION tabehodai_portal.member_snapshot(text) FROM PUBLIC, tabehodai_portal_operator;
REVOKE ALL ON FUNCTION tabehodai_portal.pilot_roster() FROM PUBLIC, tabehodai_portal_member;
GRANT EXECUTE ON FUNCTION tabehodai_portal.member_snapshot(text) TO tabehodai_portal_member;
GRANT EXECUTE ON FUNCTION tabehodai_portal.pilot_roster() TO tabehodai_portal_operator;

COMMIT;
