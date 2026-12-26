import { randomBytes } from "node:crypto";
import {
	mkdirSync,
	readFileSync,
	renameSync,
	rmdirSync,
	writeFileSync,
} from "node:fs";
import type { RestClient } from "@siebly/hyperliquid-api";
import { InputError, type PlannedOrder } from "./plans.js";

export interface Scope {
	testnet: boolean;
	wallet: string;
	vaultAddress: string | null;
}
const states = [
	"pending",
	"resting",
	"filled",
	"rejected",
	"canceled",
] as const;
interface Entry extends Scope {
	cloid: string;
	oid: number | null;
	asset: number;
	symbol: string;
	coin: string;
	status: (typeof states)[number];
}
function valid(entry: Entry) {
	return (
		entry &&
		typeof entry.testnet === "boolean" &&
		/^0x[0-9a-f]{40}$/.test(entry.wallet) &&
		(entry.vaultAddress === null ||
			/^0x[0-9a-f]{40}$/.test(entry.vaultAddress)) &&
		/^0x[0-9a-f]{32}$/.test(entry.cloid) &&
		Number.isSafeInteger(entry.asset) &&
		entry.asset >= 0 &&
		typeof entry.symbol === "string" &&
		typeof entry.coin === "string" &&
		states.includes(entry.status) &&
		(entry.oid === null
			? ["pending", "rejected"].includes(entry.status)
			: Number.isSafeInteger(entry.oid) && entry.oid >= 0)
	);
}

function load(path: string): Entry[] {
	try {
		const rows = JSON.parse(readFileSync(path, "utf8"));
		if (
			Array.isArray(rows) &&
			rows.every(valid) &&
			new Set(rows.map((r) => r.cloid)).size === rows.length
		)
			return rows;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
	}
	throw new InputError("Unreadable or invalid ownership journal");
}

export class Journal {
	private entries: Entry[];
	constructor(private path: string) {
		this.entries = load(path);
	}
	save() {
		const tmp = `${this.path}.${randomBytes(8).toString("hex")}.tmp`;
		writeFileSync(tmp, JSON.stringify(this.entries, null, 2), {
			flag: "wx",
			mode: 0o600,
		});
		renameSync(tmp, this.path);
	}
	begin(scope: Scope, order: PlannedOrder) {
		const { asset, coin, symbol } = order;
		const entry: Entry = {
			...scope,
			asset,
			coin,
			symbol,
			cloid: `0x${randomBytes(16).toString("hex")}`,
			oid: null,
			status: "pending",
		};
		this.entries.push(entry);
		this.save();
		return entry;
	}

	previewWallet(testnet: boolean, vaultAddress: string | null) {
		const wallets = new Set(
			this.entries
				.filter(
					(e) =>
						e.testnet === testnet &&
						e.vaultAddress === vaultAddress &&
						["resting", "pending"].includes(e.status),
				)
				.map((e) => e.wallet),
		);
		if (wallets.size > 1)
			throw new InputError(
				"Set HYPERLIQUID_WALLET_ADDRESS to select a journal wallet",
			);
		return wallets.values().next().value;
	}
	async cancelOwned(
		client: RestClient,
		scope: Scope,
		symbol: string | undefined,
		live: boolean,
	) {
		const user = scope.vaultAddress ?? scope.wallet;
		const candidates = this.entries.filter(
			(e) =>
				e.testnet === scope.testnet &&
				e.vaultAddress === scope.vaultAddress &&
				e.wallet === scope.wallet &&
				(e.status === "pending" || e.status === "resting") &&
				(symbol === undefined ||
					[e.coin, e.symbol].some(
						(s) => s.toUpperCase() === symbol.toUpperCase(),
					)),
		);
		const canceled: { symbol: string; cloid: string; oid: number }[] = [];
		if (!candidates.length) return canceled;
		const open = await client.getOpenOrders({ user });
		for (const entry of candidates) {
			const { cloid, coin, asset } = entry;
			let current = open.find((o) => o.cloid === cloid && o.coin === coin);
			// Some openOrders responses omit cloid. Resolve by the random client ID,
			// including after a timeout left the journal without an exchange ID.
			if (
				!current &&
				open.some(
					(o) =>
						o.coin === coin &&
						!o.cloid &&
						(entry.oid === null || entry.oid === o.oid),
				)
			) {
				const detail = await client.getOrderStatus({ user, oid: cloid });
				if (detail.status !== "order" || detail.order.status !== "open")
					continue;
				const found = detail.order.order;
				if (found.coin !== coin || (found.cloid && found.cloid !== cloid))
					continue;
				current = open.find(
					(o) => o.oid === found.oid && !o.cloid && o.coin === coin,
				);
			}
			if (
				!current ||
				!Number.isSafeInteger(current.oid) ||
				(entry.oid !== null && current.oid !== entry.oid)
			)
				continue;
			const oid = current.oid;
			if (live) {
				const result = await client.cancelOrders(
					{ cancels: [{ a: asset, o: oid }] },
					{ vaultAddress: scope.vaultAddress },
				);
				if (
					result.status !== "ok" ||
					result.response.data.statuses[0] !== "success"
				)
					throw new InputError("Cancellation rejected");
				entry.oid = oid;
				entry.status = "canceled";
				this.save();
			}
			canceled.push({ symbol: entry.symbol, cloid, oid });
		}
		return canceled;
	}
}

export async function withJournal<T>(
	path: string,
	live: boolean,
	operation: (journal: Journal) => Promise<T>,
) {
	if (!live) return operation(new Journal(path));
	const lock = `${path}.lock`;
	try {
		mkdirSync(lock, { mode: 0o700 });
	} catch {
		throw new InputError(
			"Cannot lock journal. Check its directory and other running commands.",
		);
	}
	try {
		return await operation(new Journal(path));
	} finally {
		rmdirSync(lock);
	}
}
