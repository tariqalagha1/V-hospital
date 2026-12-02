/**
 * Failure injection.
 *
 * Set VH_FAILPOINT to a checkpoint name to make the server throw at that point; `name@2` throws on
 * the second hit, not the first. Only active when the variable is set, so a normal server never
 * pays for it beyond a process.env read.
 *
 * The point is to prove atomicity by evidence: abort between two statements of a mutation and then
 * check that the database holds no half-written record, no missing audit row and no wrong balance.
 */

import { HttpError } from './errors.mjs';

const hits = new Map();

export function hit(name) {
  const spec = process.env.VH_FAILPOINT;
  if (!spec) return;

  const [target, nthRaw] = spec.split('@');
  if (target !== '*' && target !== name) return;

  const nth = nthRaw ? Number(nthRaw) : 1;
  const count = (hits.get(name) ?? 0) + 1;
  hits.set(name, count);
  if (count < nth) return;

  throw new HttpError(500, 'injected_failure', `Injected failure at ${name} (hit ${count}).`);
}

export function resetFailpointCounters() {
  hits.clear();
}
