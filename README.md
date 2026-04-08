# JFT — Just Fucking Trade

**AI trading agents with persistent memory. Strategies evolve like code.**

Adapted from [JFL](https://www.npmjs.com/package/jfl) (Just Fucking Launch) by Alec Taggart. JFL handles building; JFT handles trading. Same architecture — memory, journal, eval, flows, context hub — different domain.

---

## The Idea

In JFL, a **merge** is the atomic unit of work: craft a PR, validate with CI, merge if tests pass.

In JFT, a **trade** is the atomic unit: craft a strategy, validate with backtest, execute if performance meets criteria.

```
JFL                              JFT
────────────────────────         ────────────────────────
PR branch                   →   Strategy draft
CI tests                    →   Backtest
Code review                 →   Paper trading
Merge to main               →   Live execution
Post-deploy monitoring       →   Position management
Eval scores (code quality)   →   Eval scores (Sharpe, win rate)
Self-driving loop            →   Auto-approve if improving
Journal (features, fixes)    →   Journal (signals, entries, exits)
Knowledge (VISION, ROADMAP)  →   Knowledge (THESIS, MARKET_VIEW, RISK_PARAMS)
```

---

## Quick Start

```bash
npm install -g jft
jft init -n my-strategy && cd my-strategy
claude  # Context Hub MCP auto-connects
```

The agent starts with full context: your thesis, risk parameters, past trades, and lessons learned.

---

## How It Works

```
You + agent craft a strategy
  → Backtest validates it (like CI)
    → Paper trading confirms (like staging)
      → Approve for live (like merge)
        → Trades journal everything
          → Eval tracks performance (Sharpe, win rate, drawdown)
            → Memory indexes lessons for next session
              → Agent starts next session with full context
```

**Everything lives in git** — `.jft/journal/`, `.jft/eval.jsonl`, `knowledge/` docs. No external database.

---

## Core Concepts

| Concept | What It Is | JFL Equivalent |
|---------|-----------|----------------|
| **Context Hub** | MCP server exposing unified trading context | Context Hub |
| **Trade Journal** | JSONL entries: signals, entries, exits, lessons | Journal |
| **Eval Framework** | Sharpe, win rate, drawdown, composite scores | Eval Framework |
| **Signal Engine** | YAML trigger-action flows for market events | Flow Engine |
| **Strategy Manager** | Lifecycle: draft → backtest → paper → live | PR/merge workflow |
| **Trade Engine** | Position management, risk checks, execution | Build/deploy |
| **Memory DB** | SQLite + BM25/embedding hybrid search | Memory system |
| **MAP Event Bus** | In-process pub/sub with persistence | MAP Event Bus |

---

## Architecture

```
my-strategy/
├── .jft/
│   ├── config.json          ← Project config, risk params
│   ├── journal/             ← Trade journal (JSONL per day)
│   ├── strategies/          ← Strategy definitions (JSON)
│   ├── flows.yaml           ← Signal flow automation
│   ├── eval.jsonl           ← Performance trajectory
│   ├── events.jsonl         ← Event bus persistence
│   ├── positions.json       ← Current open positions
│   ├── trades.jsonl         ← Closed trade history
│   └── memory.db            ← SQLite memory index
├── knowledge/
│   ├── THESIS.md            ← Trading thesis
│   ├── MARKET_VIEW.md       ← Current market regime
│   └── RISK_PARAMS.md       ← Risk parameters
├── CLAUDE.md                ← Agent instructions
└── .mcp.json                ← Context Hub MCP config
```

---

## CLI Reference

```bash
# Getting Started
jft init -n my-strategy       # Scaffold new project
jft doctor                    # Health check

# Daily Use
jft status                    # Portfolio: positions, P&L, exposure
jft ask "what worked in BTC"  # Search memory
jft synopsis 24               # Last 24h summary

# Strategies
jft strategies                # List all strategies
jft strategies -s live        # Filter by status

# Performance
jft eval                      # Leaderboard
jft eval -s momentum-v3       # Strategy trajectory

# Context Hub
jft context-hub status        # Memory stats, events, positions
```

---

## MCP Tools

Available to Claude Code and any MCP client via `jft-context-hub-mcp`:

| Tool | Description |
|------|------------|
| `context_get` | Unified context: positions, strategies, memories, events |
| `context_search` | Semantic search across all sources |
| `memory_search` | Search by query, type, asset |
| `memory_add` | Add manual memory entry |
| `strategy_list` | List strategies by status |
| `strategy_get` | Strategy details + lineage |
| `positions_get` | Open positions |
| `portfolio_summary` | Portfolio health |
| `trade_history` | Closed trades |
| `eval_trajectory` | Performance over time |
| `eval_leaderboard` | Best performing strategies |
| `events_publish` | Emit to event bus |
| `events_recent` | Recent events |

---

## Signal Flows

Declarative automation — market events trigger actions:

```yaml
flows:
  - name: momentum-entry
    description: Enter on momentum signal if strategy validates
    enabled: true
    trigger:
      pattern: "signal:momentum"
      condition: "data.strength > 0.7"
    gate:
      max_open_positions: 3
      min_backtest_sharpe: 1.0
      requires_approval: true  # Human approves first
    actions:
      - type: analyze
        strategy_id: momentum-v3
      - type: journal
        message: "Momentum signal: {{data.asset}} strength {{data.strength}}"
```

---

## Strategy Lifecycle

```
draft ──→ backtesting ──→ validated ──→ paper-trading ──→ approved ──→ live
  │           │                │              │                        │
  └→ rejected └→ rejected      └→ rejected    └→ rejected           paused → retired
```

Each transition is gated:
- **draft → backtesting**: Manual trigger
- **backtesting → validated**: Backtest passes criteria (win rate, Sharpe, drawdown)
- **validated → paper-trading**: Manual or auto
- **paper-trading → approved**: Paper results within backtest tolerance
- **approved → live**: Eval score above threshold and improving

---

## Trade Journal Entry Types

| Type | When | Example |
|------|------|---------|
| `signal` | Market signal detected | "RSI oversold on BTC 4h" |
| `analysis` | Research performed | "Funding rates diverging from price" |
| `strategy` | Strategy formulated | "Mean reversion strategy for ETH range" |
| `backtest` | Backtest completed | "123 trades, 58% win, 1.4 Sharpe" |
| `entry` | Position opened | "Long BTC @ 67,200, SL 65,800" |
| `adjustment` | Position modified | "Moved SL to breakeven" |
| `exit` | Position closed | "Closed BTC +3.2%, hit TP1" |
| `review` | Post-trade analysis | "Held too long, should have taken TP2" |
| `lesson` | Lesson captured | "Don't add to losers in choppy markets" |
| `market-regime` | Regime change noted | "Shifted from trending to ranging" |
| `risk-event` | Risk limit triggered | "Daily loss limit hit, cooling down" |

---

## Credits

Architecture and patterns adapted from [JFL](https://www.npmjs.com/package/jfl) by Alec Taggart ([@402goose](https://github.com/402goose)).

## License

MIT
