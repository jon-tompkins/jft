/**
 * Asset Registry — maps JFT symbols to Hyperliquid asset indices.
 * Handles both standard perps (BTC, ETH, SOL) and HIP-3 builder-deployed
 * perps (TSLA, AAPL, NVDA via Trade.xyz).
 *
 * Fetches metadata from Hyperliquid's /info endpoint and caches it.
 * Refreshes every 5 minutes since new HIP-3 assets can be deployed
 * permissionlessly at any time.
 */

import axios from 'axios';
import { HyperliquidAsset, HyperliquidConfig, getBaseUrls } from './types.js';
import { MapEventBus } from '../map-event-bus.js';

export class AssetRegistry {
  private assets = new Map<string, HyperliquidAsset>();
  private refreshInterval: ReturnType<typeof setInterval> | null = null;
  private lastRefresh: number = 0;

  constructor(
    private config: HyperliquidConfig,
    private eventBus?: MapEventBus,
  ) {}

  /** Initialize — fetch metadata and start periodic refresh */
  async init(): Promise<void> {
    await this.refresh();

    // Refresh every 5 minutes
    this.refreshInterval = setInterval(() => this.refresh(), 5 * 60 * 1000);
  }

  /** Stop periodic refresh */
  stop(): void {
    if (this.refreshInterval) {
      clearInterval(this.refreshInterval);
      this.refreshInterval = null;
    }
  }

  /** Resolve a JFT symbol to a Hyperliquid asset */
  resolve(symbol: string): HyperliquidAsset | null {
    // Try exact match first
    const direct = this.assets.get(symbol.toUpperCase());
    if (direct) return direct;

    // Try stripping /USDT suffix (e.g. "BTC/USDT" → "BTC")
    const base = symbol.split('/')[0].toUpperCase();
    return this.assets.get(base) ?? null;
  }

  /** Check if a symbol is a HIP-3 asset */
  isHip3(symbol: string): boolean {
    const asset = this.resolve(symbol);
    return asset?.isHip3 ?? false;
  }

  /** Get all known assets */
  getAll(): HyperliquidAsset[] {
    return [...this.assets.values()];
  }

  /** Get all HIP-3 assets */
  getHip3Assets(): HyperliquidAsset[] {
    return [...this.assets.values()].filter(a => a.isHip3);
  }

  /** Fetch metadata from Hyperliquid */
  private async refresh(): Promise<void> {
    const { rest } = getBaseUrls(this.config.network);
    const previousCount = this.assets.size;

    try {
      // Fetch perp metadata
      const metaResponse = await axios.post(`${rest}/info`, {
        type: 'meta',
      }, { timeout: 10000 });

      const meta = metaResponse.data;
      if (!meta?.universe) return;

      // Build asset map from universe
      for (let i = 0; i < meta.universe.length; i++) {
        const perp = meta.universe[i];
        const symbol = perp.name.toUpperCase();

        // Check if this is a HIP-3 asset from our config
        const hip3Config = this.config.hip3Assets[symbol];
        const isHip3 = !!hip3Config;

        this.assets.set(symbol, {
          symbol,
          jftSymbol: isHip3 ? symbol : `${symbol}/USDT`,
          assetIndex: i,
          isHip3,
          hip3Builder: hip3Config?.builder,
          szDecimals: perp.szDecimals ?? 3,
          maxLeverage: perp.maxLeverage ?? 50,
        });
      }

      // Add HIP-3 assets from config that aren't in the universe yet
      // (they may be on a different builder's exchange)
      for (const [symbol, hip3Config] of Object.entries(this.config.hip3Assets)) {
        if (!this.assets.has(symbol.toUpperCase())) {
          this.assets.set(symbol.toUpperCase(), {
            symbol: symbol.toUpperCase(),
            jftSymbol: symbol.toUpperCase(),
            assetIndex: -1, // Will be resolved when trading
            isHip3: true,
            hip3Builder: hip3Config.builder,
            szDecimals: 2,   // Default for equities
            maxLeverage: 5,  // Conservative default for HIP-3
          });
        }
      }

      this.lastRefresh = Date.now();

      // Emit event if asset list changed
      if (this.assets.size !== previousCount && this.eventBus) {
        this.eventBus.emit({
          type: 'exchange:assets-updated',
          source: 'asset-registry',
          data: {
            total: this.assets.size,
            hip3Count: this.getHip3Assets().length,
            added: this.assets.size - previousCount,
          },
        });
      }
    } catch (err) {
      // Silent fail — use cached data
      console.error('[jft:asset-registry] refresh failed:', (err as Error).message);
    }
  }
}
