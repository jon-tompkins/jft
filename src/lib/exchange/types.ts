/**
 * Exchange interfaces — the pluggable layer that makes JFT work in
 * paper mode or connected to any real exchange.
 *
 * Both PaperConnector and HyperliquidConnector implement these same
 * interfaces, so the TradeEngine and ContextHub don't care which
 * exchange is behind the scenes.
 */

// ── Data Feed Interface ─────────────────────────────────────────

/** Real-time market data source — pushes price:update events into the MAP bus */
export interface DataFeed {
  /** Connect to the data source (WebSocket, polling, etc.) */
  connect(): Promise<void>;

  /** Disconnect and clean up */
  disconnect(): Promise<void>;

  /** Subscribe to price updates for an asset */
  subscribeAsset(symbol: string): void;

  /** Unsubscribe from an asset */
  unsubscribeAsset(symbol: string): void;

  /** Get last known price for an asset (survives brief disconnects) */
  getLastPrice(symbol: string): number | null;

  /** Is the data feed currently connected? */
  isConnected(): boolean;

  /** Which assets are currently subscribed? */
  getSubscribedAssets(): string[];
}

// ── Exchange Connector Interface ────────────────────────────────

export interface OrderParams {
  asset: string;
  side: 'long' | 'short';
  size: number;
  price: number;               // intended entry/exit price
  orderType: 'market' | 'limit';
  reduceOnly?: boolean;
  slippageBps?: number;        // max slippage in basis points
  strategyId?: string;
}

export interface OrderResult {
  success: boolean;
  orderId?: string;
  fillPrice?: number;
  filledSize?: number;
  fees?: number;
  error?: string;
  latencyMs?: number;
}

export interface ExchangeOrder {
  orderId: string;
  asset: string;
  side: 'long' | 'short';
  size: number;
  price: number;
  orderType: 'market' | 'limit';
  status: 'open' | 'partial' | 'filled' | 'cancelled';
  filledSize: number;
  createdAt: string;
}

export interface ExchangePosition {
  asset: string;
  side: 'long' | 'short';
  size: number;
  entryPrice: number;
  markPrice: number;
  unrealizedPnl: number;
  leverage: number;
}

export interface AccountState {
  equity: number;
  availableBalance: number;
  marginUsed: number;
  positions: ExchangePosition[];
  openOrders: ExchangeOrder[];
}

export interface PositionDrift {
  asset: string;
  expected: { side: string; size: number } | null;
  actual: { side: string; size: number } | null;
  type: 'missing' | 'extra' | 'size-mismatch' | 'side-mismatch';
}

/** The exchange connector — bridges TradeEngine to a real or simulated exchange */
export interface ExchangeConnector {
  /** Start the connector (connect data feed, fetch initial state) */
  start(): Promise<void>;

  /** Stop the connector (disconnect, cancel pending orders) */
  stop(): Promise<void>;

  /** Place an order on the exchange */
  placeOrder(params: OrderParams): Promise<OrderResult>;

  /** Cancel an open order */
  cancelOrder(orderId: string): Promise<void>;

  /** Get current account state (balances, positions, orders) */
  getAccountState(): Promise<AccountState>;

  /** Get open orders */
  getOpenOrders(): Promise<ExchangeOrder[]>;

  /** Compare exchange positions vs local — detect drift */
  syncPositions(): Promise<PositionDrift[]>;

  /** Exchange name: 'paper', 'hyperliquid', etc. */
  getName(): string;

  /** Is this connector executing real orders? */
  isLive(): boolean;

  /** Get the data feed (for direct access to price data) */
  getDataFeed(): DataFeed;
}
