import { RestClient } from "@siebly/hyperliquid-api";
import Big from "big.js";
import { InputError, type Market, priceDecimals } from "./plans.js";

export function address(value: string) {
	if (!/^0x[0-9a-f]{40}$/i.test(value))
		throw new InputError("Expected a 0x address with 40 hexadecimal digits");
	return value.toLowerCase();
}

export async function markets(client = new RestClient(), filter = "") {
	const [[perp, contexts], [spot, spotContexts]] = await Promise.all([
		client.getPerpAssetContexts(),
		client.getSpotAssetContexts(),
	]);
	const rows: Market[] = [];
	perp.universe.forEach((m, asset) => {
		const ctx = contexts[asset];
		if (!m.isDelisted && ctx)
			rows.push({
				kind: "perp",
				symbol: m.name,
				coin: m.name,
				asset,
				szDecimals: m.szDecimals,
				markPx: ctx.markPx,
				funding: ctx.funding,
			});
	});
	const tokens = new Map(spot.tokens.map((t) => [t.index, t]));
	const byCoin = new Map(spotContexts.map((c) => [c.coin, c]));
	for (const pair of spot.universe) {
		const base = tokens.get(pair.tokens[0]);
		const quote = tokens.get(pair.tokens[1]);
		const ctx = byCoin.get(pair.name);
		if (!base || !quote || !ctx) continue;
		rows.push({
			kind: "spot",
			symbol: `${base.name}/${quote.name}`,
			coin: pair.name,
			asset: 10000 + pair.index,
			szDecimals: base.szDecimals,
			markPx: ctx.markPx,
			funding: null,
			quote: quote.name,
		});
	}
	return rows
		.filter((m) =>
			[m.symbol, m.coin].some((s) =>
				s.toUpperCase().includes(filter.toUpperCase()),
			),
		)
		.map((m) => {
			const dp = new Big(m.markPx).gt(0)
				? priceDecimals(m.markPx, m.kind, m.szDecimals)
				: null;
			return {
				...m,
				tickAtMark: dp === null ? null : new Big(10).pow(-dp).toFixed(),
				lot: new Big(10).pow(-m.szDecimals).toFixed(),
			};
		});
}

export async function accountState(value: string, client = new RestClient()) {
	const user = address(value);
	const [perp, spot, subaccounts, openOrders] = await Promise.all([
		client.getPerpAccountSummary({ user }),
		client.getSpotBalances({ user }),
		client.getSubAccounts({ user }),
		client.getOpenOrders({ user }),
	]);
	const { accountValue, totalMarginUsed } = perp.marginSummary;
	const marginUtilizationPct = new Big(accountValue).gt(0)
		? new Big(totalMarginUsed).times(100).div(accountValue).toFixed(4)
		: null;
	return {
		address: user,
		marginUtilizationPct,
		perp,
		spotBalances: spot.balances,
		subaccounts: subaccounts ?? [],
		openOrders,
	};
}

export async function vaultInfo(value: string, client = new RestClient()) {
	const user = address(value);
	const [vault, perp, openOrders] = await Promise.all([
		client.getVaultDetails({ vaultAddress: user }),
		client.getPerpAccountSummary({ user }),
		client.getOpenOrders({ user }),
	]);
	if (!vault) throw new InputError("Vault not found");
	const {
		name,
		leader,
		apr,
		leaderCommission,
		isClosed,
		description,
		relationship,
	} = vault;
	return {
		vaultAddress: user,
		name,
		leader,
		apr,
		leaderCommission,
		isClosed,
		description,
		relationship,
		equity: perp.marginSummary.accountValue,
		positions: perp.assetPositions.map((p) => p.position),
		openOrders,
	};
}
