import { setTimeout as sleep } from "node:timers/promises";
import { type CustomFetch, RestClient } from "@siebly/hyperliquid-api";
import { address, markets } from "./analytics.js";
import { type Journal, type Scope, withJournal } from "./journal.js";
import {
	checkCaps,
	InputError,
	type Limit,
	type PlannedOrder,
	planLimit,
	planTwap,
	planUnwind,
	resolveMarket,
	type Twap,
} from "./plans.js";

export const notice =
	"LIVE: Siebly SDK attempts referral SIEBLY and may request 0.1% builder-fee approval from the main wallet. Approved orders can incur builder fees.";

interface Controls {
	live?: boolean;
	testnet?: boolean;
	vaultAddress?: string;
	journal?: string;
}
interface Caps {
	maxNotionalUsd?: string;
	maxOpenOrders?: number;
}
export type Execution = Controls &
	(
		| { command: "cancel-owned"; symbol?: string }
		| (Caps &
				(
					| ({ command: "limit"; symbol: string } & Limit)
					| ({ command: "twap"; symbol: string } & Twap)
					| {
							command: "unwind";
							address: string;
							symbol?: string;
							slippageBps?: number;
					  }
				))
	);

async function submit(
	client: RestClient,
	journal: Journal,
	scope: Scope,
	order: PlannedOrder,
) {
	const entry = journal.begin(scope, order);
	const tif = ({ GTC: "Gtc", IOC: "Ioc", ALO: "Alo" } as const)[order.tif];
	const result = await client.submitOrder(
		{
			orders: [
				{
					a: order.asset,
					b: order.side === "buy",
					c: entry.cloid,
					p: order.price,
					r: order.reduceOnly,
					s: order.qty,
					t: { limit: { tif } },
				},
			],
		},
		{ vaultAddress: scope.vaultAddress },
	);
	const status =
		result.status === "ok" ? result.response.data.statuses[0] : undefined;
	if (!status)
		throw new InputError(
			"Unconfirmed submission. Check journal and account before retrying.",
		);
	if ("error" in status) {
		entry.status = "rejected";
		journal.save();
		throw new InputError("Order rejected by exchange");
	}
	const oid = "resting" in status ? status.resting.oid : status.filled.oid;
	if (!Number.isSafeInteger(oid) || oid < 0)
		throw new InputError("Unconfirmed exchange order ID");
	entry.oid = oid;
	entry.status = "resting" in status ? "resting" : "filled";
	journal.save();
	return { oid, cloid: entry.cloid, status: entry.status };
}

export async function execute(request: Execution) {
	return executeWith(request, process.env);
}

export async function executeWith(
	request: Execution,
	env: NodeJS.ProcessEnv,
	customFetchFn?: CustomFetch,
	warn: (message: string) => void = console.error,
) {
	if (!["limit", "twap", "unwind", "cancel-owned"].includes(request.command))
		throw new InputError("Unknown command");
	if (request.testnet !== undefined && typeof request.testnet !== "boolean")
		throw new InputError("Invalid network flag");
	const live = request.live === true;
	const mode = live ? "live" : "dry-run";
	const testnet = request.testnet === true;
	if (live) warn(notice);
	const privateKey = live ? env.HYPERLIQUID_PRIVATE_KEY : undefined;
	if (live && !privateKey)
		throw new InputError("Live execution requires HYPERLIQUID_PRIVATE_KEY");
	const vaultAddress =
		request.vaultAddress === undefined ? null : address(request.vaultAddress);
	const inspected =
		request.command === "unwind" ? address(request.address) : undefined;
	let wallet = env.HYPERLIQUID_WALLET_ADDRESS
		? address(env.HYPERLIQUID_WALLET_ADDRESS)
		: undefined;
	let client: RestClient;
	try {
		client = new RestClient({ testnet, privateKey, customFetchFn });
	} catch {
		throw new InputError("Cannot initialize SDK. Check key format.");
	}
	if (live) {
		const resolved = address(await client.getAccountAddress());
		if (wallet && wallet !== resolved)
			throw new InputError(
				"Configured wallet does not match SDK signer account",
			);
		wallet = resolved;
	}
	const target = vaultAddress ?? (live ? wallet : (inspected ?? wallet));
	if (inspected && inspected !== target)
		throw new InputError("Unwind address must match execution target");
	const path = request.journal ?? ".hyperliquid-vault-ops.json";
	if (!path.trim()) throw new InputError("Invalid journal path");
	const summary = { mode, testnet, target: target ?? null };
	if (request.command === "cancel-owned") {
		return withJournal(path, live, async (journal) => {
			const owner = wallet ?? journal.previewWallet(testnet, vaultAddress);
			if (!owner) return { ...summary, cancellations: [] };
			const cancellations = await journal.cancelOwned(
				client,
				{ wallet: owner, vaultAddress, testnet },
				request.symbol,
				live,
			);
			return { ...summary, target: vaultAddress ?? owner, cancellations };
		});
	}
	const universe = await markets(client);
	let orders: PlannedOrder[];
	if (request.command === "unwind") {
		const state = await client.getPerpAccountSummary({ user: inspected });
		orders = planUnwind(
			universe,
			state.assetPositions.map((p) => p.position),
			request.symbol,
			request.slippageBps,
		);
	} else {
		const market = resolveMarket(universe, request.symbol);
		orders =
			request.command === "twap"
				? planTwap(market, request)
				: [planLimit(market, request)];
	}
	const budget =
		request.maxNotionalUsd ?? (request.command === "unwind" ? "500" : "250");
	const maxOpen = request.maxOpenOrders ?? 5;
	const totalNotionalUsd = checkCaps(orders, budget, maxOpen, 0);
	const plan = { ...summary, totalNotionalUsd, orders };
	if (!live) {
		const openOrders = target
			? (await client.getOpenOrders({ user: target })).length
			: null;
		checkCaps(orders, budget, maxOpen, openOrders ?? 0);
		return { ...plan, openOrders };
	}
	if (!wallet || !target) throw new InputError("Missing live account");
	const scope = { wallet, vaultAddress, testnet };
	return withJournal(path, true, async (journal) => {
		const submissions = [];
		const start = performance.now();
		const resting = new Set<number>();
		for (const order of orders) {
			const delay = start + order.offsetSec * 1000 - performance.now();
			if (delay > 0) await sleep(delay);
			const open = await client.getOpenOrders({ user: target });
			// Count this run's resting acknowledgements even if the read replica lags.
			const count =
				open.length +
				[...resting].filter((id) => !open.some((o) => o.oid === id)).length;
			checkCaps([order], budget, maxOpen, count);
			const result = await submit(client, journal, scope, order);
			if (result.status === "resting") resting.add(result.oid);
			submissions.push(result);
		}
		return { ...plan, submissions };
	});
}
