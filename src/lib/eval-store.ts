/**
 * Eval store — persists trade performance evaluations.
 * Adapted from JFL: appends to .jft/eval.jsonl, supports
 * trajectory tracking for agent improvement over time.
 *
 * The key insight from JFL: eval scores drive the self-driving loop.
 * In JFT: if a strategy's eval score improves → auto-approve for live.
 * If it regresses → pause and flag for review.
 */

import { readFileSync, appendFileSync, existsSync, mkdirSync } from 'fs';
import { join, dirname } from 'path';
import { TradeEvalEntry, TradeEvalMetrics, computeComposite } from '../types/eval.js';

export class EvalStore {
  private evalPath: string;

  constructor(private projectRoot: string) {
    this.evalPath = join(projectRoot, '.jft', 'eval.jsonl');
  }

  /** Append an eval entry — auto-computes composite if missing */
  append(entry: TradeEvalEntry): void {
    if (!entry.composite && entry.metrics) {
      entry.composite = computeComposite(entry.metrics);
    }
    entry.ts = entry.ts ?? new Date().toISOString();

    const dir = dirname(this.evalPath);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });

    appendFileSync(this.evalPath, JSON.stringify(entry) + '\n');
  }

  /** Read all eval entries */
  readAll(): TradeEvalEntry[] {
    if (!existsSync(this.evalPath)) return [];

    return readFileSync(this.evalPath, 'utf-8')
      .split('\n')
      .filter(l => l.trim())
      .map(l => {
        try { return JSON.parse(l); }
        catch { return null; }
      })
      .filter(Boolean) as TradeEvalEntry[];
  }

  /** Get trajectory for a specific agent/strategy over time */
  getTrajectory(
    agent?: string,
    strategy?: string,
    metric?: keyof TradeEvalMetrics
  ): { ts: string; value: number; composite: number }[] {
    return this.readAll()
      .filter(e => {
        if (agent && e.agent !== agent) return false;
        if (strategy && e.strategy !== strategy) return false;
        return true;
      })
      .map(e => ({
        ts: e.ts,
        value: metric && e.metrics[metric] !== undefined ? e.metrics[metric]! : e.composite,
        composite: e.composite,
      }))
      .sort((a, b) => a.ts.localeCompare(b.ts));
  }

  /** Get latest eval for an agent */
  getLatest(agent: string): TradeEvalEntry | null {
    const all = this.readAll().filter(e => e.agent === agent);
    return all.length > 0 ? all[all.length - 1] : null;
  }

  /** Check if strategy is improving — used for auto-approval gate */
  isImproving(strategy: string, windowSize = 5): {
    improving: boolean;
    trend: number;
    latest: number;
    previous: number;
  } {
    const trajectory = this.getTrajectory(undefined, strategy);
    if (trajectory.length < 2) {
      return { improving: false, trend: 0, latest: 0, previous: 0 };
    }

    const recent = trajectory.slice(-windowSize);
    const latest = recent[recent.length - 1].composite;
    const previous = recent[0].composite;
    const trend = latest - previous;

    return {
      improving: trend > 0,
      trend,
      latest,
      previous,
    };
  }

  /** Get leaderboard — best performing agents/strategies */
  leaderboard(by: 'agent' | 'strategy' = 'strategy', limit = 10): {
    name: string;
    latestComposite: number;
    totalTrades: number;
    totalPnl: number;
  }[] {
    const all = this.readAll();
    const grouped = new Map<string, TradeEvalEntry[]>();

    for (const entry of all) {
      const key = by === 'agent' ? entry.agent : entry.strategy;
      const existing = grouped.get(key) ?? [];
      existing.push(entry);
      grouped.set(key, existing);
    }

    return [...grouped.entries()]
      .map(([name, entries]) => {
        const latest = entries[entries.length - 1];
        return {
          name,
          latestComposite: latest.composite,
          totalTrades: latest.metrics.total_trades ?? 0,
          totalPnl: latest.metrics.total_pnl ?? 0,
        };
      })
      .sort((a, b) => b.latestComposite - a.latestComposite)
      .slice(0, limit);
  }

  /** Compute metrics from a list of closed trades */
  static computeMetrics(trades: {
    pnl: number;
    pnl_pct: number;
    r_multiple?: number;
    duration_hours?: number;
    thesis_correct?: boolean;
    signal_correct?: boolean;
    hit_stop_loss?: boolean;
  }[]): Partial<TradeEvalMetrics> {
    if (trades.length === 0) return {};

    const wins = trades.filter(t => t.pnl > 0);
    const losses = trades.filter(t => t.pnl <= 0);

    const totalPnl = trades.reduce((s, t) => s + t.pnl, 0);
    const returns = trades.map(t => t.pnl_pct);
    const avgReturn = returns.reduce((s, r) => s + r, 0) / returns.length;

    // Sharpe (annualized, assuming daily returns)
    const stdReturn = Math.sqrt(
      returns.reduce((s, r) => s + (r - avgReturn) ** 2, 0) / returns.length
    );
    const sharpe = stdReturn > 0 ? (avgReturn / stdReturn) * Math.sqrt(252) : 0;

    // Sortino (only downside deviation)
    const downsideReturns = returns.filter(r => r < 0);
    const downsideDev = Math.sqrt(
      downsideReturns.reduce((s, r) => s + r ** 2, 0) / Math.max(downsideReturns.length, 1)
    );
    const sortino = downsideDev > 0 ? (avgReturn / downsideDev) * Math.sqrt(252) : 0;

    // Max drawdown
    let peak = 0, maxDd = 0, cumReturn = 0;
    for (const r of returns) {
      cumReturn += r;
      if (cumReturn > peak) peak = cumReturn;
      const dd = peak - cumReturn;
      if (dd > maxDd) maxDd = dd;
    }

    const grossWin = wins.reduce((s, t) => s + t.pnl, 0);
    const grossLoss = Math.abs(losses.reduce((s, t) => s + t.pnl, 0));
    const profitFactor = grossLoss > 0 ? grossWin / grossLoss : grossWin > 0 ? Infinity : 0;

    const winRate = trades.length > 0 ? wins.length / trades.length : 0;
    const avgWin = wins.length > 0
      ? wins.reduce((s, t) => s + t.pnl_pct, 0) / wins.length : 0;
    const avgLoss = losses.length > 0
      ? losses.reduce((s, t) => s + t.pnl_pct, 0) / losses.length : 0;

    return {
      total_pnl: totalPnl,
      total_pnl_pct: returns.reduce((s, r) => s + r, 0),
      avg_return_pct: avgReturn,
      best_trade_pct: Math.max(...returns),
      worst_trade_pct: Math.min(...returns),
      sharpe_ratio: sharpe,
      sortino_ratio: sortino,
      max_drawdown_pct: maxDd,
      avg_r_multiple: trades.filter(t => t.r_multiple).length > 0
        ? trades.reduce((s, t) => s + (t.r_multiple ?? 0), 0) / trades.filter(t => t.r_multiple).length
        : undefined,
      risk_reward_ratio: avgLoss !== 0 ? Math.abs(avgWin / avgLoss) : undefined,
      win_rate: winRate,
      profit_factor: profitFactor,
      avg_win_pct: avgWin,
      avg_loss_pct: avgLoss,
      expectancy: avgWin * winRate + avgLoss * (1 - winRate),
      total_trades: trades.length,
      avg_hold_hours: trades.filter(t => t.duration_hours).length > 0
        ? trades.reduce((s, t) => s + (t.duration_hours ?? 0), 0) / trades.filter(t => t.duration_hours).length
        : undefined,
      thesis_accuracy: trades.filter(t => t.thesis_correct !== undefined).length > 0
        ? trades.filter(t => t.thesis_correct).length / trades.filter(t => t.thesis_correct !== undefined).length
        : undefined,
      signal_precision: trades.filter(t => t.signal_correct !== undefined).length > 0
        ? trades.filter(t => t.signal_correct).length / trades.filter(t => t.signal_correct !== undefined).length
        : undefined,
      stop_loss_hit_rate: trades.filter(t => t.hit_stop_loss !== undefined).length > 0
        ? trades.filter(t => t.hit_stop_loss).length / trades.filter(t => t.hit_stop_loss !== undefined).length
        : undefined,
    };
  }
}
