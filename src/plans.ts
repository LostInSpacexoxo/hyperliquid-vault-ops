import Big from "big.js";

export class InputError extends Error {}

export interface Market {
	symbol: string;
	coin: string;
	kind: "perp" | "spot";
	asset: number;
	szDecimals: number;
	markPx: string;
	funding: string | null;
	quote?: string;
}
export interface Trade {
	side: "buy" | "sell";
	qty: string;
	reduceOnly?: boolean;
}
export interface Limit extends Trade {
	price: string;
	tif?: "GTC" | "IOC" | "ALO";
}
export interface Twap extends Trade {
	slices: number;
	intervalSec: number;
	limitBps?: number;
}
export interface PlannedOrder extends Required<Limit> {
	symbol: string;
	coin: string;
	asset: number;
	offsetSec: number;
	notionalUsd: string;
}

function positive(value: string, field: string): Big {
	if (
		typeof value !== "string" ||
		!/^\d{1,40}(\.\d{1,40})?$/.test(value) ||
		!new Big(value).gt(0)
	)
		throw new InputError(`${field} must be a positive decimal`);
	return new Big(value);
}

function integer(
	n: number,
	field: string,
	max = Number.MAX_SAFE_INTEGER,
	min = 1,
) {
	if (!Number.isSafeInteger(n) || n < min || n > max)
		throw new InputError(`Invalid ${field}`);
	return n;
}

export function priceDecimals(
	price: string,
	kind: Market["kind"],
	szDecimals: number,
) {
	const max = kind === "spot" ? 8 : 6;
	integer(szDecimals, "size precision", max, 0);
	// Big.e is the exponent of the most significant digit. Integers are always valid.
	return Math.max(
		0,
		Math.min(max - szDecimals, 4 - positive(price, "price").e),
	);
}

export function resolveMarket(markets: Market[], symbol: string) {
	const matches = markets.filter((m) =>
		[m.symbol, m.coin].some((s) => s.toUpperCase() === symbol.toUpperCase()),
	);
	if (matches.length !== 1 || !matches[0])
		throw new InputError("Unknown or ambiguous market symbol");
	return matches[0];
}

export function planLimit(m: Market, input: Limit): PlannedOrder {
	const { side, tif = "GTC", reduceOnly = false } = input;
	if (
		!["buy", "sell"].includes(side) ||
		!["GTC", "IOC", "ALO"].includes(tif) ||
		typeof reduceOnly !== "boolean"
	)
		throw new InputError("Invalid side, tif or reduce-only flag");
	if (m.kind === "spot" && (reduceOnly || m.quote !== "USDC"))
		throw new InputError(
			"Spot execution requires USDC quote and no reduce-only flag",
		);
	const dp = priceDecimals(input.price, m.kind, m.szDecimals);
	const price = new Big(input.price).round(
		dp,
		side === "buy" ? Big.roundDown : Big.roundUp,
	);
	const qty = positive(input.qty, "qty").round(m.szDecimals, Big.roundDown);
	if (!price.gt(0) || !qty.gt(0))
		throw new InputError("Price or size rounds to zero");
	const mark = positive(m.markPx, "mark price");
	const exposurePrice = side === "sell" && mark.gt(price) ? mark : price;
	return {
		symbol: m.symbol,
		coin: m.coin,
		asset: m.asset,
		side,
		price: price.toFixed(),
		qty: qty.toFixed(),
		reduceOnly,
		tif,
		offsetSec: 0,
		notionalUsd: qty.times(exposurePrice).toFixed(),
	};
}

function crossingPrice(m: Market, side: Trade["side"], bps: number) {
	integer(bps, "basis points", 9999, 0);
	return positive(m.markPx, "mark price")
		.times(10000 + (side === "buy" ? bps : -bps))
		.times("0.0001")
		.toFixed();
}

export function planTwap(m: Market, input: Twap): PlannedOrder[] {
	const n = integer(input.slices, "slices", 10000);
	integer(input.intervalSec, "interval-sec", 2147483);
	const price = crossingPrice(m, input.side, input.limitBps ?? 25);
	priceDecimals(price, m.kind, m.szDecimals);
	const scale = new Big(10).pow(m.szDecimals);
	const lots = BigInt(
		positive(input.qty, "qty").times(scale).round(0, Big.roundDown).toFixed(),
	);
	const count = BigInt(n);
	if (lots < count) throw new InputError("Need at least one lot per slice");
	return Array.from({ length: n }, (_, i) => {
		const part = lots / count + (BigInt(i) < lots % count ? 1n : 0n);
		const qty = new Big(part.toString()).div(scale).toFixed();
		return {
			...planLimit(m, { ...input, price, qty, tif: "IOC" }),
			offsetSec: i * input.intervalSec,
		};
	});
}

export function planUnwind(
	markets: Market[],
	positions: { coin: string; szi: string }[],
	symbol?: string,
	slippageBps = 25,
): PlannedOrder[] {
	integer(slippageBps, "slippage-bps", 9999, 0);
	const perps = markets.filter((m) => m.kind === "perp");
	const filter =
		symbol === undefined ? undefined : resolveMarket(perps, symbol).coin;
	const orders: PlannedOrder[] = [];
	for (const { coin, szi } of positions) {
		if (filter !== undefined && coin !== filter) continue;
		const size = new Big(szi);
		if (size.eq(0)) continue;
		const m = resolveMarket(perps, coin);
		const side = size.gt(0) ? "sell" : "buy";
		orders.push(
			planLimit(m, {
				side,
				price: crossingPrice(m, side, slippageBps),
				qty: size.abs().toFixed(),
				reduceOnly: true,
				tif: "IOC",
			}),
		);
	}
	return orders;
}

export function checkCaps(
	orders: PlannedOrder[],
	maxNotionalUsd: string,
	maxOpenOrders: number,
	openCount: number,
): string {
	const budget = positive(maxNotionalUsd, "max-notional-usd");
	integer(maxOpenOrders, "max-open-orders");
	integer(openCount, "open order count", Number.MAX_SAFE_INTEGER, 0);
	if (orders.length && openCount >= maxOpenOrders)
		throw new InputError("Maximum open orders reached");
	let total = new Big(0);
	for (const order of orders) {
		const value = new Big(order.notionalUsd);
		if (
			value.lt(positive(order.price, "price").times(positive(order.qty, "qty")))
		)
			throw new InputError("Understated order notional");
		if (value.gt(budget))
			throw new InputError("Exceeded per-order notional cap");
		total = total.plus(value);
		if (total.gt(budget))
			throw new InputError("Exceeded cumulative notional cap");
	}
	return total.toFixed();
}
