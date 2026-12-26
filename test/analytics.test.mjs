import assert from "node:assert/strict";
import test from "node:test";
import { accountState, markets, vaultInfo } from "../dist/index.js";
import { account, mock, target } from "./mock.mjs";

test("typed keyless queries pass vault and subaccount addresses to the SDK", async () => {
	const { client, requests } = mock();
	const info = await vaultInfo(target, client);
	assert.equal(info.equity, "200");
	assert.equal(info.positions[0].szi, "-0.002");
	assert.equal(info.leader, account);
	assert.deepEqual(
		requests.find((r) => r.type === "vaultDetails"),
		{ type: "vaultDetails", vaultAddress: target },
	);
	assert.ok(
		requests
			.filter((r) => r.type !== "vaultDetails")
			.every((r) => r.user === target),
	);
	const state = await accountState(account, client);
	assert.equal(state.marginUtilizationPct, "12.5000");
	assert.equal(state.spotBalances[0].coin, "USDC");
	assert.equal(state.subaccounts[0].subAccountUser, target);
	assert.ok(requests.slice(3).every((r) => r.user === account));
});
test("markets join token and pair indices and display lot and dynamic tick", async () => {
	const { client } = mock();
	const rows = await markets(client, "btc");
	assert.deepEqual(
		rows.map((m) => [m.symbol, m.asset, m.lot, m.tickAtMark, m.funding]),
		[
			["BTC", 0, "0.00001", "1", "0.0001"],
			["UBTC/USDC", 10007, "0.00001", "1", null],
		],
	);
});
