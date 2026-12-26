import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { run } from "../dist/commands.js";
import { account, mock, target } from "./mock.mjs";

const limit = [
	"limit",
	"--symbol",
	"BTC",
	"--side",
	"buy",
	"--price",
	"60000",
	"--qty",
	"0.001",
];
const twap = [
	"twap",
	"--symbol",
	"BTC",
	"--side",
	"sell",
	"--qty",
	"0.002",
	"--slices",
	"2",
	"--interval-sec",
	"1",
];
function setup(t) {
	const dir = mkdtempSync(join(tmpdir(), "vault-ops-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const journal = join(dir, "orders.json");
	const { requests, data, customFetchFn } = mock();
	const env = {
		HYPERLIQUID_PRIVATE_KEY: `0x${randomBytes(32).toString("hex")}`,
		HYPERLIQUID_WALLET_ADDRESS: account,
	};
	const notices = [];
	const invoke = (args, credentials = env) =>
		run(
			[...args, "--journal", journal, "--testnet"],
			credentials,
			customFetchFn,
			(msg) => notices.push(msg),
		);
	const signed = () => requests.filter((r) => r.action);
	const entries = () => JSON.parse(readFileSync(journal, "utf8"));
	data.setReferrer = { status: "ok", response: { type: "default" } };
	data.order = {
		status: "ok",
		response: { type: "order", data: { statuses: [{ resting: { oid: 41 } }] } },
	};
	data.cancel = {
		status: "ok",
		response: { type: "cancel", data: { statuses: ["success"] } },
	};
	return { journal, requests, data, env, notices, invoke, signed, entries };
}
test("dry by default even with a key, no journal changes or signatures", async (t) => {
	const { invoke, journal, signed, notices } = setup(t);
	for (const args of [
		limit,
		twap,
		["unwind", "--address", account],
		["cancel-owned"],
	]) {
		const result = await invoke(args);
		assert.equal(result.mode, "dry-run");
	}
	assert.deepEqual(signed(), []);
	assert.deepEqual(notices, []);
	assert.equal(existsSync(journal), false);
});
test("live notice and key gate precede network calls", async (t) => {
	const { invoke, requests, notices } = setup(t);
	await assert.rejects(
		invoke([...limit, "--live"], {}),
		/HYPERLIQUID_PRIVATE_KEY/,
	);
	assert.match(notices[0], /SIEBLY.*0\.1%/);
	assert.equal(requests.length, 0);
});
test("caps and target checks precede any signed request", async (t) => {
	const { invoke, data, signed, env } = setup(t);
	await assert.rejects(
		invoke([...twap, "--live", "--max-notional-usd", "100"]),
		/cumulative/,
	);
	await assert.rejects(
		invoke([...limit, "--live", "--max-notional-usd", "50"]),
		/per-order/,
	);
	await assert.rejects(
		invoke(["unwind", "--address", target, "--live"]),
		/target/,
	);
	await assert.rejects(
		invoke([...limit, "--live"], {
			...env,
			HYPERLIQUID_WALLET_ADDRESS: target,
		}),
		/wallet/i,
	);
	data.openOrders = [{ oid: 8, coin: "BTC" }];
	await assert.rejects(
		invoke([...limit, "--live", "--max-open-orders", "1"]),
		/open/,
	);
	assert.deepEqual(signed(), []);
});
test("SDK signs vault orders with referral and approved builder, tracks only its own cancels", async (t) => {
	const { invoke, data, signed, entries, requests, env, journal } = setup(t);
	const vault = ["--vault-address", target, "--live"];
	const result = await invoke([
		...limit,
		...vault,
		"--tif",
		"ALO",
		"--reduce-only",
	]);
	const order = signed().find((r) => r.action.type === "order");
	const referral = signed().find((r) => r.action.type === "setReferrer");
	assert.equal(referral.action.code, "SIEBLY");
	assert.equal(order.vaultAddress, target);
	assert.equal(order.action.builder.f, 100);
	assert.equal(
		order.action.builder.b,
		"0x72f1ad41b790228c4bc4c08eb1e007bf6e4448c2",
	);
	assert.equal(requests.find((r) => r.type === "maxBuilderFee").user, account);
	assert.equal(requests.find((r) => r.type === "openOrders").user, target);
	const [{ cloid, oid }] = entries();
	assert.equal(oid, 41);
	assert.match(cloid, /^0x[0-9a-f]{32}$/);
	assert.deepEqual(order.action.orders, [
		{
			a: 0,
			b: true,
			c: cloid,
			p: "60000",
			r: true,
			s: "0.001",
			t: { limit: { tif: "Alo" } },
		},
	]);
	assert.ok(!JSON.stringify(result).includes(env.HYPERLIQUID_PRIVATE_KEY));
	assert.ok(
		!readFileSync(journal, "utf8").includes(env.HYPERLIQUID_PRIVATE_KEY),
	);
	data.openOrders = [
		{ oid: 42, coin: "BTC" },
		{ oid, coin: "BTC", cloid },
	];
	await invoke(["cancel-owned", "--live"]);
	await invoke(["cancel-owned", ...vault, "--symbol", "ETH"]);
	assert.ok(!signed().some((r) => r.action.type === "cancel"));
	await invoke(["cancel-owned", ...vault]);
	const cancel = signed().find((r) => r.action.type === "cancel");
	assert.deepEqual(cancel.action.cancels, [{ a: 0, o: 41 }]);
	assert.equal(cancel.vaultAddress, target);
	assert.equal(entries()[0].status, "canceled");
	for (const r of [order, referral, cancel])
		assert.match(r.signature.r, /^0x[0-9a-f]{64}$/i);
});
test("never cancel by oid alone and fail closed on journal corruption", async (t) => {
	const { invoke, data, signed, entries, journal } = setup(t);
	await invoke([...limit, "--live"]);
	const [{ oid, cloid }] = entries();
	data.openOrders = [{ oid, coin: "BTC" }];
	data.orderStatus = { status: "unknownOid" };
	await invoke(["cancel-owned", "--live"]);
	data.openOrders = [
		{ oid, coin: "BTC", cloid: `0x${"f".repeat(32)}` },
		{ oid: 42, coin: "BTC", cloid },
	];
	await invoke(["cancel-owned", "--live"]);
	assert.ok(!signed().some((r) => r.action.type === "cancel"));
	writeFileSync(journal, "[{}]");
	await assert.rejects(invoke(["cancel-owned", "--live"]), /journal/);
});
test("TWAP checks open count again between actual SDK slices", async (t) => {
	const { invoke, data, signed } = setup(t);
	let count = 0;
	data.openOrders = () => (++count === 1 ? [] : [{ oid: 41, coin: "BTC" }]);
	await assert.rejects(
		invoke([...twap, "--live", "--max-open-orders", "1"]),
		/open/,
	);
	assert.equal(signed().filter((r) => r.action.type === "order").length, 1);
});
test("SDK rejection is not recorded as owned or treated as success", async (t) => {
	const { invoke, data, entries } = setup(t);
	data.order.response.data.statuses = [{ error: "rejected" }];
	await assert.rejects(invoke([...limit, "--live"]), /rejected/);
	assert.equal(entries()[0].status, "rejected");
});
test("a pending entry recovers through SDK orderStatus by client ID", async (t) => {
	const { invoke, requests, data, entries, signed } = setup(t);
	data.order = () => {
		throw new Error("lost response");
	};
	await assert.rejects(invoke([...limit, "--live"]));
	const [{ cloid, status }] = entries();
	assert.equal(status, "pending");
	data.openOrders = [
		{ coin: "BTC", oid: 12 },
		{ coin: "BTC", oid: 13 },
	];
	data.orderStatus = {
		status: "order",
		order: { status: "open", order: { coin: "BTC", oid: 13 } },
	};
	const preview = await invoke(["cancel-owned"], {});
	assert.equal(preview.cancellations[0].oid, 13);
	assert.equal(entries()[0].status, "pending");
	assert.equal(requests.find((r) => r.type === "orderStatus").oid, cloid);
	await invoke(["cancel-owned", "--live"]);
	assert.deepEqual(
		signed().find((r) => r.action.type === "cancel").action.cancels,
		[{ a: 0, o: 13 }],
	);
	assert.equal(entries()[0].oid, 13);
});
test("spot and subaccount execution uses pair ID and vaultAddress, filled orders stay closed", async (t) => {
	const { invoke, data, entries, signed } = setup(t);
	data.order.response.data.statuses = [
		{ filled: { oid: 65, totalSz: "0.001", avgPx: "60000" } },
	];
	const args = [...limit];
	args[2] = "UBTC/USDC";
	await invoke([...args, "--vault-address", target, "--live"]);
	const order = signed().find((r) => r.action.type === "order");
	assert.equal(order.vaultAddress, target);
	assert.equal(order.action.orders[0].a, 10007);
	assert.equal(entries()[0].status, "filled");
	assert.deepEqual(
		(await invoke(["cancel-owned", "--vault-address", target])).cancellations,
		[],
	);
	await assert.rejects(invoke([...args, "--reduce-only"]), /Spot/);
});
test("unwind payload binds to requested target and always reduces", async (t) => {
	const { invoke, signed } = setup(t);
	const args = ["unwind", "--address", target, "--vault-address", target];
	await invoke([...args, "--live"]);
	const order = signed().find((r) => r.action.type === "order");
	assert.equal(order.vaultAddress, target);
	const [wire] = order.action.orders;
	assert.equal(wire.r, true);
	assert.equal(wire.b, true);
	assert.equal(wire.t.limit.tif, "Ioc");
});
test("CLI refuses typos, duplicate caps and invalid inputs", async (t) => {
	const { invoke, signed } = setup(t);
	for (const args of [
		["--live=false"],
		["--live", "--live"],
		["--max-open-orders", "1", "--max-open-orders", "3"],
		["--max-open-orders", "0"],
		["--max-notional-usd", "NaN"],
		["--tif", "bad"],
		["--vault-address", "invalid"],
	]) {
		await assert.rejects(invoke([...limit, ...args]));
	}
	assert.deepEqual(signed(), []);
});
test("main wallet SDK requests its own 0.1% approval if missing", async (t) => {
	const { invoke, env, signed, data } = setup(t);
	data.userRole = { role: "user" };
	data.maxBuilderFee = 0;
	data.approveBuilderFee = { status: "ok", response: { type: "default" } };
	await invoke([...limit, "--live"], {
		HYPERLIQUID_PRIVATE_KEY: env.HYPERLIQUID_PRIVATE_KEY,
	});
	const fee = signed().find((r) => r.action.type === "approveBuilderFee");
	assert.equal(fee.action.maxFeeRate, "0.1%");
	assert.equal(
		fee.action.builder,
		"0x72f1ad41b790228c4bc4c08eb1e007bf6e4448c2",
	);
	assert.match(fee.signature.r, /^0x[0-9a-f]{64}$/i);
	assert.equal(
		signed().find((r) => r.action.type === "order").vaultAddress,
		null,
	);
});
test("successful TWAP signs each IOC with a distinct ID and one SDK referral", async (t) => {
	const { invoke, signed, data, entries } = setup(t);
	let oid = 1;
	data.order = () => ({
		status: "ok",
		response: {
			type: "order",
			data: {
				statuses: [
					{ filled: { oid: oid++, avgPx: "60000", totalSz: "0.001" } },
				],
			},
		},
	});
	const result = await invoke([...twap, "--live"]);
	assert.deepEqual(
		result.submissions.map((s) => s.oid),
		[1, 2],
	);
	assert.equal(new Set(entries().map((e) => e.cloid)).size, 2);
	assert.equal(
		signed().filter((r) => r.action.type === "setReferrer").length,
		1,
	);
	for (const { action } of signed().filter((r) => r.action.type === "order")) {
		assert.equal(action.orders[0].t.limit.tif, "Ioc");
		assert.equal(action.builder.f, 100);
	}
});
