/**
 * One place that says what an HTTP status means to a provider client, so every client reacts to
 * "throttled", "rejected", "absent" the same way instead of each spelling out its own status codes.
 *
 * The mapping is the protocol's, not a response the code was tuned against: a 429 is the defined
 * "too many requests" answer, a 401/403 is a rejected credential, and everything else falls into
 * server-side or client-side failure by class. A status not listed here is classified by its
 * hundred (4xx client, 5xx server), never ignored.
 */
export type HttpStatusClass = 'ok' | 'throttled' | 'unauthorized' | 'absent' | 'client' | 'server';

const BY_STATUS: Record<number, HttpStatusClass> = {
  401: 'unauthorized',
  403: 'unauthorized',
  404: 'absent',
  408: 'throttled',
  425: 'throttled',
  429: 'throttled',
  503: 'server',
};

export function classifyHttpStatus(status: number): HttpStatusClass {
  if (status >= 200 && status < 300) return 'ok';
  const known = BY_STATUS[status];
  if (known) return known;
  if (status >= 500) return 'server';
  if (status >= 400) return 'client';
  // 1xx/3xx reaching a JSON client means the call did not deliver data.
  return 'absent';
}

/** True for a status where asking again after a wait can succeed. */
export function isRetryableStatus(status: number): boolean {
  const cls = classifyHttpStatus(status);
  return cls === 'throttled' || cls === 'server';
}
