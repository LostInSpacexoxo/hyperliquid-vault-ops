import assert from "node:assert/strict";
import test from "node:test";
import {
	checkCaps,
	planLimit,
	planTwap,
	planUnwind,
	priceDecimals,
} from "../dist/index.js";

const btc = {
	symbol: "BTC",
	coin: "BTC",
	kind: "perp",
	asset: 0,
	szDecimals: 5,
	markPx: "60000",
	funding: "0.0001",
};
const buy = { side: "buy", price: "12345.99", qty: "0.004569999999999999" };
test("rounds inward at five significant figures and respects integer exemption", () => {
	const limit = planLimit(btc, buy);
	assert.equal(limit.price, "12345");
	assert.equal(limit.qty, "0.00456");
	assert.equal(planLimit(btc, { ...buy, side: "sell" }).price, "12346");
	assert.equal(planLimit(btc, { ...buy, price: "1234567.9" }).price, "1234567");
	assert.equal(
		planLimit(btc, { ...buy, price: "0.199999999999999999" }).price,
		"0.1",
	);
	assert.equal(priceDecimals("0.001234567", "spot", 1), 7);
	assert.equal(priceDecimals("0.001234567", "perp", 1), 5);
	assert.equal(priceDecimals("123.456", "spot", 2), 2);
	for (const bad of ["1e6", "-1", "0", "0.000001", "Infinity", "NaN", ""]) {
		assert.throws(() => planLimit(btc, { ...buy, qty: bad }));
	}
});
test("TWAP distributes whole lots deterministically and cannot submit zero slices", () => {
	const input = {
		side: "sell",
		qty: "0.001019",
		slices: 3,
		intervalSec: 7,
		limitBps: 10,
	};
	const plan = planTwap(btc, input);
	assert.deepEqual(plan, planTwap(btc, input));
	assert.deepEqual(
		plan.map((o) => [o.offsetSec, o.qty, o.price, o.tif]),
		[
			[0, "0.00034", "59940", "IOC"],
			[7, "0.00034", "59940", "IOC"],
			[14, "0.00033", "59940", "IOC"],
		],
	);
	for (const bad of [
		{ slices: 0 },
		{ slices: 102 },
		{ intervalSec: -1 },
		{ limitBps: 10000 },
		{ slices: 1.5 },
	]) {
		assert.throws(() => planTwap(btc, { ...input, ...bad }));
	}
});
test("unwind opposes signed positions with reduce-only IOC limits", () => {
	const positions = [
		{ coin: "BTC", szi: "-0.002" },
		{ coin: "ETH", szi: "1" },
		{ coin: "ZERO", szi: "0" },
	];
	const markets = [
		btc,
		{ ...btc, coin: "ETH", symbol: "ETH", asset: 1, markPx: "2000" },
	];
	const plan = planUnwind(markets, positions);
	assert.deepEqual(
		plan.map((o) => [o.side, o.qty, o.price, o.reduceOnly, o.tif]),
		[
			["buy", "0.002", "60150", true, "IOC"],
			["sell", "1", "1995", true, "IOC"],
		],
	);
	assert.deepEqual(planUnwind(markets, positions, "btc"), plan.slice(0, 1));
	assert.throws(() => planUnwind([btc], positions));
});
test("hard caps reject per order, cumulative and open count breaches", () => {
	const order = planLimit(btc, { ...buy, price: "60000", qty: "0.001" });
	assert.equal(checkCaps([order, order], "120", 5, 4), "120");
	assert.throws(
		() => checkCaps([order], "59.99999999999999999", 5, 0),
		/per-order/,
	);
	assert.throws(() => checkCaps([order, order], "119", 5, 0), /cumulative/);
	assert.throws(() => checkCaps([order], "120", 5, 5), /open/);
	assert.throws(() => checkCaps([order], "120", NaN, 0));
});
