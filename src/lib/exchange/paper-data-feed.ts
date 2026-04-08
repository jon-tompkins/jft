/**
 * Paper Data Feed — no-op implementation for paper trading mode.
 * Optionally accepts manual price updates for testing.
 */

import { DataFeed } from './types.js';

export class PaperDataFeed implements DataFeed {
  private prices = new Map<string, number>();
  private subscribed = new Set<string>();
  private connected = false;

  async connect(): Promise<void> {
    this.connected = true;
  }

  async disconnect(): Promise<void> {
    this.connected = false;
  }

  subscribeAsset(symbol: string): void {
    this.subscribed.add(symbol);
  }

  unsubscribeAsset(symbol: string): void {
    this.subscribed.delete(symbol);
  }

  getLastPrice(symbol: string): number | null {
    return this.prices.get(symbol) ?? null;
  }

  isConnected(): boolean {
    return this.connected;
  }

  getSubscribedAssets(): string[] {
    return [...this.subscribed];
  }

  /** Manual price injection for testing / backtesting */
  setPrice(symbol: string, price: number): void {
    this.prices.set(symbol, price);
  }
}
