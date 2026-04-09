/**
 * Agent Spawner — creates new Claude Code sessions when wake conditions fire.
 *
 * Builds a context-rich prompt, rate-limits spawns, journals every wake-up.
 * The spawned session gets full MCP access to the JFT context hub.
 */

import { execSync, spawn } from 'child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'fs';
import { join, dirname } from 'path';
import { WakeEvent } from '../types/wake.js';
import { MapEventBus } from './map-event-bus.js';

export interface SpawnRecord {
  ts: string;
  condition_id: string;
  description: string;
  priority: string;
  prompt: string;
  trigger_data: Record<string, unknown>;
  result: 'spawned' | 'rate-limited' | 'error';
  error?: string;
}

export class AgentSpawner {
  private lastSpawnTime = 0;
  private minSpawnIntervalMs: number;
  private spawnLog: SpawnRecord[] = [];
  private spawnLogPath: string;

  constructor(
    private projectRoot: string,
    private eventBus?: MapEventBus,
    options?: { minSpawnIntervalMinutes?: number },
  ) {
    this.minSpawnIntervalMs = (options?.minSpawnIntervalMinutes ?? 5) * 60 * 1000;
    this.spawnLogPath = join(projectRoot, '.jft', 'spawn-log.jsonl');
  }

  /** Spawn a new Claude Code session in response to a wake event */
  async spawn(event: WakeEvent, additionalContext?: string): Promise<SpawnRecord> {
    const now = Date.now();

    // Rate limit
    if (now - this.lastSpawnTime < this.minSpawnIntervalMs) {
      const record = this.createRecord(event, 'rate-limited');
      this.log(record);
      return record;
    }

    // Build the prompt
    const prompt = this.buildPrompt(event, additionalContext);

    try {
      // Spawn Claude Code as a detached process
      const claude = spawn('claude', ['--print', '--prompt', prompt], {
        cwd: this.projectRoot,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env },
      });

      // Don't wait for the child process
      claude.unref();

      this.lastSpawnTime = now;

      const record = this.createRecord(event, 'spawned');
      record.prompt = prompt;
      this.log(record);

      this.eventBus?.emit({
        type: 'agent:spawned',
        source: 'agent-spawner',
        data: {
          condition_id: event.condition.id,
          description: event.condition.description,
          priority: event.condition.priority,
        },
      });

      console.log(
        `[jft:spawner] Agent spawned for: ${event.condition.description} ` +
        `(priority: ${event.condition.priority})`
      );

      return record;
    } catch (err) {
      const record = this.createRecord(event, 'error');
      record.error = (err as Error).message;
      this.log(record);

      console.error('[jft:spawner] Failed to spawn agent:', (err as Error).message);
      return record;
    }
  }

  /** Build a context-rich prompt for the waking agent */
  private buildPrompt(event: WakeEvent, additionalContext?: string): string {
    const parts = [
      `## Wake Condition Fired`,
      ``,
      `**Condition:** ${event.condition.description}`,
      `**Priority:** ${event.condition.priority}`,
      `**Type:** ${event.condition.type}`,
      `**Fired at:** ${event.fired_at}`,
      `**Fire count:** ${event.condition.fire_count}`,
    ];

    if (event.trigger_data.asset) {
      parts.push(`**Asset:** ${event.trigger_data.asset}`);
    }
    if (event.trigger_data.price) {
      parts.push(`**Current price:** $${event.trigger_data.price}`);
    }
    if (event.trigger_data.change_pct) {
      parts.push(`**Price change:** ${event.trigger_data.change_pct.toFixed(2)}%`);
    }

    parts.push('');
    parts.push(`## Instructions`);
    parts.push('');
    parts.push(event.condition.wake_prompt);
    parts.push('');
    parts.push(`## Your Workflow`);
    parts.push('');
    parts.push(`1. Call \`context_get\` to load current portfolio state`);
    parts.push(`2. Call \`exchange_status\` to check prices and connection`);
    parts.push(`3. Call \`wake_list\` to review current wake conditions`);
    parts.push(`4. Assess the situation and take action (trade, adjust, hold)`);
    parts.push(`5. Update wake conditions with \`wake_set\` / \`wake_remove\``);
    parts.push(`6. Record any lessons with \`memory_add\``);

    if (additionalContext) {
      parts.push('');
      parts.push(`## Additional Context`);
      parts.push(additionalContext);
    }

    return parts.join('\n');
  }

  /** Get recent spawn history */
  getSpawnLog(limit = 20): SpawnRecord[] {
    return this.spawnLog.slice(-limit);
  }

  private createRecord(
    event: WakeEvent,
    result: 'spawned' | 'rate-limited' | 'error'
  ): SpawnRecord {
    return {
      ts: new Date().toISOString(),
      condition_id: event.condition.id,
      description: event.condition.description,
      priority: event.condition.priority,
      prompt: '',
      trigger_data: event.trigger_data,
      result,
    };
  }

  private log(record: SpawnRecord): void {
    this.spawnLog.push(record);
    if (this.spawnLog.length > 100) {
      this.spawnLog = this.spawnLog.slice(-100);
    }

    // Persist to disk
    const dir = dirname(this.spawnLogPath);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    appendFileSync(this.spawnLogPath, JSON.stringify(record) + '\n');
  }
}
