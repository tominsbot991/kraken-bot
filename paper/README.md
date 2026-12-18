# MONI Paper Execution Engine

This directory contains an isolated simulation engine. It does not import Kraken,
exchange SDKs, API keys, or live order-placement code.

## Defaults

- Virtual starting balance: EUR 50
- Maximum initial position: EUR 2
- Fee assumption: 0.26% per side
- Adverse slippage assumption: 0.05% per side
- Stop loss: -15% from simulated entry fill
- First profit target: +30%, sell 50% once

## Run tests

Requires Node.js 18 or newer:

```bash
node --test paper/engine.test.js
```

## Current scope

The engine supports simulated entries/exits, fee and slippage accounting,
partial profit-taking, stop-loss exits, an append-only in-memory trade ledger,
and portfolio snapshots. Persistence, market-data integration, restart recovery,
and dashboard integration are intentionally separate follow-up tasks.

**Safety:** this engine is paper-only. Do not connect it to live order execution.
