/**
 * Daemon command — long-running process that monitors the data feed
 * and evaluates wake conditions. Spawns Claude sessions when conditions fire.
 *
 * Usage:
 *   jft daemon              # Run in foreground
 *   jft daemon status       # Check if daemon is running
 *   jft daemon stop         # Stop the daemon
 */

import { existsSync, readFileSync, writeFileSync, unlinkSync, watchFile, unwatchFile } from 'fs';
import { join } from 'path';
import { MapEventBus } from '../lib/map-event-bus.js';
import { WakeManager } from '../lib/wake-manager.js';
import { AgentSpawner } from '../lib/agent-spawner.js';
import { DataFeed } from '../lib/exchange/types.js';

interface DaemonConfig {
  exchange: string;
  hyperliquid?: Record<string, unknown>;
  subscribe_assets?: string[];
  default_assets?: string[];
}

function readConfig(projectRoot: string): DaemonConfig {
  const configPath = join(projectRoot, '.jft', 'config.json');
  if (!existsSync(configPath)) {
    throw new Error('No .jft/config.json found. Run `jft init` first.');
  }
  const config = JSON.parse(readFileSync(configPath, 'utf-8'));
  return config.trading ?? {};
}

/** Run the daemon in foreground */
export async function runDaemon(projectRoot: string): Promise<void> {
  const config = readConfig(projectRoot);
  const pidPath = join(projectRoot, '.jft', 'daemon.pid');

  // Check if already running
  if (existsSync(pidPath)) {
    const existingPid = parseInt(readFileSync(pidPath, 'utf-8').trim());
    try {
      process.kill(existingPid, 0); // Check if process exists
      console.error(`[jft:daemon] Already running (PID ${existingPid}). Use 'jft daemon stop' first.`);
      process.exit(1);
    } catch {
      // PID file is stale, remove it
      unlinkSync(pidPath);
    }
  }

  // Write PID file
  writeFileSync(pidPath, String(process.pid));

  // Initialize subsystems
  const eventBus = new MapEventBus(projectRoot);
  const wakeManager = new WakeManager(projectRoot, eventBus);
  const spawner = new AgentSpawner(projectRoot, eventBus);

  // Wire wake manager to spawner
  wakeManager.onConditionFired(async (event) => {
    console.log(
      `[jft:daemon] Condition fired: ${event.condition.description} ` +
      `(${event.condition.priority})`
    );
    await spawner.spawn(event);
  });

  // Create data feed based on exchange config
  let dataFeed: DataFeed;

  if (config.exchange === 'hyperliquid') {
    const { HyperliquidDataFeed } = await import('../lib/hyperliquid/data-feed.js');
    const { AssetRegistry } = await import('../lib/hyperliquid/asset-registry.js');
    const { DEFAULT_HYPERLIQUID_CONFIG } = await import('../lib/hyperliquid/types.js');

    const hlConfig = {
      ...DEFAULT_HYPERLIQUID_CONFIG,
      ...(config.hyperliquid ?? {}),
      network: (process.env.HYPERLIQUID_NETWORK as 'mainnet' | 'testnet')
        ?? (config.hyperliquid as any)?.network
        ?? 'testnet',
    };

    const assetRegistry = new AssetRegistry(hlConfig, eventBus);
    await assetRegistry.init();

    dataFeed = new HyperliquidDataFeed(eventBus, hlConfig, assetRegistry);
  } else {
    // Paper mode — use paper data feed (no real market data)
    const { PaperDataFeed } = await import('../lib/exchange/paper-data-feed.js');
    dataFeed = new PaperDataFeed();
    console.log('[jft:daemon] Running in paper mode — no live market data.');
    console.log('[jft:daemon] Only time-based conditions will fire.');
  }

  // Subscribe to price updates → evaluate wake conditions
  eventBus.subscribe({
    id: 'daemon:wake-evaluator',
    pattern: 'price:update',
    callback: (event) => {
      const { asset, price } = event.data as { asset: string; price: number };
      if (asset && price) {
        wakeManager.evaluate(asset, price);
      }
    },
  });

  // Subscribe to volume spikes → check volume_spike conditions
  eventBus.subscribe({
    id: 'daemon:volume-evaluator',
    pattern: 'volume:spike',
    callback: (event) => {
      const { asset, ratio } = event.data as { asset: string; ratio: number };
      // Check any volume_spike conditions
      const conditions = wakeManager.listConditions().filter(
        c => c.enabled && c.type === 'volume_spike' && c.params.asset === asset
      );
      for (const cond of conditions) {
        if (cond.params.volume_multiple && ratio >= cond.params.volume_multiple) {
          // Trigger via evaluate with a dummy price to fire the condition
          // The wake manager handles the actual firing
          eventBus.emit({
            type: 'wake:condition-fired',
            source: 'daemon',
            data: {
              condition_id: cond.id,
              description: cond.description,
              trigger_data: { asset, volume_ratio: ratio },
            },
          });
        }
      }
    },
  });

  // Connect data feed
  try {
    await dataFeed.connect();
    console.log(`[jft:daemon] Data feed connected (${config.exchange ?? 'paper'})`);
  } catch (err) {
    console.error('[jft:daemon] Data feed connection failed:', (err as Error).message);
    // Continue anyway — time-based conditions still work
  }

  // Subscribe to assets
  const assets = config.subscribe_assets
    ?? (config.hyperliquid as any)?.subscribe_assets
    ?? config.default_assets
    ?? [];
  for (const asset of assets) {
    dataFeed.subscribeAsset(asset);
  }
  if (assets.length > 0) {
    console.log(`[jft:daemon] Subscribed to: ${assets.join(', ')}`);
  }

  // Start time-based evaluation
  wakeManager.startTimeEvaluation();

  // Watch wake-conditions.json for changes (agent updates during sessions)
  const conditionsPath = join(projectRoot, '.jft', 'wake-conditions.json');
  watchFile(conditionsPath, { interval: 2000 }, () => {
    console.log('[jft:daemon] Wake conditions updated, reloading...');
    wakeManager.reload();
    const conditions = wakeManager.listConditions();
    console.log(`[jft:daemon] ${conditions.filter(c => c.enabled).length} active conditions`);
  });

  // Status summary
  const conditions = wakeManager.listConditions();
  console.log(`[jft:daemon] Started with ${conditions.filter(c => c.enabled).length} active conditions:`);
  for (const c of conditions.filter(c => c.enabled)) {
    console.log(`  - [${c.priority}] ${c.description} (${c.type})`);
  }
  console.log(`[jft:daemon] PID: ${process.pid}`);
  console.log(`[jft:daemon] Press Ctrl+C to stop\n`);

  // Graceful shutdown
  const shutdown = async () => {
    console.log('\n[jft:daemon] Shutting down...');
    wakeManager.stopTimeEvaluation();
    unwatchFile(conditionsPath);
    await dataFeed.disconnect();

    try { unlinkSync(pidPath); } catch {}

    console.log('[jft:daemon] Stopped.');
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  // Keep the process alive
  await new Promise(() => {}); // Never resolves — daemon runs forever
}

/** Check daemon status */
export function daemonStatus(projectRoot: string): void {
  const pidPath = join(projectRoot, '.jft', 'daemon.pid');
  const conditionsPath = join(projectRoot, '.jft', 'wake-conditions.json');

  if (!existsSync(pidPath)) {
    console.log('[jft:daemon] Not running.');
    showConditions(conditionsPath);
    return;
  }

  const pid = parseInt(readFileSync(pidPath, 'utf-8').trim());
  try {
    process.kill(pid, 0); // Check if alive
    console.log(`[jft:daemon] Running (PID ${pid})`);
  } catch {
    console.log(`[jft:daemon] Not running (stale PID file: ${pid})`);
    try { unlinkSync(pidPath); } catch {}
  }

  showConditions(conditionsPath);
}

/** Stop the daemon */
export function daemonStop(projectRoot: string): void {
  const pidPath = join(projectRoot, '.jft', 'daemon.pid');

  if (!existsSync(pidPath)) {
    console.log('[jft:daemon] Not running.');
    return;
  }

  const pid = parseInt(readFileSync(pidPath, 'utf-8').trim());
  try {
    process.kill(pid, 'SIGTERM');
    console.log(`[jft:daemon] Sent SIGTERM to PID ${pid}`);
  } catch {
    console.log(`[jft:daemon] Process ${pid} not found (already stopped).`);
  }

  try { unlinkSync(pidPath); } catch {}
}

function showConditions(conditionsPath: string): void {
  if (!existsSync(conditionsPath)) {
    console.log('No wake conditions set.');
    return;
  }

  try {
    const conditions = JSON.parse(readFileSync(conditionsPath, 'utf-8'));
    const active = conditions.filter((c: any) => c.enabled);
    console.log(`\nWake conditions: ${active.length} active / ${conditions.length} total`);
    for (const c of conditions) {
      const status = c.enabled ? '  ✅' : '  ⏸️';
      const lastFired = c.last_fired_at
        ? ` (last: ${new Date(c.last_fired_at).toLocaleString()})`
        : '';
      console.log(`${status} [${c.priority}] ${c.description}${lastFired}`);
    }
  } catch {
    console.log('Error reading wake conditions.');
  }
}
