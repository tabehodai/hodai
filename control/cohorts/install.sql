-- Install as the database administrator. Configure the offer separately.
\set ON_ERROR_STOP on

BEGIN;
SET LOCAL lock_timeout = '5s';

DO $roles$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'tabehodai_cohort_owner') THEN
    CREATE ROLE tabehodai_cohort_owner NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'tabehodai_cohort_web') THEN
    CREATE ROLE tabehodai_cohort_web NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'tabehodai_cohort_worker') THEN
    CREATE ROLE tabehodai_cohort_worker NOLOGIN;
  END IF;
END;
$roles$;

CREATE SCHEMA IF NOT EXISTS tabehodai_cohort AUTHORIZATION tabehodai_cohort_owner;
REVOKE ALL ON SCHEMA tabehodai_cohort FROM PUBLIC;
GRANT USAGE ON SCHEMA tabehodai_cohort TO tabehodai_cohort_web, tabehodai_cohort_worker;

SET LOCAL ROLE tabehodai_cohort_owner;
SET LOCAL search_path = tabehodai_cohort, pg_catalog, pg_temp;
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

CREATE TABLE IF NOT EXISTS organizer_accounts (
  owner_id text PRIMARY KEY CHECK (owner_id COLLATE "C" ~ '^acct-[0-9a-f]{26}$'),
  handle text NOT NULL UNIQUE CHECK (
    handle COLLATE "C" ~ '^[a-z0-9][a-z0-9_-]{2,31}$' AND handle NOT LIKE 'acct-%'
  ),
  password_hash text NOT NULL CHECK (password_hash COLLATE "C" ~ '^scrypt-v1\.[0-9a-f]{32}\.[0-9a-f]{64}$')
);

CREATE TABLE IF NOT EXISTS offer (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  model text NOT NULL CHECK (model = 'swift-flash-next-cohort'),
  duration_options_seconds integer[] NOT NULL CHECK (
    cardinality(duration_options_seconds) BETWEEN 1 AND 24
    AND array_ndims(duration_options_seconds) = 1
    AND array_position(duration_options_seconds, NULL) IS NULL
    AND 1 <= ALL(duration_options_seconds)
    AND 2592000 >= ALL(duration_options_seconds)
  ),
  max_members integer NOT NULL CHECK (max_members BETWEEN 1 AND 4),
  max_concurrency integer NOT NULL CHECK (max_concurrency BETWEEN 1 AND 4),
  join_window_seconds integer NOT NULL CHECK (join_window_seconds BETWEEN 1 AND 2592000)
);

CREATE TABLE IF NOT EXISTS cohorts (
  id uuid PRIMARY KEY,
  owner_id text NOT NULL,
  model text NOT NULL,
  duration_seconds integer NOT NULL,
  member_count integer NOT NULL,
  concurrency integer NOT NULL,
  invite_hash text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL,
  join_expires_at timestamptz NOT NULL,
  starts_at timestamptz,
  expires_at timestamptz,
  failure_code text,
  state text NOT NULL DEFAULT 'open'
    CHECK (state IN ('open', 'queued', 'starting', 'active', 'ending', 'ended', 'failed'))
);

-- Cohorts from the configured pilot retain their existing activation behavior.
ALTER TABLE cohorts ADD COLUMN IF NOT EXISTS funding_approved boolean NOT NULL DEFAULT true
  CHECK (funding_approved OR state = 'open');
-- Earlier configured-pilot writers omit this column after a release rollback.
ALTER TABLE cohorts ALTER COLUMN funding_approved SET DEFAULT true;

CREATE INDEX IF NOT EXISTS cohorts_owner_idx ON cohorts (owner_id, created_at DESC);

CREATE TABLE IF NOT EXISTS members (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cohort_id uuid NOT NULL REFERENCES cohorts,
  email text NOT NULL,
  receipt_hash text NOT NULL UNIQUE,
  verification_hash text UNIQUE,
  joined_at timestamptz NOT NULL,
  confirmed_at timestamptz,
  claim_hash text UNIQUE,
  credential text,
  claimed_at timestamptz,
  UNIQUE (cohort_id, email),
  UNIQUE (cohort_id, id)
);

CREATE TABLE IF NOT EXISTS cohort_peak_plans (
  cohort_id uuid PRIMARY KEY REFERENCES cohorts ON DELETE CASCADE,
  time_zone text NOT NULL,
  chosen_at timestamptz
);

CREATE TABLE IF NOT EXISTS cohort_peak_windows (
  cohort_id uuid NOT NULL REFERENCES cohort_peak_plans ON DELETE CASCADE,
  window_id integer NOT NULL CHECK (window_id BETWEEN 1 AND 4),
  weekday integer NOT NULL CHECK (weekday BETWEEN 1 AND 7),
  start_minute integer NOT NULL CHECK (start_minute BETWEEN 0 AND 1439),
  end_minute integer NOT NULL CHECK (end_minute BETWEEN 0 AND 1439 AND end_minute <> start_minute),
  chosen boolean NOT NULL DEFAULT false,
  PRIMARY KEY (cohort_id, window_id),
  UNIQUE (cohort_id, weekday, start_minute, end_minute)
);

CREATE TABLE IF NOT EXISTS cohort_peak_votes (
  cohort_id uuid NOT NULL,
  member_id uuid NOT NULL,
  window_id integer NOT NULL,
  PRIMARY KEY (cohort_id, member_id, window_id),
  FOREIGN KEY (cohort_id, member_id) REFERENCES members (cohort_id, id) ON DELETE CASCADE,
  FOREIGN KEY (cohort_id, window_id) REFERENCES cohort_peak_windows ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS cohort_commitment_plans (
  cohort_id uuid PRIMARY KEY REFERENCES cohorts ON DELETE CASCADE,
  plan_id uuid UNIQUE NOT NULL DEFAULT gen_random_uuid(),
  published_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  input_hash bytea NOT NULL
);

CREATE TABLE IF NOT EXISTS cohort_commitment_tiers (
  cohort_id uuid NOT NULL REFERENCES cohort_commitment_plans ON DELETE CASCADE,
  tier_id integer NOT NULL CHECK (tier_id BETWEEN 1 AND 8),
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 48 AND name !~ '[[:cntrl:]]'),
  spots integer NOT NULL CHECK (spots > 0),
  off_peak_requests integer NOT NULL CHECK (off_peak_requests >= 0),
  peak_requests integer NOT NULL CHECK (peak_requests >= 0),
  peak_window_ids integer[] NOT NULL,
  PRIMARY KEY (cohort_id, tier_id),
  CHECK (off_peak_requests > 0 OR peak_requests > 0),
  CHECK ((off_peak_requests = peak_requests) = (cardinality(peak_window_ids) = 0))
);

-- A receipt acknowledges a tier request independently of roster deduplication or allocation.
CREATE TABLE IF NOT EXISTS cohort_commitment_requests (
  receipt_hash text PRIMARY KEY CHECK (receipt_hash ~ '^[0-9a-f]{64}$'),
  cohort_id uuid NOT NULL,
  tier_id integer NOT NULL,
  FOREIGN KEY (cohort_id, tier_id) REFERENCES cohort_commitment_tiers ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS cohort_commitment_request_tier_idx
  ON cohort_commitment_requests (cohort_id, tier_id);

CREATE TABLE IF NOT EXISTS cohort_commitment_enrollments (
  cohort_id uuid NOT NULL,
  member_id uuid NOT NULL,
  tier_id integer NOT NULL,
  PRIMARY KEY (cohort_id, member_id),
  FOREIGN KEY (cohort_id, member_id) REFERENCES members (cohort_id, id) ON DELETE CASCADE,
  FOREIGN KEY (cohort_id, tier_id) REFERENCES cohort_commitment_tiers ON DELETE CASCADE
);

ALTER TABLE cohort_commitment_enrollments ADD COLUMN IF NOT EXISTS verified_at timestamptz;

CREATE INDEX IF NOT EXISTS cohort_commitment_enrollment_tier_idx
  ON cohort_commitment_enrollments (cohort_id, tier_id);

-- This operator-controlled row keeps authored service separate from the
-- legacy funding flag, including while an older release is installed.
CREATE TABLE IF NOT EXISTS cohort_commitment_service (
  cohort_id uuid PRIMARY KEY REFERENCES cohort_commitment_plans (cohort_id),
  prepared_at timestamptz NOT NULL,
  verification_until timestamptz NOT NULL,
  state text NOT NULL DEFAULT 'verifying'
    CHECK (state IN ('verifying', 'queued', 'starting', 'active', 'ending', 'ended', 'failed')),
  sponsor_reference text,
  approval jsonb,
  starts_at timestamptz,
  access_until timestamptz,
  CHECK (isfinite(verification_until) AND verification_until > prepared_at
    AND verification_until <= prepared_at + interval '24 hours'),
  CHECK ((state = 'verifying') = (approval IS NULL)),
  CHECK ((approval IS NULL) = (sponsor_reference IS NULL)),
  CHECK ((approval IS NULL) = (access_until IS NULL))
);

-- Retain the former input table for existing installations and release rollback.
CREATE TABLE IF NOT EXISTS stripe_test_prices (
  duration_seconds integer PRIMARY KEY CHECK (duration_seconds BETWEEN 1 AND 2592000),
  currency text NOT NULL CHECK (currency IN ('usd', 'eur', 'gbp')),
  amount_minor integer NOT NULL CHECK (amount_minor BETWEEN 50 AND 99999999)
);

CREATE TABLE IF NOT EXISTS stripe_test_runpod_quotes (
  model text NOT NULL CHECK (model COLLATE "C" ~ '^[a-zA-Z0-9_.:/-]{1,128}$'),
  duration_seconds integer NOT NULL CHECK (duration_seconds BETWEEN 1 AND 2592000),
  gpu_model text NOT NULL CHECK (length(btrim(gpu_model)) BETWEEN 1 AND 120),
  gpu_count integer NOT NULL CHECK (gpu_count > 0),
  startup_seconds integer NOT NULL CHECK (startup_seconds BETWEEN 0 AND 2592000),
  teardown_seconds integer NOT NULL CHECK (teardown_seconds BETWEEN 0 AND 2592000),
  runpod_total_micros bigint NOT NULL CHECK (runpod_total_micros BETWEEN 1 AND 9999999999999),
  source text NOT NULL CHECK (length(btrim(source)) BETWEEN 1 AND 500),
  quoted_at timestamptz NOT NULL CHECK (isfinite(quoted_at)),
  expires_at timestamptz NOT NULL CHECK (isfinite(expires_at) AND expires_at > quoted_at),
  markup_bps integer NOT NULL CHECK (markup_bps >= 0),
  stripe_fee_bps integer NOT NULL CHECK (stripe_fee_bps BETWEEN 0 AND 9999),
  stripe_fee_fixed_minor integer NOT NULL CHECK (stripe_fee_fixed_minor >= 0),
  PRIMARY KEY (model, duration_seconds)
);

-- Snapshot the selected offer so a price change only affects new cohorts.
CREATE TABLE IF NOT EXISTS stripe_test_cohorts (
  cohort_id uuid PRIMARY KEY REFERENCES cohorts,
  currency text NOT NULL CHECK (currency IN ('usd', 'eur', 'gbp')),
  amount_minor integer NOT NULL CHECK (amount_minor BETWEEN 50 AND 99999999)
);
ALTER TABLE stripe_test_cohorts ADD COLUMN IF NOT EXISTS quote jsonb
  CHECK (quote IS NULL OR currency = 'usd');

CREATE TABLE IF NOT EXISTS jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cohort_id uuid NOT NULL REFERENCES cohorts,
  member_id uuid,
  kind text NOT NULL CHECK (kind IN ('confirm', 'activate', 'notify', 'teardown')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  available_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  valid_until timestamptz,
  submitted_at timestamptz,
  runner_allowance_id uuid,
  probe_pod_id text,
  probe_access_until timestamptz,
  worker_id text,
  lease_token uuid,
  lease_until timestamptz,
  attempts integer NOT NULL DEFAULT 0,
  last_code text,
  hold_at timestamptz,
  completed_at timestamptz,
  FOREIGN KEY (cohort_id, member_id) REFERENCES members (cohort_id, id),
  CHECK ((member_id IS NOT NULL) = (kind IN ('confirm', 'notify'))),
  CHECK ((probe_pod_id IS NULL) = (probe_access_until IS NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS jobs_cohort_unique
  ON jobs (cohort_id, kind) WHERE member_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS jobs_member_unique
  ON jobs (member_id, kind) WHERE member_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS jobs_available_idx
  ON jobs (available_at) WHERE completed_at IS NULL AND hold_at IS NULL;
CREATE INDEX IF NOT EXISTS jobs_cohort_idx ON jobs (cohort_id);

-- Older join_cohort functions may be reinstalled after an application rollback.
CREATE OR REPLACE FUNCTION guard_confirmation_job()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, tabehodai_cohort, pg_temp
AS $body$
BEGIN
  IF EXISTS (SELECT FROM cohorts WHERE id = NEW.cohort_id AND NOT funding_approved)
     AND NOT EXISTS (
       SELECT FROM cohort_commitment_service s
       JOIN cohort_commitment_enrollments e ON e.cohort_id = s.cohort_id
       WHERE s.cohort_id = NEW.cohort_id AND e.member_id = NEW.member_id
         AND s.verification_until > clock_timestamp() AND NEW.valid_until = s.verification_until
     ) THEN
    RETURN NULL;
  END IF;
  RETURN NEW;
END
$body$;

CREATE OR REPLACE TRIGGER guard_confirmation_job
BEFORE INSERT ON jobs
FOR EACH ROW WHEN (NEW.kind = 'confirm')
EXECUTE FUNCTION guard_confirmation_job();

CREATE TABLE IF NOT EXISTS capacity (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  cohort_id uuid REFERENCES cohorts
);
INSERT INTO capacity DEFAULT VALUES ON CONFLICT DO NOTHING;

CREATE OR REPLACE FUNCTION create_organizer_account(text, text, text)
RETURNS boolean LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, tabehodai_cohort, pg_temp
AS $body$
  WITH inserted AS (
    INSERT INTO organizer_accounts (owner_id, handle, password_hash)
    SELECT $1, $2, $3 WHERE NOT EXISTS (SELECT FROM cohorts WHERE owner_id = $1)
    ON CONFLICT DO NOTHING
    RETURNING owner_id
  )
  SELECT EXISTS (SELECT FROM inserted)
$body$;

CREATE OR REPLACE FUNCTION organizer_account_credentials(text)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, tabehodai_cohort, pg_temp
AS $body$
  SELECT jsonb_build_object('ownerId', owner_id, 'passwordHash', password_hash)
  FROM organizer_accounts WHERE handle = $1
$body$;

CREATE OR REPLACE FUNCTION organizer_account_handle(text)
RETURNS text LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, tabehodai_cohort, pg_temp
AS $body$
  SELECT handle FROM organizer_accounts WHERE owner_id = $1
$body$;

CREATE OR REPLACE FUNCTION valid_hash(input text)
RETURNS boolean LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$ SELECT coalesce(input ~ '^[0-9a-f]{64}$', false) $$;

CREATE OR REPLACE FUNCTION valid_code(input text)
RETURNS boolean LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$ SELECT coalesce(input ~ '^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$', false) $$;

CREATE TABLE IF NOT EXISTS stripe_test_checkouts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cohort_id uuid NOT NULL REFERENCES stripe_test_cohorts (cohort_id),
  member_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid', 'expired')),
  session_id text UNIQUE CHECK (session_id ~ '^cs_test_[a-zA-Z0-9_]{1,128}$'),
  settled_event_id text UNIQUE CHECK (settled_event_id ~ '^evt_[a-zA-Z0-9_]{1,128}$'),
  expires_at timestamptz NOT NULL,
  return_url text NOT NULL,
  FOREIGN KEY (cohort_id, member_id) REFERENCES members (cohort_id, id),
  CHECK (status <> 'paid' OR (session_id IS NOT NULL AND settled_event_id IS NOT NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS stripe_test_checkouts_member_open_idx
  ON stripe_test_checkouts (member_id) WHERE status IN ('pending', 'paid');
CREATE INDEX IF NOT EXISTS stripe_test_checkouts_cohort_open_idx
  ON stripe_test_checkouts (cohort_id) WHERE status IN ('pending', 'paid');

CREATE OR REPLACE FUNCTION stripe_test_checkout_view(a stripe_test_checkouts)
RETURNS jsonb LANGUAGE sql
SET search_path = pg_catalog, tabehodai_cohort, pg_temp
AS $body$
  SELECT jsonb_build_object(
    'id', a.id, 'cohortId', a.cohort_id, 'memberId', a.member_id,
    'amountMinor', p.amount_minor, 'currency', p.currency, 'sessionId', a.session_id,
    'expiresAt', extract(epoch FROM a.expires_at)::bigint, 'returnUrl', a.return_url
  )
  FROM stripe_test_cohorts p WHERE p.cohort_id = a.cohort_id
$body$;

CREATE OR REPLACE FUNCTION reserve_stripe_test_checkout(text, text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, tabehodai_cohort, pg_temp
AS $body$
DECLARE
  c cohorts%ROWTYPE;
  m members%ROWTYPE;
  a stripe_test_checkouts%ROWTYPE;
  checked_at timestamptz;
  deadline timestamptz;
BEGIN
  SELECT * INTO m FROM members WHERE valid_hash($1) AND receipt_hash = $1;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'TH404', MESSAGE = 'Signup unavailable';
  END IF;
  IF $2 IS NULL OR length($2) > 2048 OR $2 !~ '^https?://[^[:space:]]+$' THEN
    RAISE EXCEPTION USING ERRCODE = 'TH400', MESSAGE = 'Invalid checkout return URL';
  END IF;

  -- Serialize changes to seat occupancy, including expiry and retries.
  SELECT * INTO c FROM cohorts WHERE id = m.cohort_id FOR UPDATE;
  checked_at := clock_timestamp();
  IF c.funding_approved OR NOT EXISTS (SELECT FROM stripe_test_cohorts WHERE cohort_id = c.id) THEN
    RAISE EXCEPTION USING ERRCODE = 'TH404', MESSAGE = 'Checkout unavailable';
  END IF;

  -- Stripe requires 30 minutes to create a Session. Leave room for the API call.
  -- A bound Session stays reserved until Stripe reports its terminal state.
  UPDATE stripe_test_checkouts SET status = 'expired'
  WHERE cohort_id = c.id AND status = 'pending' AND session_id IS NULL
    AND expires_at <= checked_at + interval '31 minutes';

  SELECT * INTO a FROM stripe_test_checkouts WHERE member_id = m.id AND status IN ('pending', 'paid');
  IF FOUND THEN
    IF a.status = 'paid' THEN
      RAISE EXCEPTION USING ERRCODE = 'TH409', MESSAGE = 'Seat already paid';
    END IF;
    RETURN stripe_test_checkout_view(a);
  END IF;

  deadline := date_trunc('second', least(c.join_expires_at, checked_at + interval '40 minutes'));
  IF c.state <> 'open' OR deadline < checked_at + interval '32 minutes' THEN
    RAISE EXCEPTION USING ERRCODE = 'TH410', MESSAGE = 'Checkout signup window closed';
  END IF;
  IF (SELECT count(*) FROM stripe_test_checkouts WHERE cohort_id = c.id AND status IN ('pending', 'paid')) >= c.member_count THEN
    RAISE EXCEPTION USING ERRCODE = 'TH409', MESSAGE = 'Checkout seats unavailable';
  END IF;

  INSERT INTO stripe_test_checkouts (cohort_id, member_id, expires_at, return_url)
  VALUES (c.id, m.id, deadline, $2) RETURNING * INTO a;
  RETURN stripe_test_checkout_view(a);
END
$body$;

CREATE OR REPLACE FUNCTION find_stripe_test_checkout(text)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, tabehodai_cohort, pg_temp
AS $body$
  SELECT stripe_test_checkout_view(a)
  FROM stripe_test_checkouts a JOIN members m ON m.id = a.member_id
  WHERE valid_hash($1) AND m.receipt_hash = $1 AND a.status = 'pending'
$body$;

CREATE OR REPLACE FUNCTION bind_stripe_test_checkout(uuid, text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, tabehodai_cohort, pg_temp
AS $body$
BEGIN
  IF $2 IS NULL OR $2 !~ '^cs_test_[a-zA-Z0-9_]{1,128}$' THEN
    RETURN false;
  END IF;
  PERFORM id FROM cohorts
  WHERE id = (SELECT cohort_id FROM stripe_test_checkouts WHERE id = $1)
  FOR UPDATE;

  UPDATE stripe_test_checkouts SET session_id = $2
  WHERE id = $1 AND status = 'pending' AND (session_id IS NULL OR session_id = $2)
    AND expires_at > clock_timestamp();
  RETURN FOUND;
EXCEPTION WHEN unique_violation THEN
  RETURN false;
END
$body$;

CREATE OR REPLACE FUNCTION cancel_unbound_stripe_test_checkout(uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, tabehodai_cohort, pg_temp
AS $body$
BEGIN
  PERFORM id FROM cohorts
  WHERE id = (SELECT cohort_id FROM stripe_test_checkouts WHERE id = $1)
  FOR UPDATE;

  UPDATE stripe_test_checkouts SET status = 'expired'
  WHERE id = $1 AND status = 'pending' AND session_id IS NULL;
  RETURN FOUND;
END
$body$;

CREATE OR REPLACE FUNCTION settle_stripe_test_checkout(uuid, uuid, uuid, text, integer, text, text, text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, tabehodai_cohort, pg_temp
AS $body$
DECLARE
  a stripe_test_checkouts%ROWTYPE;
BEGIN
  IF $4 IS NULL OR $4 !~ '^cs_test_[a-zA-Z0-9_]{1,128}$'
     OR $7 IS NULL OR $7 NOT IN ('paid', 'expired')
     OR ($7 = 'paid' AND $8 IS NULL)
     OR ($8 IS NOT NULL AND $8 !~ '^evt_[a-zA-Z0-9_]{1,128}$') THEN
    RETURN false;
  END IF;

  PERFORM id FROM cohorts WHERE id = $2 FOR UPDATE;
  SELECT chk.* INTO a
  FROM stripe_test_checkouts chk JOIN stripe_test_cohorts p ON p.cohort_id = chk.cohort_id
  WHERE chk.id = $1 AND chk.cohort_id = $2 AND chk.member_id = $3 AND chk.session_id = $4
    AND p.amount_minor = $5 AND p.currency = $6;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  IF a.status <> 'pending' THEN
    RETURN true;
  END IF;

  UPDATE stripe_test_checkouts SET status = $7, settled_event_id = $8 WHERE id = a.id;
  RETURN true;
EXCEPTION WHEN unique_violation THEN
  RETURN false;
END
$body$;

GRANT EXECUTE ON FUNCTION
  reserve_stripe_test_checkout(text, text), find_stripe_test_checkout(text),
  bind_stripe_test_checkout(uuid, text), cancel_unbound_stripe_test_checkout(uuid),
  settle_stripe_test_checkout(uuid, uuid, uuid, text, integer, text, text, text)
TO tabehodai_cohort_web;

CREATE OR REPLACE FUNCTION stripe_test_member_status(uuid)
RETURNS text LANGUAGE sql
SET search_path = pg_catalog, tabehodai_cohort, pg_temp
AS $body$
  SELECT coalesce(
    (SELECT checkout.status FROM stripe_test_checkouts checkout
     WHERE checkout.member_id = $1 AND checkout.status IN ('pending', 'paid')),
    'available'
  )
$body$;

CREATE OR REPLACE FUNCTION recruiting_interest_limit(c cohorts)
RETURNS integer LANGUAGE sql STABLE
SET search_path = pg_catalog, tabehodai_cohort, pg_temp
AS $body$
  SELECT 50 WHERE NOT c.funding_approved
    AND NOT EXISTS (SELECT FROM stripe_test_cohorts WHERE cohort_id = c.id)
$body$;

CREATE OR REPLACE FUNCTION peak_window_occurrences(text, integer, integer, integer, timestamptz)
RETURNS TABLE(starts_at timestamptz, ends_at timestamptz) LANGUAGE sql STABLE
SET search_path = pg_catalog, tabehodai_cohort, pg_temp
AS $body$
  WITH today AS (
    SELECT ($5 AT TIME ZONE $1)::date AS local_date
  ), matching_days AS (
    SELECT local_date + (($2 - extract(isodow FROM local_date)::integer + 7) % 7) + 7 * week AS window_date
    FROM today CROSS JOIN generate_series(-1, 2) AS weeks(week)
  ), civil_times AS (
    SELECT window_date + make_interval(mins => $3) AS local_start,
           window_date + make_interval(mins => $4 + CASE WHEN $4 < $3 THEN 1440 ELSE 0 END) AS local_end
    FROM matching_days
  ), instants AS (
    SELECT local_start, local_end, local_start AT TIME ZONE $1 AS start_at, local_end AT TIME ZONE $1 AS end_at
    FROM civil_times
  )
  SELECT start_at, end_at FROM instants
  -- A nonexistent endpoint skips that week. PostgreSQL chooses the later
  -- instant for a repeated endpoint during the fall transition.
  WHERE end_at > start_at
    AND start_at AT TIME ZONE $1 = local_start AND end_at AT TIME ZONE $1 = local_end
$body$;

CREATE OR REPLACE FUNCTION next_peak_window(text, integer, integer, integer, timestamptz)
RETURNS TABLE(starts_at timestamptz, ends_at timestamptz) LANGUAGE sql STABLE
SET search_path = pg_catalog, tabehodai_cohort, pg_temp
AS $body$
  SELECT occurrence.starts_at, occurrence.ends_at
  FROM peak_window_occurrences($1, $2, $3, $4, $5) occurrence
  WHERE occurrence.starts_at >= $5 ORDER BY occurrence.starts_at LIMIT 1
$body$;

CREATE OR REPLACE FUNCTION peak_status(c cohorts, receipt_member uuid, include_totals boolean)
RETURNS jsonb LANGUAGE sql STABLE
SET search_path = pg_catalog, tabehodai_cohort, pg_temp
AS $body$
  SELECT jsonb_build_object('peakPlan', jsonb_build_object(
    'timeZone', plan.time_zone,
    'acceptingVotes', plan.chosen_at IS NULL AND c.join_expires_at > statement_timestamp(),
    'windows', (
      SELECT jsonb_agg(jsonb_build_object(
        'id', w.window_id, 'weekday', w.weekday, 'startMinute', w.start_minute, 'endMinute', w.end_minute,
        'chosen', w.chosen, 'nextStartAt', next.starts_at, 'nextEndAt', next.ends_at
      ) || CASE WHEN include_totals THEN jsonb_build_object('votes', (
        SELECT count(*) FROM cohort_peak_votes v WHERE v.cohort_id = c.id AND v.window_id = w.window_id
      )) ELSE '{}'::jsonb END ORDER BY w.window_id)
      FROM cohort_peak_windows w
      LEFT JOIN LATERAL next_peak_window(plan.time_zone, w.weekday, w.start_minute, w.end_minute, statement_timestamp()) next ON true
      WHERE w.cohort_id = c.id
    )
  ) || CASE WHEN receipt_member IS NOT NULL THEN jsonb_build_object('preferredWindowIds', ARRAY(
    SELECT v.window_id FROM cohort_peak_votes v
    WHERE v.cohort_id = c.id AND v.member_id = receipt_member ORDER BY v.window_id
  )) ELSE '{}'::jsonb END)
  FROM cohort_peak_plans plan WHERE plan.cohort_id = c.id AND recruiting_interest_limit(c) IS NOT NULL
$body$;

CREATE OR REPLACE FUNCTION commitment_tier_timing(t cohort_commitment_tiers, zone text, as_of timestamptz)
RETURNS jsonb LANGUAGE sql STABLE
SET search_path = pg_catalog, tabehodai_cohort, pg_temp
AS $body$
  WITH peak_periods AS (
    SELECT unnest(range_agg(tstzrange(o.starts_at, o.ends_at))) AS period
    FROM cohort_peak_windows w
    CROSS JOIN LATERAL peak_window_occurrences(zone, w.weekday, w.start_minute, w.end_minute, as_of) o
    WHERE w.cohort_id = t.cohort_id AND w.window_id = ANY(t.peak_window_ids)
  ), timing AS (
    SELECT
      (SELECT upper(period) FROM peak_periods WHERE period @> as_of) AS current_peak_end,
      (SELECT min(lower(period)) FROM peak_periods WHERE lower(period) > as_of) AS next_peak_start
  )
  SELECT jsonb_build_object(
    'plannedConcurrentRequestsNow', CASE WHEN current_peak_end IS NULL THEN t.off_peak_requests ELSE t.peak_requests END,
    'nextOpeningAt', CASE
      WHEN current_peak_end IS NULL AND t.off_peak_requests = 0 THEN next_peak_start
      WHEN current_peak_end IS NOT NULL AND t.peak_requests = 0 THEN current_peak_end
    END
  ) FROM timing
$body$;

CREATE OR REPLACE FUNCTION commitment_policy(c cohorts)
RETURNS jsonb LANGUAGE sql STABLE
SET search_path = pg_catalog, tabehodai_cohort, pg_temp
AS $body$
  SELECT jsonb_build_object(
    'schemaVersion', 1, 'planId', p.plan_id, 'timeZone', peak.time_zone,
    'windows', coalesce((SELECT jsonb_agg(jsonb_build_object(
      'id', w.window_id, 'weekday', w.weekday, 'startMinute', w.start_minute, 'endMinute', w.end_minute
    ) ORDER BY w.window_id) FROM cohort_peak_windows w WHERE w.cohort_id = c.id AND w.chosen AND EXISTS (
      SELECT FROM cohort_commitment_tiers t WHERE t.cohort_id = c.id AND w.window_id = ANY(t.peak_window_ids)
    )), '[]'::jsonb),
    'tiers', (SELECT jsonb_agg(jsonb_build_object(
      'id', t.tier_id, 'name', t.name, 'spots', t.spots, 'offPeakConcurrentRequests', t.off_peak_requests,
      'peakConcurrentRequests', t.peak_requests, 'peakWindowIds', t.peak_window_ids
    ) ORDER BY t.tier_id) FROM cohort_commitment_tiers t WHERE t.cohort_id = c.id)
  )
  FROM cohort_commitment_plans p LEFT JOIN cohort_peak_plans peak ON peak.cohort_id = p.cohort_id AND EXISTS (
    SELECT FROM cohort_commitment_tiers t WHERE t.cohort_id = c.id AND cardinality(t.peak_window_ids) > 0
  )
  WHERE p.cohort_id = c.id AND recruiting_interest_limit(c) IS NOT NULL
$body$;

CREATE OR REPLACE FUNCTION commitment_status(c cohorts, receipt_member uuid, include_totals boolean)
RETURNS jsonb LANGUAGE sql STABLE
SET search_path = pg_catalog, tabehodai_cohort, pg_temp
AS $body$
  WITH terms AS MATERIALIZED (SELECT commitment_policy(c) AS policy)
  SELECT jsonb_build_object('commitmentPlan', policy || jsonb_build_object(
    'status', 'proposed',
    'tiers', (SELECT jsonb_agg(entry || commitment_tier_timing(t, policy->>'timeZone', statement_timestamp())
      || CASE WHEN include_totals THEN jsonb_build_object('remainingSpots', t.spots - (
        SELECT count(*) FROM cohort_commitment_enrollments e WHERE e.cohort_id = c.id AND e.tier_id = t.tier_id
      ), 'requestsReceived', (
        SELECT count(*) FROM cohort_commitment_requests r JOIN members m
          ON m.cohort_id = r.cohort_id AND m.receipt_hash = r.receipt_hash
        WHERE r.cohort_id = c.id AND r.tier_id = t.tier_id
      )) ELSE '{}'::jsonb END ORDER BY t.tier_id)
      FROM jsonb_array_elements(policy->'tiers') entry
      JOIN cohort_commitment_tiers t ON t.cohort_id = c.id AND t.tier_id = (entry->>'id')::integer)
  )) || CASE WHEN receipt_member IS NOT NULL THEN jsonb_build_object('selectedCommitmentTierId', (
    SELECT r.tier_id FROM cohort_commitment_requests r JOIN members m ON m.receipt_hash = r.receipt_hash
    WHERE r.cohort_id = c.id AND m.cohort_id = c.id AND m.id = receipt_member
  )) ELSE '{}'::jsonb END
  FROM terms WHERE policy IS NOT NULL
$body$;

-- Database-owner export for operator review. Browser and worker roles have no
-- execute grant. An export supplies proposed terms and settled enrollments only.
CREATE OR REPLACE FUNCTION settled_commitment_candidate(text, uuid, uuid)
RETURNS jsonb LANGUAGE plpgsql VOLATILE
SET search_path = pg_catalog, tabehodai_cohort, pg_temp
AS $body$
DECLARE
  c cohorts%ROWTYPE;
  policy jsonb;
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RETURN NULL;
  END IF;
  SELECT * INTO c FROM cohorts WHERE owner_id = $1 AND id = $2 AND join_expires_at <= statement_timestamp()
  FOR SHARE;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  -- A writer may have acquired the cohort lock just before signup closed.
  -- Read terms and enrollments in fresh snapshots after that writer commits.
  policy := commitment_policy(c);
  IF (policy->>'planId')::uuid IS DISTINCT FROM $3 OR policy IS NULL THEN
    RETURN NULL;
  END IF;
  RETURN jsonb_build_object('owner', c.owner_id, 'requestId', c.id, 'plan', policy,
    'enrollments', (SELECT coalesce(jsonb_agg(jsonb_build_object('memberId', e.member_id, 'tierId', e.tier_id)
      ORDER BY e.member_id), '[]'::jsonb) FROM cohort_commitment_enrollments e WHERE e.cohort_id = c.id)
  );
END
$body$;

-- Operator-only preparation permits a friend to opt into confirmation after
-- recruiting ends. It creates no jobs and does not authorize model access.
CREATE OR REPLACE FUNCTION prepare_commitment_service(text, uuid, uuid, timestamptz)
RETURNS boolean LANGUAGE plpgsql VOLATILE
SET search_path = pg_catalog, tabehodai_cohort, pg_temp
AS $body$
DECLARE
  c cohorts%ROWTYPE;
  existing cohort_commitment_service%ROWTYPE;
  instant timestamptz;
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN RETURN false; END IF;
  SELECT * INTO c FROM cohorts WHERE owner_id = $1 AND id = $2 AND join_expires_at <= statement_timestamp()
    AND state = 'open' AND NOT funding_approved FOR UPDATE;
  IF NOT FOUND OR EXISTS (SELECT FROM stripe_test_cohorts WHERE cohort_id = c.id)
     OR NOT EXISTS (SELECT FROM cohort_commitment_plans WHERE cohort_id = c.id AND plan_id = $3)
  THEN RETURN false; END IF;
  SELECT * INTO existing FROM cohort_commitment_service WHERE cohort_id = c.id;
  IF FOUND THEN RETURN existing.verification_until IS NOT DISTINCT FROM $4; END IF;
  instant := clock_timestamp();
  IF $4 IS NULL OR NOT isfinite($4) OR $4 <= instant OR $4 > instant + interval '24 hours' THEN
    RETURN false;
  END IF;
  INSERT INTO cohort_commitment_service (cohort_id, prepared_at, verification_until)
  VALUES (c.id, instant, $4);
  RETURN true;
END
$body$;

CREATE OR REPLACE FUNCTION verified_commitment_candidate(text, uuid, uuid)
RETURNS jsonb LANGUAGE plpgsql VOLATILE
SET search_path = pg_catalog, tabehodai_cohort, pg_temp
AS $body$
DECLARE
  candidate jsonb;
BEGIN
  candidate := settled_commitment_candidate($1, $2, $3);
  IF candidate IS NULL OR NOT EXISTS (SELECT FROM cohort_commitment_service
    WHERE cohort_id = $2 AND verification_until <= statement_timestamp())
  THEN RETURN NULL; END IF;
  -- Both confirmation and allocation take the cohort lock, so this fresh
  -- snapshot is the final, consented subset of the proposed enrollments.
  RETURN candidate || jsonb_build_object('enrollments', (
    SELECT coalesce(jsonb_agg(entry ORDER BY entry->>'memberId'), '[]'::jsonb)
    FROM jsonb_array_elements(candidate->'enrollments') entry
    JOIN cohort_commitment_enrollments e ON e.cohort_id = $2 AND e.member_id::text = entry->>'memberId'
    JOIN jobs j ON j.cohort_id = $2 AND j.member_id = e.member_id AND j.kind = 'confirm'
    JOIN cohort_commitment_service s ON s.cohort_id = $2
    WHERE e.verified_at < least(j.valid_until, s.verification_until)
  ));
END
$body$;

-- Operator records existing sponsor coverage and the separate protected
-- publisher approval. The worker will independently confirm the live lease.
CREATE OR REPLACE FUNCTION approve_commitment_service(text, uuid, jsonb, timestamptz, text)
RETURNS boolean LANGUAGE plpgsql VOLATILE
SET search_path = pg_catalog, tabehodai_cohort, pg_temp
AS $body$
DECLARE
  c cohorts%ROWTYPE;
  service cohort_commitment_service%ROWTYPE;
  candidate jsonb;
  plan_id uuid;
  allowance_id uuid;
  runner_expires_at timestamptz;
  instant timestamptz;
  measured integer;
  required numeric;
BEGIN
  IF jsonb_typeof($3) IS DISTINCT FROM 'object' OR jsonb_typeof($3->'capacity') IS DISTINCT FROM 'object'
  THEN RETURN false; END IF;
  IF current_setting('transaction_isolation') <> 'read committed'
     OR length($3::text) > 262144 OR $4 IS NULL OR NOT isfinite($4)
     OR $5 IS NULL OR $5 COLLATE "C" !~ '^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$'
     OR ($3 - ARRAY['schemaVersion','owner','requestId','allowanceId','podId','expiresAt','capacity','plan','enrollments']) <> '{}'::jsonb
     OR $3->'schemaVersion' IS DISTINCT FROM '1'::jsonb OR $3->'owner' IS DISTINCT FROM to_jsonb($1)
     OR $3->'requestId' IS DISTINCT FROM to_jsonb($2)
     OR coalesce($3->>'podId', '') !~ '^gpu-cohort-swift-[a-z0-9-]{1,64}$'
     OR coalesce($3->>'expiresAt', '') COLLATE "C" !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,3})?(Z|[+]00:00)$'
     OR NOT valid_hash($3->'capacity'->>'manifestSha256') OR NOT valid_hash($3->'capacity'->>'evidenceSha256')
     OR (($3->'capacity') - ARRAY['maxConcurrentRequests','manifestSha256','evidenceSha256']) <> '{}'::jsonb
     OR jsonb_typeof($3->'capacity'->'maxConcurrentRequests') IS DISTINCT FROM 'number'
  THEN RETURN false; END IF;

  BEGIN
    plan_id := ($3->'plan'->>'planId')::uuid;
    allowance_id := ($3->>'allowanceId')::uuid;
    runner_expires_at := ($3->>'expiresAt')::timestamptz;
    measured := ($3->'capacity'->>'maxConcurrentRequests')::integer;
  EXCEPTION WHEN invalid_text_representation OR invalid_datetime_format OR datetime_field_overflow OR numeric_value_out_of_range THEN
    RETURN false;
  END;
  IF plan_id IS NULL OR allowance_id IS NULL OR runner_expires_at IS NULL OR NOT isfinite(runner_expires_at)
     OR NOT coalesce(measured BETWEEN 1 AND 128, false) THEN RETURN false; END IF;

  SELECT * INTO c FROM cohorts WHERE owner_id = $1 AND id = $2 AND state = 'open' AND NOT funding_approved FOR UPDATE;
  IF NOT FOUND OR c.model <> 'swift-flash-next-cohort'
     OR EXISTS (SELECT FROM stripe_test_cohorts WHERE cohort_id = c.id) THEN RETURN false; END IF;
  SELECT * INTO service FROM cohort_commitment_service WHERE cohort_id = c.id FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  IF service.approval IS NOT NULL THEN
    RETURN (service.approval, service.access_until, service.sponsor_reference) = ($3, $4, $5);
  END IF;

  candidate := verified_commitment_candidate($1, $2, plan_id);
  instant := clock_timestamp();
  IF candidate IS NULL OR candidate->'plan' IS DISTINCT FROM $3->'plan'
     OR candidate->'enrollments' IS DISTINCT FROM $3->'enrollments'
     OR jsonb_array_length(candidate->'enrollments') = 0
     OR $4 <= instant OR $4 >= runner_expires_at
     OR $4 > instant + make_interval(secs => c.duration_seconds)
     OR $4 <> date_trunc('milliseconds', $4) THEN RETURN false; END IF;

  -- Reserve the higher cap at every published spot so in-flight requests
  -- draining across a change cannot exceed the measured envelope.
  SELECT sum(t.spots::numeric * greatest(t.off_peak_requests, t.peak_requests))
  INTO required FROM cohort_commitment_tiers t WHERE t.cohort_id = c.id;
  IF required IS NULL OR required > measured THEN RETURN false; END IF;

  UPDATE cohort_commitment_service SET state = 'queued', sponsor_reference = $5,
    approval = $3, access_until = $4 WHERE cohort_id = c.id;
  INSERT INTO jobs (cohort_id, kind, valid_until, runner_allowance_id)
  VALUES (c.id, 'activate', $4, allowance_id);
  INSERT INTO jobs (cohort_id, kind, available_at) VALUES (c.id, 'teardown', $4);
  RETURN true;
END
$body$;

-- Revoke any unclaimed credentials immediately. Schedule gateway cleanup
-- after the previous activation lease to fence a command already in flight.
CREATE OR REPLACE FUNCTION revoke_commitment_service(text, uuid)
RETURNS boolean LANGUAGE plpgsql VOLATILE
SET search_path = pg_catalog, tabehodai_cohort, pg_temp
AS $body$
DECLARE
  activation jobs%ROWTYPE;
  cleanup uuid;
  service cohort_commitment_service%ROWTYPE;
BEGIN
  IF NOT EXISTS (SELECT FROM cohorts WHERE owner_id = $1 AND id = $2 AND NOT funding_approved) THEN
    RETURN false;
  END IF;
  SELECT * INTO activation FROM jobs WHERE cohort_id = $2 AND kind = 'activate' FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT id INTO cleanup FROM jobs WHERE cohort_id = $2 AND kind = 'teardown' FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT * INTO service FROM cohort_commitment_service WHERE cohort_id = $2 FOR UPDATE;
  IF NOT FOUND OR service.approval IS NULL THEN RETURN false; END IF;
  IF service.state IN ('ending', 'ended', 'failed') THEN RETURN true; END IF;

  IF activation.completed_at IS NULL THEN
    UPDATE jobs SET completed_at = clock_timestamp(), lease_token = NULL, lease_until = NULL WHERE id = activation.id;
  END IF;
  UPDATE cohort_commitment_service SET state = 'ending' WHERE cohort_id = $2;
  UPDATE jobs SET available_at = greatest(clock_timestamp(), activation.lease_until) WHERE id = cleanup;
  RETURN true;
END
$body$;

CREATE OR REPLACE FUNCTION public_status(c cohorts)
RETURNS jsonb LANGUAGE sql
SET search_path = pg_catalog, tabehodai_cohort, pg_temp
AS $body$
  SELECT jsonb_build_object(
    'id', c.id, 'model', c.model, 'durationSeconds', c.duration_seconds,
    'memberCount', c.member_count, 'concurrency', c.concurrency, 'state', c.state,
    'fundingApproved', c.funding_approved,
    'joinExpiresAt', c.join_expires_at, 'startsAt', c.starts_at, 'expiresAt', c.expires_at,
    'joinedCount', count(m.id), 'confirmedCount', count(m.confirmed_at)
  ) || coalesce((
    SELECT jsonb_build_object('testCheckout', jsonb_build_object(
      'currency', p.currency, 'amountMinor', p.amount_minor,
      'paidCount', (SELECT count(*) FROM stripe_test_checkouts checkout
                    WHERE checkout.cohort_id = c.id AND checkout.status = 'paid')
    )) FROM stripe_test_cohorts p WHERE p.cohort_id = c.id
  ), '{}'::jsonb) || coalesce((
    SELECT jsonb_build_object('interestLimit', interest_limit) WHERE interest_limit IS NOT NULL
  ), '{}'::jsonb)
  FROM (SELECT CASE WHEN NOT EXISTS (SELECT FROM cohort_commitment_plans p WHERE p.cohort_id = c.id)
          THEN recruiting_interest_limit(c) END AS interest_limit) limits
  LEFT JOIN members m ON m.cohort_id = c.id
  GROUP BY interest_limit
$body$;

CREATE OR REPLACE FUNCTION private_status(c cohorts)
RETURNS jsonb LANGUAGE sql
SET search_path = pg_catalog, tabehodai_cohort, pg_temp
AS $body$
  SELECT public_status(c) || jsonb_build_object(
    'members', coalesce(
      (SELECT jsonb_agg(jsonb_build_object('id', m.id, 'email', m.email, 'confirmedAt', coalesce(e.verified_at, m.confirmed_at)) ||
                         CASE WHEN EXISTS (SELECT FROM stripe_test_cohorts p WHERE p.cohort_id = c.id)
                           THEN jsonb_build_object('testPaymentState', stripe_test_member_status(m.id))
                           ELSE '{}'::jsonb END
                         || CASE WHEN r.tier_id IS NOT NULL THEN jsonb_build_object(
                           'requestedCommitmentTierId', r.tier_id,
                           'commitmentAllocation', CASE WHEN e.tier_id IS NULL THEN 'waitlisted' ELSE 'allocated' END
                         ) ELSE '{}'::jsonb END
                        ORDER BY m.joined_at, m.id) FROM (
        SELECT * FROM members WHERE cohort_id = c.id ORDER BY joined_at, id LIMIT CASE
          WHEN EXISTS (SELECT FROM cohort_commitment_plans p WHERE p.cohort_id = c.id) THEN 20
        END
      ) m LEFT JOIN cohort_commitment_requests r ON r.cohort_id = c.id AND r.receipt_hash = m.receipt_hash
      LEFT JOIN cohort_commitment_enrollments e ON e.cohort_id = c.id AND e.member_id = m.id),
      '[]'::jsonb
    ),
    'attentionCode', coalesce(
      (SELECT j.last_code FROM jobs j WHERE j.cohort_id = c.id AND j.hold_at IS NOT NULL
       AND j.completed_at IS NULL AND (j.valid_until IS NULL OR j.valid_until > clock_timestamp())
       ORDER BY j.hold_at LIMIT 1),
      c.failure_code
    )
  ) || coalesce((
    SELECT jsonb_build_object('testQuote', p.quote)
    FROM stripe_test_cohorts p WHERE p.cohort_id = c.id AND p.quote IS NOT NULL
  ), '{}'::jsonb) || coalesce(peak_status(c, NULL, true), '{}'::jsonb)
  || coalesce(commitment_status(c, NULL, true), '{}'::jsonb)
  || coalesce((
    SELECT jsonb_build_object('tierServiceState', s.state, 'tierVerificationUntil', s.verification_until,
      'tierAccessUntil', s.access_until, 'confirmedCount', (
        SELECT count(e.verified_at) FROM cohort_commitment_enrollments e WHERE e.cohort_id = c.id
      )) FROM cohort_commitment_service s WHERE s.cohort_id = c.id
  ), '{}'::jsonb)
$body$;

CREATE OR REPLACE FUNCTION receipt_status(c cohorts, m members)
RETURNS jsonb LANGUAGE sql
SET search_path = pg_catalog, tabehodai_cohort, pg_temp
AS $body$
  SELECT (public_status(c) - 'id') || jsonb_build_object(
    'cohortId', c.id, 'confirmedAt', coalesce(m.confirmed_at, (
      SELECT e.verified_at FROM cohort_commitment_enrollments e WHERE e.cohort_id = c.id AND e.member_id = m.id
    )), 'claimedAt', m.claimed_at,
    'deliveryState', (
      SELECT CASE
        WHEN j.completed_at IS NOT NULL THEN 'sent'
        WHEN j.hold_at IS NOT NULL THEN 'needs_attention'
        ELSE 'pending'
      END
      FROM jobs j WHERE j.member_id = m.id AND j.kind = 'notify'
        AND (j.completed_at IS NOT NULL OR j.valid_until > clock_timestamp())
    )
  ) || CASE WHEN m.id IS NOT NULL AND EXISTS (SELECT FROM stripe_test_cohorts p WHERE p.cohort_id = c.id)
    THEN jsonb_build_object('testPaymentState', stripe_test_member_status(m.id))
    ELSE '{}'::jsonb END
  || coalesce(peak_status(c, m.id, false), '{}'::jsonb)
  || coalesce(commitment_status(c, m.id, false), '{}'::jsonb)
  || coalesce((
    SELECT jsonb_build_object('tierVerificationUntil', s.verification_until)
      || CASE WHEN EXISTS (
        SELECT FROM jsonb_array_elements(s.approval->'enrollments') e WHERE e->>'memberId' = m.id::text
      ) THEN jsonb_build_object('tierServiceState', s.state, 'tierAccessUntil', s.access_until,
        'state', s.state, 'startsAt', s.starts_at, 'expiresAt', s.access_until)
        ELSE '{}'::jsonb END
    FROM cohort_commitment_service s WHERE s.cohort_id = c.id
  ), '{}'::jsonb)
$body$;

CREATE OR REPLACE FUNCTION cohort_offer(boolean)
RETURNS SETOF offer LANGUAGE sql
SET search_path = pg_catalog, tabehodai_cohort, pg_temp
AS $body$
  SELECT * FROM offer
  UNION ALL
  -- These are the documented pilot terms for planning a cohort before funding.
  SELECT true, 'swift-flash-next-cohort', ARRAY[3600], 4, 4, 86400
  WHERE $1 AND NOT EXISTS (SELECT FROM offer)
$body$;

CREATE OR REPLACE FUNCTION stripe_test_quote(offer_model text, duration integer, seats integer, as_of timestamptz)
RETURNS jsonb LANGUAGE plpgsql STABLE
SET search_path = pg_catalog, tabehodai_cohort, pg_temp
SET timezone = 'UTC'
AS $body$
DECLARE
  q stripe_test_runpod_quotes%ROWTYPE;
  divisor numeric := seats * 10000::numeric * 10000;
  net_minor numeric;
  gross_minor numeric;
  fee_minor numeric;
  price jsonb;
BEGIN
  SELECT * INTO q FROM stripe_test_runpod_quotes
  WHERE model = offer_model AND duration_seconds = duration
    AND quoted_at <= as_of AND as_of < expires_at;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  -- Round up the marked-up share only after splitting among all paying seats.
  net_minor := div(q.runpod_total_micros * (10000::numeric + q.markup_bps) + divisor - 1, divisor);
  -- Invert the half-up fee rounding to find the smallest whole-cent gross amount.
  gross_minor := div((net_minor + q.stripe_fee_fixed_minor - 1) * 10000 + 5000, 10000 - q.stripe_fee_bps) + 1;
  IF gross_minor NOT BETWEEN 50 AND 99999999 THEN
    RETURN NULL;
  END IF;
  fee_minor := div(gross_minor * q.stripe_fee_bps + 5000, 10000) + q.stripe_fee_fixed_minor;
  price := jsonb_build_object(
    'model', q.model, 'durationSeconds', q.duration_seconds, 'seatCount', seats,
    'gpuModel', q.gpu_model, 'gpuCount', q.gpu_count,
    'startupSeconds', q.startup_seconds, 'teardownSeconds', q.teardown_seconds,
    'billableSeconds', q.duration_seconds + q.startup_seconds + q.teardown_seconds,
    'runpodTotalMicros', q.runpod_total_micros, 'source', q.source,
    'quotedAt', q.quoted_at, 'expiresAt', q.expires_at, 'markupBps', q.markup_bps,
    'stripeFeeBps', q.stripe_fee_bps, 'stripeFeeFixedMinor', q.stripe_fee_fixed_minor,
    'stripeFeeMinor', fee_minor, 'currency', 'usd', 'amountMinor', gross_minor
  );
  RETURN price || jsonb_build_object('id', encode(sha256(convert_to(price::text, 'UTF8')), 'hex'));
END
$body$;

-- Older portals can still serve saved prices during a rollback.
-- Hide their flat offer so new cohorts always use a current quote.
CREATE OR REPLACE FUNCTION stripe_test_offers()
RETURNS jsonb LANGUAGE sql IMMUTABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $body$ SELECT '{}'::jsonb $body$;

CREATE OR REPLACE FUNCTION stripe_test_quotes()
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, tabehodai_cohort, pg_temp
AS $body$
  SELECT coalesce(jsonb_object_agg(duration, quotes), '{}'::jsonb)
  FROM (
    SELECT duration, jsonb_object_agg(seats, price) AS quotes
    FROM cohort_offer(true) o
    CROSS JOIN LATERAL (SELECT DISTINCT unnest(o.duration_options_seconds) AS duration) d
    CROSS JOIN LATERAL generate_series(1, least(o.max_members, o.max_concurrency)) seats
    CROSS JOIN LATERAL (SELECT stripe_test_quote(o.model, duration, seats, statement_timestamp()) AS price) q
    WHERE o.join_window_seconds >= 60 * 60 AND q.price IS NOT NULL
    GROUP BY duration
  ) offers
$body$;

CREATE OR REPLACE FUNCTION offering_options(boolean)
RETURNS jsonb LANGUAGE sql
SET search_path = pg_catalog, tabehodai_cohort, pg_temp
AS $body$
  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'model', o.model, 'durationOptionsSeconds', o.duration_options_seconds,
    'maxMembers', o.max_members, 'maxConcurrency', o.max_concurrency,
    'joinWindowSeconds', o.join_window_seconds
  )), '[]'::jsonb) FROM cohort_offer($1) o
$body$;

CREATE OR REPLACE FUNCTION offerings()
RETURNS jsonb LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, tabehodai_cohort, pg_temp
AS $body$ SELECT offering_options(false) $body$;

CREATE OR REPLACE FUNCTION recruiting_offerings()
RETURNS jsonb LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, tabehodai_cohort, pg_temp
AS $body$ SELECT offering_options(true) $body$;

CREATE OR REPLACE FUNCTION cohort_status(text, uuid)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, tabehodai_cohort, pg_temp
AS $body$
  SELECT private_status(c) FROM cohorts c WHERE c.owner_id = $1 AND c.id = $2
$body$;

CREATE OR REPLACE FUNCTION list_cohorts(text)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, tabehodai_cohort, pg_temp
AS $body$
  SELECT coalesce(jsonb_agg(private_status(c) ORDER BY c.created_at DESC, c.id), '[]'::jsonb)
  FROM cohorts c WHERE c.owner_id = $1
$body$;

CREATE OR REPLACE FUNCTION publish_peak_windows(text, uuid, text, integer[], integer[], integer[])
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, tabehodai_cohort, pg_temp
AS $body$
DECLARE
  c cohorts%ROWTYPE;
  plan cohort_peak_plans%ROWTYPE;
  window_count integer := cardinality($4);
BEGIN
  SELECT * INTO c FROM cohorts WHERE id = $2 AND owner_id = $1 FOR UPDATE;
  IF NOT FOUND OR recruiting_interest_limit(c) IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'TH404', MESSAGE = 'Planning cohort unavailable';
  END IF;

  IF $3 IS NULL OR $3 COLLATE "C" !~ '^[A-Z][A-Za-z0-9_+-]*(/[A-Za-z0-9_+-]+)*$'
     OR length($3) > 64 OR NOT EXISTS (SELECT FROM pg_timezone_names WHERE name = $3) THEN
    RAISE EXCEPTION USING ERRCODE = 'TH406', MESSAGE = 'Invalid peak time zone';
  END IF;
  IF window_count IS NULL OR window_count NOT BETWEEN 2 AND 4
     OR cardinality($5) IS DISTINCT FROM window_count OR cardinality($6) IS DISTINCT FROM window_count
     OR EXISTS (SELECT FROM unnest($4, $5, $6) AS w(day, start_minute, end_minute)
                WHERE day IS NULL OR day NOT BETWEEN 1 AND 7
                   OR start_minute IS NULL OR start_minute NOT BETWEEN 0 AND 1439
                   OR end_minute IS NULL OR end_minute NOT BETWEEN 0 AND 1439
                   OR start_minute = end_minute)
     OR (SELECT count(DISTINCT w) FROM unnest($4, $5, $6) AS w(day, start_minute, end_minute)) <> window_count THEN
    RAISE EXCEPTION USING ERRCODE = 'TH400', MESSAGE = 'Invalid peak windows';
  END IF;

  SELECT * INTO plan FROM cohort_peak_plans WHERE cohort_id = c.id;
  IF FOUND THEN
    IF plan.time_zone = $3 AND NOT EXISTS (
      (SELECT w.day, w.start_minute, w.end_minute, w.ordinality
       FROM unnest($4, $5, $6) WITH ORDINALITY AS w(day, start_minute, end_minute, ordinality))
      EXCEPT
      (SELECT weekday, start_minute, end_minute, window_id FROM cohort_peak_windows WHERE cohort_id = c.id)
    ) AND (SELECT count(*) FROM cohort_peak_windows WHERE cohort_id = c.id) = window_count THEN
      RETURN private_status(c);
    END IF;
    RAISE EXCEPTION USING ERRCODE = 'TH409', MESSAGE = 'Peak windows are already published';
  END IF;
  IF c.join_expires_at <= clock_timestamp() THEN
    RAISE EXCEPTION USING ERRCODE = 'TH410', MESSAGE = 'Signup is closed';
  END IF;

  INSERT INTO cohort_peak_plans (cohort_id, time_zone) VALUES (c.id, $3);
  INSERT INTO cohort_peak_windows (cohort_id, window_id, weekday, start_minute, end_minute)
  SELECT c.id, w.ordinality, w.day, w.start_minute, w.end_minute
  FROM unnest($4, $5, $6) WITH ORDINALITY AS w(day, start_minute, end_minute, ordinality);
  RETURN private_status(c);
END
$body$;

CREATE OR REPLACE FUNCTION valid_peak_choices(uuid, integer[])
RETURNS boolean LANGUAGE sql STABLE
SET search_path = pg_catalog, tabehodai_cohort, pg_temp
AS $body$
  SELECT $2 IS NOT NULL AND (SELECT count(*) FROM cohort_peak_windows
    WHERE cohort_id = $1 AND window_id = ANY($2)) = cardinality($2)
$body$;

CREATE OR REPLACE FUNCTION choose_peak_windows(text, uuid, integer[])
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, tabehodai_cohort, pg_temp
AS $body$
DECLARE
  c cohorts%ROWTYPE;
  plan cohort_peak_plans%ROWTYPE;
BEGIN
  SELECT * INTO c FROM cohorts WHERE id = $2 AND owner_id = $1 FOR UPDATE;
  IF NOT FOUND OR recruiting_interest_limit(c) IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'TH404', MESSAGE = 'Planning cohort unavailable';
  END IF;
  SELECT * INTO plan FROM cohort_peak_plans WHERE cohort_id = c.id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'TH404', MESSAGE = 'Peak windows unavailable';
  END IF;
  IF NOT valid_peak_choices(c.id, $3) OR cardinality($3) NOT BETWEEN 1 AND 2 THEN
    RAISE EXCEPTION USING ERRCODE = 'TH400', MESSAGE = 'Choose one or two peak windows';
  END IF;

  IF plan.chosen_at IS NOT NULL THEN
    IF $3 @> ARRAY(SELECT window_id FROM cohort_peak_windows WHERE cohort_id = c.id AND chosen)
     AND $3 <@ ARRAY(SELECT window_id FROM cohort_peak_windows WHERE cohort_id = c.id AND chosen) THEN
      RETURN private_status(c);
    END IF;
    RAISE EXCEPTION USING ERRCODE = 'TH409', MESSAGE = 'Peak windows are already chosen';
  END IF;
  UPDATE cohort_peak_windows SET chosen = true WHERE cohort_id = c.id AND window_id = ANY($3);
  UPDATE cohort_peak_plans SET chosen_at = clock_timestamp() WHERE cohort_id = c.id;
  RETURN private_status(c);
END
$body$;

CREATE OR REPLACE FUNCTION save_peak_preferences(text, integer[])
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, tabehodai_cohort, pg_temp
AS $body$
DECLARE
  c cohorts%ROWTYPE;
  m members%ROWTYPE;
  plan cohort_peak_plans%ROWTYPE;
BEGIN
  SELECT * INTO m FROM members WHERE valid_hash($1) AND receipt_hash = $1;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'TH404', MESSAGE = 'Signup unavailable';
  END IF;
  SELECT * INTO c FROM cohorts WHERE id = m.cohort_id FOR UPDATE;
  SELECT * INTO plan FROM cohort_peak_plans WHERE cohort_id = c.id;
  IF NOT FOUND OR recruiting_interest_limit(c) IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'TH404', MESSAGE = 'Peak windows unavailable';
  END IF;
  IF plan.chosen_at IS NOT NULL OR c.join_expires_at <= clock_timestamp() THEN
    RAISE EXCEPTION USING ERRCODE = 'TH410', MESSAGE = 'Peak preferences are closed';
  END IF;
  IF NOT valid_peak_choices(c.id, $2) THEN
    RAISE EXCEPTION USING ERRCODE = 'TH400', MESSAGE = 'Invalid peak preferences';
  END IF;

  DELETE FROM cohort_peak_votes WHERE cohort_id = c.id AND member_id = m.id;
  INSERT INTO cohort_peak_votes (cohort_id, member_id, window_id)
  SELECT c.id, m.id, window_id FROM unnest($2) AS choices(window_id);
  RETURN receipt_status(c, m);
END
$body$;

CREATE OR REPLACE FUNCTION publish_commitment_plan(text, uuid, jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, tabehodai_cohort, pg_temp
AS $body$
DECLARE
  c cohorts%ROWTYPE;
  current_plan cohort_commitment_plans%ROWTYPE;
  draft jsonb;
  draft_hash bytea;
  next_tier integer := 0;
  chosen_windows integer[];
  requested_windows integer[];
  tier_name text;
  off_peak integer;
  peak integer;
BEGIN
  SELECT * INTO c FROM cohorts WHERE id = $2 AND owner_id = $1 FOR UPDATE;
  IF NOT FOUND OR recruiting_interest_limit(c) IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'TH404', MESSAGE = 'Planning cohort unavailable';
  END IF;
  IF jsonb_typeof($3) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION USING ERRCODE = 'TH400', MESSAGE = 'Invalid tier list';
  END IF;
  IF jsonb_array_length($3) NOT BETWEEN 1 AND 8 OR octet_length($3::text) > 6144 THEN
    RAISE EXCEPTION USING ERRCODE = 'TH400', MESSAGE = 'Invalid tier list';
  END IF;
  draft_hash := sha256(convert_to($3::text, 'UTF8'));

  SELECT * INTO current_plan FROM cohort_commitment_plans WHERE cohort_id = c.id;
  IF FOUND THEN
    IF current_plan.input_hash = draft_hash THEN RETURN private_status(c); END IF;
    RAISE EXCEPTION USING ERRCODE = 'TH409', MESSAGE = 'Commitment plan is already published';
  END IF;
  IF c.state <> 'open' OR c.join_expires_at <= clock_timestamp() THEN
    RAISE EXCEPTION USING ERRCODE = 'TH410', MESSAGE = 'Signup is closed';
  END IF;
  chosen_windows := ARRAY(SELECT window_id FROM cohort_peak_windows WHERE cohort_id = c.id AND chosen);
  INSERT INTO cohort_commitment_plans (cohort_id, input_hash) VALUES (c.id, draft_hash);

  FOR draft IN SELECT value FROM jsonb_array_elements($3) LOOP
    tier_name := btrim(draft->>'name');
    IF jsonb_typeof(draft->'name') IS DISTINCT FROM 'string' OR length(tier_name) NOT BETWEEN 1 AND 48
       OR tier_name ~ '[[:cntrl:]]' OR EXISTS (SELECT FROM cohort_commitment_tiers
         WHERE cohort_id = c.id AND lower(name) = lower(tier_name))
       OR jsonb_typeof(draft->'peakWindowIds') IS DISTINCT FROM 'array'
       OR EXISTS (SELECT FROM unnest(ARRAY['spots', 'offPeakConcurrentRequests', 'peakConcurrentRequests']) AS fields(key)
                  WHERE NOT CASE WHEN jsonb_typeof(draft->key) = 'number' AND (draft->>key) ~ '^[0-9]{1,10}$'
                    THEN (draft->>key)::numeric <= 2147483647 ELSE false END) THEN
      RAISE EXCEPTION USING ERRCODE = 'TH400', MESSAGE = 'Invalid commitment tier';
    END IF;
    IF jsonb_array_length(draft->'peakWindowIds') > 2 OR EXISTS (
      SELECT FROM jsonb_array_elements(draft->'peakWindowIds') AS window_ids(id)
      WHERE jsonb_typeof(id) <> 'number' OR id::text !~ '^[1-4]$'
    ) THEN
      RAISE EXCEPTION USING ERRCODE = 'TH400', MESSAGE = 'Choose finalized peak windows';
    END IF;
    requested_windows := ARRAY(SELECT DISTINCT id::integer
      FROM jsonb_array_elements(draft->'peakWindowIds') AS window_ids(id) ORDER BY id::integer);
    peak := (draft->>'peakConcurrentRequests')::integer;
    off_peak := (draft->>'offPeakConcurrentRequests')::integer;
    IF (draft->>'spots')::integer = 0 OR (peak = 0 AND off_peak = 0)
       OR (peak = off_peak) <> (cardinality(requested_windows) = 0)
       OR NOT requested_windows <@ chosen_windows
       OR cardinality(requested_windows) <> jsonb_array_length(draft->'peakWindowIds') THEN
      RAISE EXCEPTION USING ERRCODE = 'TH400', MESSAGE = 'Invalid spots, request limits or peak windows';
    END IF;
    next_tier := next_tier + 1;
    INSERT INTO cohort_commitment_tiers
      (cohort_id, tier_id, name, spots, off_peak_requests, peak_requests, peak_window_ids)
    VALUES (c.id, next_tier, tier_name, (draft->>'spots')::integer, off_peak, peak, requested_windows);
  END LOOP;
  RETURN private_status(c);
END
$body$;

CREATE OR REPLACE FUNCTION insert_cohort(text, uuid, text, integer, integer, integer, text, boolean, boolean, text)
RETURNS jsonb LANGUAGE plpgsql
SET search_path = pg_catalog, tabehodai_cohort, pg_temp
AS $body$
DECLARE
  supported offer%ROWTYPE;
  price jsonb;
  c cohorts%ROWTYPE;
  created timestamptz := clock_timestamp();
BEGIN
  IF $1 IS NULL OR $1 !~ '^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$'
     OR $2 IS NULL OR NOT valid_hash($7) THEN
    RAISE EXCEPTION USING ERRCODE = 'TH400', MESSAGE = 'Invalid cohort identity';
  END IF;
  IF $9 AND NOT valid_hash($10) THEN
    RAISE EXCEPTION USING ERRCODE = 'TH412', MESSAGE = 'A current Stripe test price is required';
  END IF;
  SELECT * INTO c FROM cohorts WHERE id = $2;
  IF FOUND THEN
    IF (c.owner_id, c.model, c.duration_seconds, c.member_count,
        c.concurrency, c.invite_hash, c.funding_approved)
       IS NOT DISTINCT FROM ($1, $3, $4, $5, $6, $7, $8)
       AND (SELECT coalesce(quote->>'id', '') FROM stripe_test_cohorts WHERE cohort_id = c.id)
           IS NOT DISTINCT FROM $10 THEN
      RETURN private_status(c);
    END IF;
    RAISE EXCEPTION USING ERRCODE = 'TH409', MESSAGE = 'Cohort already exists';
  END IF;

  SELECT * INTO supported FROM cohort_offer(NOT $8);
  IF NOT FOUND OR $3 IS DISTINCT FROM supported.model
     OR $4 IS NULL OR NOT ($4 = ANY(supported.duration_options_seconds))
     OR $5 IS NULL OR $5 NOT BETWEEN 1 AND supported.max_members
     OR $6 IS NULL OR $6 NOT BETWEEN 1 AND supported.max_concurrency OR $6 <> $5 THEN
    RAISE EXCEPTION USING ERRCODE = 'TH422', MESSAGE = 'Unsupported cohort offer';
  END IF;

  IF $9 THEN
    price := stripe_test_quote($3, $4, $5, clock_timestamp());
    IF supported.join_window_seconds < 60 * 60 OR price->>'id' IS DISTINCT FROM $10 THEN
      RAISE EXCEPTION USING ERRCODE = 'TH412', MESSAGE = 'Unavailable Stripe test price';
    END IF;
  END IF;

  INSERT INTO cohorts (id, owner_id, model, duration_seconds, member_count, concurrency, invite_hash,
                       created_at, join_expires_at, funding_approved)
  VALUES ($2, $1, $3, $4, $5, $6, $7, created, created + make_interval(secs => supported.join_window_seconds), $8)
  ON CONFLICT DO NOTHING RETURNING * INTO c;

  IF NOT FOUND THEN
    SELECT * INTO c FROM cohorts WHERE id = $2;
    IF NOT FOUND OR (c.owner_id, c.model, c.duration_seconds, c.member_count,
                     c.concurrency, c.invite_hash, c.funding_approved)
       IS DISTINCT FROM ($1, $3, $4, $5, $6, $7, $8)
       OR (SELECT coalesce(quote->>'id', '') FROM stripe_test_cohorts WHERE cohort_id = c.id)
           IS DISTINCT FROM $10 THEN
      RAISE EXCEPTION USING ERRCODE = 'TH409', MESSAGE = 'Cohort already exists';
    END IF;
  ELSIF $9 THEN
    INSERT INTO stripe_test_cohorts (cohort_id, currency, amount_minor, quote)
    VALUES (c.id, 'usd', (price->>'amountMinor')::integer, price);
  END IF;
  RETURN private_status(c);
END
$body$;

CREATE OR REPLACE FUNCTION create_cohort(text, uuid, text, integer, integer, integer, text)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, tabehodai_cohort, pg_temp
AS $body$ SELECT insert_cohort($1, $2, $3, $4, $5, $6, $7, true, false, NULL) $body$;

CREATE OR REPLACE FUNCTION create_recruiting_cohort(text, uuid, text, integer, integer, integer, text)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, tabehodai_cohort, pg_temp
AS $body$ SELECT insert_cohort($1, $2, $3, $4, $5, $6, $7, false, false, NULL) $body$;

CREATE OR REPLACE FUNCTION create_stripe_test_cohort(text, uuid, text, integer, integer, integer, text, text)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, tabehodai_cohort, pg_temp
AS $body$ SELECT insert_cohort($1, $2, $3, $4, $5, $6, $7, false, true, $8) $body$;

DROP FUNCTION IF EXISTS insert_cohort(text, uuid, text, integer, integer, integer, text, boolean);
DROP FUNCTION IF EXISTS create_stripe_test_cohort(text, uuid, text, integer, integer, integer, text);
DROP FUNCTION IF EXISTS insert_cohort(text, uuid, text, integer, integer, integer, text, boolean, boolean);

CREATE OR REPLACE FUNCTION invite_status(text)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, tabehodai_cohort, pg_temp
AS $body$
  SELECT public_status(c) || coalesce(peak_status(c, NULL, false), '{}'::jsonb)
    || coalesce(commitment_status(c, NULL, false), '{}'::jsonb) FROM cohorts c
  WHERE valid_hash($1) AND c.invite_hash = $1 AND c.join_expires_at > clock_timestamp()
$body$;

CREATE OR REPLACE FUNCTION member_status(text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, tabehodai_cohort, pg_temp
AS $body$
DECLARE
  m members%ROWTYPE;
  c cohorts%ROWTYPE;
  r cohort_commitment_requests%ROWTYPE;
BEGIN
  IF NOT valid_hash($1) THEN RETURN NULL; END IF;
  SELECT * INTO r FROM cohort_commitment_requests WHERE receipt_hash = $1;
  IF FOUND THEN
    SELECT * INTO c FROM cohorts WHERE id = r.cohort_id;
    SELECT * INTO m FROM members WHERE cohort_id = c.id AND receipt_hash = $1;
    RETURN receipt_status(c, m) || jsonb_build_object('selectedCommitmentTierId', r.tier_id);
  END IF;
  SELECT * INTO m FROM members WHERE receipt_hash = $1;
  IF NOT FOUND THEN RETURN NULL; END IF;

  -- A join admitted before the deadline can still be writing. Wait for the
  -- cohort lock, then count in a fresh read-committed snapshot.
  IF current_setting('transaction_isolation') = 'read committed' THEN
    SELECT * INTO c FROM cohorts
    WHERE id = m.cohort_id AND NOT funding_approved AND join_expires_at <= statement_timestamp()
      AND NOT EXISTS (SELECT FROM stripe_test_cohorts WHERE cohort_id = m.cohort_id)
      AND NOT EXISTS (SELECT FROM cohort_commitment_plans WHERE cohort_id = m.cohort_id)
    FOR SHARE;
    IF FOUND THEN
      RETURN receipt_status(c, m) || '{"joinedCountSettled":true}'::jsonb;
    END IF;
  END IF;

  SELECT * INTO c FROM cohorts WHERE id = m.cohort_id;
  RETURN CASE WHEN FOUND THEN receipt_status(c, m) ELSE NULL END;
END
$body$;

-- A signed pre-plan signup may still see proposed terms after signup closes,
-- even when the shared invite coalesced its address with an earlier signup.
CREATE OR REPLACE FUNCTION commitment_signup_preview(uuid, text)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, tabehodai_cohort, pg_temp
AS $body$
  SELECT receipt_status(c, NULL::members) || '{"selectedCommitmentTierId":null}'::jsonb
  FROM cohorts c JOIN cohort_commitment_plans p ON p.cohort_id = c.id
  WHERE c.id = $1 AND valid_hash($2) AND c.invite_hash = $2
    AND recruiting_interest_limit(c) IS NOT NULL
$body$;

-- All callers hold the cohort row lock until the request and any allocation
-- are stored. Eligibility and availability never affect the acknowledgment.
CREATE OR REPLACE FUNCTION request_commitment_tier(c cohorts, m members, receipt text, plan_id uuid, wanted_tier integer)
RETURNS integer LANGUAGE plpgsql
SET search_path = pg_catalog, tabehodai_cohort, pg_temp
AS $body$
DECLARE
  tier cohort_commitment_tiers%ROWTYPE;
  existing_tier integer;
  current_plan_id uuid;
BEGIN
  SELECT p.plan_id INTO current_plan_id FROM cohort_commitment_plans p WHERE p.cohort_id = c.id;
  IF (plan_id IS NOT NULL OR wanted_tier IS NOT NULL) AND plan_id IS DISTINCT FROM current_plan_id THEN
    RAISE EXCEPTION USING ERRCODE = 'TH428', MESSAGE = 'Choose a tier from the published plan';
  END IF;
  SELECT r.tier_id INTO existing_tier FROM cohort_commitment_requests r
  WHERE r.cohort_id = c.id AND r.receipt_hash = receipt;
  IF FOUND THEN
    IF wanted_tier IS NULL OR wanted_tier = existing_tier THEN RETURN existing_tier; END IF;
    RAISE EXCEPTION USING ERRCODE = 'TH409', MESSAGE = 'A tier is already requested';
  END IF;
  IF c.state <> 'open' OR c.join_expires_at <= clock_timestamp() THEN
    RAISE EXCEPTION USING ERRCODE = 'TH410', MESSAGE = 'Enrollment is closed';
  END IF;
  SELECT * INTO tier FROM cohort_commitment_tiers t
  WHERE t.cohort_id = c.id AND t.tier_id = wanted_tier;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'TH428', MESSAGE = 'Choose a tier from the published plan';
  END IF;
  INSERT INTO cohort_commitment_requests (receipt_hash, cohort_id, tier_id) VALUES (receipt, c.id, tier.tier_id);
  IF m.id IS NOT NULL AND (SELECT count(*) FROM cohort_commitment_enrollments e
    WHERE e.cohort_id = c.id AND e.tier_id = tier.tier_id) < tier.spots THEN
    INSERT INTO cohort_commitment_enrollments (cohort_id, member_id, tier_id) VALUES (c.id, m.id, tier.tier_id);
  END IF;
  RETURN tier.tier_id;
END
$body$;

CREATE OR REPLACE FUNCTION choose_commitment_tier(uuid, text, uuid, integer, text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, tabehodai_cohort, pg_temp
AS $body$
DECLARE
  c cohorts%ROWTYPE;
  m members%ROWTYPE;
  tier integer;
BEGIN
  IF NOT valid_hash($2) THEN RAISE EXCEPTION USING ERRCODE = 'TH404', MESSAGE = 'Enrollment plan unavailable'; END IF;
  SELECT * INTO c FROM cohorts WHERE id = $1 AND (invite_hash = $5
    OR EXISTS (SELECT FROM members WHERE cohort_id = $1 AND receipt_hash = $2)
    OR EXISTS (SELECT FROM cohort_commitment_requests WHERE cohort_id = $1 AND receipt_hash = $2)) FOR UPDATE;
  IF NOT FOUND OR recruiting_interest_limit(c) IS NULL OR NOT EXISTS (
    SELECT FROM cohort_commitment_plans p WHERE p.cohort_id = c.id
  ) THEN
    RAISE EXCEPTION USING ERRCODE = 'TH404', MESSAGE = 'Enrollment plan unavailable';
  END IF;
  SELECT * INTO m FROM members WHERE cohort_id = c.id AND receipt_hash = $2;
  tier := request_commitment_tier(c, m, $2, $3, $4);
  RETURN receipt_status(c, m) || jsonb_build_object('selectedCommitmentTierId', tier);
END
$body$;

CREATE OR REPLACE FUNCTION join_cohort(text, text, text, uuid, integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, tabehodai_cohort, pg_temp
AS $body$
DECLARE
  c cohorts%ROWTYPE;
  m members%ROWTYPE;
  normalized_email text := lower(btrim($2) COLLATE "C");
  joined timestamptz;
  tier integer;
BEGIN
  IF NOT valid_hash($1) OR NOT valid_hash($3) OR normalized_email IS NULL
     OR octet_length(normalized_email) > 254 OR length(split_part(normalized_email, '@', 1)) > 64
     OR normalized_email !~ $email$^[a-z0-9][a-z0-9.!#$%&'*+/=?^_`{|}~-]*@[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$$email$ THEN
    RAISE EXCEPTION USING ERRCODE = 'TH400', MESSAGE = 'Invalid signup';
  END IF;

  SELECT * INTO c FROM cohorts WHERE invite_hash = $1 FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'TH404', MESSAGE = 'Invitation unavailable';
  END IF;

  IF recruiting_interest_limit(c) IS NOT NULL AND EXISTS (
    SELECT FROM cohort_commitment_plans p WHERE p.cohort_id = c.id
  ) THEN
    IF NOT EXISTS (SELECT FROM cohort_commitment_requests r WHERE r.receipt_hash = $3)
       AND NOT EXISTS (SELECT FROM members WHERE receipt_hash = $3) THEN
      INSERT INTO members (cohort_id, email, receipt_hash, joined_at)
      VALUES (c.id, normalized_email, $3, clock_timestamp()) ON CONFLICT DO NOTHING;
    END IF;
    SELECT * INTO m FROM members WHERE cohort_id = c.id AND receipt_hash = $3;
    tier := request_commitment_tier(c, m, $3, $4, $5);
    RETURN receipt_status(c, NULL::members) || jsonb_build_object('selectedCommitmentTierId', tier);
  END IF;
  IF $4 IS NOT NULL OR $5 IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'TH428', MESSAGE = 'Enrollment terms changed';
  END IF;

  SELECT * INTO m FROM members WHERE cohort_id = c.id AND email = normalized_email;
  IF FOUND AND m.receipt_hash = $3 THEN
    RETURN receipt_status(c, m);
  END IF;

  joined := clock_timestamp();
  IF c.state <> 'open' OR c.join_expires_at <= joined THEN
    RAISE EXCEPTION USING ERRCODE = 'TH410', MESSAGE = 'Signup is closed';
  END IF;

  -- A repeated address responds like a fresh signup and cannot trigger more mail.
  IF NOT FOUND THEN
    IF (SELECT count(*) FROM members WHERE cohort_id = c.id) >=
        coalesce(recruiting_interest_limit(c), greatest(8, 4 * c.member_count)) THEN
      RAISE EXCEPTION USING ERRCODE = 'TH409', MESSAGE = 'Invitation signup limit reached';
    END IF;
    INSERT INTO members (cohort_id, email, receipt_hash, joined_at)
    VALUES (c.id, normalized_email, $3, joined)
    ON CONFLICT (receipt_hash) DO NOTHING RETURNING * INTO m;

    IF m.id IS NOT NULL AND c.funding_approved THEN
      INSERT INTO jobs (cohort_id, member_id, kind, valid_until)
      VALUES (c.id, m.id, 'confirm', least(c.join_expires_at, joined + interval '24 hours'));
    END IF;
  END IF;
  RETURN receipt_status(c, NULL::members);
END
$body$;

CREATE OR REPLACE FUNCTION join_cohort(text, text, text)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, tabehodai_cohort, pg_temp
AS $body$ SELECT join_cohort($1, $2, $3, NULL, NULL) $body$;

-- The app derives $2 from the private browser receipt. Use the same outcome
-- for authentic allocated, waitlisted, and masked requests.
CREATE OR REPLACE FUNCTION request_commitment_confirmation(uuid, text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, tabehodai_cohort, pg_temp
AS $body$
DECLARE
  deadline timestamptz;
  member uuid;
BEGIN
  IF NOT valid_hash($2) THEN RETURN false; END IF;
  IF NOT EXISTS (SELECT FROM cohort_commitment_requests AS r JOIN cohort_commitment_service AS s USING (cohort_id)
    WHERE r.cohort_id = $1 AND r.receipt_hash = $2 AND s.verification_until > clock_timestamp()
  ) THEN RETURN false; END IF;
  PERFORM FROM cohorts WHERE id = $1 FOR UPDATE;
  SELECT verification_until INTO deadline FROM cohort_commitment_service WHERE cohort_id = $1;
  IF deadline IS NULL OR deadline <= clock_timestamp() OR NOT EXISTS (
    SELECT FROM cohort_commitment_requests WHERE cohort_id = $1 AND receipt_hash = $2
  ) THEN RETURN false; END IF;
  SELECT m.id INTO member FROM members m
    JOIN cohort_commitment_enrollments e ON e.cohort_id = m.cohort_id AND e.member_id = m.id
    WHERE m.cohort_id = $1 AND m.receipt_hash = $2;
  IF FOUND AND NOT EXISTS (SELECT FROM jobs WHERE member_id = member AND kind = 'confirm') THEN
    INSERT INTO jobs (cohort_id, member_id, kind, valid_until)
    VALUES ($1, member, 'confirm', deadline) ON CONFLICT DO NOTHING;
  END IF;
  RETURN true;
END
$body$;

-- Funded pilot confirmation queues at the seat threshold. Authored confirmation
-- records consent without admission or activation.
CREATE OR REPLACE FUNCTION confirm_contact(text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, tabehodai_cohort, pg_temp
AS $body$
DECLARE
  c cohorts%ROWTYPE;
  m members%ROWTYPE;
  admitted timestamptz;
BEGIN
  SELECT * INTO m FROM members WHERE valid_hash($1) AND verification_hash = $1;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT * INTO c FROM cohorts WHERE id = m.cohort_id FOR UPDATE;
  SELECT * INTO m FROM members WHERE id = m.id FOR UPDATE;
  admitted := clock_timestamp();
  IF NOT EXISTS (SELECT FROM jobs WHERE kind = 'confirm' AND member_id = m.id AND valid_until > admitted) THEN
    RETURN NULL;
  END IF;
  IF NOT c.funding_approved THEN
    IF EXISTS (
      SELECT FROM cohort_commitment_service s JOIN cohort_commitment_enrollments e ON e.cohort_id = s.cohort_id
      WHERE s.cohort_id = c.id AND e.member_id = m.id AND s.verification_until > admitted
    ) THEN
      UPDATE cohort_commitment_enrollments SET verified_at = admitted
      WHERE cohort_id = c.id AND member_id = m.id AND verified_at IS NULL;
      RETURN receipt_status(c, m);
    END IF;
    RETURN NULL;
  END IF;
  IF m.confirmed_at IS NOT NULL THEN
    RETURN receipt_status(c, m);
  END IF;
  IF c.state <> 'open' OR c.join_expires_at <= admitted THEN
    RAISE EXCEPTION USING ERRCODE = 'TH410', MESSAGE = 'Signup is closed';
  END IF;

  UPDATE members SET confirmed_at = admitted WHERE id = m.id RETURNING * INTO m;
  IF (SELECT count(confirmed_at) FROM members WHERE cohort_id = c.id) = c.member_count THEN
    UPDATE cohorts SET state = 'queued' WHERE id = c.id RETURNING * INTO c;
    INSERT INTO jobs (cohort_id, kind) VALUES (c.id, 'activate');
  END IF;
  RETURN receipt_status(c, m);
END
$body$;

CREATE OR REPLACE FUNCTION redeem_claim(text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, tabehodai_cohort, pg_temp
AS $body$
DECLARE
  sealed text;
  c cohorts%ROWTYPE;
  m members%ROWTYPE;
  service cohort_commitment_service%ROWTYPE;
BEGIN
  SELECT * INTO m FROM members WHERE valid_hash($1) AND claim_hash = $1;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  SELECT * INTO c FROM cohorts WHERE id = m.cohort_id FOR UPDATE;
  IF c.funding_approved THEN
    IF c.state <> 'active' OR c.expires_at <= clock_timestamp() THEN RETURN NULL; END IF;
  ELSE
    SELECT * INTO service FROM cohort_commitment_service WHERE cohort_id = c.id FOR SHARE;
    IF NOT FOUND OR service.state <> 'active' OR service.access_until <= clock_timestamp()
       OR NOT EXISTS (SELECT FROM jsonb_array_elements(service.approval->'enrollments') e
         WHERE e->>'memberId' = m.id::text) THEN RETURN NULL; END IF;
  END IF;
  SELECT * INTO m FROM members WHERE id = m.id FOR UPDATE;
  IF m.claim_hash IS DISTINCT FROM $1 OR m.credential IS NULL
     OR coalesce(service.access_until, c.expires_at) <= clock_timestamp() THEN RETURN NULL; END IF;

  sealed := m.credential;
  UPDATE members SET credential = NULL, claim_hash = NULL, claimed_at = clock_timestamp() WHERE id = m.id;
  RETURN jsonb_build_object('cohortId', c.id, 'memberId', m.id, 'model', c.model, 'credential', sealed);
END
$body$;

CREATE OR REPLACE FUNCTION claim_job(text, integer, boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, tabehodai_cohort, pg_temp
AS $body$
DECLARE
  holder uuid;
  activation_id uuid;
  allowance_id uuid;
  j jobs%ROWTYPE;
  c cohorts%ROWTYPE;
  service cohort_commitment_service%ROWTYPE;
  claimed timestamptz;
BEGIN
  IF $1 IS NULL OR $1 !~ '^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,79}$'
     OR $2 IS NULL OR $2 NOT BETWEEN 1 AND 900 THEN
    RAISE EXCEPTION USING ERRCODE = 'TH400', MESSAGE = 'Invalid worker lease';
  END IF;

  SELECT cohort_id INTO holder FROM capacity WHERE singleton FOR UPDATE;
  claimed := clock_timestamp();

  SELECT q.* INTO j
  FROM jobs q JOIN cohorts cohort ON cohort.id = q.cohort_id
  LEFT JOIN cohort_commitment_service authored ON authored.cohort_id = cohort.id
  WHERE q.completed_at IS NULL AND q.hold_at IS NULL AND q.available_at <= claimed
    AND (q.lease_until IS NULL OR q.lease_until <= claimed)
    AND (q.valid_until IS NULL OR q.valid_until > claimed)
    AND CASE q.kind
      WHEN 'confirm' THEN cohort.state = 'open' AND q.attempts < 3
        AND ((cohort.funding_approved AND cohort.join_expires_at > claimed)
          OR ($3 IS TRUE AND authored.state = 'verifying'
            AND authored.verification_until = q.valid_until AND authored.verification_until > claimed
            AND EXISTS (SELECT FROM cohort_commitment_enrollments e
              WHERE e.cohort_id = cohort.id AND e.member_id = q.member_id AND e.verified_at IS NULL)))
        AND EXISTS (SELECT FROM members m WHERE m.id = q.member_id AND m.confirmed_at IS NULL)
      WHEN 'activate' THEN (cohort.funding_approved AND (holder IS NULL OR holder = cohort.id)
        AND cohort.state IN ('queued', 'starting')) OR ($3 IS TRUE AND authored.state IN ('queued', 'starting'))
      WHEN 'notify' THEN cohort.state = 'active' OR ($3 IS TRUE AND authored.state = 'active')
      WHEN 'teardown' THEN (holder = cohort.id AND cohort.state IN ('active', 'ending'))
        OR ($3 IS NOT NULL AND authored.state IN ('queued', 'starting', 'active', 'ending')
          AND (authored.state = 'ending' OR authored.access_until <= claimed))
    END
  ORDER BY CASE q.kind WHEN 'teardown' THEN 0 WHEN 'activate' THEN 1 ELSE 2 END, q.available_at, q.id
  LIMIT 1 FOR UPDATE OF q SKIP LOCKED;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  UPDATE jobs
  SET lease_token = gen_random_uuid(), lease_until = claimed + make_interval(secs => $2),
      worker_id = $1, attempts = attempts + 1
  WHERE id = j.id RETURNING * INTO j;

  SELECT * INTO c FROM cohorts WHERE id = j.cohort_id;
  SELECT * INTO service FROM cohort_commitment_service WHERE cohort_id = j.cohort_id;
  IF j.kind = 'activate' THEN
    IF service.approval IS NOT NULL THEN
      UPDATE cohort_commitment_service SET state = 'starting' WHERE cohort_id = c.id;
    ELSE
      UPDATE capacity SET cohort_id = j.cohort_id WHERE singleton;
      UPDATE cohorts SET state = 'starting' WHERE id = j.cohort_id;
    END IF;
  ELSIF j.kind = 'teardown' THEN
    IF service.approval IS NOT NULL THEN
      UPDATE cohort_commitment_service SET state = 'ending' WHERE cohort_id = c.id;
    ELSE
      UPDATE cohorts SET state = 'ending' WHERE id = j.cohort_id;
    END IF;
  END IF;
  SELECT q.id, q.runner_allowance_id INTO activation_id, allowance_id
  FROM jobs q WHERE q.cohort_id = c.id AND q.kind = 'activate';

  RETURN jsonb_build_object(
    'id', j.id, 'kind', j.kind, 'leaseToken', j.lease_token, 'attempt', j.attempts,
    'createdAt', j.created_at, 'submittedAt', j.submitted_at, 'probePodId', j.probe_pod_id,
    'probeAccessUntil', j.probe_access_until, 'validUntil', j.valid_until,
    'expiresAt', coalesce(service.access_until, c.expires_at),
    'activationJobId', activation_id, 'runnerAllowanceId', allowance_id,
    'cohort', jsonb_build_object('id', c.id, 'ownerId', c.owner_id, 'model', c.model,
                                 'durationSeconds', c.duration_seconds,
                                 'memberCount', c.member_count, 'concurrency', c.concurrency),
    'members', coalesce((
      SELECT jsonb_agg(jsonb_build_object('id', m.id, 'email', m.email)
        || CASE WHEN service.approval IS NOT NULL THEN jsonb_build_object('tierId', (
          SELECT (entry->>'tierId')::integer FROM jsonb_array_elements(service.approval->'enrollments') entry
          WHERE entry->>'memberId' = m.id::text
        )) ELSE '{}'::jsonb END ORDER BY m.id)
      FROM members m WHERE m.cohort_id = c.id
        AND (m.id = j.member_id OR (j.member_id IS NULL AND (
          (service.approval IS NULL AND m.confirmed_at IS NOT NULL) OR EXISTS (
            SELECT FROM jsonb_array_elements(service.approval->'enrollments') e WHERE e->>'memberId' = m.id::text
          ))))
    ), '[]'::jsonb)
  ) || CASE
    WHEN j.kind = 'confirm' AND NOT c.funding_approved THEN jsonb_build_object('tierConfirmation', true)
    WHEN service.approval IS NOT NULL THEN jsonb_build_object('commitment',
      jsonb_build_object('approval', service.approval, 'accessUntil', service.access_until))
    ELSE '{}'::jsonb END;
END
$body$;

CREATE OR REPLACE FUNCTION claim_job(text, integer)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, tabehodai_cohort, pg_temp
AS $body$ SELECT claim_job($1, $2, NULL::boolean) $body$;

CREATE OR REPLACE FUNCTION locked_job(uuid, uuid)
RETURNS jobs LANGUAGE sql
SET search_path = pg_catalog, tabehodai_cohort, pg_temp
AS $body$
  WITH locked AS MATERIALIZED (
    SELECT j AS job, j.lease_until
    FROM jobs j
    WHERE id = $1 AND lease_token = $2 AND completed_at IS NULL AND hold_at IS NULL
      AND lease_until > clock_timestamp()
    FOR UPDATE
  )
  -- The deadline can pass while PostgreSQL waits for the row lock.
  SELECT job FROM locked WHERE lease_until > clock_timestamp()
$body$;

CREATE OR REPLACE FUNCTION renew_lease(uuid, uuid, integer)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, tabehodai_cohort, pg_temp
AS $body$
DECLARE
  j jobs%ROWTYPE := locked_job($1, $2);
BEGIN
  IF $3 IS NULL OR $3 NOT BETWEEN 1 AND 900 THEN
    RAISE EXCEPTION USING ERRCODE = 'TH400', MESSAGE = 'Invalid worker lease';
  END IF;
  IF j.id IS NULL THEN
    RETURN false;
  END IF;
  UPDATE jobs SET lease_until = clock_timestamp() + make_interval(secs => $3) WHERE id = j.id;
  RETURN true;
END
$body$;

CREATE OR REPLACE FUNCTION retry_job(uuid, uuid, text, integer)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, tabehodai_cohort, pg_temp
AS $body$
DECLARE
  j jobs%ROWTYPE := locked_job($1, $2);
  ready timestamptz;
BEGIN
  IF NOT valid_code($3) OR $4 IS NULL OR $4 NOT BETWEEN 0 AND 86400 THEN
    RAISE EXCEPTION USING ERRCODE = 'TH400', MESSAGE = 'Invalid retry';
  END IF;
  IF j.id IS NULL THEN
    RETURN false;
  END IF;
  ready := clock_timestamp() + make_interval(secs => $4);
  UPDATE jobs
  SET lease_token = NULL, lease_until = NULL, last_code = $3, available_at = ready,
      hold_at = CASE WHEN j.kind = 'confirm' AND j.attempts >= 3 THEN clock_timestamp() END
  WHERE id = j.id;
  RETURN true;
END
$body$;

CREATE OR REPLACE FUNCTION quarantine_job(uuid, uuid, text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, tabehodai_cohort, pg_temp
AS $body$
DECLARE
  j jobs%ROWTYPE := locked_job($1, $2);
BEGIN
  IF NOT valid_code($3) THEN
    RAISE EXCEPTION USING ERRCODE = 'TH400', MESSAGE = 'Invalid hold code';
  END IF;
  IF j.id IS NULL THEN
    RETURN false;
  END IF;
  UPDATE jobs
  SET hold_at = clock_timestamp(), last_code = $3, lease_token = NULL, lease_until = NULL
  WHERE id = j.id;
  RETURN true;
END
$body$;

CREATE OR REPLACE FUNCTION resume_job(uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, tabehodai_cohort, pg_temp
AS $body$
BEGIN
  UPDATE jobs
  SET hold_at = NULL, available_at = clock_timestamp()
  WHERE id = $1 AND hold_at IS NOT NULL AND completed_at IS NULL
    AND (valid_until IS NULL OR valid_until > clock_timestamp())
    AND (kind <> 'confirm' OR attempts < 3);
  RETURN FOUND;
END
$body$;

CREATE OR REPLACE FUNCTION record_verification_hash(uuid, uuid, text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, tabehodai_cohort, pg_temp
AS $body$
DECLARE
  j jobs%ROWTYPE := locked_job($1, $2);
  c cohorts%ROWTYPE;
BEGIN
  IF NOT valid_hash($3) THEN
    RAISE EXCEPTION USING ERRCODE = 'TH400', MESSAGE = 'Invalid confirmation token hash';
  END IF;
  IF j.id IS NULL OR j.kind <> 'confirm' THEN
    RETURN false;
  END IF;
  SELECT * INTO c FROM cohorts WHERE id = j.cohort_id FOR UPDATE;
  IF c.state <> 'open' OR least(j.valid_until, j.lease_until) <= clock_timestamp()
     OR (c.funding_approved AND c.join_expires_at <= clock_timestamp())
     OR (NOT c.funding_approved AND NOT EXISTS (
       SELECT FROM cohort_commitment_service WHERE cohort_id = c.id AND verification_until = j.valid_until
     )) THEN
    RETURN false;
  END IF;
  UPDATE members SET verification_hash = $3
  WHERE id = j.member_id AND confirmed_at IS NULL
    AND NOT EXISTS (SELECT FROM cohort_commitment_enrollments e
      WHERE e.cohort_id = c.id AND e.member_id = j.member_id AND e.verified_at IS NOT NULL)
    AND (verification_hash IS NULL OR verification_hash = $3);
  RETURN FOUND;
END
$body$;

CREATE OR REPLACE FUNCTION record_activation_submission(uuid, uuid, uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, tabehodai_cohort, pg_temp
AS $body$
DECLARE
  j jobs%ROWTYPE := locked_job($1, $2);
BEGIN
  IF $3 IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'TH400', MESSAGE = 'Invalid runner allowance';
  END IF;
  IF j.id IS NULL OR j.kind <> 'activate' OR j.submitted_at IS NOT NULL
     OR EXISTS (SELECT FROM cohort_commitment_service WHERE cohort_id = j.cohort_id) THEN
    RETURN false;
  END IF;
  UPDATE jobs SET submitted_at = clock_timestamp(), runner_allowance_id = $3 WHERE id = j.id;
  RETURN true;
END
$body$;

CREATE OR REPLACE FUNCTION record_activation_probe(uuid, uuid, text, timestamptz, integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, tabehodai_cohort, pg_temp
AS $body$
DECLARE
  j jobs%ROWTYPE := locked_job($1, $2);
  duration integer;
  current_time_ms timestamptz := date_trunc('milliseconds', clock_timestamp());
  ends timestamptz;
BEGIN
  IF $3 IS NULL OR $3 !~ '^[a-z0-9_-]{1,64}$' THEN
    RAISE EXCEPTION USING ERRCODE = 'TH400', MESSAGE = 'Invalid runner identity';
  END IF;
  IF j.id IS NULL OR j.kind <> 'activate' OR j.submitted_at IS NULL
     OR EXISTS (SELECT FROM cohort_commitment_service WHERE cohort_id = j.cohort_id) THEN
    RETURN NULL;
  END IF;
  IF j.probe_pod_id IS NULL THEN
    SELECT duration_seconds INTO duration FROM cohorts WHERE id = j.cohort_id;
    ends := current_time_ms + make_interval(secs => duration);
  ELSIF j.probe_pod_id = $3 AND j.probe_access_until > current_time_ms THEN
    ends := j.probe_access_until;
  ELSE
    RETURN NULL;
  END IF;

  IF $4 IS NULL OR NOT isfinite($4) OR $5 IS NULL OR $5 NOT BETWEEN 1 AND 3600
     OR $4 < ends + make_interval(secs => $5) THEN
    RAISE EXCEPTION USING ERRCODE = 'TH422', MESSAGE = 'Runner lease cannot cover the cohort window';
  END IF;
  IF j.probe_pod_id IS NULL THEN
    UPDATE jobs SET probe_pod_id = $3, probe_access_until = ends WHERE id = j.id;
  END IF;
  RETURN jsonb_build_object('podId', $3, 'accessUntil', ends);
END
$body$;

CREATE OR REPLACE FUNCTION complete_activation(uuid, uuid, jsonb, timestamptz, integer)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, tabehodai_cohort, pg_temp
AS $body$
DECLARE
  j jobs%ROWTYPE := locked_job($1, $2);
  c cohorts%ROWTYPE;
  service cohort_commitment_service%ROWTYPE;
  permitted_count integer;
  ready_at timestamptz;
  ends timestamptz;
BEGIN
  IF j.id IS NULL OR j.kind <> 'activate' THEN RETURN false; END IF;
  SELECT * INTO c FROM cohorts WHERE id = j.cohort_id FOR UPDATE;
  SELECT * INTO service FROM cohort_commitment_service WHERE cohort_id = c.id FOR UPDATE;
  IF service.approval IS NOT NULL AND service.state = 'starting' THEN
    ends := service.access_until;
    permitted_count := jsonb_array_length(service.approval->'enrollments');
  ELSIF c.funding_approved AND c.state = 'starting' THEN
    ends := j.probe_access_until;
    permitted_count := c.member_count;
  END IF;
  IF ends IS NULL OR j.lease_until <= clock_timestamp() THEN RETURN false; END IF;

  IF $3 IS NULL OR jsonb_typeof($3) <> 'array' THEN
    RAISE EXCEPTION USING ERRCODE = 'TH400', MESSAGE = 'Invalid activation credentials';
  END IF;
  IF jsonb_array_length($3) <> permitted_count OR EXISTS (
    SELECT FROM jsonb_array_elements($3) item
    LEFT JOIN members m ON m.id::text = item->>'memberId' AND m.cohort_id = c.id
    WHERE m.id IS NULL OR (service.approval IS NULL AND m.confirmed_at IS NULL)
      OR NOT valid_hash(item->>'claimHash')
      OR length(coalesce(item->>'credential', '')) NOT BETWEEN 42 AND 723
      OR item->>'credential' !~ '^v1\.[a-zA-Z0-9_-]+$'
      OR (service.approval IS NOT NULL AND NOT EXISTS (
        SELECT FROM jsonb_array_elements(service.approval->'enrollments') e WHERE e->>'memberId' = m.id::text
      ))
  ) OR (SELECT count(DISTINCT item->>'memberId') FROM jsonb_array_elements($3) item) <> permitted_count
    OR (SELECT count(DISTINCT item->>'claimHash') FROM jsonb_array_elements($3) item) <> permitted_count THEN
    RAISE EXCEPTION USING ERRCODE = 'TH400', MESSAGE = 'Invalid activation credentials';
  END IF;

  ready_at := clock_timestamp();
  IF j.lease_until <= ready_at OR ends <= ready_at THEN
    RETURN false;
  END IF;
  IF $4 IS NULL OR NOT isfinite($4) OR $5 IS NULL OR $5 NOT BETWEEN 1 AND 3600
     OR $4 < ends + make_interval(secs => $5)
     OR (service.approval IS NOT NULL AND $4 IS DISTINCT FROM (service.approval->>'expiresAt')::timestamptz) THEN
    RAISE EXCEPTION USING ERRCODE = 'TH422', MESSAGE = 'Runner lease cannot cover the cohort window';
  END IF;

  UPDATE members m
  SET credential = item->>'credential', claim_hash = item->>'claimHash'
  FROM jsonb_array_elements($3) item
  WHERE m.cohort_id = c.id AND m.id::text = item->>'memberId';

  INSERT INTO jobs (cohort_id, member_id, kind, valid_until)
  SELECT c.id, m.id, 'notify', ends FROM members m WHERE m.cohort_id = c.id AND m.claim_hash IS NOT NULL;
  IF service.approval IS NOT NULL THEN
    UPDATE cohort_commitment_service SET state = 'active', starts_at = ready_at WHERE cohort_id = c.id;
  ELSE
    INSERT INTO jobs (cohort_id, kind, available_at) VALUES (c.id, 'teardown', ends);
    UPDATE cohorts SET state = 'active', starts_at = ends - make_interval(secs => c.duration_seconds),
                       expires_at = ends WHERE id = c.id;
  END IF;
  UPDATE jobs SET completed_at = ready_at, lease_token = NULL, lease_until = NULL WHERE id = j.id;
  RETURN true;
END
$body$;

CREATE OR REPLACE FUNCTION fail_activation(uuid, uuid, text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, tabehodai_cohort, pg_temp
AS $body$
DECLARE
  j jobs%ROWTYPE := locked_job($1, $2);
BEGIN
  IF NOT valid_code($3) THEN
    RAISE EXCEPTION USING ERRCODE = 'TH400', MESSAGE = 'Invalid failure code';
  END IF;
  IF j.id IS NULL OR j.kind <> 'activate'
     OR EXISTS (SELECT FROM cohort_commitment_service WHERE cohort_id = j.cohort_id) THEN
    RETURN false;
  END IF;

  UPDATE cohorts SET
    state = CASE WHEN j.submitted_at IS NULL THEN 'failed' ELSE 'ending' END,
    failure_code = $3 WHERE id = j.cohort_id;
  UPDATE jobs SET completed_at = clock_timestamp(), lease_token = NULL, lease_until = NULL WHERE id = j.id;

  IF j.submitted_at IS NULL THEN
    UPDATE capacity SET cohort_id = NULL WHERE singleton AND cohort_id = j.cohort_id;
  ELSE
    INSERT INTO jobs (cohort_id, kind) VALUES (j.cohort_id, 'teardown');
  END IF;
  RETURN true;
END
$body$;

CREATE OR REPLACE FUNCTION complete_job(uuid, uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, tabehodai_cohort, pg_temp
AS $body$
DECLARE
  j jobs%ROWTYPE := locked_job($1, $2);
BEGIN
  IF j.id IS NULL OR j.kind = 'activate' THEN
    RETURN false;
  END IF;

  IF j.kind = 'teardown' THEN
    UPDATE cohort_commitment_service SET state = CASE WHEN starts_at IS NULL THEN 'failed' ELSE 'ended' END
    WHERE cohort_id = j.cohort_id AND state = 'ending';
    IF NOT FOUND THEN
      UPDATE cohorts SET state = CASE WHEN failure_code IS NULL THEN 'ended' ELSE 'failed' END
      WHERE id = j.cohort_id;
      UPDATE capacity SET cohort_id = NULL WHERE singleton AND cohort_id = j.cohort_id;
    END IF;
    UPDATE members SET credential = NULL, claim_hash = NULL WHERE cohort_id = j.cohort_id;
  END IF;

  UPDATE jobs SET completed_at = clock_timestamp(), lease_token = NULL, lease_until = NULL WHERE id = j.id;
  RETURN true;
END
$body$;

GRANT EXECUTE ON FUNCTION
  create_organizer_account(text, text, text), organizer_account_credentials(text), organizer_account_handle(text)
TO tabehodai_cohort_web;

GRANT EXECUTE ON FUNCTION
  offerings(), recruiting_offerings(), list_cohorts(text), cohort_status(text, uuid),
  create_cohort(text, uuid, text, integer, integer, integer, text),
  create_recruiting_cohort(text, uuid, text, integer, integer, integer, text),
  stripe_test_offers(), stripe_test_quotes(), create_stripe_test_cohort(text, uuid, text, integer, integer, integer, text, text),
  invite_status(text), join_cohort(text, text, text), member_status(text),
  join_cohort(text, text, text, uuid, integer), publish_commitment_plan(text, uuid, jsonb),
  choose_commitment_tier(uuid, text, uuid, integer, text), commitment_signup_preview(uuid, text),
  publish_peak_windows(text, uuid, text, integer[], integer[], integer[]),
  choose_peak_windows(text, uuid, integer[]), save_peak_preferences(text, integer[]),
  confirm_contact(text), request_commitment_confirmation(uuid, text), redeem_claim(text)
TO tabehodai_cohort_web;

GRANT EXECUTE ON FUNCTION
  claim_job(text, integer), claim_job(text, integer, boolean), renew_lease(uuid, uuid, integer), retry_job(uuid, uuid, text, integer),
  quarantine_job(uuid, uuid, text), resume_job(uuid), record_verification_hash(uuid, uuid, text),
  record_activation_submission(uuid, uuid, uuid), record_activation_probe(uuid, uuid, text, timestamptz, integer),
  complete_activation(uuid, uuid, jsonb, timestamptz, integer),
  fail_activation(uuid, uuid, text), complete_job(uuid, uuid)
TO tabehodai_cohort_worker;

COMMIT;
