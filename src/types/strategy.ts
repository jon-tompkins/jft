/**
 * Strategy types — the core unit of work in JFT.
 * A strategy is like a PR branch: crafted collaboratively,
 * validated through backtest (CI), and executed (merged) or abandoned.
 */

export type StrategyStatus =
  | 'draft'          // Being crafted with agent
  | 'backtesting'    // Running historical validation
  | 'validated'      // Backtest passed, ready for paper
  | 'paper-trading'  // Live simulation
  | 'approved'       // Human approved for live
  | 'live'           // Actively trading
  | 'paused'         // Temporarily halted
  | 'retired'        // No longer in use
  | 'rejected';      // Failed validation or review

export type StrategyType =
  | 'momentum'
  | 'mean-reversion'
  | 'breakout'
  | 'trend-following'
  | 'arbitrage'
  | 'market-making'
  | 'statistical'
  | 'fundamental'
  | 'sentiment'
  | 'custom';

export interface StrategyRule {
  name: string;
  description: string;
  condition: string;           // Human-readable condition
  parameters: Record<string, number | string | boolean>;
}

export interface RiskParameters {
  max_position_size_pct: number;   // Max % of portfolio per position
  max_portfolio_risk_pct: number;  // Max % of portfolio at risk
  max_correlated_positions: number;
  max_leverage: number;
  stop_loss_pct: number;           // Default stop loss %
  max_drawdown_pct: number;        // Kill switch drawdown
  max_daily_loss_pct: number;      // Daily loss limit
  cooldown_after_loss_hours: number;
}

export interface Strategy {
  id: string;
  name: string;
  version: number;
  status: StrategyStatus;
  type: StrategyType;
  created_at: string;
  updated_at: string;
  created_by: string;             // Agent or human

  // What it trades
  assets: string[];               // Target assets
  timeframes: string[];           // Operating timeframes
  exchanges: string[];            // Where to execute

  // How it works
  thesis: string;                 // Core thesis in plain language
  edge_description: string;       // What edge this exploits
  entry_rules: StrategyRule[];
  exit_rules: StrategyRule[];
  filters: StrategyRule[];        // Market regime filters

  // Risk management
  risk: RiskParameters;

  // Validation
  backtest_results?: BacktestResult;
  paper_results?: PaperResult;

  // Lineage
  parent_strategy_id?: string;    // Evolved from which strategy
  evolution_notes?: string;       // Why it was changed
}

export interface BacktestResult {
  id: string;
  strategy_id: string;
  ts: string;
  period: { start: string; end: string };
  total_trades: number;
  win_rate: number;
  sharpe_ratio: number;
  max_drawdown_pct: number;
  total_return_pct: number;
  profit_factor: number;
  avg_r_multiple: number;

  // Was it good enough to proceed?
  passed: boolean;
  pass_criteria: Record<string, { required: number; actual: number; passed: boolean }>;
}

export interface PaperResult {
  id: string;
  strategy_id: string;
  period: { start: string; end: string };
  total_trades: number;
  live_metrics: Record<string, number>;
  slippage_vs_backtest_pct: number;  // How much worse was live vs backtest
  passed: boolean;
}

/** Default risk parameters — conservative starting point */
export const DEFAULT_RISK: RiskParameters = {
  max_position_size_pct: 5,
  max_portfolio_risk_pct: 15,
  max_correlated_positions: 3,
  max_leverage: 1,
  stop_loss_pct: 2,
  max_drawdown_pct: 10,
  max_daily_loss_pct: 3,
  cooldown_after_loss_hours: 4,
};

/** Minimum backtest criteria to auto-approve a strategy */
export const DEFAULT_PASS_CRITERIA = {
  min_trades: 30,
  min_win_rate: 0.45,
  min_sharpe: 0.8,
  max_drawdown_pct: 15,
  min_profit_factor: 1.3,
};
