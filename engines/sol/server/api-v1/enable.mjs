/* Is public API v1 switched on for this deployment?
 *
 * Default OFF. The API is additive, so it cannot break the site, but it is a new
 * public surface: the owner turns it on deliberately per deployment, and turning
 * it off takes the whole /api/v1 prefix away without a redeploy of anything else.
 *
 *   API_V1_ENABLED=1   serve /api/v1
 *   anything else      404 (the site answers, as for any other unknown path)
 *
 * Reads env each call rather than caching at import, so tests and a redeploy with a
 * different setting both behave. */
export function apiV1Enabled(env = process.env) {
  return env.API_V1_ENABLED === '1';
}

/** What /api/v1/params says about this deployment. */
export function apiV1Status(env = process.env) {
  return { enabled: apiV1Enabled(env), switch: 'API_V1_ENABLED=1' };
}