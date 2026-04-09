/**
 * Wake condition types — the agent sets these to control when it gets woken up.
 *
 * Three tiers of execution:
 * 1. On-exchange: stop loss, take profit — execute on Hyperliquid directly
 * 2. Wake conditions: price moves, time triggers — daemon watches, spawns agent
 * 3. Daily check-in: minimum once/day, agent reviews everything
 */

export type WakeConditionType =
  | 'price_above'        // Asset price crosses above threshold
  | 'price_below'        // Asset price crosses below threshold
  | 'price_change_pct'   // Asset moves X% in Y hours
  | 'volume_spike'       // Volume exceeds X multiple of average
  | 'time'               // Cron-based time trigger
  | 'time_before_close'  // Minutes before market close (US equities)
  | 'composite';         // AND/OR combination of conditions

export type WakePriority = 'low' | 'normal' | 'high' | 'critical';

export interface WakeConditionParams {
  asset?: string;
  threshold?: number;
  direction?: 'above' | 'below';
  change_pct?: number;
  window_hours?: number;
  volume_multiple?: number;
  cron?: string;                      // For time-based (5-field cron)
  minutes_before_close?: number;
  conditions?: WakeCondition[];       // For composite
  operator?: 'AND' | 'OR';
}

export interface WakeCondition {
  id: string;
  type: WakeConditionType;
  enabled: boolean;
  created_at: string;
  created_by: string;                 // 'agent' or 'user'
  description: string;                // Human-readable: "BTC drops below $60k"
  priority: WakePriority;

  // What to tell the agent when it wakes
  wake_prompt: string;

  // Condition parameters
  params: WakeConditionParams;

  // Lifecycle
  one_shot: boolean;                  // Fire once then auto-disable
  cooldown_minutes: number;           // Min time between fires (default 30)
  expires_at?: string;                // Auto-expire ISO date
  last_fired_at?: string;
  fire_count: number;
}

/** Input for creating a wake condition (id, created_at, fire_count auto-generated) */
export type WakeConditionInput = Omit<WakeCondition, 'id' | 'created_at' | 'fire_count' | 'last_fired_at'> & {
  id?: string;
};

export interface WakeEvent {
  condition: WakeCondition;
  fired_at: string;
  trigger_data: {
    asset?: string;
    price?: number;
    change_pct?: number;
    volume_ratio?: number;
  };
}

/** Price snapshot for rolling history */
export interface PriceSnapshot {
  ts: number;       // Unix ms
  price: number;
}

export interface PriceHistory {
  snapshots: PriceSnapshot[];   // Rolling 24h of 1-min candles
  high_24h: number;
  low_24h: number;
  current: number;
}
