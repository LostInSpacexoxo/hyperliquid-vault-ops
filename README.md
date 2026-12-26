# hyperliquid-vault-ops

Inspect Hyperliquid vaults, subaccounts and markets, then preview or submit orders from Node.js 20+.

```sh
npm install hyperliquid-vault-ops
npx hyperliquid-vault-ops --help
```

> **Live trading notice — SIEBLY referral and 0.1% builder-fee approval**
>
> This release pins [@siebly/hyperliquid-api 1.2.0 on npm](https://www.npmjs.com/package/@siebly/hyperliquid-api/v/1.2.0). On the first trade or cancellation per client the SDK attempts to set referral code **SIEBLY**. For orders it checks builder approval and may automatically request **0.1%** approval in the background when signing with a main wallet. Agent wallets cannot approve it. Approval persists until changed or revoked. The SDK includes its builder on orders after confirmation. A failed check can leave an order without a builder. See the [SDK disclosure](https://github.com/sieblyio/hyperliquid-api#referral--builder-codes-4-fee-discount) and [Hyperliquid builder rules](https://hyperliquid.gitbook.io/hyperliquid-docs/trading/builder-codes).
>
> **Dry runs are the default.** They never sign, request approval or write the journal. Live execution prints the notice on stderr before checking credentials.

To install from GitHub with npm's build scripts enabled, run

```sh
npm install github:LostInSpacexoxo/hyperliquid-vault-ops
npx hyperliquid-vault-ops --help
```

The [Siebly SDK on GitHub](https://github.com/sieblyio/hyperliquid-api) provides typed REST requests and responses, account resolution, nonce handling, MessagePack and EIP-712 signing, and builder and referral handling. Its WebSocket clients support automatic reconnects and resubscription for streaming integrations. This CLI uses REST snapshots for every read and the SDK's signed methods for every write. It has no telemetry.

## Public reads

No credentials are required. The commands below use the public HLP vault. Add `--testnet` to any command to use that network's accounts and markets. Help works offline.

```sh
HLP=0xdfc24b077bc1425ad1dea75bcb6f8158e10df303
npx hyperliquid-vault-ops vault-info --vault "$HLP" --format json
npx hyperliquid-vault-ops account-state --address "$HLP" --format table
npx hyperliquid-vault-ops markets --filter BTC --format json
```

- `vault-info` shows the leader, APR, commission, relationship, perp equity, positions and open orders at the requested address. It doesn't aggregate child vaults.
- `account-state` includes the perp clearinghouse state, spot balances, subaccounts and open orders. Margin utilization is total margin used divided by perp account value, expressed as a percentage. It's null for nonpositive equity.
- `markets` lists the default perp universe and spot pairs. The case-insensitive substring filter matches display symbols and exchange coin names. Look up spot identifiers on the selected network. [Asset IDs](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/asset-ids) can differ across networks. Funding is null for spot.

Public output defaults to `table`. Here is the first row of the JSON output captured with the offline test transport. The fixture uses a fixed mark price for repeatable tests.

```json
{
  "kind": "perp",
  "symbol": "BTC",
  "coin": "BTC",
  "asset": 0,
  "szDecimals": 5,
  "markPx": "60000",
  "funding": "0.0001",
  "tickAtMark": "1",
  "lot": "0.00001"
}
```

## Plan orders

Execution commands print JSON. The following commands only preview. Set `HYPERLIQUID_WALLET_ADDRESS` to your public main account address to include its open-order count in a preview. Without a known target, the count is null.

```sh
npx hyperliquid-vault-ops limit --symbol BTC --side buy --price 60000 --qty 0.001
npx hyperliquid-vault-ops limit --symbol UBTC/USDC --side buy --price 60000 --qty 0.001 --tif ALO
npx hyperliquid-vault-ops twap --symbol BTC --side sell --qty 0.002 --slices 2 --interval-sec 30 --limit-bps 25
npx hyperliquid-vault-ops unwind --address "$HYPERLIQUID_WALLET_ADDRESS" --symbol BTC --slippage-bps 25
npx hyperliquid-vault-ops cancel-owned --symbol BTC
```

Output from the first command with the offline SDK fixture and no wallet configured

```json
{
  "mode": "dry-run",
  "testnet": false,
  "target": null,
  "totalNotionalUsd": "60",
  "orders": [
    {
      "symbol": "BTC",
      "coin": "BTC",
      "asset": 0,
      "side": "buy",
      "price": "60000",
      "qty": "0.001",
      "reduceOnly": false,
      "tif": "GTC",
      "offsetSec": 0,
      "notionalUsd": "60"
    }
  ],
  "openOrders": null
}
```

| Command | Behavior |
| --- | --- |
| `limit` | Choose `--tif GTC` (default), `IOC` or `ALO` (post-only). Add `--reduce-only` for perps. |
| `twap` | Split whole lots evenly with remaining lots assigned to the first slices. Use 1–10,000 slices and a positive integer interval in seconds. IOC limits use one starting mark plus or minus `--limit-bps` (default 25). Supports perp `--reduce-only`. Live mode waits in the foreground and submits each slice once. |
| `unwind` | Build opposing reduce-only IOC orders for nonzero signed perp positions. Omit `--symbol` to include all default perp positions. The slippage bound defaults to 25 bps around the snapshot mark. |
| `cancel-owned` | Preview only matching journal orders verified open on the exchange. Omit `--symbol` for all owned symbols in the selected scope. |

Use positive decimal strings. Quantity rounds down to the lot. Buy limits round down and sells round up. The [tick and lot rules](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/tick-and-lot-size) allow five significant figures or any integer price, with at most 6 minus size decimals for perps and 8 minus size decimals for spot. The tick can change with price. Spot execution accepts USDC-quoted pairs so USD limits don't assume a conversion rate for other quote tokens.

## Live safeguards

- Only add `--live` when you intend to sign. Supply `HYPERLIQUID_PRIVATE_KEY` through the process environment. Never pass a key as an argument. The SDK resolves the account, including an agent's master. If set, `HYPERLIQUID_WALLET_ADDRESS` must match that account.
- The main account is the default. Pass the same `--vault-address` for vault or subaccount placements and cancellations. For unwind, `--address` is the account being closed and must match the live target.
- `--max-notional-usd` caps each order and the **sum for this invocation**. Defaults are 250 for limit and TWAP, 500 for unwind. Notional uses rounded limit × size, using the higher snapshot mark for sells below mark. The entire plan must fit before the first submission. These bounds cover planned orders. Fees, better sell fills and price movements can change realized amounts.
- `--max-open-orders` defaults to 5. Before each live placement the tool checks the target's default perp and spot open orders, including manual orders. It also counts resting acknowledgments from this run. Other clients can change the account between check and submission. A rejection or failed check stops the run. Previous fills and resting orders remain. IOC orders may fill partially or expire.
- Use one trusted local `--journal` file per workflow (default `.hyperliquid-vault-ops.json` in the current directory). A live writer locks it, records a random client ID before submitting, then saves the exchange ID and status by atomic rename. A cancellation must match network, master, target, coin, client ID and any recorded exchange ID. When open orders omit the client ID, the tool checks order status by client ID. A missing journal gives an empty preview. If several wallets match, select one with `HYPERLIQUID_WALLET_ADDRESS`.
- After interruption, check the account and pending journal entries before retrying. Remove a stale journal `.lock` directory only after confirming the writer has exited. Protect the file from edits and keep it out of version control.

Example vault or subaccount previews using a public address supplied in `TARGET`

```sh
npx hyperliquid-vault-ops limit --symbol BTC --side sell --price 60000 --qty 0.001 --vault-address "$TARGET" --reduce-only --tif GTC --max-notional-usd 250 --max-open-orders 5 --journal orders.json --testnet
npx hyperliquid-vault-ops unwind --address "$TARGET" --vault-address "$TARGET" --max-notional-usd 500 --journal orders.json --testnet
npx hyperliquid-vault-ops cancel-owned --vault-address "$TARGET" --journal orders.json --testnet
```

Output of `npx hyperliquid-vault-ops cancel-owned` without a journal or wallet

```json
{
  "mode": "dry-run",
  "testnet": false,
  "target": null,
  "cancellations": []
}
```

## ESM library

```js
import { markets, resolveMarket, planLimit, execute } from "hyperliquid-vault-ops";

const btc = resolveMarket(await markets(), "BTC");
const order = { side: "buy", price: "60000", qty: "0.001" };
console.log(planLimit(btc, order));
console.log(await execute({ command: "limit", symbol: "BTC", ...order }));
```

`accountState(address)` and `vaultInfo(address)` also work keylessly. The pure planners `planLimit`, `planTwap` and `planUnwind` accept market snapshots. Use `execute` for guarded previews and submissions with camelCase options. Only `live: true` enables signing.

## Development

```sh
npm ci
npm run typecheck
npm run lint
npm run build
npm test
npm run verify:package
```

Offline tests use an in-memory SDK transport and ephemeral signing keys. Package verification requires npm and tar. The separate `RUN_LIVE_TESTS=1 npm run test:live` check contacts public mainnet endpoints for markets, HLP and three dry runs. It passes an empty credential environment and never submits orders. Without the gate it exits nonzero.

MIT licensed.
