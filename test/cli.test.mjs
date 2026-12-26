import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

function invoke(args) {
	return spawnSync(process.execPath, ["dist/cli.js", ...args], {
		env: {},
		encoding: "utf8",
	});
}
test("offline help and live notice go to the right streams", () => {
	const help = invoke(["--help"]);
	assert.equal(help.status, 0);
	assert.match(help.stdout, /vault-info/);
	assert.match(help.stdout, /cancel-owned/);
	const result = invoke(["cancel-owned", "--live", "--testnet"]);
	assert.equal(result.status, 1);
	assert.equal(result.stdout, "");
	assert.match(result.stderr, /SIEBLY.*0\.1%.*builder-fee approval/);
	assert.match(result.stderr, /requires HYPERLIQUID_PRIVATE_KEY/);
});
