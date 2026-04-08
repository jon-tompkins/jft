/**
 * Context Hub MCP Server — exposes trading context to Claude Code and other MCP clients.
 * Adapted from JFL's context-hub-mcp: provides unified access to
 * trade memory, journal, strategies, positions, and market context.
 *
 * Tools available to agents:
 * - context_get: Unified context for a trading task
 * - context_search: Semantic search across all sources
 * - memory_search: Search trade memories
 * - memory_add: Add manual memory entry
 * - strategy_list: List strategies by status
 * - strategy_get: Get strategy details
 * - positions_get: Current open positions
 * - portfolio_summary: Portfolio health check
 * - trade_history: Recent closed trades
 * - events_publish: Emit event to bus
 * - events_recent: Recent events
 * - eval_trajectory: Performance over time
 */

import { MemoryDB } from '../lib/memory-db.js';
import { MemorySearch } from '../lib/memory-search.js';
import { MemoryIndexer } from '../lib/memory-indexer.js';
import { MapEventBus } from '../lib/map-event-bus.js';
import { EvalStore } from '../lib/eval-store.js';
import { StrategyManager } from '../lib/strategy-manager.js';
import { TradeEngine } from '../lib/trade-engine.js';
import { SignalEngine } from '../lib/signal-engine.js';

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
        type: { type: 'string', enum: ['trade', 'signal', 'strategy', 'lesson', 'market', 'decision'], description: 'Memory type filter' },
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
        title: { type: 'string', description: 'Memory title' },
        content: { type: 'string', description: 'Memory content' },
        type: { type: 'string', enum: ['trade', 'signal', 'strategy', 'lesson', 'market', 'decision'] },
        asset: { type: 'string', description: 'Related asset' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Tags for categorization' },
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
      properties: {
        strategy_id: { type: 'string', description: 'Strategy ID' },
      },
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
    description: 'Get portfolio summary: value, exposure, unrealized P&L, trading mode.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'trade_history',
    description: 'Get recent closed trades with P&L details.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Max trades to return (default: 20)' },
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
        agent: { type: 'string', description: 'Agent ID' },
        strategy: { type: 'string', description: 'Strategy name' },
        metric: { type: 'string', description: 'Specific metric to track (e.g. "sharpe_ratio", "win_rate")' },
      },
    },
  },
  {
    name: 'eval_leaderboard',
    description: 'Get leaderboard of best performing strategies or agents.',
    inputSchema: {
      type: 'object',
      properties: {
        by: { type: 'string', enum: ['agent', 'strategy'], description: 'Group by agent or strategy' },
        limit: { type: 'number', description: 'Max entries (default: 10)' },
      },
    },
  },
  {
    name: 'events_publish',
    description: 'Publish an event to the MAP event bus (triggers signal flows).',
    inputSchema: {
      type: 'object',
      properties: {
        type: { type: 'string', description: 'Event type (e.g. "signal:momentum", "risk:alert")' },
        source: { type: 'string', description: 'Event source' },
        data: { type: 'object', description: 'Event payload' },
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
        pattern: { type: 'string', description: 'Event type pattern (e.g. "trade:*", "signal:*")' },
        since: { type: 'string', description: 'ISO date' },
        limit: { type: 'number', description: 'Max events (default: 50)' },
      },
    },
  },
];

/** Context Hub handles tool calls from MCP clients */
export class ContextHub {
  private memoryDb: MemoryDB;
  private memorySearch: MemorySearch;
  private memoryIndexer: MemoryIndexer;
  private eventBus: MapEventBus;
  private evalStore: EvalStore;
  private strategyManager: StrategyManager;
  private tradeEngine: TradeEngine;
  private signalEngine: SignalEngine;

  constructor(private projectRoot: string) {
    this.eventBus = new MapEventBus(projectRoot);
    this.memoryDb = new MemoryDB(projectRoot);
    this.memorySearch = new MemorySearch(this.memoryDb);
    this.memoryIndexer = new MemoryIndexer(this.memoryDb, projectRoot);
    this.evalStore = new EvalStore(projectRoot);
    this.strategyManager = new StrategyManager(projectRoot, this.eventBus, this.evalStore);
    this.tradeEngine = new TradeEngine(projectRoot, this.eventBus);
    this.signalEngine = new SignalEngine(this.eventBus, projectRoot);
  }

  async init(): Promise<void> {
    await this.memoryDb.init();
    this.memoryIndexer.startPeriodicIndexing();
    this.signalEngine.loadFlows();
  }

  async shutdown(): Promise<void> {
    this.memoryIndexer.stopPeriodicIndexing();
    this.memoryDb.close();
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

      default:
        return { error: `Unknown tool: ${toolName}` };
    }
  }

  /** Get all tool schemas for MCP registration */
  getToolSchemas(): ToolDefinition[] {
    return TOOL_SCHEMAS;
  }

  // Expose sub-systems for direct use
  getEventBus(): MapEventBus { return this.eventBus; }
  getStrategyManager(): StrategyManager { return this.strategyManager; }
  getTradeEngine(): TradeEngine { return this.tradeEngine; }
  getEvalStore(): EvalStore { return this.evalStore; }
  getMemoryDb(): MemoryDB { return this.memoryDb; }
}
