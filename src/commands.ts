import { parseArgs } from "node:util";
import { type CustomFetch, RestClient } from "@siebly/hyperliquid-api";
import { accountState, markets, vaultInfo } from "./analytics.js";
import { executeWith } from "./execution.js";
import { InputError, type Limit } from "./plans.js";

export const help = `hyperliquid-vault-ops 0.1.0
Usage: hyperliquid-vault-ops <command> [options]

Public analytics (no keys)
  vault-info --vault <0xAddress>
  account-state --address <0xAddress>
  markets [--filter BTC]
  Output: --format table|json (default table)

Execution (dry-run JSON by default)
  limit --symbol BTC --side buy|sell --price <p> --qty <q> [--tif GTC|IOC|ALO] [--reduce-only]
  twap --symbol BTC --side buy|sell --qty <q> --slices <n> --interval-sec <s> [--limit-bps 25] [--reduce-only]
  unwind --address <0xAddress> [--symbol BTC] [--slippage-bps 25]
  cancel-owned [--symbol BTC]
  Orders: --max-notional-usd 250 (500 unwind) --max-open-orders 5
  Target: --vault-address <vault or subaccount> (default main wallet)
  Journal: --journal <file> (default .hyperliquid-vault-ops.json)
  Live: --live requires HYPERLIQUID_PRIVATE_KEY. SDK referral SIEBLY and 0.1% builder-fee approval apply.
  Optional HYPERLIQUID_WALLET_ADDRESS (selects wallet for keyless previews)

All commands: --testnet --help`;

const controls = ["live", "vault-address", "journal"];
const caps = [...controls, "max-notional-usd", "max-open-orders"];
const trade = [...caps, "symbol", "side", "qty", "reduce-only"];
const flags = new Map([
	["vault-info", ["vault", "format"]],
	["account-state", ["address", "format"]],
	["markets", ["filter", "format"]],
	["cancel-owned", [...controls, "symbol"]],
	["unwind", [...caps, "address", "symbol", "slippage-bps"]],
	["limit", [...trade, "price", "tif"]],
	["twap", [...trade, "slices", "interval-sec", "limit-bps"]],
]);
function parse(command: string, args: string[]) {
	const allowed = flags.get(command);
	if (!allowed) throw new InputError("Unknown command. See --help.");
	const options: Record<string, { type: "string" | "boolean" }> = {};
	for (const name of [...allowed, "testnet"]) {
		options[name] = {
			type: ["live", "testnet", "reduce-only"].includes(name)
				? "boolean"
				: "string",
		};
	}
	try {
		const { values, tokens } = parseArgs({
			args,
			options,
			tokens: true,
			allowPositionals: false,
			strict: true,
		});
		const seen = new Set<string>();
		for (const token of tokens) {
			if (token.kind !== "option" || seen.has(token.name) || token.value === "")
				throw new Error();
			seen.add(token.name);
		}
		return values;
	} catch {
		throw new InputError("Invalid, repeated or missing option. See --help.");
	}
}

export async function run(
	argv: string[],
	env = process.env,
	customFetchFn?: CustomFetch,
	warn?: (message: string) => void,
) {
	const [command, ...args] = argv;
	if (!command || argv.includes("--help") || argv.includes("-h")) return help;
	const values = parse(command, args);
	const optional = (key: string) =>
		typeof values[key] === "string" ? values[key] : undefined;
	const required = (key: string) => {
		const value = optional(key);
		if (!value) throw new InputError(`Missing --${key}`);
		return value;
	};
	const numeric = (key: string, defaultValue?: number) => {
		if (defaultValue !== undefined && values[key] === undefined)
			return defaultValue;
		const value = required(key);
		if (!/^\d+$/.test(value)) throw new InputError(`Invalid --${key}`);
		return Number(value);
	};
	const testnet = values.testnet === true;
	if (values.format && !["json", "table"].includes(required("format")))
		throw new InputError("Expected --format table or json");
	const publicClient = () => new RestClient({ testnet, customFetchFn });
	switch (command) {
		case "markets":
			return markets(publicClient(), optional("filter"));
		case "account-state":
			return accountState(required("address"), publicClient());
		case "vault-info":
			return vaultInfo(required("vault"), publicClient());
	}
	const common = {
		testnet,
		live: values.live === true,
		vaultAddress: optional("vault-address"),
		journal: optional("journal"),
		symbol: optional("symbol"),
		maxOpenOrders: numeric("max-open-orders", 5),
		maxNotionalUsd: optional("max-notional-usd"),
	};
	if (command === "cancel-owned")
		return executeWith({ ...common, command }, env, customFetchFn, warn);
	if (command === "unwind")
		return executeWith(
			{
				...common,
				command,
				address: required("address"),
				slippageBps: numeric("slippage-bps", 25),
			},
			env,
			customFetchFn,
			warn,
		);
	const side = required("side");
	if (side !== "buy" && side !== "sell")
		throw new InputError("Expected --side buy or sell");
	const base = {
		...common,
		symbol: required("symbol"),
		qty: required("qty"),
		side: side as Limit["side"],
		reduceOnly: values["reduce-only"] === true,
	};
	if (command === "twap")
		return executeWith(
			{
				...base,
				command,
				slices: numeric("slices"),
				intervalSec: numeric("interval-sec"),
				limitBps: numeric("limit-bps", 25),
			},
			env,
			customFetchFn,
			warn,
		);
	return executeWith(
		{
			...base,
			command: "limit",
			price: required("price"),
			tif: optional("tif") as Limit["tif"],
		},
		env,
		customFetchFn,
		warn,
	);
}

export function print(argv: string[], result: Awaited<ReturnType<typeof run>>) {
	if (typeof result === "string") return console.log(result);
	if (
		"mode" in result ||
		argv.includes("--format=json") ||
		argv[argv.indexOf("--format") + 1] === "json"
	)
		return console.log(JSON.stringify(result, null, 2));
	if (Array.isArray(result)) return console.table(result);
	const scalar: Record<string, unknown> = {};
	const groups: Record<string, unknown[]> = {};
	function collect(prefix: string, value: unknown) {
		if (Array.isArray(value)) {
			groups[prefix] = value.map((row) => row.position ?? row);
		} else if (value && typeof value === "object") {
			for (const [key, child] of Object.entries(value)) {
				collect(prefix ? `${prefix}.${key}` : key, child);
			}
		} else scalar[prefix] = value;
	}
	collect("", result);
	console.table(scalar);
	for (const [key, rows] of Object.entries(groups)) {
		console.log(key, rows.length);
		if (rows.length) console.table(rows);
	}
}
