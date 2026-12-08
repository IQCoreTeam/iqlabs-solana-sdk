// The limiter against a real web3.js Connection and a local RPC that rate
// limits like a provider does. web3.js hides a 429 behind its own retry, so
// only the real client shows whether the limiter notices one.
import {createServer} from "node:http";
import type {AddressInfo} from "node:net";
import assert from "node:assert/strict";
import {Connection} from "@solana/web3.js";
import {createRateLimiter} from "../../src/sdk/utils/rate_limiter";

const SIGNATURE = "5".repeat(88);

async function run(label: string, {sendsPerSecond, latencyMs, sends}: {sendsPerSecond: number; latencyMs: number; sends: number}) {
    let lastAccepted = 0;
    const rejectedAt: number[] = [];
    let served = 0;
    const server = createServer((req, res) => {
        let body = "";
        req.on("data", (chunk) => (body += chunk));
        req.on("end", () => setTimeout(() => {
            const now = Date.now();
            if (sendsPerSecond && now - lastAccepted < 1000 / sendsPerSecond) {
                rejectedAt.push(served);
                res.writeHead(429, "Too Many Requests").end();
                return;
            }
            lastAccepted = now;
            served++;
            res.writeHead(200, {"content-type": "application/json"});
            res.end(JSON.stringify({jsonrpc: "2.0", id: JSON.parse(body).id, result: SIGNATURE}));
        }, latencyMs));
    });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const connection = new Connection(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    const limiter = createRateLimiter(2)!; // the "light" profile
    const quiet = console.error;
    console.error = () => {};
    const started = Date.now();
    try {
        for (let i = 0; i < sends; i++) {
            await limiter.paced(() => connection.sendRawTransaction(Buffer.from([i]), {skipPreflight: true}));
        }
    } finally {
        console.error = quiet;
        server.close();
    }
    const seconds = (Date.now() - started) / 1000;
    const late = rejectedAt.filter((at) => at >= sends / 2).length;
    console.log(`${label}: ${sends} sends in ${seconds.toFixed(1)}s, ${rejectedAt.length} rate limited (${late} in the second half)`);
    return {seconds, limited: rejectedAt.length, late};
}

async function main() {
    const free = await run("1 send/s RPC", {sendsPerSecond: 1, latencyMs: 60, sends: 24});
    assert.ok(free.limited > 0, "the stub never rate limited, so nothing was tested");
    assert.equal(free.late, 0, "still being rate limited after backing off");

    const paid = await run("unlimited RPC", {sendsPerSecond: 0, latencyMs: 60, sends: 12});
    assert.equal(paid.limited, 0);
    assert.ok(paid.seconds < 7, `an RPC that kept up was slowed down (${paid.seconds}s)`);

    const slowLink = await run("unlimited RPC, slow link", {sendsPerSecond: 0, latencyMs: 700, sends: 8});
    assert.ok(slowLink.seconds < 7, `a slow network was taken for a rate limit (${slowLink.seconds}s)`);

    console.log("ok");
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
