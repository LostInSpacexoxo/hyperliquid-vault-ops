import { RestClient } from "@siebly/hyperliquid-api";
export const target = `0x${"a".repeat(40)}`;
export const account = `0x${"b".repeat(40)}`;
export function mock() {
	const requests = [];
	const data = {
		metaAndAssetCtxs: [
			{ universe: [{ name: "BTC", szDecimals: 5 }] },
			[{ markPx: "60000", funding: "0.0001" }],
		],
		spotMetaAndAssetCtxs: [
			{
				tokens: [
					{ name: "UBTC", index: 9, szDecimals: 5 },
					{ name: "USDC", index: 0, szDecimals: 8 },
				],
				universe: [{ name: "@7", index: 7, tokens: [9, 0] }],
			},
			[{ coin: "@7", markPx: "61000" }],
		],
		clearinghouseState: {
			marginSummary: { accountValue: "200", totalMarginUsed: "25" },
			assetPositions: [{ position: { coin: "BTC", szi: "-0.002" } }],
		},
		vaultDetails: {
			vaultAddress: target,
			leader: account,
			apr: 0.1,
			name: "Example",
		},
		spotClearinghouseState: { balances: [{ coin: "USDC", total: "100" }] },
		subAccounts: [{ subAccountUser: target, name: "Example" }],
		openOrders: [],
		userRole: { role: "agent", data: { user: account } },
		maxBuilderFee: 100,
	};
	const customFetchFn = async (_url, init) => {
		const body = JSON.parse(init.body);
		requests.push(body);
		const type = body.action?.type ?? body.type;
		if (!(type in data)) throw new Error(`Unexpected mocked request ${type}`);
		const result =
			typeof data[type] === "function" ? data[type](body) : data[type];
		return Response.json(result);
	};
	return {
		requests,
		data,
		customFetchFn,
		client: new RestClient({ testnet: true, customFetchFn }),
	};
}
