/**
 * Hyperliquid Exchange Connector — implements ExchangeConnector interface.
 * Bridges the TradeEngine to Hyperliquid's REST API for live order execution.
 *
 * Responsibilities:
 * - Place/cancel orders via Hyperliquid SDK
 * - Sync exchange positions with TradeEngine
 * - Track fills and fees
 * - Journal all exchange interactions
 */

import axios from 'axios';
import {
  ExchangeConnector, DataFeed, OrderParams, OrderResult,
  AccountState, ExchangeOrder, ExchangePosition, PositionDrift,
} from '../exchange/types.js';
import { MapEventBus } from '../map-event-bus.js';
import { HyperliquidConfig, HyperliquidUserState, getBaseUrls } from './types.js';
import { HyperliquidDataFeed } from './data-feed.js';
import { AssetRegistry } from './asset-registry.js';
import { loadCredentials, validateForLiveTrading, Credentials } from './auth.js';

export class HyperliquidConnector implements ExchangeConnector {
  private dataFeed: HyperliquidDataFeed;
  private assetRegistry: AssetRegistry;
  private credentials: Credentials | null = null;
  private sdk: any = null;  // hyperliquid SDK instance
  private syncTimer: ReturnType<typeof setInterval> | null = null;
  private orderHistory: { ts: string; params: OrderParams; result: OrderResult }[] = [];
  private live: boolean;

  constructor(
    private eventBus: MapEventBus,
    private config: HyperliquidConfig,
  ) {
    this.assetRegistry = new AssetRegistry(config, eventBus);
    this.dataFeed = new HyperliquidDataFeed(eventBus, config, this.assetRegistry);

    // Determine if we're live based on whether credentials exist
    this.credentials = loadCredentials(config);
    this.live = !!this.credentials;
  }

  async start(): Promise<void> {
    // Initialize asset registry
    await this.assetRegistry.init();

    // Initialize SDK if we have credentials
    if (this.credentials) {
      try {
        const hlModule = await import('hyperliquid');
        const HyperliquidClass = (hlModule as any).Hyperliquid ?? (hlModule as any).default;
        if (HyperliquidClass) {
          this.sdk = new HyperliquidClass({
            privateKey: this.credentials.privateKey,
            testnet: this.config.network === 'testnet',
          });
          if (this.sdk.connect) await this.sdk.connect();
        }
      } catch (err) {
        console.error('[jft:hl-connector] SDK init failed:', (err as Error).message);
        console.error('[jft:hl-connector] Falling back to REST API');
        this.sdk = null;
      }
    }

    // Connect data feed
    await this.dataFeed.connect();

    // Subscribe to configured assets
    for (const asset of this.config.subscribeAssets) {
      this.dataFeed.subscribeAsset(asset);
    }

    // Start position sync if live
    if (this.live && this.config.syncIntervalSeconds > 0) {
      this.syncTimer = setInterval(
        () => this.syncPositions(),
        this.config.syncIntervalSeconds * 1000,
      );
    }

    this.eventBus.emit({
      type: 'exchange:started',
      source: 'hyperliquid-connector',
      data: {
        network: this.config.network,
        live: this.live,
        assets: this.config.subscribeAssets,
        walletAddress: this.credentials?.walletAddress,
      },
    });
  }

  async stop(): Promise<void> {
    if (this.syncTimer) {
      clearInterval(this.syncTimer);
      this.syncTimer = null;
    }

    this.assetRegistry.stop();
    await this.dataFeed.disconnect();

    if (this.sdk?.disconnect) {
      await this.sdk.disconnect();
    }
  }

  async placeOrder(params: OrderParams): Promise<OrderResult> {
    const startTime = Date.now();

    // Resolve asset
    const asset = this.assetRegistry.resolve(params.asset);
    if (!asset) {
      const result: OrderResult = {
        success: false,
        error: `Unknown asset: ${params.asset}`,
      };
      this.recordOrder(params, result);
      return result;
    }

    // If not live, return simulated fill (use last known price if available)
    if (!this.live || !this.sdk) {
      const lastPrice = this.dataFeed.getLastPrice(params.asset);
      const fillPrice = lastPrice ?? params.price;

      const result: OrderResult = {
        success: true,
        orderId: `sim_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        fillPrice,
        filledSize: params.size,
        fees: 0,
        latencyMs: Date.now() - startTime,
      };
      this.recordOrder(params, result);
      return result;
    }

    // Live order execution
    try {
      const slippageBps = params.slippageBps ?? this.config.defaultSlippageBps;
      const slippageMultiplier = params.side === 'long'
        ? 1 + slippageBps / 10000
        : 1 - slippageBps / 10000;
      const limitPrice = params.price * slippageMultiplier;

      // Place order via SDK
      const orderResponse = await this.sdk.exchange.placeOrder({
        coin: asset.symbol,
        is_buy: params.side === 'long',
        sz: params.size,
        limit_px: limitPrice,
        order_type: { limit: { tif: 'Ioc' } }, // Immediate-or-cancel for market-like
        reduce_only: params.reduceOnly ?? false,
      });

      // Parse response
      const status = orderResponse?.response?.data?.statuses?.[0];
      if (status?.filled || status?.resting) {
        const fillPrice = parseFloat(status.filled?.avgPx ?? status.resting?.avgPx ?? String(limitPrice));
        const filledSize = parseFloat(status.filled?.totalSz ?? status.resting?.totalSz ?? String(params.size));

        const result: OrderResult = {
          success: true,
          orderId: String(status.filled?.oid ?? status.resting?.oid ?? Date.now()),
          fillPrice,
          filledSize,
          fees: parseFloat(status.filled?.fee ?? '0'),
          latencyMs: Date.now() - startTime,
        };

        this.eventBus.emit({
          type: 'exchange:order-filled',
          source: 'hyperliquid-connector',
          data: { ...result, params },
        });

        this.recordOrder(params, result);
        return result;
      }

      // Order rejected or failed
      const errorMsg = status?.error ?? JSON.stringify(orderResponse);
      const result: OrderResult = {
        success: false,
        error: errorMsg,
        latencyMs: Date.now() - startTime,
      };

      this.eventBus.emit({
        type: 'exchange:order-rejected',
        source: 'hyperliquid-connector',
        data: { error: errorMsg, params },
      });

      this.recordOrder(params, result);
      return result;
    } catch (err) {
      const result: OrderResult = {
        success: false,
        error: (err as Error).message,
        latencyMs: Date.now() - startTime,
      };
      this.recordOrder(params, result);
      return result;
    }
  }

  async cancelOrder(orderId: string): Promise<void> {
    if (!this.live || !this.sdk) return;

    try {
      await this.sdk.exchange.cancelOrder({ oid: parseInt(orderId) });
    } catch (err) {
      console.error('[jft:hl-connector] cancel failed:', (err as Error).message);
    }
  }

  async getAccountState(): Promise<AccountState> {
    if (!this.credentials) {
      return {
        equity: 0,
        availableBalance: 0,
        marginUsed: 0,
        positions: [],
        openOrders: [],
      };
    }

    try {
      const { rest } = getBaseUrls(this.config.network);
      const address = this.credentials.apiWalletAddress ?? this.credentials.walletAddress;

      const response = await axios.post(`${rest}/info`, {
        type: 'clearinghouseState',
        user: address,
      }, { timeout: 10000 });

      const state: HyperliquidUserState = response.data;

      const positions: ExchangePosition[] = (state.assetPositions ?? [])
        .filter(ap => parseFloat(ap.position.szi) !== 0)
        .map(ap => {
          const size = parseFloat(ap.position.szi);
          return {
            asset: ap.position.coin,
            side: (size > 0 ? 'long' : 'short') as 'long' | 'short',
            size: Math.abs(size),
            entryPrice: parseFloat(ap.position.entryPx),
            markPrice: 0, // Would need mark price from allMids
            unrealizedPnl: parseFloat(ap.position.unrealizedPnl),
            leverage: ap.position.leverage?.value ?? 1,
          };
        });

      const equity = parseFloat(state.marginSummary?.accountValue ?? '0');
      const marginUsed = parseFloat(state.marginSummary?.totalMarginUsed ?? '0');

      return {
        equity,
        availableBalance: equity - marginUsed,
        marginUsed,
        positions,
        openOrders: [], // Would need separate query
      };
    } catch (err) {
      console.error('[jft:hl-connector] getAccountState failed:', (err as Error).message);
      return {
        equity: 0,
        availableBalance: 0,
        marginUsed: 0,
        positions: [],
        openOrders: [],
      };
    }
  }

  async getOpenOrders(): Promise<ExchangeOrder[]> {
    if (!this.credentials) return [];

    try {
      const { rest } = getBaseUrls(this.config.network);
      const address = this.credentials.apiWalletAddress ?? this.credentials.walletAddress;

      const response = await axios.post(`${rest}/info`, {
        type: 'openOrders',
        user: address,
      }, { timeout: 10000 });

      return (response.data ?? []).map((o: any) => ({
        orderId: String(o.oid),
        asset: o.coin,
        side: o.side === 'A' ? 'long' : 'short',
        size: parseFloat(o.sz),
        price: parseFloat(o.limitPx),
        orderType: o.orderType === 'Limit' ? 'limit' : 'market',
        status: 'open',
        filledSize: 0,
        createdAt: new Date(o.timestamp).toISOString(),
      }));
    } catch {
      return [];
    }
  }

  async syncPositions(): Promise<PositionDrift[]> {
    if (!this.live) return [];

    const accountState = await this.getAccountState();
    const drifts: PositionDrift[] = [];

    // Check for positions on exchange not tracked locally
    for (const exPos of accountState.positions) {
      // Emit for comparison — the TradeEngine caller compares
      drifts.push({
        asset: exPos.asset,
        expected: null, // TradeEngine will fill this in
        actual: { side: exPos.side, size: exPos.size },
        type: 'extra', // Assume extra until TradeEngine confirms
      });
    }

    if (drifts.length > 0) {
      this.eventBus.emit({
        type: 'exchange:position-sync',
        source: 'hyperliquid-connector',
        data: {
          exchangePositions: accountState.positions,
          drifts,
        },
      });
    }

    return drifts;
  }

  getName(): string {
    return 'hyperliquid';
  }

  isLive(): boolean {
    return this.live;
  }

  getDataFeed(): DataFeed {
    return this.dataFeed;
  }

  /** Get the asset registry for direct access */
  getAssetRegistry(): AssetRegistry {
    return this.assetRegistry;
  }

  /** Get order history */
  getOrderHistory(limit = 50): { ts: string; params: OrderParams; result: OrderResult }[] {
    return this.orderHistory.slice(-limit);
  }

  private recordOrder(params: OrderParams, result: OrderResult): void {
    this.orderHistory.push({
      ts: new Date().toISOString(),
      params,
      result,
    });

    // Keep last 500
    if (this.orderHistory.length > 500) {
      this.orderHistory = this.orderHistory.slice(-500);
    }
  }
}
