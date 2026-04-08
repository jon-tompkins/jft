/**
 * Hyperliquid WebSocket Data Feed — real-time market data → MAP event bus.
 * Implements the DataFeed interface.
 *
 * Subscribes to AllMids (mid prices) and Trades per asset.
 * Emits: price:update, trade:market, volume:spike
 * Auto-reconnects with exponential backoff.
 */

import WebSocket from 'ws';
import { DataFeed } from '../exchange/types.js';
import { MapEventBus } from '../map-event-bus.js';
import { HyperliquidConfig, getBaseUrls } from './types.js';
import { AssetRegistry } from './asset-registry.js';

interface VolumeAccumulator {
  currentMinute: number;    // Unix minute
  volume: number;           // Current minute's volume
  history: number[];        // Rolling 20-minute volumes
}

export class HyperliquidDataFeed implements DataFeed {
  private ws: WebSocket | null = null;
  private connected = false;
  private subscribedAssets = new Set<string>();
  private lastPrices = new Map<string, number>();
  private volumeAccumulators = new Map<string, VolumeAccumulator>();

  // Reconnection state
  private reconnectAttempts = 0;
  private maxReconnectAttempts = 10;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private lastPong = 0;
  private intentionalClose = false;

  constructor(
    private eventBus: MapEventBus,
    private config: HyperliquidConfig,
    private assetRegistry: AssetRegistry,
  ) {}

  async connect(): Promise<void> {
    if (this.connected) return;
    this.intentionalClose = false;

    const { ws: wsUrl } = getBaseUrls(this.config.network);
    return this.createConnection(wsUrl);
  }

  async disconnect(): Promise<void> {
    this.intentionalClose = true;
    this.clearTimers();

    if (this.ws) {
      this.ws.close(1000, 'Intentional disconnect');
      this.ws = null;
    }

    this.connected = false;
    this.subscribedAssets.clear();

    this.eventBus.emit({
      type: 'exchange:disconnected',
      source: 'hyperliquid-feed',
      data: { reason: 'intentional' },
    });
  }

  subscribeAsset(symbol: string): void {
    const resolved = this.assetRegistry.resolve(symbol);
    const coin = resolved?.symbol ?? symbol.split('/')[0].toUpperCase();

    this.subscribedAssets.add(coin);

    if (this.connected && this.ws) {
      this.sendSubscription(coin);
    }
  }

  unsubscribeAsset(symbol: string): void {
    const resolved = this.assetRegistry.resolve(symbol);
    const coin = resolved?.symbol ?? symbol.split('/')[0].toUpperCase();

    this.subscribedAssets.delete(coin);

    if (this.connected && this.ws) {
      this.ws.send(JSON.stringify({
        method: 'unsubscribe',
        subscription: { type: 'trades', coin },
      }));
    }
  }

  getLastPrice(symbol: string): number | null {
    const resolved = this.assetRegistry.resolve(symbol);
    const coin = resolved?.symbol ?? symbol.split('/')[0].toUpperCase();
    return this.lastPrices.get(coin) ?? null;
  }

  isConnected(): boolean {
    return this.connected;
  }

  getSubscribedAssets(): string[] {
    return [...this.subscribedAssets];
  }

  // ── Internal ──────────────────────────────────────────────────

  private createConnection(wsUrl: string): Promise<void> {
    return new Promise((resolve, reject) => {
      try {
        this.ws = new WebSocket(wsUrl);

        this.ws.on('open', () => {
          this.connected = true;
          this.reconnectAttempts = 0;
          this.lastPong = Date.now();

          // Subscribe to AllMids for all mid prices
          this.ws!.send(JSON.stringify({
            method: 'subscribe',
            subscription: { type: 'allMids' },
          }));

          // Subscribe to individual asset trades
          for (const coin of this.subscribedAssets) {
            this.sendSubscription(coin);
          }

          // Start heartbeat
          this.startHeartbeat();

          this.eventBus.emit({
            type: this.reconnectAttempts === 0 ? 'exchange:connected' : 'exchange:reconnected',
            source: 'hyperliquid-feed',
            data: { network: this.config.network, assets: [...this.subscribedAssets] },
          });

          resolve();
        });

        this.ws.on('message', (data: WebSocket.Data) => {
          this.handleMessage(data);
        });

        this.ws.on('pong', () => {
          this.lastPong = Date.now();
        });

        this.ws.on('close', (code: number, reason: Buffer) => {
          this.connected = false;
          if (!this.intentionalClose) {
            this.scheduleReconnect();
          }
        });

        this.ws.on('error', (err: Error) => {
          console.error('[jft:hl-feed] WebSocket error:', err.message);
          if (!this.connected) reject(err);
        });
      } catch (err) {
        reject(err);
      }
    });
  }

  private handleMessage(data: WebSocket.Data): void {
    try {
      const msg = JSON.parse(data.toString());

      if (msg.channel === 'allMids') {
        this.handleAllMids(msg.data);
      } else if (msg.channel === 'trades') {
        this.handleTrades(msg.data);
      } else if (msg.channel === 'l2Book') {
        this.handleL2Book(msg.data);
      }
    } catch {
      // Skip malformed messages
    }
  }

  private handleAllMids(data: { mids: Record<string, string> }): void {
    if (!data?.mids) return;

    for (const [coin, midStr] of Object.entries(data.mids)) {
      const price = parseFloat(midStr);
      if (isNaN(price) || price <= 0) continue;

      this.lastPrices.set(coin, price);

      // Only emit price:update for subscribed assets
      if (this.subscribedAssets.has(coin)) {
        this.eventBus.emit({
          type: 'price:update',
          source: 'hyperliquid',
          data: {
            asset: coin,
            price,
            source: 'hyperliquid',
            network: this.config.network,
          },
        });
      }
    }
  }

  private handleTrades(trades: {
    coin: string;
    px: string;
    sz: string;
    side: string;
    time: number;
  }[]): void {
    if (!Array.isArray(trades)) return;

    for (const trade of trades) {
      const price = parseFloat(trade.px);
      const size = parseFloat(trade.sz);
      if (isNaN(price) || isNaN(size)) continue;

      // Update last price
      this.lastPrices.set(trade.coin, price);

      // Emit individual trade
      this.eventBus.emit({
        type: 'trade:market',
        source: 'hyperliquid',
        data: {
          asset: trade.coin,
          price,
          size,
          side: trade.side === 'A' ? 'buy' : 'sell',
          time: trade.time,
          source: 'hyperliquid',
        },
      });

      // Volume spike detection
      this.updateVolumeAccumulator(trade.coin, size);
    }
  }

  private handleL2Book(data: {
    coin: string;
    levels: [Array<{ px: string; sz: string; n: number }>, Array<{ px: string; sz: string; n: number }>];
  }): void {
    if (!data?.coin || !data?.levels) return;

    const [bids, asks] = data.levels;
    const bestBid = bids[0] ? parseFloat(bids[0].px) : 0;
    const bestAsk = asks[0] ? parseFloat(asks[0].px) : 0;

    this.eventBus.emit({
      type: 'orderbook:update',
      source: 'hyperliquid',
      data: {
        asset: data.coin,
        bestBid,
        bestAsk,
        spread: bestAsk - bestBid,
        spreadBps: bestBid > 0 ? Math.round((bestAsk - bestBid) / bestBid * 10000) : 0,
        bidDepth: bids.length,
        askDepth: asks.length,
        source: 'hyperliquid',
      },
    });
  }

  /** Track 1-minute volume and detect spikes */
  private updateVolumeAccumulator(coin: string, size: number): void {
    const now = Math.floor(Date.now() / 60000); // Current minute

    let acc = this.volumeAccumulators.get(coin);
    if (!acc) {
      acc = { currentMinute: now, volume: 0, history: [] };
      this.volumeAccumulators.set(coin, acc);
    }

    if (acc.currentMinute !== now) {
      // New minute — push old volume to history, reset
      acc.history.push(acc.volume);
      if (acc.history.length > 20) acc.history.shift(); // Keep 20 minutes

      acc.currentMinute = now;
      acc.volume = 0;
    }

    acc.volume += size;

    // Check for spike (current minute volume > 3x rolling average)
    if (acc.history.length >= 5) {
      const avgVolume = acc.history.reduce((s, v) => s + v, 0) / acc.history.length;
      if (avgVolume > 0 && acc.volume > avgVolume * 3) {
        this.eventBus.emit({
          type: 'volume:spike',
          source: 'hyperliquid',
          data: {
            asset: coin,
            volume_1m: acc.volume,
            avg_volume: avgVolume,
            ratio: acc.volume / avgVolume,
            source: 'hyperliquid',
          },
        });
      }
    }
  }

  private sendSubscription(coin: string): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;

    // Subscribe to trades for this coin
    this.ws.send(JSON.stringify({
      method: 'subscribe',
      subscription: { type: 'trades', coin },
    }));

    // Optionally subscribe to L2 book
    if (this.config.enableL2Book) {
      this.ws.send(JSON.stringify({
        method: 'subscribe',
        subscription: { type: 'l2Book', coin },
      }));
    }
  }

  private startHeartbeat(): void {
    this.clearTimers();
    this.heartbeatTimer = setInterval(() => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;

      // Check if last pong was recent enough
      if (Date.now() - this.lastPong > 40000) {
        console.warn('[jft:hl-feed] No pong received, reconnecting...');
        this.ws.close(4000, 'Heartbeat timeout');
        return;
      }

      this.ws.ping();
    }, 30000);
  }

  private scheduleReconnect(): void {
    if (this.intentionalClose) return;
    if (this.reconnectAttempts >= this.maxReconnectAttempts) {
      this.eventBus.emit({
        type: 'exchange:connection-failed',
        source: 'hyperliquid-feed',
        data: { attempts: this.reconnectAttempts },
      });
      return;
    }

    const delay = Math.min(1000 * Math.pow(2, this.reconnectAttempts), 30000);
    this.reconnectAttempts++;

    this.eventBus.emit({
      type: 'exchange:reconnecting',
      source: 'hyperliquid-feed',
      data: { attempt: this.reconnectAttempts, delayMs: delay },
    });

    this.reconnectTimer = setTimeout(async () => {
      const { ws: wsUrl } = getBaseUrls(this.config.network);
      try {
        await this.createConnection(wsUrl);
      } catch {
        this.scheduleReconnect();
      }
    }, delay);
  }

  private clearTimers(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }
}
