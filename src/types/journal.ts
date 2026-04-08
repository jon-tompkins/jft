/**
 * Trade Journal entry types — the replay buffer for trading agents.
 * Mirrors JFL's journal system but adapted for trade lifecycle.
 *
 * A trade is like a merge: the agent crafts a strategy (branch),
 * validates it (CI/eval), and executes (merge) — or abandons.
 */

export type TradeJournalEntryType =
  | 'signal'          // Market signal detected (like a bug report)
  | 'analysis'        // Research / due diligence (like investigation)
  | 'strategy'        // Strategy formulated (like a PR opened)
  | 'backtest'        // Backtest results (like CI passing)
  | 'entry'           // Trade entered (like merge started)
  | 'adjustment'      // Position adjusted (like hotfix)
  | 'exit'            // Trade closed (like release shipped)
  | 'review'          // Post-trade review (like retro)
  | 'decision'        // Key decision made
  | 'market-regime'   // Market regime change detected
  | 'risk-event'      // Risk limit hit or near-miss
  | 'lesson';         // Lesson learned from outcome

export type TradeStatus =
  | 'watching'        // Signal detected, monitoring
  | 'researching'     // Doing analysis
  | 'paper'           // Paper trading / simulating
  | 'pending'         // Order placed, awaiting fill
  | 'open'            // Position is live
  | 'adjusting'       // Modifying position
  | 'closing'         // Exit in progress
  | 'closed'          // Trade complete
  | 'abandoned';      // Strategy abandoned pre-execution

export type TradeSide = 'long' | 'short' | 'neutral';

export interface TradeJournalEntry {
  v: 1;
  ts: string;                     // ISO timestamp
  session: string;                // Session ID
  type: TradeJournalEntryType;
  status: TradeStatus;

  // Core trade info
  trade_id?: string;              // Links entries for same trade
  asset?: string;                 // e.g. "BTC/USDT", "AAPL", "ETH-PERP"
  side?: TradeSide;
  timeframe?: string;             // e.g. "4h", "1d", "1w"

  // Narrative
  title: string;
  summary: string;
  detail?: string;
  thesis?: string;                // Why this trade makes sense
  invalidation?: string;          // What would prove thesis wrong

  // Execution
  entry_price?: number;
  exit_price?: number;
  size?: number;                  // Position size
  leverage?: number;
  stop_loss?: number;
  take_profit?: number[];         // Multiple TP levels
  fees?: number;

  // Performance
  pnl?: number;                   // Realized P&L
  pnl_pct?: number;              // Percentage return
  r_multiple?: number;           // Risk-reward achieved
  duration_hours?: number;        // How long position was held

  // Context (RL replay buffer)
  signals_used: string[];         // What signals triggered this
  indicators?: Record<string, number>;  // Indicator values at decision time
  market_conditions?: {
    regime?: string;              // trending, ranging, volatile, quiet
    sentiment?: string;           // bullish, bearish, neutral, fear, greed
    volume_profile?: string;      // high, normal, low
    correlation_note?: string;    // Notable correlations
  };

  // Learning
  learned: string[];              // Lessons from this trade
  mistakes?: string[];            // What went wrong
  next?: string;                  // What to do differently
  confidence?: number;            // 0-1 confidence at decision time

  // RL fields (from JFL)
  parent_entry_id?: string;
  hypothesis?: string;
  outcome?: string;
  score_delta?: number;
  eval_snapshot?: Record<string, number>;
  agent_id?: string;
  context_entries?: string[];     // Which memories informed this decision
}

/** Normalize legacy or partial entries to canonical v1 format */
export function normalizeJournalEntry(raw: Partial<TradeJournalEntry>): TradeJournalEntry {
  return {
    v: 1,
    ts: raw.ts ?? new Date().toISOString(),
    session: raw.session ?? 'unknown',
    type: raw.type ?? 'decision',
    status: raw.status ?? 'watching',
    title: raw.title ?? 'Untitled',
    summary: raw.summary ?? '',
    signals_used: raw.signals_used ?? [],
    learned: raw.learned ?? [],
    ...raw,
  };
}
