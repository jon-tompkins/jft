/**
 * MAP Event Bus — the nervous system for trading agents.
 * Direct port of JFL's event bus: ring buffer, pattern-matching subscriptions,
 * persistence to .jft/events.jsonl.
 *
 * Trading events: price:cross, signal:*, trade:*, eval:*, risk:*, strategy:*
 */

import { appendFileSync, readFileSync, existsSync, mkdirSync } from 'fs';
import { join, dirname } from 'path';

export interface MapEvent {
  id: string;
  type: string;           // e.g. "trade:opened", "signal:momentum", "risk:breach"
  source: string;          // Who emitted: agent ID, "system", "user"
  ts: string;
  data: Record<string, unknown>;
  target?: string;         // Optional: specific subscriber target
  ttl?: number;            // Seconds until expiry
}

export interface Subscriber {
  id: string;
  pattern: string;         // Glob pattern for event types
  callback: (event: MapEvent) => void;
  scope?: {
    consumes?: string[];   // Allowlist patterns
    denied?: string[];     // Blocklist patterns
  };
}

/** Simple glob matching: "trade:*" matches "trade:opened" */
function matchPattern(pattern: string, eventType: string): boolean {
  if (pattern === '*') return true;
  if (pattern === eventType) return true;

  const regex = new RegExp(
    '^' + pattern.replace(/\*/g, '.*').replace(/\?/g, '.') + '$'
  );
  return regex.test(eventType);
}

export class MapEventBus {
  private events: MapEvent[] = [];
  private subscribers = new Map<string, Subscriber>();
  private maxEvents = 1000;
  private persistPath: string | null;

  constructor(projectRoot?: string) {
    if (projectRoot) {
      const dir = join(projectRoot, '.jft');
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      this.persistPath = join(dir, 'events.jsonl');
      this.loadPersistedEvents();
    } else {
      this.persistPath = null;
    }
  }

  /** Emit an event — fans out to matching subscribers */
  emit(event: Omit<MapEvent, 'id' | 'ts'>): MapEvent {
    const full: MapEvent = {
      ...event,
      id: `evt_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      ts: new Date().toISOString(),
    };

    // Ring buffer eviction
    this.events.push(full);
    if (this.events.length > this.maxEvents) {
      this.events = this.events.slice(-this.maxEvents);
    }

    // Persist
    if (this.persistPath) {
      const dir = dirname(this.persistPath);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      appendFileSync(this.persistPath, JSON.stringify(full) + '\n');
    }

    // Fan out to subscribers
    for (const sub of this.subscribers.values()) {
      if (!matchPattern(sub.pattern, full.type)) continue;

      // Check scope ACLs
      if (sub.scope?.consumes) {
        const allowed = sub.scope.consumes.some(p => matchPattern(p, full.type));
        if (!allowed) continue;
      }
      if (sub.scope?.denied) {
        const blocked = sub.scope.denied.some(p => matchPattern(p, full.type));
        if (blocked) continue;
      }

      // Target check
      if (full.target && full.target !== sub.id) continue;

      try {
        sub.callback(full);
      } catch (err) {
        console.error(`[jft] subscriber ${sub.id} error:`, err);
      }
    }

    return full;
  }

  /** Subscribe to events matching a pattern */
  subscribe(subscriber: Subscriber): () => void {
    this.subscribers.set(subscriber.id, subscriber);
    return () => this.unsubscribe(subscriber.id);
  }

  /** Unsubscribe */
  unsubscribe(id: string): void {
    this.subscribers.delete(id);
  }

  /** Query recent events by pattern */
  getEvents(pattern?: string, since?: string, limit = 50): MapEvent[] {
    let filtered = this.events;

    if (pattern) {
      filtered = filtered.filter(e => matchPattern(pattern, e.type));
    }
    if (since) {
      filtered = filtered.filter(e => e.ts >= since);
    }

    // Filter expired events
    const now = Date.now();
    filtered = filtered.filter(e => {
      if (!e.ttl) return true;
      return now - new Date(e.ts).getTime() < e.ttl * 1000;
    });

    return filtered.slice(-limit);
  }

  /** Get subscriber count */
  subscriberCount(): number {
    return this.subscribers.size;
  }

  private loadPersistedEvents(): void {
    if (!this.persistPath || !existsSync(this.persistPath)) return;

    const lines = readFileSync(this.persistPath, 'utf-8')
      .split('\n')
      .filter(l => l.trim());

    // Load last maxEvents
    const recent = lines.slice(-this.maxEvents);
    for (const line of recent) {
      try {
        this.events.push(JSON.parse(line));
      } catch {
        // Skip malformed
      }
    }
  }
}
