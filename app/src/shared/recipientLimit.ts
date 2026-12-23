/**
 * S256: first-round recipient cap for a single message / cron job.
 * Mirrors the service limit (MAX_CHAIN_ROUNDS = 12 in service/src/peer_dispatch.rs / activity.rs,
 * MAX_RECIPIENTS = 12 in service/src/cron.rs). Team member totals are a separate limit and are
 * NOT capped by this value.
 */
export const MAX_RECIPIENTS = 12;
/** Fixed error code when a request names more than MAX_RECIPIENTS recipients (no side effects). */
export const TOO_MANY_RECIPIENTS = 'TOO_MANY_RECIPIENTS';
