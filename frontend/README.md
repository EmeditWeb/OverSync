# @oversync/frontend

React + Vite bridge UI. See the repository
[README](../README.md) for the full stack and
[CONTRIBUTING.md](../CONTRIBUTING.md) for local setup.

```bash
pnpm --filter @oversync/frontend dev
pnpm --filter @oversync/frontend test
pnpm --filter @oversync/frontend exec tsc --noEmit
```

## Quote freshness across route changes

`BridgeForm` reads relayer prices through `useRouteQuote`
(`src/hooks/useRouteQuote.ts`). Each route (`eth_to_xlm` and `xlm_to_eth`)
keeps its own request identity (`requestId`, `route`, `amount`), observation
time (`observedAt`, the local time the browser received the response) and
freshness (`fresh`, `expired`, `missing`). Quote age uses the local receive
time, so a browser clock that runs ahead of the relayer cannot expire a new
quote on arrival.

Rules enforced by the pure reducer in `src/lib/quoteFreshness.ts`:

- A reply is applied only if it matches the active route's latest request.
  Late replies for an older amount or for the route the user left are ignored.
- Quotes older than `QUOTE_TTL_MS` (60 seconds) are marked **expired** in the
  UI. The last value stays visible and the amount input stays editable.
- The **Refresh quote** / **Retry quote** button only calls `/api/prices`.
  It never calls wallet APIs. In-flight requests and timers are cleaned up on
  unmount.

### Reproducible example

The example below can be copied into a new test file under `frontend/src`.

```ts
import { describe, expect, test, vi } from 'vitest';
import {
  QUOTE_TTL_MS,
  classifyQuoteFreshness,
  createQuoteState,
  quoteStateReducer,
} from './lib/quoteFreshness';

test('late route reply is discarded and old quotes expire', () => {
  const ethRequest = { requestId: 1, route: 'eth_to_xlm' as const, amount: '1', requestedAt: 1_000 };
  const xlmRequest = { requestId: 2, route: 'xlm_to_eth' as const, amount: '1', requestedAt: 1_100 };

  let state = createQuoteState();
  state = quoteStateReducer(state, { type: 'start', request: ethRequest });
  state = quoteStateReducer(state, { type: 'start', request: xlmRequest });

  // Reply for the route the user left arrives late and is discarded.
  state = quoteStateReducer(state, {
    type: 'resolve',
    request: ethRequest,
    quote: { xlmPerEth: 10_000, ethUsd: 2_500, xlmUsd: 0.25, source: 'coingecko' },
    observedAt: 1_200,
  });

  console.log(state.routes.eth_to_xlm.quote); // null
  console.log(state.routes.xlm_to_eth.status); // 'loading'

  // Accepted quote expires after the TTL but retains its observed value.
  state = quoteStateReducer(state, {
    type: 'resolve',
    request: xlmRequest,
    quote: { xlmPerEth: 9_500, ethUsd: 2_500, xlmUsd: 0.25, source: 'coingecko' },
    observedAt: 2_000,
  });
  console.log(classifyQuoteFreshness(state.routes.xlm_to_eth.observedAt, 2_000 + QUOTE_TTL_MS)); // 'expired'
  console.log(state.routes.xlm_to_eth.quote?.xlmPerEth); // 9500
});
```

Expected output:

```
null
loading
expired
9500
```

Run the focused tests with:

```bash
pnpm --filter @oversync/frontend exec vitest run \
  src/lib/quoteFreshness.test.ts \
  src/hooks/useRouteQuote.test.tsx \
  src/components/BridgeForm.quote.test.tsx
```

## Backend status health model

`src/lib/backendHealth.ts` is a pure timed state machine and
`src/lib/useBackendStatus.ts` wires it to `/api/health`. It separates a slow
response from an outage, requires two consecutive failures before reporting an
outage, requires two consecutive successes before clearing one, shows the age
of the last observation, and bounds manual probes with a cooldown. The full
contract is documented in [`docs/HEALTH_API.md`](../docs/HEALTH_API.md).

Reproducible example:

```bash
cd frontend
cat > health-example.ts <<'EOF'
import { applyHealthObservation, createBackendHealthState } from "./src/lib/backendHealth.ts";

const thresholds = {
  slowResponseMs: 1000,
  failureThreshold: 2,
  recoveryThreshold: 2,
  probeCooldownMs: 5000,
};

let state = createBackendHealthState();
for (const observation of [
  { kind: "success", at: 0, latencyMs: 100 },
  { kind: "failure", at: 1000 },
  { kind: "failure", at: 2000 },
  { kind: "success", at: 3000, latencyMs: 100 },
  { kind: "success", at: 4000, latencyMs: 100 },
] as const) {
  state = applyHealthObservation(state, observation, thresholds);
  console.log(observation.kind, "->", state.status, state.readiness, "|", state.message);
}
EOF
node --experimental-strip-types health-example.ts
rm health-example.ts
```

Expected output:

```text
success -> reachable ready | null
failure -> degraded ready | Health probe failed (1/2)
failure -> unavailable down | Coordinator is unavailable
success -> unavailable down | Recovering (1/2 successful checks)
success -> reachable ready | null
```

## Public transfer receipt

`src/components/HtlcReceiptCard.tsx` renders the SDK projection from
`@oversync/sdk/receipts`. The print button isolates the receipt with
`body.receipt-print-mode`; the `@media print` rules in `src/index.css` hide every
other page element. The projection itself, including incomplete-reference
states, is documented in
[`packages/sdk/README.md`](../packages/sdk/README.md).
