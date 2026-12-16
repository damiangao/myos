/**
 * Delegate-child identity for budget guards.
 *
 * Why this exists: a PID cannot tell an in-process delegate child from its
 * parent, so a same-process child could otherwise spend the parent's
 * reserved tail slots and tail money. An installed development-trial guard
 * (scripts/trial-dev-guard.mjs, loaded via --import) publishes a hook on
 * globalThis under Symbol.for('myos.devTrialGuard.childIdentity.v1'); the
 * delegate runtime wraps every child execution span in that hook, and the
 * guard honors only its own token when it classifies a request. Without a
 * guard installed the hook is absent and every helper here is a no-op, so
 * ordinary runs pay nothing. A child mark only ever restricts a request;
 * it can never mint parent rights.
 */

type DevTrialChildHook = {
  runAsDelegateChild?: <T>(fn: () => T) => T;
  enterDelegateChild?: () => unknown;
  exitDelegateChild?: (handle: unknown) => void;
};

const HOOK_KEY = Symbol.for('myos.devTrialGuard.childIdentity.v1');

function devTrialChildHook(): DevTrialChildHook | undefined {
  const hook = (globalThis as any)[HOOK_KEY];
  return hook && typeof hook === 'object' ? (hook as DevTrialChildHook) : undefined;
}

/** Run `fn` marked as a delegate child when a budget guard is installed. */
export function withDelegateChildIdentity<T>(fn: () => Promise<T> | T): Promise<T> | T {
  const hook = devTrialChildHook();
  if (hook && typeof hook.runAsDelegateChild === 'function') {
    return hook.runAsDelegateChild(fn);
  }
  return fn();
}

/** Active background-child marks, keyed by job id so enter/exit stay paired. */
const backgroundChildHandles = new Map<string, unknown>();

/**
 * Mark a background child as running until its terminal commit. The mark
 * spans the durable submit -> settle -> finalize phases, during which the
 * child turn (and any guided follow-up) executes on the harness loop.
 */
export function enterDelegateChildIdentity(jobId: string): void {
  if (!jobId || backgroundChildHandles.has(jobId)) return;
  const hook = devTrialChildHook();
  if (!hook || typeof hook.enterDelegateChild !== 'function') return;
  backgroundChildHandles.set(jobId, hook.enterDelegateChild());
}

/** Release the background-child mark for a job; a no-op when never entered. */
export function exitDelegateChildIdentity(jobId: string): void {
  if (!jobId || !backgroundChildHandles.has(jobId)) return;
  const handle = backgroundChildHandles.get(jobId);
  backgroundChildHandles.delete(jobId);
  const hook = devTrialChildHook();
  if (hook && typeof hook.exitDelegateChild === 'function') {
    hook.exitDelegateChild(handle);
  }
}
