import { serializeKey } from "./keys";
import { markExternalLoader } from "./ownership";
import type { LaneExternalLoader, LaneKey, LaneLoaderContext } from "./types";

/**
 * How long an external read waits for its publication before rejecting: an
 * unpublished key must fail in-session instead of hanging as a fallback.
 */
export const EXTERNAL_TIMEOUT = 10_000;

/** Rejection when no publication arrived in time; carries the key. */
export class LaneExternalTimeoutError extends Error {
  readonly key: LaneKey;
  readonly keyId: string;

  constructor(key: LaneKey, timeout: number) {
    const keyId = serializeKey(key);

    super(
      // Diagnosis in dev, identification in prod — see `LaneOwnershipError`
      // for why the condition wraps the literal directly.
      typeof process !== "undefined" && process.env.NODE_ENV !== "production"
        ? `No publication arrived for ${keyId} within ${timeout}ms. A read ` +
            "with `loader: external` waits for its owner to publish the key. " +
            "Either the key was never published — check that a " +
            "`<LaneHydration>` boundary (or whatever publishes this lane) " +
            "seeds exactly this key — or it was invalidated or collected and " +
            "nobody published it again. For the second: give `createLane` / " +
            "`<LaneProvider>` a `refresh` (`() => router.refresh()`, " +
            "`() => revalidator.revalidate()`) so Lane can ask the owner to " +
            "publish again, or have the owner publish again itself."
        : `No publication arrived for ${keyId} within ${timeout}ms.`,
    );

    this.name = "LaneExternalTimeoutError";
    this.key = key;
    this.keyId = keyId;
  }
}

/**
 * Loader for a value the client does not fetch (RSC payload via
 * `<LaneHydration>`, router loader data): `laneRead<Task>({ key, loader: external })`.
 * A real loader by design, so every read path stays one unconditional
 * `readOrCreate`.
 *
 * It never resolves, because it has nothing to resolve with: the value arrives
 * as a publication that replaces this read, and the store hands it to whoever
 * was waiting the way it does for any displaced read (`LaneInFlight` in
 * core.ts). All that is left here is to give up — after {@link EXTERNAL_TIMEOUT}
 * it rejects with {@link LaneExternalTimeoutError}, and once that has been
 * reported the store drops it (`REJECTION_HOLD` in core.ts), so a later read
 * starts a fresh wait. An abort takes the timer with it and leaves the promise
 * unsettled. It never fetches: the loader is the owner's, and the ask for it is
 * the lane's `refresh` (see `askOwner` in core.ts), fired by the read rather
 * than from in here.
 */
const externalLoader = (
  context: LaneLoaderContext<unknown>,
): Promise<unknown> =>
  new Promise<unknown>((_resolve, reject) => {
    const { key, signal } = context;

    const timer = setTimeout(() => {
      reject(new LaneExternalTimeoutError(key, EXTERNAL_TIMEOUT));
    }, EXTERNAL_TIMEOUT);

    signal.addEventListener("abort", () => clearTimeout(timer));
  });

export const external = markExternalLoader(
  externalLoader,
) as unknown as LaneExternalLoader;
