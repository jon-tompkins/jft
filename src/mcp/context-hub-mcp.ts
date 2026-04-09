/**
 * Context Hub MCP Server — exposes trading context to Claude Code and other MCP clients.
 * Adapted from JFL's context-hub-mcp: provides unified access to
 * trade memory, journal, strategies, positions, and market context.
 *
 * Exchange-agnostic: uses a factory to create the right connector
 * (paper or hyperliquid) based on project config.
 */

import { readFileSync, existsSync } from 'fs';
import { join } from 'path';
import { MemoryDB } from '../lib/memory-db.js';
import { MemorySearch } from '../lib/memory-search.js';
import { MemoryIndexer } from '../lib/memory-indexer.js';
import { MapEventBus } from '../lib/map-event-bus.js';
import { EvalStore } from '../lib/eval-store.js';
import { StrategyManager } from '../lib/strategy-manager.js';
import { TradeEngine } from '../lib/trade-engine.js';
import { SignalEngine } from '../lib/signal-engine.js';
import { ExchangeConnector, DataFeed } from '../lib/exchange/types.js';
import { PaperConnector } from '../lib/exchange/paper-connector.js';
import { PaperDataFeed } from '../lib/exchange/paper-data-feed.js';
import { WakeManager } from '../lib/wake-manager.js';
import { WakeConditionInput } from '../types/wake.js';

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** Tool schemas — single source of truth for all MCP tools */
export const TOOL_SCHEMAS: ToolDefinition[] = [
  {
    name: 'context_get',
    description: 'Get unified trading context: recent journal entries, active strategies, open positions, and relevant memories for the current task.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'What you need context for (e.g. "BTC momentum setup", "risk assessment")' },
        asset: { type: 'string', description: 'Filter by asset (e.g. "BTC/USDT")' },
        maxItems: { type: 'number', description: 'Max items per source (default: 10)' },
      },
    },
  },
  {
    name: 'context_search',
    description: 'Semantic search across all trading context: journal, strategies, lessons, market observations.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query' },
        maxItems: { type: 'number', description: 'Max results (default: 20)' },
      },
      required: ['query'],
    },
  },
  {
    name: 'memory_search',
    description: 'Search indexed trade memories by query, type, and asset.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query' },
        type: { type: 'string', enum: ['trade', 'signal', 'strategy', 'lesson', 'market', 'decision'] },
        asset: { type: 'string', description: 'Asset filter' },
        limit: { type: 'number', description: 'Max results (default: 20)' },
        since: { type: 'string', description: 'ISO date — only memories after this date' },
      },
      required: ['query'],
    },
  },
  {
    name: 'memory_add',
    description: 'Add a manual memory entry (lesson learned, market observation, strategy note).',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        content: { type: 'string' },
        type: { type: 'string', enum: ['trade', 'signal', 'strategy', 'lesson', 'market', 'decision'] },
        asset: { type: 'string' },
        tags: { type: 'array', items: { type: 'string' } },
      },
      required: ['title', 'content', 'type'],
    },
  },
  {
    name: 'strategy_list',
    description: 'List all trading strategies, optionally filtered by status.',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['draft', 'backtesting', 'validated', 'paper-trading', 'approved', 'live', 'paused', 'retired', 'rejected'] },
      },
    },
  },
  {
    name: 'strategy_get',
    description: 'Get full details of a specific strategy including backtest results and lineage.',
    inputSchema: {
      type: 'object',
      properties: { strategy_id: { type: 'string' } },
      required: ['strategy_id'],
    },
  },
  {
    name: 'positions_get',
    description: 'Get all currently open positions with unrealized P&L.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'portfolio_summary',
    description: 'Get portfolio summary: value, exposure, unrealized P&L, trading mode, exchange.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'trade_history',
    description: 'Get recent closed trades with P&L, fees, and slippage details.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Max trades (default: 20)' },
        asset: { type: 'string', description: 'Filter by asset' },
      },
    },
  },
  {
    name: 'eval_trajectory',
    description: 'Get performance trajectory for an agent or strategy over time.',
    inputSchema: {
      type: 'object',
      properties: {
        agent: { type: 'string' },
        strategy: { type: 'string' },
        metric: { type: 'string' },
      },
    },
  },
  {
    name: 'eval_leaderboard',
    description: 'Get leaderboard of best performing strategies or agents.',
    inputSchema: {
      type: 'object',
      properties: {
        by: { type: 'string', enum: ['agent', 'strategy'] },
        limit: { type: 'number' },
      },
    },
  },
  {
    name: 'events_publish',
    description: 'Publish an event to the MAP event bus (triggers signal flows).',
    inputSchema: {
      type: 'object',
      properties: {
        type: { type: 'string', description: 'Event type (e.g. "signal:momentum")' },
        source: { type: 'string' },
        data: { type: 'object' },
      },
      required: ['type', 'source'],
    },
  },
  {
    name: 'events_recent',
    description: 'Get recent events from the MAP bus.',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string' },
        since: { type: 'string' },
        limit: { type: 'number' },
      },
    },
  },
  // ── Exchange-specific tools ───────────────────────────────────
  {
    name: 'exchange_status',
    description: 'Get exchange connection status: name, live/paper, connected, subscribed assets, last prices.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'exchange_account',
    description: 'Get exchange account state: equity, available balance, margin, positions, open orders.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'exchange_subscribe',
    description: 'Subscribe to real-time price updates for an asset.',
    inputSchema: {
      type: 'object',
      properties: {
        asset: { type: 'string', description: 'Asset to subscribe (e.g. "SOL", "TSLA")' },
      },
      required: ['asset'],
    },
  },
  {
    name: 'exchange_order_history',
    description: 'Get recent order history from the exchange connector.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Max orders (default: 20)' },
      },
    },
  },
  // ── Wake condition tools ───────────────────────────────────
  {
    name: 'wake_set',
    description: 'Set a wake condition — the daemon will wake you when this condition fires. Examples: price alerts, % moves, time-based check-ins, volume spikes.',
    inputSchema: {
      type: 'object',
      properties: {
        type: { type: 'string', enum: ['price_above', 'price_below', 'price_change_pct', 'volume_spike', 'time', 'time_before_close', 'composite'], description: 'Condition type' },
        description: { type: 'string', description: 'Human-readable description (e.g. "BTC drops below $60k")' },
        wake_prompt: { type: 'string', description: 'Instructions for the agent when it wakes up' },
        priority: { type: 'string', enum: ['low', 'normal', 'high', 'critical'], description: 'Priority level (default: normal)' },
        params: {
          type: 'object',
          description: 'Condition parameters',
          properties: {
            asset: { type: 'string', description: 'Asset symbol (e.g. "BTC", "ETH")' },
            threshold: { type: 'number', description: 'Price threshold for price_above/price_below' },
            change_pct: { type: 'number', description: 'Percentage change threshold' },
            window_hours: { type: 'number', description: 'Time window for % change (hours)' },
            volume_multiple: { type: 'number', description: 'Volume multiple threshold (e.g. 3 = 3x average)' },
            cron: { type: 'string', description: '5-field cron expression for time-based (e.g. "0 9 * * 1-5")' },
            minutes_before_close: { type: 'number', description: 'Minutes before US market close' },
          },
        },
        one_shot: { type: 'boolean', description: 'Fire once then auto-disable (default: false)' },
        cooldown_minutes: { type: 'number', description: 'Min minutes between fires (default: 30)' },
        expires_at: { type: 'string', description: 'ISO date — auto-expire after this time' },
      },
      required: ['type', 'description', 'wake_prompt'],
    },
  },
  {
    name: 'wake_list',
    description: 'List all wake conditions with their current state (enabled, fire count, last fired).',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'wake_remove',
    description: 'Remove a wake condition by ID.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Wake condition ID to remove' },
      },
      required: ['id'],
    },
  },
  {
    name: 'wake_status',
    description: 'Get daemon status: running/stopped, active conditions count, last spawn time.',
    inputSchema: { type: 'object', properties: {} },
  },
];

// ── Exchange Factory ──────────────────────────────────────────

interface ProjectConfig {
  trading?: {
    mode?: string;
    exchange?: string;
    portfolio_value?: number;
    hyperliquid?: Record<string, unknown>;
  };
  risk?: Record<string, unknown>;
}

function readProjectConfig(projectRoot: string): ProjectConfig {
  const configPath = join(projectRoot, '.jft', 'config.json');
  if (!existsSync(configPath)) return {};
  try {
    return JSON.parse(readFileSync(configPath, 'utf-8'));
  } catch {
    return {};
  }
}

async function createExchangeConnector(
  projectRoot: string,
  eventBus: MapEventBus,
): Promise<ExchangeConnector> {
  const config = readProjectConfig(projectRoot);
  const exchange = config.trading?.exchange ?? 'paper';

  if (exchange === 'hyperliquid') {
    const { HyperliquidConnector } = await import('../lib/hyperliquid/connector.js');
    const { DEFAULT_HYPERLIQUID_CONFIG } = await import('../lib/hyperliquid/types.js');

    const hlConfig = {
      ...DEFAULT_HYPERLIQUID_CONFIG,
      ...(config.trading?.hyperliquid ?? {}),
      // Allow env var override for network
      network: (process.env.HYPERLIQUID_NETWORK as 'mainnet' | 'testnet')
        ?? (config.trading?.hyperliquid as any)?.network
        ?? 'testnet',
    };

    return new HyperliquidConnector(eventBus, hlConfig);
  }

  // Default: paper mode
  return new PaperConnector(new PaperDataFeed());
}

// ── Context Hub ─────────────────────────────────────────────────

export class ContextHub {
  private memoryDb: MemoryDB;
  private memorySearch: MemorySearch;
  private memoryIndexer: MemoryIndexer;
  private eventBus: MapEventBus;
  private evalStore: EvalStore;
  private strategyManager: StrategyManager;
  private tradeEngine!: TradeEngine;
  private signalEngine: SignalEngine;
  private connector!: ExchangeConnector;
  private wakeManager: WakeManager;

  constructor(private projectRoot: string) {
    this.eventBus = new MapEventBus(projectRoot);
    this.memoryDb = new MemoryDB(projectRoot);
    this.memorySearch = new MemorySearch(this.memoryDb);
    this.memoryIndexer = new MemoryIndexer(this.memoryDb, projectRoot);
    this.evalStore = new EvalStore(projectRoot);
    this.strategyManager = new StrategyManager(projectRoot, this.eventBus, this.evalStore);
    this.signalEngine = new SignalEngine(this.eventBus, projectRoot);
    this.wakeManager = new WakeManager(projectRoot, this.eventBus);
  }

  async init(): Promise<void> {
    // Create exchange connector based on config
    this.connector = await createExchangeConnector(this.projectRoot, this.eventBus);

    // Read project config for trade engine options
    const config = readProjectConfig(this.projectRoot);

    // Create trade engine with the connector
    this.tradeEngine = new TradeEngine(
      this.projectRoot,
      this.eventBus,
      this.connector,
      {
        risk: config.risk as any,
        portfolioValue: config.trading?.portfolio_value,
      },
    );

    // Initialize subsystems
    await this.memoryDb.init();
    this.memoryIndexer.startPeriodicIndexing();
    this.signalEngine.loadFlows();

    // Start exchange connector (connects data feed, etc.)
    await this.connector.start();
  }

  async shutdown(): Promise<void> {
    this.memoryIndexer.stopPeriodicIndexing();
    this.memoryDb.close();
    await this.connector.stop();
  }

  /** Handle a tool call — returns JSON-serializable result */
  async handleToolCall(toolName: string, args: Record<string, unknown>): Promise<unknown> {
    switch (toolName) {
      case 'context_get': {
        const query = args.query as string | undefined;
        const asset = args.asset as string | undefined;
        const maxItems = (args.maxItems as number) ?? 10;

        const memories = query
          ? this.memorySearch.search({ query, asset, limit: maxItems })
          : [];

        const strategies = this.strategyManager.list().slice(0, maxItems);
        const positions = this.tradeEngine.getPositions();
        const portfolio = this.tradeEngine.getPortfolioSummary();
        const recentEvents = this.eventBus.getEvents(undefined, undefined, maxItems);

        return {
          portfolio,
          positions,
          active_strategies: strategies.filter(s => ['live', 'paper-trading', 'approved'].includes(s.status)),
          recent_memories: memories.map(m => ({
            title: m.record.title,
            type: m.record.type,
            asset: m.record.asset,
            ts: m.record.ts,
            content: m.record.content.slice(0, 500),
            score: m.score,
          })),
          recent_events: recentEvents.slice(-10),
        };
      }

      case 'context_search': {
        const results = this.memorySearch.search({
          query: args.query as string,
          limit: (args.maxItems as number) ?? 20,
        });
        return results.map(r => ({
          title: r.record.title,
          type: r.record.type,
          asset: r.record.asset,
          ts: r.record.ts,
          content: r.record.content.slice(0, 500),
          score: r.score,
          method: r.method,
        }));
      }

      case 'memory_search': {
        const results = this.memorySearch.search({
          query: args.query as string,
          type: args.type as string | undefined,
          asset: args.asset as string | undefined,
          limit: (args.limit as number) ?? 20,
          since: args.since as string | undefined,
        });
        return results.map(r => ({
          title: r.record.title,
          type: r.record.type,
          asset: r.record.asset,
          ts: r.record.ts,
          content: r.record.content,
          score: r.score,
        }));
      }

      case 'memory_add': {
        const id = this.memoryDb.upsert({
          source_id: `manual:${Date.now()}`,
          type: args.type as string,
          title: args.title as string,
          content: args.content as string,
          asset: args.asset as string | undefined,
          ts: new Date().toISOString(),
          session: 'manual',
          tags: (args.tags as string[]) ?? [],
        });
        this.memoryDb.save();
        return { id, status: 'saved' };
      }

      case 'strategy_list':
        return this.strategyManager.list(args.status as any);

      case 'strategy_get': {
        const strategy = this.strategyManager.get(args.strategy_id as string);
        if (!strategy) return { error: 'Strategy not found' };
        const lineage = this.strategyManager.getLineage(strategy.id);
        return { strategy, lineage_length: lineage.length };
      }

      case 'positions_get':
        return this.tradeEngine.getPositions();

      case 'portfolio_summary':
        return this.tradeEngine.getPortfolioSummary();

      case 'trade_history': {
        let trades = this.tradeEngine.getTradeHistory();
        if (args.asset) trades = trades.filter(t => t.asset === args.asset);
        return trades.slice(-(args.limit as number ?? 20));
      }

      case 'eval_trajectory':
        return this.evalStore.getTrajectory(
          args.agent as string | undefined,
          args.strategy as string | undefined,
          args.metric as any
        );

      case 'eval_leaderboard':
        return this.evalStore.leaderboard(
          (args.by as 'agent' | 'strategy') ?? 'strategy',
          (args.limit as number) ?? 10
        );

      case 'events_publish':
        return this.eventBus.emit({
          type: args.type as string,
          source: args.source as string,
          data: (args.data as Record<string, unknown>) ?? {},
        });

      case 'events_recent':
        return this.eventBus.getEvents(
          args.pattern as string | undefined,
          args.since as string | undefined,
          (args.limit as number) ?? 50
        );

      // ── Exchange tools ──────────────────────────────────────
      case 'exchange_status': {
        const dataFeed = this.connector.getDataFeed();
        const subscribedAssets = dataFeed.getSubscribedAssets();
        const lastPrices: Record<string, number | null> = {};
        for (const asset of subscribedAssets) {
          lastPrices[asset] = dataFeed.getLastPrice(asset);
        }

        return {
          exchange: this.connector.getName(),
          live: this.connector.isLive(),
          connected: dataFeed.isConnected(),
          subscribedAssets,
          lastPrices,
        };
      }

      case 'exchange_account':
        return this.connector.getAccountState();

      case 'exchange_subscribe': {
        const asset = args.asset as string;
        this.connector.getDataFeed().subscribeAsset(asset);
        return { subscribed: asset, exchange: this.connector.getName() };
      }

      case 'exchange_order_history': {
        // Check if connector has getOrderHistory (paper and hyperliquid both do)
        const conn = this.connector as any;
        if (typeof conn.getOrderHistory === 'function') {
          return conn.getOrderHistory((args.limit as number) ?? 20);
        }
        return [];
      }

      // ── Wake condition tools ────────────────────────────────
      case 'wake_set': {
        const input: WakeConditionInput = {
          type: args.type as any,
          enabled: true,
          created_by: 'agent',
          description: args.description as string,
          priority: (args.priority as any) ?? 'normal',
          wake_prompt: args.wake_prompt as string,
          params: (args.params as any) ?? {},
          one_shot: (args.one_shot as boolean) ?? false,
          cooldown_minutes: (args.cooldown_minutes as number) ?? 30,
          expires_at: args.expires_at as string | undefined,
        };
        const condition = this.wakeManager.addCondition(input);
        return {
          id: condition.id,
          status: 'set',
          description: condition.description,
          type: condition.type,
          note: 'Condition saved. The daemon will evaluate it against live data.',
        };
      }

      case 'wake_list':
        return this.wakeManager.listConditions().map(c => ({
          id: c.id,
          type: c.type,
          enabled: c.enabled,
          description: c.description,
          priority: c.priority,
          params: c.params,
          one_shot: c.one_shot,
          cooldown_minutes: c.cooldown_minutes,
          fire_count: c.fire_count,
          last_fired_at: c.last_fired_at,
          expires_at: c.expires_at,
        }));

      case 'wake_remove': {
        const removed = this.wakeManager.removeCondition(args.id as string);
        return { removed, id: args.id };
      }

      case 'wake_status': {
        const conditions = this.wakeManager.listConditions();
        const active = conditions.filter(c => c.enabled);
        const pidPath = join(this.projectRoot, '.jft', 'daemon.pid');
        let daemonRunning = false;
        if (existsSync(pidPath)) {
          try {
            const pid = parseInt(readFileSync(pidPath, 'utf-8').trim());
            process.kill(pid, 0);
            daemonRunning = true;
          } catch {}
        }

        return {
          daemon_running: daemonRunning,
          total_conditions: conditions.length,
          active_conditions: active.length,
          conditions_by_type: active.reduce((acc, c) => {
            acc[c.type] = (acc[c.type] ?? 0) + 1;
            return acc;
          }, {} as Record<string, number>),
          conditions_by_priority: active.reduce((acc, c) => {
            acc[c.priority] = (acc[c.priority] ?? 0) + 1;
            return acc;
          }, {} as Record<string, number>),
        };
      }

      default:
        return { error: `Unknown tool: ${toolName}` };
    }
  }

  getToolSchemas(): ToolDefinition[] { return TOOL_SCHEMAS; }
  getEventBus(): MapEventBus { return this.eventBus; }
  getStrategyManager(): StrategyManager { return this.strategyManager; }
  getTradeEngine(): TradeEngine { return this.tradeEngine; }
  getEvalStore(): EvalStore { return this.evalStore; }
  getMemoryDb(): MemoryDB { return this.memoryDb; }
  getConnector(): ExchangeConnector { return this.connector; }
  getWakeManager(): WakeManager { return this.wakeManager; }
}
