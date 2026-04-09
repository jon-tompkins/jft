/**
 * Wake Manager — stores, evaluates, and fires wake conditions.
 *
 * The agent sets conditions via MCP tools. The daemon calls evaluate()
 * on every price update and evaluateTime() every minute. When a condition
 * fires, the manager emits a wake:condition-fired event and the spawner
 * handles creating a new Claude session.
 *
 * Price history: maintains rolling 24h of 1-min snapshots per asset
 * so we can evaluate "did BTC move 5% in the last 4 hours?" conditions.
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs';
import { join, dirname } from 'path';
import {
  WakeCondition, WakeConditionInput, WakeConditionType,
  WakeEvent, PriceHistory, PriceSnapshot,
} from '../types/wake.js';
import { MapEventBus } from './map-event-bus.js';

const MAX_SNAPSHOTS = 1440; // 24h of 1-min candles

export class WakeManager {
  private conditions: WakeCondition[] = [];
  private conditionsPath: string;
  private priceHistory = new Map<string, PriceHistory>();
  private timeCheckInterval: ReturnType<typeof setInterval> | null = null;
  private onFire: ((event: WakeEvent) => void) | null = null;

  constructor(
    private projectRoot: string,
    private eventBus?: MapEventBus,
  ) {
    const jftDir = join(projectRoot, '.jft');
    if (!existsSync(jftDir)) mkdirSync(jftDir, { recursive: true });
    this.conditionsPath = join(jftDir, 'wake-conditions.json');
    this.load();
  }

  /** Register a callback for when conditions fire */
  onConditionFired(cb: (event: WakeEvent) => void): void {
    this.onFire = cb;
  }

  /** Start periodic time-based evaluation (every 60 seconds) */
  startTimeEvaluation(): void {
    if (this.timeCheckInterval) return;
    this.timeCheckInterval = setInterval(() => this.evaluateTime(), 60_000);
  }

  stopTimeEvaluation(): void {
    if (this.timeCheckInterval) {
      clearInterval(this.timeCheckInterval);
      this.timeCheckInterval = null;
    }
  }

  // ── Condition CRUD ──────────────────────────────────────────

  addCondition(input: WakeConditionInput): WakeCondition {
    const condition: WakeCondition = {
      ...input,
      id: input.id ?? `wake_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      created_at: new Date().toISOString(),
      fire_count: 0,
    };

    // Replace if same ID exists
    this.conditions = this.conditions.filter(c => c.id !== condition.id);
    this.conditions.push(condition);
    this.save();

    this.eventBus?.emit({
      type: 'wake:condition-set',
      source: 'wake-manager',
      data: { id: condition.id, type: condition.type, description: condition.description },
    });

    return condition;
  }

  removeCondition(id: string): boolean {
    const before = this.conditions.length;
    this.conditions = this.conditions.filter(c => c.id !== id);
    if (this.conditions.length < before) {
      this.save();
      return true;
    }
    return false;
  }

  listConditions(): WakeCondition[] {
    return [...this.conditions];
  }

  getCondition(id: string): WakeCondition | null {
    return this.conditions.find(c => c.id === id) ?? null;
  }

  // ── Evaluation ────────────────────────────────────────────

  /** Evaluate all price-based conditions against a new price update */
  evaluate(asset: string, price: number): WakeEvent[] {
    this.updatePriceHistory(asset, price);

    const events: WakeEvent[] = [];

    for (const condition of this.conditions) {
      if (!condition.enabled) continue;
      if (!this.isAssetCondition(condition)) continue;
      if (condition.params.asset && condition.params.asset !== asset) continue;
      if (this.isInCooldown(condition)) continue;
      if (this.isExpired(condition)) continue;

      const fired = this.evaluateCondition(condition, asset, price);
      if (fired) {
        const event = this.fireCondition(condition, { asset, price });
        events.push(event);
      }
    }

    return events;
  }

  /** Evaluate all time-based conditions */
  evaluateTime(): WakeEvent[] {
    const now = new Date();
    const events: WakeEvent[] = [];

    for (const condition of this.conditions) {
      if (!condition.enabled) continue;
      if (this.isInCooldown(condition)) continue;
      if (this.isExpired(condition)) continue;

      if (condition.type === 'time' && condition.params.cron) {
        if (this.matchesCron(condition.params.cron, now)) {
          const event = this.fireCondition(condition, {});
          events.push(event);
        }
      }

      if (condition.type === 'time_before_close' && condition.params.minutes_before_close) {
        if (this.isBeforeMarketClose(condition.params.minutes_before_close, now)) {
          const event = this.fireCondition(condition, {});
          events.push(event);
        }
      }
    }

    return events;
  }

  /** Get current price history for an asset */
  getPriceHistory(asset: string): PriceHistory | null {
    return this.priceHistory.get(asset) ?? null;
  }

  /** Reload conditions from disk (daemon watches for file changes) */
  reload(): void {
    this.load();
  }

  // ── Internal evaluation logic ─────────────────────────────

  private evaluateCondition(condition: WakeCondition, asset: string, price: number): boolean {
    switch (condition.type) {
      case 'price_above':
        return condition.params.threshold !== undefined && price >= condition.params.threshold;

      case 'price_below':
        return condition.params.threshold !== undefined && price <= condition.params.threshold;

      case 'price_change_pct':
        return this.evaluatePriceChange(condition, asset, price);

      case 'volume_spike':
        // Volume spikes are detected by the data feed and come as events
        // The daemon subscribes to volume:spike events separately
        return false;

      case 'composite':
        return this.evaluateComposite(condition, asset, price);

      default:
        return false;
    }
  }

  private evaluatePriceChange(condition: WakeCondition, asset: string, currentPrice: number): boolean {
    const { change_pct, window_hours } = condition.params;
    if (change_pct === undefined || window_hours === undefined) return false;

    const history = this.priceHistory.get(asset);
    if (!history || history.snapshots.length === 0) return false;

    const windowMs = window_hours * 60 * 60 * 1000;
    const cutoff = Date.now() - windowMs;

    // Find the oldest price within the window
    const oldSnapshot = history.snapshots.find(s => s.ts >= cutoff);
    if (!oldSnapshot) return false;

    const pctChange = Math.abs((currentPrice - oldSnapshot.price) / oldSnapshot.price) * 100;
    return pctChange >= change_pct;
  }

  private evaluateComposite(condition: WakeCondition, asset: string, price: number): boolean {
    const { conditions: subConditions, operator } = condition.params;
    if (!subConditions || subConditions.length === 0) return false;

    if (operator === 'AND') {
      return subConditions.every(sub =>
        this.evaluateCondition(sub, asset, price)
      );
    }
    // Default OR
    return subConditions.some(sub =>
      this.evaluateCondition(sub, asset, price)
    );
  }

  /** Simple cron matching — checks if current time matches a 5-field cron expression */
  private matchesCron(cron: string, now: Date): boolean {
    const parts = cron.trim().split(/\s+/);
    if (parts.length !== 5) return false;

    const [minStr, hourStr, domStr, monStr, dowStr] = parts;
    const minute = now.getMinutes();
    const hour = now.getHours();
    const dom = now.getDate();
    const month = now.getMonth() + 1;
    const dow = now.getDay();

    return (
      this.cronFieldMatches(minStr, minute) &&
      this.cronFieldMatches(hourStr, hour) &&
      this.cronFieldMatches(domStr, dom) &&
      this.cronFieldMatches(monStr, month) &&
      this.cronFieldMatches(dowStr, dow)
    );
  }

  private cronFieldMatches(field: string, value: number): boolean {
    if (field === '*') return true;

    // Handle ranges: "1-5"
    if (field.includes('-')) {
      const [start, end] = field.split('-').map(Number);
      return value >= start && value <= end;
    }

    // Handle lists: "1,3,5"
    if (field.includes(',')) {
      return field.split(',').map(Number).includes(value);
    }

    // Handle step: "*/5"
    if (field.startsWith('*/')) {
      const step = parseInt(field.slice(2));
      return step > 0 && value % step === 0;
    }

    // Exact match
    return parseInt(field) === value;
  }

  /** Check if we're within N minutes of US market close (4:00 PM ET) */
  private isBeforeMarketClose(minutesBefore: number, now: Date): boolean {
    // US Eastern: UTC-4 (EDT) or UTC-5 (EST)
    // Simplified: assume EDT (UTC-4) for now
    const etHour = (now.getUTCHours() - 4 + 24) % 24;
    const etMinute = now.getUTCMinutes();
    const minutesUntilClose = (16 * 60) - (etHour * 60 + etMinute); // 4:00 PM ET

    // Only fire on weekdays
    const dow = now.getDay();
    if (dow === 0 || dow === 6) return false;

    return minutesUntilClose > 0 && minutesUntilClose <= minutesBefore;
  }

  // ── Firing ────────────────────────────────────────────────

  private fireCondition(
    condition: WakeCondition,
    triggerData: { asset?: string; price?: number; change_pct?: number; volume_ratio?: number }
  ): WakeEvent {
    condition.fire_count++;
    condition.last_fired_at = new Date().toISOString();

    if (condition.one_shot) {
      condition.enabled = false;
    }

    this.save();

    const event: WakeEvent = {
      condition,
      fired_at: condition.last_fired_at,
      trigger_data: triggerData,
    };

    // Emit to MAP bus
    this.eventBus?.emit({
      type: 'wake:condition-fired',
      source: 'wake-manager',
      data: {
        condition_id: condition.id,
        description: condition.description,
        priority: condition.priority,
        wake_prompt: condition.wake_prompt,
        trigger_data: triggerData,
      },
    });

    // Call fire callback
    this.onFire?.(event);

    return event;
  }

  // ── Price history ─────────────────────────────────────────

  private updatePriceHistory(asset: string, price: number): void {
    let history = this.priceHistory.get(asset);
    if (!history) {
      history = { snapshots: [], high_24h: price, low_24h: price, current: price };
      this.priceHistory.set(asset, history);
    }

    const now = Date.now();
    const lastSnapshot = history.snapshots[history.snapshots.length - 1];

    // Only add a snapshot if at least 60 seconds since last one (1-min candles)
    if (!lastSnapshot || now - lastSnapshot.ts >= 60_000) {
      history.snapshots.push({ ts: now, price });

      // Trim to 24h
      if (history.snapshots.length > MAX_SNAPSHOTS) {
        history.snapshots = history.snapshots.slice(-MAX_SNAPSHOTS);
      }
    }

    // Update running high/low
    history.current = price;
    if (price > history.high_24h) history.high_24h = price;
    if (price < history.low_24h) history.low_24h = price;

    // Recalculate 24h high/low from snapshots periodically
    if (history.snapshots.length % 60 === 0) {
      const cutoff = now - 24 * 60 * 60 * 1000;
      const recent = history.snapshots.filter(s => s.ts >= cutoff);
      if (recent.length > 0) {
        history.high_24h = Math.max(...recent.map(s => s.price));
        history.low_24h = Math.min(...recent.map(s => s.price));
      }
    }
  }

  // ── Helpers ───────────────────────────────────────────────

  private isAssetCondition(c: WakeCondition): boolean {
    return ['price_above', 'price_below', 'price_change_pct', 'volume_spike', 'composite'].includes(c.type);
  }

  private isInCooldown(condition: WakeCondition): boolean {
    if (!condition.last_fired_at || condition.cooldown_minutes <= 0) return false;
    const elapsed = Date.now() - new Date(condition.last_fired_at).getTime();
    return elapsed < condition.cooldown_minutes * 60 * 1000;
  }

  private isExpired(condition: WakeCondition): boolean {
    if (!condition.expires_at) return false;
    return new Date() > new Date(condition.expires_at);
  }

  // ── Persistence ───────────────────────────────────────────

  private load(): void {
    if (!existsSync(this.conditionsPath)) {
      this.conditions = [];
      return;
    }
    try {
      this.conditions = JSON.parse(readFileSync(this.conditionsPath, 'utf-8'));
    } catch {
      this.conditions = [];
    }
  }

  private save(): void {
    const dir = dirname(this.conditionsPath);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(this.conditionsPath, JSON.stringify(this.conditions, null, 2));
  }
}
