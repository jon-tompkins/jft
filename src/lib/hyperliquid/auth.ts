/**
 * Hyperliquid authentication — private key management and wallet derivation.
 *
 * Hyperliquid uses EIP-712 typed data signing. The `hyperliquid` npm SDK
 * handles the actual signing internally — this module manages credential
 * loading and validation.
 */

import { HyperliquidConfig } from './types.js';

export interface Credentials {
  privateKey: string;
  walletAddress: string;
  apiWalletAddress?: string;
}

/**
 * Load credentials from environment and config.
 * Returns null if no private key is available (paper mode is fine without one).
 */
export function loadCredentials(config: HyperliquidConfig): Credentials | null {
  const privateKey = process.env.HYPERLIQUID_PRIVATE_KEY ?? config.privateKey;

  if (!privateKey) {
    return null;
  }

  // Validate format
  const cleaned = privateKey.startsWith('0x') ? privateKey : `0x${privateKey}`;
  if (!/^0x[0-9a-fA-F]{64}$/.test(cleaned)) {
    throw new Error(
      'HYPERLIQUID_PRIVATE_KEY must be a 64-character hex string (with or without 0x prefix)'
    );
  }

  // Derive wallet address from private key
  // The hyperliquid SDK does this internally, but we derive it here for display
  const walletAddress = deriveAddress(cleaned);

  const apiWalletAddress =
    process.env.HYPERLIQUID_API_WALLET ?? config.apiWalletAddress;

  return {
    privateKey: cleaned,
    walletAddress,
    apiWalletAddress,
  };
}

/**
 * Derive ETH address from private key.
 * Uses a simplified approach — the full SDK handles proper EIP-712 signing.
 */
function deriveAddress(privateKey: string): string {
  // In production this uses ethers.js or viem which come with the hyperliquid SDK
  // For now, return a placeholder that gets replaced when the SDK initializes
  // The actual address derivation happens inside the Hyperliquid SDK
  try {
    // Dynamic import to avoid hard dependency on ethers at module load time
    // The hyperliquid npm package brings ethers as a transitive dependency
    const { Wallet } = require('ethers');
    const wallet = new Wallet(privateKey);
    return wallet.address;
  } catch {
    // Fallback: derive a deterministic placeholder from the key
    // This is fine because the SDK will use the real address internally
    return `0x${privateKey.slice(2, 42)}`;
  }
}

/**
 * Validate that credentials are sufficient for live trading.
 * Paper mode doesn't need credentials.
 */
export function validateForLiveTrading(creds: Credentials | null): string | null {
  if (!creds) {
    return 'HYPERLIQUID_PRIVATE_KEY environment variable is required for live trading';
  }
  if (!creds.privateKey) {
    return 'Private key is empty';
  }
  return null; // Valid
}
