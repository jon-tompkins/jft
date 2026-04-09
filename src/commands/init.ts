/**
 * Init command — scaffolds a new JFT trading project.
 * Like JFL's init: creates .jft/ directory structure, knowledge docs,
 * default flows, and Claude hooks.
 */

import { existsSync, mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { DEFAULT_RISK, DEFAULT_PASS_CRITERIA } from '../types/strategy.js';

export interface InitOptions {
  name: string;
  mode?: 'paper' | 'live';
  assets?: string[];
  exchange?: string;
  portfolioValue?: number;
}

export function initProject(cwd: string, options: InitOptions): void {
  const projectRoot = join(cwd, options.name);

  // Create directory structure
  const dirs = [
    '',
    '.jft',
    '.jft/journal',
    '.jft/strategies',
    '.jft/flows',
    '.claude',
    '.claude/skills',
    'knowledge',
  ];

  for (const dir of dirs) {
    const path = join(projectRoot, dir);
    if (!existsSync(path)) mkdirSync(path, { recursive: true });
  }

  // .jft/config.json
  writeFileSync(
    join(projectRoot, '.jft', 'config.json'),
    JSON.stringify({
      name: options.name,
      type: 'trading',
      version: '0.1.0',
      created_at: new Date().toISOString(),
      trading: {
        mode: options.mode ?? 'paper',
        default_assets: options.assets ?? ['BTC/USDT', 'ETH/USDT'],
        exchange: options.exchange ?? 'paper',
        portfolio_value: options.portfolioValue ?? 100000,
        ...(options.exchange === 'hyperliquid' ? {
          hyperliquid: {
            network: 'testnet',
            default_slippage_bps: 50,
            subscribe_assets: (options.assets ?? ['BTC/USDT', 'ETH/USDT']).map(a => a.split('/')[0]),
            sync_interval_seconds: 60,
            enable_l2_book: false,
            enable_candles: false,
            hip3_assets: {},
          },
        } : {}),
      },
      risk: DEFAULT_RISK,
      pass_criteria: DEFAULT_PASS_CRITERIA,
      context_scope: {
        produces: ['trade:*', 'signal:*', 'eval:*', 'strategy:*'],
        consumes: ['market:*', 'news:*'],
      },
    }, null, 2)
  );

  // Default wake conditions
  writeFileSync(
    join(projectRoot, '.jft', 'wake-conditions.json'),
    JSON.stringify([
      {
        id: 'daily-checkin',
        type: 'time',
        enabled: true,
        created_at: new Date().toISOString(),
        created_by: 'system',
        description: 'Daily market assessment (weekdays 9am)',
        priority: 'normal',
        wake_prompt: 'Daily check-in. Assess market conditions, review open positions, scan for new setups, record observations, and adjust wake conditions as needed.',
        params: { cron: '0 9 * * 1-5' },
        one_shot: false,
        cooldown_minutes: 60,
        fire_count: 0,
      },
    ], null, 2)
  );

  // Default signal flows
  writeFileSync(
    join(projectRoot, '.jft', 'flows.yaml'),
    `# JFT Signal Flows — reactive automation for trading
# Triggers: price:*, signal:*, trade:*, eval:*, risk:*, cron:*
# Actions: log, alert, journal, emit, analyze, execute, close, webhook

flows:
  # Auto-journal every closed trade
  - name: journal-on-close
    description: Record every trade close in the journal
    enabled: true
    trigger:
      pattern: "trade:closed"
    actions:
      - type: journal
        message: "Trade closed: {{data.trade.asset}} {{data.trade.pnl_pct}}%"

  # Alert on risk breach
  - name: risk-alert
    description: Alert when risk limits are breached
    enabled: true
    trigger:
      pattern: "risk:*"
    actions:
      - type: alert
        message: "RISK: {{type}} — {{data.reason}}"
      - type: journal
        message: "Risk event: {{type}}"

  # Daily performance scan
  - name: daily-eval
    description: Run daily performance evaluation
    enabled: true
    trigger:
      pattern: "cron:daily"
    gate:
      cooldown_hours: 20
    actions:
      - type: emit
        event_type: "eval:run-requested"
        data:
          period: "last-24h"

  # Auto-approve strategy if eval improving
  - name: auto-approve
    description: Auto-approve validated strategies with improving eval scores
    enabled: false  # Enable when confident
    trigger:
      pattern: "eval:scored"
      condition: "data.composite > 60 && data.improving"
    gate:
      min_composite_score: 60
    actions:
      - type: emit
        event_type: "strategy:auto-approve"
        data:
          strategy_id: "{{data.strategy}}"
      - type: journal
        message: "Auto-approved strategy: {{data.strategy}} (score: {{data.composite}})"
`
  );

  // Knowledge documents
  writeFileSync(
    join(projectRoot, 'knowledge', 'THESIS.md'),
    `# Trading Thesis

## Core Belief
<!-- What market inefficiency or edge are you exploiting? -->

## Time Horizon
<!-- What timeframes do you operate on? -->

## Risk Philosophy
<!-- How do you think about risk? Position sizing? Drawdown limits? -->

## Asset Universe
<!-- What do you trade and why? -->

## Edge Description
<!-- Why does your approach work? What gives you an advantage? -->
`
  );

  writeFileSync(
    join(projectRoot, 'knowledge', 'MARKET_VIEW.md'),
    `# Current Market View

## Regime
<!-- Current market regime: trending, ranging, volatile, quiet -->

## Key Levels
<!-- Important support/resistance levels for your assets -->

## Macro Context
<!-- Relevant macro factors: rates, DXY, liquidity, etc. -->

## Correlations
<!-- Notable correlations or divergences -->

## Risks
<!-- What could go wrong? Black swan scenarios? -->

_Last updated: ${new Date().toISOString().split('T')[0]}_
`
  );

  writeFileSync(
    join(projectRoot, 'knowledge', 'RISK_PARAMS.md'),
    `# Risk Parameters

## Position Sizing
- Max position size: ${DEFAULT_RISK.max_position_size_pct}% of portfolio
- Max portfolio risk: ${DEFAULT_RISK.max_portfolio_risk_pct}%
- Max correlated positions: ${DEFAULT_RISK.max_correlated_positions}
- Max leverage: ${DEFAULT_RISK.max_leverage}x

## Stop Losses
- Default stop: ${DEFAULT_RISK.stop_loss_pct}%
- Max drawdown (kill switch): ${DEFAULT_RISK.max_drawdown_pct}%
- Max daily loss: ${DEFAULT_RISK.max_daily_loss_pct}%

## Cooldowns
- After loss: ${DEFAULT_RISK.cooldown_after_loss_hours} hours

## Strategy Approval Criteria
- Min trades in backtest: ${DEFAULT_PASS_CRITERIA.min_trades}
- Min win rate: ${DEFAULT_PASS_CRITERIA.min_win_rate * 100}%
- Min Sharpe ratio: ${DEFAULT_PASS_CRITERIA.min_sharpe}
- Max drawdown: ${DEFAULT_PASS_CRITERIA.max_drawdown_pct}%
- Min profit factor: ${DEFAULT_PASS_CRITERIA.min_profit_factor}
`
  );

  // CLAUDE.md — instructions for Claude Code agents
  writeFileSync(
    join(projectRoot, 'CLAUDE.md'),
    `# JFT Trading Agent Instructions

You are a trading agent operating within the JFT framework. You have access to
persistent memory, trade history, and strategy management tools.

## How This Works

- **Memory persists across sessions** — your past trades, lessons, and market
  observations are searchable via the context hub MCP tools
- **Strategies are versioned** — like PRs in code, each strategy version goes
  through: draft → backtest → paper-trade → approved → live
- **Trades are journaled** — every trade entry/exit is recorded with context
- **Performance is tracked** — eval scores (Sharpe, win rate, drawdown) are
  computed after each trade period

## Your Workflow

1. **Start each session** by calling \`context_get\` to load current state
2. **Check positions** with \`positions_get\` and \`portfolio_summary\`
3. **Search memory** for relevant past trades and lessons before making decisions
4. **Craft strategies** collaboratively with the user — define thesis, rules, risk
5. **Validate** through backtest before going live
6. **Record learnings** — after every trade, capture what you learned

## Key Principles

- Never skip risk checks. The risk parameters in \`knowledge/RISK_PARAMS.md\` are law.
- Always have a thesis. Every trade needs a clear "why" and "what would prove me wrong."
- Learn from losses. Every losing trade should produce a lesson in memory.
- Start with paper trading. Validate strategies before risking real capital.

## Available MCP Tools

All \`jft-context-hub-mcp\` tools are available. Key ones:
- \`context_get\` / \`context_search\` — unified context
- \`memory_search\` / \`memory_add\` — persistent memory
- \`strategy_list\` / \`strategy_get\` — strategy management
- \`positions_get\` / \`portfolio_summary\` — portfolio state
- \`trade_history\` — past trades
- \`eval_trajectory\` / \`eval_leaderboard\` — performance tracking
- \`events_publish\` / \`events_recent\` — event bus
`
  );

  // .mcp.json for Claude Code
  writeFileSync(
    join(projectRoot, '.mcp.json'),
    JSON.stringify({
      mcpServers: {
        'jft-context-hub': {
          command: 'jft-context-hub-mcp',
          args: [],
          env: {
            JFT_PROJECT_ROOT: projectRoot,
          },
        },
      },
    }, null, 2)
  );

  // Git init
  writeFileSync(
    join(projectRoot, '.gitignore'),
    `node_modules/
.jft/memory.db
.jft/context-hub.port
.jft/context-hub.token
.env
*.log
`
  );

  // Exchange-specific files
  if (options.exchange === 'hyperliquid') {
    writeFileSync(
      join(projectRoot, '.env.example'),
      `# Hyperliquid credentials (required for live trading, optional for paper with real data)
# Get your private key from your Hyperliquid wallet
HYPERLIQUID_PRIVATE_KEY=

# Optional: delegated API wallet address (safer than main key)
# HYPERLIQUID_API_WALLET=

# Network override (default comes from .jft/config.json)
# HYPERLIQUID_NETWORK=testnet
`
    );
  }

  const exchangeLabel = options.exchange === 'hyperliquid' ? 'Hyperliquid' : 'Paper';
  console.log(`\n  JFT project initialized: ${options.name}`);
  console.log(`  Exchange: ${exchangeLabel} (${options.mode ?? 'paper'} mode)\n`);
  console.log(`  cd ${options.name}`);
  console.log(`  claude  # Start trading with AI\n`);
  console.log(`  Project structure:`);
  console.log(`    .jft/           — Journal, strategies, eval, events`);
  console.log(`    knowledge/      — THESIS, MARKET_VIEW, RISK_PARAMS`);
  console.log(`    CLAUDE.md       — Agent instructions`);
  console.log(`    .mcp.json       — Context Hub MCP config`);
  if (options.exchange === 'hyperliquid') {
    console.log(`    .env.example    — Hyperliquid credentials template`);
    console.log(`\n  To connect to Hyperliquid:`);
    console.log(`    cp .env.example .env`);
    console.log(`    # Add your private key to .env`);
    console.log(`    # Default: testnet (safe to experiment)`);
  }
  console.log();
}
