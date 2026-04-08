/**
 * Signal flow types — the reactive automation layer.
 * Mirrors JFL's flow engine but triggers are market events
 * and actions are trade operations.
 */

export type SignalTriggerType =
  | 'price:cross'         // Price crosses a level
  | 'price:change'        // Price changes by threshold %
  | 'indicator:signal'    // Technical indicator fires
  | 'volume:spike'        // Volume anomaly
  | 'sentiment:shift'     // Sentiment change detected
  | 'regime:change'       // Market regime transition
  | 'correlation:break'   // Correlation breakdown
  | 'news:event'          // News/event detected
  | 'portfolio:threshold' // Portfolio metric threshold
  | 'eval:scored'         // Eval completed (like JFL)
  | 'trade:closed'        // A trade was closed
  | 'risk:breach'         // Risk limit breached
  | 'cron:*'              // Time-based (hourly, daily scans)
  | 'manual:trigger';     // User-initiated

export interface SignalTrigger {
  pattern: string;          // Event pattern (glob matching)
  source?: string;          // Optional source filter
  condition?: string;       // Expression for gating
}

export interface SignalGate {
  // Time gates
  market_hours_only?: boolean;    // Only during market hours
  after?: string;                 // ISO date
  before?: string;                // ISO date

  // Risk gates
  requires_approval?: boolean;    // Human must approve
  max_open_positions?: number;    // Don't open if too many positions
  min_portfolio_cash_pct?: number; // Minimum cash reserve

  // Rate limiting
  cooldown_hours?: number;
  max_trades_per_day?: number;

  // Strategy gates
  min_backtest_sharpe?: number;   // Strategy must have backtested well
  min_composite_score?: number;   // Min eval composite
}

export type SignalActionType =
  | 'log'                // Log to journal
  | 'alert'              // Send alert (notification)
  | 'journal'            // Write journal entry
  | 'emit'               // Emit event to bus
  | 'analyze'            // Spawn analysis agent
  | 'backtest'           // Run backtest
  | 'paper-trade'        // Enter paper trade
  | 'execute'            // Execute live trade
  | 'adjust'             // Adjust existing position
  | 'close'              // Close position
  | 'close-all'          // Emergency close all
  | 'rebalance'          // Rebalance portfolio
  | 'webhook';           // Call external webhook

export interface SignalAction {
  type: SignalActionType;
  // Fields depend on type
  message?: string;
  event_type?: string;
  data?: Record<string, unknown>;
  strategy_id?: string;
  asset?: string;
  side?: 'long' | 'short';
  size_pct?: number;
  url?: string;
  // Template interpolation: "{{data.price}}", "{{asset}}"
}

export interface SignalFlow {
  name: string;
  description?: string;
  enabled: boolean;
  trigger: SignalTrigger;
  gate?: SignalGate;
  actions: SignalAction[];
}

export interface FlowExecution {
  flow_name: string;
  ts: string;
  trigger_event: string;
  gate_result: string | null;   // null = passed, string = reason blocked
  actions_executed: number;
  duration_ms: number;
  error?: string;
}
