#!/usr/bin/env node

/**
 * JFT — Just Fucking Trade
 * CLI for AI-powered trading agents with persistent context.
 *
 * Adapted from JFL (Just Fucking Launch) by Alec Taggart.
 * JFL handles building; JFT handles trading.
 * Same architecture: memory + journal + eval + flows + context hub.
 * Different domain: trades instead of merges, strategies instead of PRs.
 */

import { Command } from 'commander';
import { initProject } from './commands/init.js';

const program = new Command();

program
  .name('jft')
  .description('Just Fucking Trade — AI-powered trading agents with persistent context')
  .version('0.1.0');

// ── Getting Started ─────────────────────────────────────────────

program
  .command('init')
  .description('Initialize a new JFT trading project')
  .requiredOption('-n, --name <name>', 'Project name')
  .option('-m, --mode <mode>', 'Trading mode: paper or live', 'paper')
  .option('-a, --assets <assets...>', 'Default assets to trade')
  .option('-e, --exchange <exchange>', 'Exchange: paper or hyperliquid', 'paper')
  .option('-v, --portfolio-value <value>', 'Starting portfolio value', '100000')
  .action((opts) => {
    initProject(process.cwd(), {
      name: opts.name,
      mode: opts.mode,
      assets: opts.assets,
      exchange: opts.exchange,
      portfolioValue: Number(opts.portfolioValue),
    });
  });

// ── Daily Use ───────────────────────────────────────────────────

program
  .command('status')
  .description('Portfolio status: positions, P&L, exposure')
  .action(async () => {
    const { ContextHub } = await import('./mcp/context-hub-mcp.js');
    const hub = new ContextHub(process.cwd());
    await hub.init();

    const portfolio = await hub.handleToolCall('portfolio_summary', {});
    const positions = await hub.handleToolCall('positions_get', {});

    console.log('\n📊 Portfolio Summary');
    console.log(JSON.stringify(portfolio, null, 2));

    if (Array.isArray(positions) && positions.length > 0) {
      console.log('\n📈 Open Positions');
      console.log(JSON.stringify(positions, null, 2));
    } else {
      console.log('\nNo open positions.');
    }

    await hub.shutdown();
  });

program
  .command('ask <query>')
  .description('Search trading memory and context')
  .action(async (query: string) => {
    const { ContextHub } = await import('./mcp/context-hub-mcp.js');
    const hub = new ContextHub(process.cwd());
    await hub.init();

    const results = await hub.handleToolCall('context_search', { query });
    console.log(JSON.stringify(results, null, 2));

    await hub.shutdown();
  });

program
  .command('synopsis [hours]')
  .description('Trading activity summary')
  .action(async (hours: string = '24') => {
    const { ContextHub } = await import('./mcp/context-hub-mcp.js');
    const hub = new ContextHub(process.cwd());
    await hub.init();

    const since = new Date(Date.now() - Number(hours) * 60 * 60 * 1000).toISOString();
    const trades = await hub.handleToolCall('trade_history', { limit: 50 });
    const events = await hub.handleToolCall('events_recent', { since, limit: 50 });

    console.log(`\n📋 Synopsis (last ${hours}h)\n`);

    if (Array.isArray(trades)) {
      const recent = trades.filter((t: any) => t.closed_at >= since);
      const totalPnl = recent.reduce((s: number, t: any) => s + (t.pnl ?? 0), 0);
      console.log(`Trades closed: ${recent.length}`);
      console.log(`Total P&L: $${totalPnl.toFixed(2)}`);
    }

    if (Array.isArray(events)) {
      console.log(`Events: ${events.length}`);
    }

    await hub.shutdown();
  });

// ── Strategy Management ─────────────────────────────────────────

program
  .command('strategies')
  .description('List all strategies')
  .option('-s, --status <status>', 'Filter by status')
  .action(async (opts) => {
    const { ContextHub } = await import('./mcp/context-hub-mcp.js');
    const hub = new ContextHub(process.cwd());
    await hub.init();

    const strategies = await hub.handleToolCall('strategy_list', { status: opts.status });

    if (Array.isArray(strategies) && strategies.length > 0) {
      console.log('\n📋 Strategies\n');
      for (const s of strategies) {
        const statusIcons: Record<string, string> = {
          draft: '📝', backtesting: '🔬', validated: '✅',
          'paper-trading': '📄', approved: '👍', live: '🟢',
          paused: '⏸️', retired: '🔴', rejected: '❌',
        };
        const statusIcon = statusIcons[s.status] ?? '❓';
        console.log(`  ${statusIcon} ${s.name} (v${s.version}) — ${s.status}`);
        console.log(`     ${s.thesis.slice(0, 80)}${s.thesis.length > 80 ? '...' : ''}`);
        console.log(`     Assets: ${s.assets.join(', ') || 'none'}`);
        console.log();
      }
    } else {
      console.log('\nNo strategies found. Create one with your trading agent.\n');
    }

    await hub.shutdown();
  });

// ── Eval & Performance ──────────────────────────────────────────

program
  .command('eval')
  .description('Performance evaluation')
  .option('-s, --strategy <strategy>', 'Strategy name')
  .option('-a, --agent <agent>', 'Agent ID')
  .action(async (opts) => {
    const { ContextHub } = await import('./mcp/context-hub-mcp.js');
    const hub = new ContextHub(process.cwd());
    await hub.init();

    if (opts.strategy || opts.agent) {
      const trajectory = await hub.handleToolCall('eval_trajectory', {
        agent: opts.agent,
        strategy: opts.strategy,
      });
      console.log('\n📈 Performance Trajectory\n');
      console.log(JSON.stringify(trajectory, null, 2));
    } else {
      const leaderboard = await hub.handleToolCall('eval_leaderboard', {});
      console.log('\n🏆 Leaderboard\n');
      console.log(JSON.stringify(leaderboard, null, 2));
    }

    await hub.shutdown();
  });

// ── Context Hub ─────────────────────────────────────────────────

program
  .command('context-hub')
  .description('Context Hub management')
  .addCommand(
    new Command('status')
      .description('Context Hub health')
      .action(async () => {
        const { ContextHub } = await import('./mcp/context-hub-mcp.js');
        const hub = new ContextHub(process.cwd());
        await hub.init();

        const memStats = hub.getMemoryDb().stats();
        const positions = hub.getTradeEngine().getPositions().length;
        const strategies = hub.getStrategyManager().list().length;
        const events = hub.getEventBus().getEvents().length;

        console.log('\n🧠 Context Hub Status\n');
        console.log(`  Memories: ${memStats.total}`);
        console.log(`  By type: ${JSON.stringify(memStats.byType)}`);
        console.log(`  Open positions: ${positions}`);
        console.log(`  Strategies: ${strategies}`);
        console.log(`  Recent events: ${events}`);
        console.log(`  Subscribers: ${hub.getEventBus().subscriberCount()}`);

        await hub.shutdown();
      })
  );

// ── Daemon ──────────────────────────────────────────────────────

const daemonCmd = program
  .command('daemon')
  .description('Run the wake condition monitor daemon');

daemonCmd
  .command('start', { isDefault: true })
  .description('Start the daemon (foreground)')
  .action(async () => {
    const { runDaemon } = await import('./commands/daemon.js');
    await runDaemon(process.cwd());
  });

daemonCmd
  .command('status')
  .description('Check daemon status and wake conditions')
  .action(async () => {
    const { daemonStatus } = await import('./commands/daemon.js');
    daemonStatus(process.cwd());
  });

daemonCmd
  .command('stop')
  .description('Stop the daemon')
  .action(async () => {
    const { daemonStop } = await import('./commands/daemon.js');
    daemonStop(process.cwd());
  });

// ── Doctor ──────────────────────────────────────────────────────

program
  .command('doctor')
  .description('Health check — verify project setup')
  .action(async () => {
    const { existsSync } = await import('fs');
    const { join } = await import('path');
    const root = process.cwd();

    console.log('\n🩺 JFT Health Check\n');

    const checks = [
      { name: '.jft/config.json', path: join(root, '.jft', 'config.json') },
      { name: '.jft/journal/', path: join(root, '.jft', 'journal') },
      { name: '.jft/strategies/', path: join(root, '.jft', 'strategies') },
      { name: '.jft/flows.yaml', path: join(root, '.jft', 'flows.yaml') },
      { name: 'knowledge/THESIS.md', path: join(root, 'knowledge', 'THESIS.md') },
      { name: 'knowledge/MARKET_VIEW.md', path: join(root, 'knowledge', 'MARKET_VIEW.md') },
      { name: 'knowledge/RISK_PARAMS.md', path: join(root, 'knowledge', 'RISK_PARAMS.md') },
      { name: 'CLAUDE.md', path: join(root, 'CLAUDE.md') },
      { name: '.mcp.json', path: join(root, '.mcp.json') },
    ];

    let allGood = true;
    for (const check of checks) {
      const ok = existsSync(check.path);
      console.log(`  ${ok ? '✅' : '❌'} ${check.name}`);
      if (!ok) allGood = false;
    }

    console.log(allGood ? '\n  All checks passed!' : '\n  Some checks failed. Run `jft init` to fix.');
    console.log();
  });

program.parse();
