import assert from "node:assert/strict";
import { run } from "../dist/commands.js";

if (process.env.RUN_LIVE_TESTS !== "1") {
	console.error("Set RUN_LIVE_TESTS=1 to enable public network checks.");
	process.exit(1);
}

// Use an empty environment for every invocation, even on a configured workstation.
const keyless = (...args) => run(args, {});
const vault = "0xdfc24b077bc1425ad1dea75bcb6f8158e10df303";
const rows = await keyless("markets");
const btc = rows.find((m) => m.kind === "perp" && m.symbol === "BTC");
assert.ok(btc && Number(btc.markPx) > 0);
assert.ok(rows.some((m) => m.kind === "spot"));
const info = await keyless("vault-info", "--vault", vault);
assert.equal(info.vaultAddress, vault);
assert.ok(info.name && info.leader && Array.isArray(info.positions));
const trade = ["--symbol", "BTC", "--side", "buy", "--qty", "0.0002"];
const limit = await keyless("limit", ...trade, "--price", btc.markPx);
const twap = await keyless(
	"twap",
	...trade,
	"--slices",
	"2",
	"--interval-sec",
	"30",
);
// HLP can have a large position and many open orders. These limits are for preview only.
const unwind = await keyless(
	"unwind",
	"--address",
	vault,
	"--symbol",
	"BTC",
	"--max-notional-usd",
	"1000000000000",
	"--max-open-orders",
	"1000000",
);
for (const plan of [limit, twap, unwind]) {
	assert.equal(plan.mode, "dry-run");
	assert.ok(!("submissions" in plan));
}
assert.equal(limit.orders.length, 1);
assert.equal(twap.orders.length, 2);
assert.ok(unwind.orders.every((o) => o.reduceOnly && o.symbol === "BTC"));
console.log("Keyless checks passed", {
	markets: rows.length,
	vault: info.name,
	unwindOrders: unwind.orders.length,
});
