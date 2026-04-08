/**
 * Strategy Manager — lifecycle management for trading strategies.
 * The equivalent of JFL's branch/PR/merge workflow:
 *
 * 1. Agent + user CRAFT a strategy (like opening a PR)
 * 2. System BACKTESTS it (like CI running)
 * 3. If passing → PAPER TRADE (like staging deploy)
 * 4. If paper validates → APPROVE for live (like merge approval)
 * 5. Live trading (like merge to main)
 *
 * Strategies evolve over time — a new version is like a new PR
 * that supersedes the old one.
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync } from 'fs';
import { join } from 'path';
import { Strategy, StrategyStatus, DEFAULT_RISK, DEFAULT_PASS_CRITERIA, BacktestResult } from '../types/strategy.js';
import { MapEventBus } from './map-event-bus.js';
import { EvalStore } from './eval-store.js';

export class StrategyManager {
  private strategiesDir: string;

  constructor(
    private projectRoot: string,
    private eventBus: MapEventBus,
    private evalStore: EvalStore,
  ) {
    this.strategiesDir = join(projectRoot, '.jft', 'strategies');
    if (!existsSync(this.strategiesDir)) mkdirSync(this.strategiesDir, { recursive: true });
  }

  /** Create a new strategy draft */
  create(params: Partial<Strategy> & { name: string; thesis: string }): Strategy {
    const id = `strat_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const now = new Date().toISOString();

    const strategy: Strategy = {
      id,
      name: params.name,
      version: 1,
      status: 'draft',
      type: params.type ?? 'custom',
      created_at: now,
      updated_at: now,
      created_by: params.created_by ?? 'user',
      assets: params.assets ?? [],
      timeframes: params.timeframes ?? [],
      exchanges: params.exchanges ?? [],
      thesis: params.thesis,
      edge_description: params.edge_description ?? '',
      entry_rules: params.entry_rules ?? [],
      exit_rules: params.exit_rules ?? [],
      filters: params.filters ?? [],
      risk: { ...DEFAULT_RISK, ...params.risk },
    };

    this.save(strategy);

    this.eventBus.emit({
      type: 'strategy:created',
      source: 'strategy-manager',
      data: { strategy_id: id, name: params.name, status: 'draft' },
    });

    return strategy;
  }

  /** Evolve a strategy — creates a new version (like a new PR) */
  evolve(
    parentId: string,
    changes: Partial<Strategy>,
    evolutionNotes: string
  ): Strategy | { error: string } {
    const parent = this.get(parentId);
    if (!parent) return { error: `Strategy ${parentId} not found` };

    const evolved: Strategy = {
      ...parent,
      ...changes,
      id: `strat_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      version: parent.version + 1,
      status: 'draft',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      parent_strategy_id: parentId,
      evolution_notes: evolutionNotes,
      // Preserve immutable fields
      name: changes.name ?? parent.name,
      thesis: changes.thesis ?? parent.thesis,
      risk: { ...parent.risk, ...changes.risk },
    };

    this.save(evolved);

    this.eventBus.emit({
      type: 'strategy:evolved',
      source: 'strategy-manager',
      data: {
        strategy_id: evolved.id,
        parent_id: parentId,
        name: evolved.name,
        version: evolved.version,
        notes: evolutionNotes,
      },
    });

    return evolved;
  }

  /** Record backtest results — transitions status */
  recordBacktest(strategyId: string, result: BacktestResult): Strategy | { error: string } {
    const strategy = this.get(strategyId);
    if (!strategy) return { error: `Strategy ${strategyId} not found` };

    strategy.backtest_results = result;
    strategy.status = result.passed ? 'validated' : 'rejected';
    strategy.updated_at = new Date().toISOString();

    this.save(strategy);

    this.eventBus.emit({
      type: result.passed ? 'strategy:validated' : 'strategy:rejected',
      source: 'strategy-manager',
      data: {
        strategy_id: strategyId,
        passed: result.passed,
        sharpe: result.sharpe_ratio,
        win_rate: result.win_rate,
        total_return_pct: result.total_return_pct,
      },
    });

    return strategy;
  }

  /** Transition strategy status */
  transition(strategyId: string, newStatus: StrategyStatus, reason?: string): Strategy | { error: string } {
    const strategy = this.get(strategyId);
    if (!strategy) return { error: `Strategy ${strategyId} not found` };

    // Validate transitions
    const validTransitions: Record<string, StrategyStatus[]> = {
      draft: ['backtesting', 'rejected'],
      backtesting: ['validated', 'rejected'],
      validated: ['paper-trading', 'approved', 'rejected'],
      'paper-trading': ['approved', 'rejected'],
      approved: ['live', 'rejected'],
      live: ['paused', 'retired'],
      paused: ['live', 'retired'],
    };

    const allowed = validTransitions[strategy.status];
    if (!allowed?.includes(newStatus)) {
      return { error: `Cannot transition from ${strategy.status} to ${newStatus}` };
    }

    // Auto-approval gate: check if eval score is improving
    if (newStatus === 'approved') {
      const improving = this.evalStore.isImproving(strategy.name);
      if (!improving.improving && improving.latest < 50) {
        return { error: `Strategy eval score too low (${improving.latest}) and not improving` };
      }
    }

    strategy.status = newStatus;
    strategy.updated_at = new Date().toISOString();
    this.save(strategy);

    this.eventBus.emit({
      type: `strategy:${newStatus}`,
      source: 'strategy-manager',
      data: { strategy_id: strategyId, status: newStatus, reason },
    });

    return strategy;
  }

  /** Get a strategy by ID */
  get(id: string): Strategy | null {
    const path = join(this.strategiesDir, `${id}.json`);
    if (!existsSync(path)) return null;
    try {
      return JSON.parse(readFileSync(path, 'utf-8'));
    } catch {
      return null;
    }
  }

  /** List all strategies, optionally filtered by status */
  list(status?: StrategyStatus): Strategy[] {
    if (!existsSync(this.strategiesDir)) return [];

    return readdirSync(this.strategiesDir)
      .filter(f => f.endsWith('.json'))
      .map(f => {
        try { return JSON.parse(readFileSync(join(this.strategiesDir, f), 'utf-8')); }
        catch { return null; }
      })
      .filter((s): s is Strategy => s !== null && (!status || s.status === status))
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  }

  /** Get strategy lineage (evolution chain) */
  getLineage(strategyId: string): Strategy[] {
    const chain: Strategy[] = [];
    let current = this.get(strategyId);

    while (current) {
      chain.unshift(current);
      if (current.parent_strategy_id) {
        current = this.get(current.parent_strategy_id);
      } else {
        break;
      }
    }

    return chain;
  }

  private save(strategy: Strategy): void {
    writeFileSync(
      join(this.strategiesDir, `${strategy.id}.json`),
      JSON.stringify(strategy, null, 2)
    );
  }
}
