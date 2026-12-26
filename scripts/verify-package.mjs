import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "vault-package-"));
const run = (cmd, args, cwd = dir) =>
	execFileSync(cmd, args, { cwd, encoding: "utf8" });
try {
	const packed = run(
		"npm",
		["pack", "--silent", "--pack-destination", dir],
		process.cwd(),
	)
		.trim()
		.split("\n")
		.at(-1);
	assert.match(packed, /^hyperliquid-vault-ops-[\d.]+\.tgz$/);
	const files = run("tar", ["-tzf", packed]).trim().split("\n");
	for (const name of [
		"package.json",
		"README.md",
		"LICENSE",
		"dist/cli.js",
		"dist/index.js",
		"dist/index.d.ts",
	]) {
		assert.ok(files.includes(`package/${name}`), `Missing ${name}`);
	}
	for (const name of files) {
		assert.match(
			name,
			/^package\/(?:package\.json|README\.md|LICENSE|dist\/[a-z-]+\.(?:js|d\.ts))$/,
		);
		const body = run("tar", ["-xOzf", packed, name]);
		for (const path of [process.cwd(), homedir(), tmpdir()]) {
			assert.ok(!body.includes(`${path}/`), `Local path in ${name}`);
		}
		const sensitive =
			/(?:\b(?:0x)?[0-9a-f]{64}\b|-----BEGIN [^\n]*PRIVATE KEY|(?:PRIVATE_KEY|PASSWORD|_AUTH_TOKEN|_authToken)\s*[:=]\s*(?!undefined\b)["']?[^\s$<"']{8,}|\b(?:ghp_|github_pat_|npm_)[a-z0-9_]{20,}|\/(?:home|Users|workspace|root)\/[^\s/]+\/)/i;
		assert.ok(
			!sensitive.test(body),
			`Potential secret or local path in ${name}`,
		);
	}
	writeFileSync(
		join(dir, "package.json"),
		JSON.stringify({ name: "consumer", private: true, type: "module" }),
	);
	run("npm", [
		"install",
		"--ignore-scripts",
		"--no-audit",
		"--no-fund",
		"--no-save",
		`./${packed}`,
	]);
	const help = run(join(dir, "node_modules", ".bin", "hyperliquid-vault-ops"), [
		"--help",
	]);
	assert.match(help, /cancel-owned/);
	run(process.execPath, [
		"--input-type=module",
		"--eval",
		`
    import { markets, vaultInfo, accountState, planLimit, planTwap, planUnwind, execute } from "hyperliquid-vault-ops";
    if (![markets, vaultInfo, accountState, planLimit, planTwap, planUnwind, execute].every(fn=>typeof fn==="function")) process.exit(1);
  `,
	]);
	console.log(
		`Verified ${packed} (${files.length} files), installed CLI help and ESM exports`,
	);
} finally {
	rmSync(dir, { recursive: true, force: true });
}
