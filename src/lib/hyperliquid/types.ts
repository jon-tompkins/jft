/**
 * Hyperliquid-specific types and configuration.
 */

export interface HyperliquidConfig {
  network: 'mainnet' | 'testnet';
  privateKey?: string;           // From env HYPERLIQUID_PRIVATE_KEY
  apiWalletAddress?: string;     // Optional delegated API wallet
  defaultSlippageBps: number;    // Default 50 = 0.5%
  syncIntervalSeconds: number;   // Position sync interval (default 60)
  subscribeAssets: string[];     // Assets to subscribe to on connect
  enableL2Book: boolean;
  enableCandles: boolean;
  hip3Assets: Record<string, Hip3AssetConfig>;
}

export interface Hip3AssetConfig {
  builder: string;               // Builder address (e.g. Trade.xyz address)
  displayName?: string;          // e.g. "Tesla Inc."
}

export interface HyperliquidAsset {
  symbol: string;                // e.g. 'BTC', 'ETH', 'TSLA'
  jftSymbol: string;             // e.g. 'BTC/USDT', 'TSLA'
  assetIndex: number;            // Hyperliquid's numeric index
  isHip3: boolean;
  hip3Builder?: string;
  szDecimals: number;            // Size decimal precision
  maxLeverage: number;
}

export interface HyperliquidOrderRequest {
  asset: number;
  isBuy: boolean;
  limitPx: string;
  sz: string;
  orderType: HyperliquidOrderType;
  reduceOnly: boolean;
  cloid?: string;               // Client order ID
}

export type HyperliquidOrderType =
  | { limit: { tif: 'Gtc' | 'Ioc' | 'Alo' } }
  | { trigger: { triggerPx: string; isMarket: boolean; tpsl: 'tp' | 'sl' } };

export interface HyperliquidFill {
  coin: string;
  px: string;
  sz: string;
  side: 'A' | 'B';              // A = buy, B = sell
  time: number;
  fee: string;
  feeToken: string;
  oid: number;
  cloid?: string;
  crossed: boolean;
}

export interface HyperliquidUserState {
  assetPositions: {
    position: {
      coin: string;
      szi: string;               // Signed size (negative = short)
      entryPx: string;
      positionValue: string;
      unrealizedPnl: string;
      leverage: { type: string; value: number };
    };
  }[];
  crossMarginSummary: {
    accountValue: string;
    totalMarginUsed: string;
    totalNtlPos: string;
  };
  marginSummary: {
    accountValue: string;
    totalMarginUsed: string;
  };
}

/** Resolve base URLs from network config */
export function getBaseUrls(network: 'mainnet' | 'testnet'): {
  rest: string;
  ws: string;
} {
  if (network === 'testnet') {
    return {
      rest: 'https://api.hyperliquid-testnet.xyz',
      ws: 'wss://api.hyperliquid-testnet.xyz/ws',
    };
  }
  return {
    rest: 'https://api.hyperliquid.xyz',
    ws: 'wss://api.hyperliquid.xyz/ws',
  };
}

/** Default config — safe defaults for paper trading with testnet data */
export const DEFAULT_HYPERLIQUID_CONFIG: HyperliquidConfig = {
  network: 'testnet',
  defaultSlippageBps: 50,
  syncIntervalSeconds: 60,
  subscribeAssets: ['BTC', 'ETH'],
  enableL2Book: false,
  enableCandles: false,
  hip3Assets: {},
};
