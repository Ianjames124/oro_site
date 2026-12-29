/**
 * Long work in short turns.
 *
 * The server does everything in one thread, so work that takes seconds would keep everybody else waiting. Here it is
 * written as a generator that yields often; after each turn, other requests are answered first.
 */
const TURN_MS = 25;

/** Nobody waits for this work any more. */
export class WorkStopped extends Error {}

/** `unwanted` is asked between turns. */
export async function inTurns<T>(steps: Generator<undefined, T>, unwanted: () => boolean = () => false): Promise<T> {
  let since = performance.now();
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
    if (performance.now() - since < TURN_MS) continue;
    await new Promise((resolve) => setImmediate(resolve));
    if (unwanted()) throw new WorkStopped();
    since = performance.now();
  }
}
