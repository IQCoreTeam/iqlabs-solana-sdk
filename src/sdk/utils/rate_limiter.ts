// web3.js answers a 429 by sleeping this long and retrying on its own, so the
// caller never sees the response. A call that ran this far past the fastest
// one seen on the same connection was rate limited.
const SILENT_RETRY_MS = 500;
const SLOWEST_DELAY_MS = 2000;

export const createRateLimiter = (maxRps: number) => {
    if (maxRps <= 0) {
        return null;
    }
    let minDelayMs = Math.max(1, Math.ceil(1000 / maxRps));
    let nextTime = 0;
    let fastestMs = Infinity;
    let slowCalls = 0;

    const wait = async () => {
        const now = Date.now();
        const scheduled = Math.max(now, nextTime);
        nextTime = scheduled + minDelayMs;
        const delay = scheduled - now;
        if (delay > 0) {
            await new Promise((resolve) => setTimeout(resolve, delay));
        }
    };
    /** Rate-limit response seen: halve the rate and keep it there. An RPC
     *  that could not take the configured rate will not take it a minute
     *  later either, and climbing back only earns the next 429. */
    const throttle = () => {
        minDelayMs = Math.min(SLOWEST_DELAY_MS, minDelayMs * 2);
    };

    return {
        wait,
        throttle,
        /** wait(), then run the call and slow down if the RPC rate limited
         *  it. One slow call can be the network, so it takes two. */
        paced: async <T>(call: () => Promise<T>): Promise<T> => {
            await wait();
            const started = Date.now();
            const result = await call();
            const took = Date.now() - started;
            if (took >= fastestMs + SILENT_RETRY_MS) {
                if (++slowCalls % 2 === 0) {
                    throttle();
                }
                // The RPC accepted this one only now, at the end of its
                // retries, so that is where the next gap is measured from.
                nextTime = Math.max(nextTime, Date.now() + minDelayMs);
            }
            fastestMs = Math.min(fastestMs, took);
            return result;
        },
    };
};
