// The NOTAM part of one collection: two locations at a time, 2.1 s apart, and what is
// missing asked for again later in the same collection.
const PACE = 2100;
export const RETRY_AFTER = 5 * 60000;
export const MAX_RETRIES = 2;

/** Ask for `codes`. Stops after three pairs in a row that failed entirely. */
export async function collectAviation(codes, {refresh, report, deadline, pause, log, now = Date.now}) {
  let failedPairs = 0;
  for (let i = 0; i < codes.length && now() < deadline; i += 2) {
    const pair = codes.slice(i, i + 2);
    let pairFailed = true;
    for (const [n, code] of pair.entries()) {
      if (n) await pause(PACE);
      const result = await refresh(code);
      report[code] = {count: result.items.length, fetchedAt: result.fetchedAt, error: result.error};
      if (!result.error) pairFailed = false;
    }
    log('notam', {codes: pair, results: pair.map(c => report[c])});
    failedPairs = pairFailed ? failedPairs + 1 : 0;
    if (failedPairs >= 3) { log('notam-stopped', {reason: 'three consecutive failed pairs'}); break; }
    await pause(PACE);
  }
  report[Symbol.for('askedAt')] = now();
}

const missing = (codes, report) => codes.filter(code => !report[code] || report[code].error);

/** Ask again for the locations that failed or were not reached, five minutes after the last try, at most twice. */
export async function retryAviation(codes, context) {
  const {report, deadline, pause, log, now = Date.now} = context;
  for (let round = 1; round <= MAX_RETRIES; round++) {
    const left = missing(codes, report);
    const wait = Math.max(0, (report[Symbol.for('askedAt')] ?? 0) + RETRY_AFTER - now());
    if (!left.length || now() + wait >= deadline) return;
    if (wait) await pause(wait);
    log('notam-retry', {round, codes: left.length});
    await collectAviation(left, context);
  }
}

/** ok: every location; partial: some; failed: none. */
export function aviationState(codes, report) {
  const left = missing(codes, report), ok = codes.length - left.length;
  const reasons = [...new Set(left.map(code => report[code]?.error).filter(Boolean))];
  return {state: !left.length ? 'ok' : ok ? 'partial' : 'failed', locations: codes.length, ok,
    ...(left.length ? {missing: left.length > 20 ? [...left.slice(0, 20), `+${left.length - 20}`] : left, reasons} : {})};
}
