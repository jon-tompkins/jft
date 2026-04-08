/**
 * Trade performance evaluation types.
 * Mirrors JFL's eval system but tracks trading metrics.
 *
 * Eval entries are appended after each trade closes (like CI results
 * after a merge). Trajectory tracking shows agent improvement over time.
 */

export interface TradeEvalMetrics {
  // Returns
  total_pnl: number;
  total_pnl_pct: number;
  avg_return_pct: number;
  best_trade_pct: number;
  worst_trade_pct: number;

  // Risk
  sharpe_ratio: number;
  sortino_ratio: number;
  max_drawdown_pct: number;
  avg_r_multiple: number;
  risk_reward_ratio: number;

  // Consistency
  win_rate: number;
  profit_factor: number;
  avg_win_pct: number;
  avg_loss_pct: number;
  expectancy: number;          // avg_win * win_rate - avg_loss * (1 - win_rate)

  // Activity
  total_trades: number;
  avg_hold_hours: number;
  trades_per_week: number;

  // Strategy quality
  thesis_accuracy: number;     // How often thesis was correct
  signal_precision: number;    // True positive rate of signals used
  stop_loss_hit_rate: number;  // How often SL was hit vs TP
}

export interface TradeEvalEntry {
  agent: string;               // Agent ID (e.g. "momentum-scanner", "mean-reversion")
  ts: string;                  // ISO timestamp
  run_id: string;              // Evaluation run ID
  period: string;              // e.g. "last-7d", "last-30d", "2024-Q1"
  strategy: string;            // Strategy name
  assets: string[];            // Assets traded in this period
  metrics: Partial<TradeEvalMetrics>;
  composite: number;           // Weighted composite score 0-100

  // Comparison
  benchmark_return?: number;   // Benchmark (e.g. BTC, SPY) return for same period
  alpha?: number;              // Return above benchmark
  beta?: number;               // Correlation to benchmark

  // Context
  market_regime?: string;
  notes?: string;
}

/** Compute composite score from metrics — a single number for trajectory tracking */
export function computeComposite(m: Partial<TradeEvalMetrics>): number {
  const weights = {
    sharpe_ratio: 25,       // Risk-adjusted return is king
    win_rate: 15,           // Consistency
    profit_factor: 15,      // Reward/risk ratio
    max_drawdown_pct: 20,   // Survivability (inverted — lower is better)
    expectancy: 15,         // Edge per trade
    thesis_accuracy: 10,    // Quality of thinking
  };

  let score = 0;
  let totalWeight = 0;

  if (m.sharpe_ratio !== undefined) {
    // Sharpe: 0 = 0pts, 1 = 50pts, 2 = 100pts, 3+ = 100pts
    score += weights.sharpe_ratio * Math.min(m.sharpe_ratio / 2, 1);
    totalWeight += weights.sharpe_ratio;
  }
  if (m.win_rate !== undefined) {
    score += weights.win_rate * Math.min(m.win_rate, 1);
    totalWeight += weights.win_rate;
  }
  if (m.profit_factor !== undefined) {
    // PF: 0 = 0pts, 1 = 50pts, 2 = 100pts
    score += weights.profit_factor * Math.min(m.profit_factor / 2, 1);
    totalWeight += weights.profit_factor;
  }
  if (m.max_drawdown_pct !== undefined) {
    // Drawdown: 0% = 100pts, 50% = 0pts (inverted)
    score += weights.max_drawdown_pct * Math.max(1 - Math.abs(m.max_drawdown_pct) / 50, 0);
    totalWeight += weights.max_drawdown_pct;
  }
  if (m.expectancy !== undefined) {
    // Normalize expectancy: 0 = 0pts, 2% = 100pts
    score += weights.expectancy * Math.min(Math.max(m.expectancy / 2, 0), 1);
    totalWeight += weights.expectancy;
  }
  if (m.thesis_accuracy !== undefined) {
    score += weights.thesis_accuracy * Math.min(m.thesis_accuracy, 1);
    totalWeight += weights.thesis_accuracy;
  }

  return totalWeight > 0 ? Math.round((score / totalWeight) * 100) : 0;
}
