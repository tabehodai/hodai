-- Included by install.sql under the cohort owner and inside its transaction.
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
