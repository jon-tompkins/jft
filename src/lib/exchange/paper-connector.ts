/**
 * Paper Connector — simulated exchange for paper trading.
 * Fills orders instantly at the requested price with zero fees.
 * No external connections, no auth required.
 */

import {
  ExchangeConnector, DataFeed, OrderParams, OrderResult,
  AccountState, ExchangeOrder, PositionDrift,
} from './types.js';
import { PaperDataFeed } from './paper-data-feed.js';

export class PaperConnector implements ExchangeConnector {
  private dataFeed: PaperDataFeed;
  private orderHistory: (OrderParams & { orderId: string; ts: string; result: OrderResult })[] = [];

  constructor(dataFeed?: PaperDataFeed) {
    this.dataFeed = dataFeed ?? new PaperDataFeed();
  }

  async start(): Promise<void> {
    await this.dataFeed.connect();
  }

  async stop(): Promise<void> {
    await this.dataFeed.disconnect();
  }

  async placeOrder(params: OrderParams): Promise<OrderResult> {
    const orderId = `paper_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const result: OrderResult = {
      success: true,
      orderId,
      fillPrice: params.price,
      filledSize: params.size,
      fees: 0,
      latencyMs: 0,
    };

    this.orderHistory.push({
      ...params,
      orderId,
      ts: new Date().toISOString(),
      result,
    });

    // Update the paper data feed with this price
    this.dataFeed.setPrice(params.asset, params.price);

    return result;
  }

  async cancelOrder(_orderId: string): Promise<void> {
    // No-op — paper orders fill instantly
  }

  async getAccountState(): Promise<AccountState> {
    return {
      equity: 0,       // TradeEngine tracks this
      availableBalance: 0,
      marginUsed: 0,
      positions: [],   // TradeEngine is source of truth in paper mode
      openOrders: [],
    };
  }

  async getOpenOrders(): Promise<ExchangeOrder[]> {
    return []; // Paper orders fill instantly
  }

  async syncPositions(): Promise<PositionDrift[]> {
    return []; // No drift possible in paper mode
  }

  getName(): string {
    return 'paper';
  }

  isLive(): boolean {
    return false;
  }

  getDataFeed(): DataFeed {
    return this.dataFeed;
  }

  /** Get paper order history for review */
  getOrderHistory() {
    return [...this.orderHistory];
  }
}
