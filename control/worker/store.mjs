export function createWorkerStore(pool) {
  async function call(sql, ...args) {
    const { rows } = await pool.query(sql, args);
    return rows[0].result;
  }

  return {
    async claimJob(workerId, seconds, includeAuthored) {
      try {
        return await call("SELECT tabehodai_cohort.claim_job($1, $2, $3::boolean) AS result",
          workerId, seconds, includeAuthored === true);
      } catch (error) {
        // An older schema supports only funded pilot work.
        if (includeAuthored === true || error?.code !== "42883" || error.internalQuery) throw error;
        return call("SELECT tabehodai_cohort.claim_job($1, $2) AS result", workerId, seconds);
      }
    },
    renewLease: (id, token, seconds) => call(
      "SELECT tabehodai_cohort.renew_lease($1, $2, $3) AS result", id, token, seconds,
    ),
    recordActivationSubmission: (id, token, allowanceId) => call(
      "SELECT tabehodai_cohort.record_activation_submission($1, $2, $3) AS result",
      id, token, allowanceId,
    ),
    recordActivationProbe: (id, token, podId, runnerExpiry, grace) => call(
      "SELECT tabehodai_cohort.record_activation_probe($1, $2, $3, $4, $5) AS result",
      id, token, podId, runnerExpiry, grace,
    ),
    recordVerificationHash: (id, token, hash) => call(
      "SELECT tabehodai_cohort.record_verification_hash($1, $2, $3) AS result", id, token, hash,
    ),
    retryJob: (id, token, code, seconds) => call(
      "SELECT tabehodai_cohort.retry_job($1, $2, $3, $4) AS result", id, token, code, seconds,
    ),
    failActivation: (id, token, code) => call(
      "SELECT tabehodai_cohort.fail_activation($1, $2, $3) AS result", id, token, code,
    ),
    quarantineJob: (id, token, code) => call(
      "SELECT tabehodai_cohort.quarantine_job($1, $2, $3) AS result", id, token, code,
    ),
    completeActivation: (id, token, results, runnerExpiry, grace) => call(
      "SELECT tabehodai_cohort.complete_activation($1, $2, $3::jsonb, $4, $5) AS result",
      id, token, JSON.stringify(results), runnerExpiry, grace,
    ),
    completeJob: (id, token) => call(
      "SELECT tabehodai_cohort.complete_job($1, $2) AS result", id, token,
    ),
  };
}
