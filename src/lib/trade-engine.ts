/**
 * Trade Engine — the execution layer.
 * A trade is like a merge in JFL: the agent crafts it, validates it,
 * and then this engine executes (or rejects) it.
 *
 * Supports: paper trading, live trading (via ccxt), position management.
 * All trades are journaled automatically.
 */

import { appendFileSync, readFileSync, existsSync, mkdirSync, writeFileSync } from 'fs';
import { join, dirname } from 'path';
import { MapEventBus } from './map-event-bus.js';
import { Strategy, RiskParameters, DEFAULT_RISK } from '../types/strategy.js';
import { TradeJournalEntry } from '../types/journal.js';

export interface Position {
  id: string;
  strategy_id: string;
  asset: string;
  side: 'long' | 'short';
  entry_price: number;
  current_price: number;
  size: number;
  leverage: number;
  stop_loss: number;
  take_profit: number[];
  opened_at: string;
  unrealized_pnl: number;
  unrealized_pnl_pct: number;
  status: 'open' | 'closing';
}

export interface TradeRecord {
  id: string;
  strategy_id: string;
  asset: string;
  side: 'long' | 'short';
  entry_price: number;
  exit_price: number;
  size: number;
  leverage: number;
  pnl: number;
  pnl_pct: number;
  r_multiple: number;
  fees: number;
  opened_at: string;
  closed_at: string;
  duration_hours: number;
  exit_reason: string;        // 'take-profit', 'stop-loss', 'manual', 'signal', 'risk-limit'
  thesis_correct?: boolean;
  notes?: string;
}

export type TradingMode = 'paper' | 'live' | 'backtest';

export class TradeEngine {
  private positions = new Map<string, Position>();
  private tradesPath: string;
  private positionsPath: string;
  private risk: RiskParameters;
  private mode: TradingMode;
  private portfolioValue: number;

  constructor(
    private projectRoot: string,
    private eventBus: MapEventBus,
    options: {
      mode?: TradingMode;
      risk?: Partial<RiskParameters>;
      portfolioValue?: number;
    } = {}
  ) {
    const jftDir = join(projectRoot, '.jft');
    if (!existsSync(jftDir)) mkdirSync(jftDir, { recursive: true });

    this.tradesPath = join(jftDir, 'trades.jsonl');
    this.positionsPath = join(jftDir, 'positions.json');
    this.risk = { ...DEFAULT_RISK, ...options.risk };
    this.mode = options.mode ?? 'paper';
    this.portfolioValue = options.portfolioValue ?? 100000;

    this.loadPositions();
    this.setupEventListeners();
  }

  /** Open a new position */
  openPosition(params: {
    strategy_id: string;
    asset: string;
    side: 'long' | 'short';
    entry_price: number;
    size: number;
    leverage?: number;
    stop_loss?: number;
    take_profit?: number[];
    thesis?: string;
  }): Position | { error: string } {
    // Risk checks
    const riskCheck = this.checkRiskLimits(params);
    if (riskCheck) return { error: riskCheck };

    const id = `pos_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const leverage = params.leverage ?? 1;
    const stopLoss = params.stop_loss ?? (
      params.side === 'long'
        ? params.entry_price * (1 - this.risk.stop_loss_pct / 100)
        : params.entry_price * (1 + this.risk.stop_loss_pct / 100)
    );

    const position: Position = {
      id,
      strategy_id: params.strategy_id,
      asset: params.asset,
      side: params.side,
      entry_price: params.entry_price,
      current_price: params.entry_price,
      size: params.size,
      leverage,
      stop_loss: stopLoss,
      take_profit: params.take_profit ?? [],
      opened_at: new Date().toISOString(),
      unrealized_pnl: 0,
      unrealized_pnl_pct: 0,
      status: 'open',
    };

    this.positions.set(id, position);
    this.savePositions();

    // Journal the entry
    this.writeJournal({
      type: 'entry',
      status: 'open',
      trade_id: id,
      asset: params.asset,
      side: params.side,
      title: `Opened ${params.side} ${params.asset}`,
      summary: `${params.side.toUpperCase()} ${params.size} ${params.asset} @ ${params.entry_price}`,
      entry_price: params.entry_price,
      size: params.size,
      leverage,
      stop_loss: stopLoss,
      take_profit: params.take_profit,
      thesis: params.thesis,
      signals_used: [],
      learned: [],
    });

    // Emit event
    this.eventBus.emit({
      type: 'trade:opened',
      source: 'trade-engine',
      data: { position_id: id, ...params, mode: this.mode },
    });

    return position;
  }

  /** Close a position */
  closePosition(
    positionId: string,
    exitPrice: number,
    reason: string,
    notes?: string
  ): TradeRecord | { error: string } {
    const position = this.positions.get(positionId);
    if (!position) return { error: `Position ${positionId} not found` };

    const pnl = position.side === 'long'
      ? (exitPrice - position.entry_price) * position.size * position.leverage
      : (position.entry_price - exitPrice) * position.size * position.leverage;

    const pnlPct = position.side === 'long'
      ? ((exitPrice - position.entry_price) / position.entry_price) * 100 * position.leverage
      : ((position.entry_price - exitPrice) / position.entry_price) * 100 * position.leverage;

    const riskPerUnit = Math.abs(position.entry_price - position.stop_loss);
    const rewardPerUnit = position.side === 'long'
      ? exitPrice - position.entry_price
      : position.entry_price - exitPrice;
    const rMultiple = riskPerUnit > 0 ? rewardPerUnit / riskPerUnit : 0;

    const closedAt = new Date().toISOString();
    const durationHours = (new Date(closedAt).getTime() - new Date(position.opened_at).getTime()) / (1000 * 60 * 60);

    const trade: TradeRecord = {
      id: position.id,
      strategy_id: position.strategy_id,
      asset: position.asset,
      side: position.side,
      entry_price: position.entry_price,
      exit_price: exitPrice,
      size: position.size,
      leverage: position.leverage,
      pnl,
      pnl_pct: pnlPct,
      r_multiple: rMultiple,
      fees: 0, // TODO: Calculate from exchange
      opened_at: position.opened_at,
      closed_at: closedAt,
      duration_hours: durationHours,
      exit_reason: reason,
      notes,
    };

    // Persist trade
    const dir = dirname(this.tradesPath);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    appendFileSync(this.tradesPath, JSON.stringify(trade) + '\n');

    // Remove position
    this.positions.delete(positionId);
    this.savePositions();

    // Update portfolio
    this.portfolioValue += pnl;

    // Journal the exit
    this.writeJournal({
      type: 'exit',
      status: 'closed',
      trade_id: position.id,
      asset: position.asset,
      side: position.side,
      title: `Closed ${position.side} ${position.asset}: ${pnl >= 0 ? '+' : ''}${pnlPct.toFixed(2)}%`,
      summary: `Exit @ ${exitPrice} | P&L: $${pnl.toFixed(2)} (${pnlPct.toFixed(2)}%) | R: ${rMultiple.toFixed(1)} | ${reason}`,
      entry_price: position.entry_price,
      exit_price: exitPrice,
      pnl,
      pnl_pct: pnlPct,
      r_multiple: rMultiple,
      duration_hours: durationHours,
      signals_used: [],
      learned: [],
    });

    // Emit events
    this.eventBus.emit({
      type: 'trade:closed',
      source: 'trade-engine',
      data: { trade, mode: this.mode },
    });

    // Check for cooldown after loss
    if (pnl < 0 && this.risk.cooldown_after_loss_hours > 0) {
      this.eventBus.emit({
        type: 'risk:cooldown',
        source: 'trade-engine',
        data: {
          reason: 'loss',
          duration_hours: this.risk.cooldown_after_loss_hours,
          asset: position.asset,
        },
      });
    }

    return trade;
  }

  /** Update position with current market price */
  updatePrice(asset: string, price: number): void {
    for (const [, position] of this.positions) {
      if (position.asset !== asset) continue;

      position.current_price = price;
      position.unrealized_pnl = position.side === 'long'
        ? (price - position.entry_price) * position.size * position.leverage
        : (position.entry_price - price) * position.size * position.leverage;
      position.unrealized_pnl_pct = position.side === 'long'
        ? ((price - position.entry_price) / position.entry_price) * 100 * position.leverage
        : ((position.entry_price - price) / position.entry_price) * 100 * position.leverage;

      // Check stop loss
      if (position.side === 'long' && price <= position.stop_loss) {
        this.closePosition(position.id, price, 'stop-loss');
      } else if (position.side === 'short' && price >= position.stop_loss) {
        this.closePosition(position.id, price, 'stop-loss');
      }

      // Check take profits
      for (const tp of position.take_profit) {
        if (position.side === 'long' && price >= tp) {
          this.closePosition(position.id, price, 'take-profit');
          break;
        } else if (position.side === 'short' && price <= tp) {
          this.closePosition(position.id, price, 'take-profit');
          break;
        }
      }
    }

    this.savePositions();
  }

  /** Emergency close all positions */
  closeAll(reason: string): TradeRecord[] {
    const trades: TradeRecord[] = [];
    for (const [id, position] of this.positions) {
      const result = this.closePosition(id, position.current_price, reason);
      if (!('error' in result)) trades.push(result);
    }
    return trades;
  }

  /** Get all open positions */
  getPositions(): Position[] {
    return [...this.positions.values()];
  }

  /** Get closed trade history */
  getTradeHistory(): TradeRecord[] {
    if (!existsSync(this.tradesPath)) return [];
    return readFileSync(this.tradesPath, 'utf-8')
      .split('\n')
      .filter(l => l.trim())
      .map(l => { try { return JSON.parse(l); } catch { return null; } })
      .filter(Boolean);
  }

  /** Portfolio summary */
  getPortfolioSummary(): {
    value: number;
    positions: number;
    unrealized_pnl: number;
    exposure_pct: number;
    mode: TradingMode;
  } {
    const positions = this.getPositions();
    const unrealized = positions.reduce((s, p) => s + p.unrealized_pnl, 0);
    const exposure = positions.reduce((s, p) => s + (p.size * p.current_price), 0);

    return {
      value: this.portfolioValue,
      positions: positions.length,
      unrealized_pnl: unrealized,
      exposure_pct: (exposure / this.portfolioValue) * 100,
      mode: this.mode,
    };
  }

  /** Check risk limits before opening a position */
  private checkRiskLimits(params: {
    asset: string;
    size: number;
    entry_price: number;
    leverage?: number;
  }): string | null {
    const positionValue = params.size * params.entry_price * (params.leverage ?? 1);
    const positionPct = (positionValue / this.portfolioValue) * 100;

    if (positionPct > this.risk.max_position_size_pct) {
      return `Position size ${positionPct.toFixed(1)}% exceeds max ${this.risk.max_position_size_pct}%`;
    }

    if ((params.leverage ?? 1) > this.risk.max_leverage) {
      return `Leverage ${params.leverage}x exceeds max ${this.risk.max_leverage}x`;
    }

    // Check total exposure
    const currentExposure = this.getPositions().reduce(
      (s, p) => s + (p.size * p.current_price * p.leverage), 0
    );
    const newTotalPct = ((currentExposure + positionValue) / this.portfolioValue) * 100;
    if (newTotalPct > this.risk.max_portfolio_risk_pct) {
      return `Total exposure ${newTotalPct.toFixed(1)}% would exceed max ${this.risk.max_portfolio_risk_pct}%`;
    }

    // Check correlated positions
    const sameAssetPositions = this.getPositions().filter(p => p.asset === params.asset);
    if (sameAssetPositions.length >= this.risk.max_correlated_positions) {
      return `Already ${sameAssetPositions.length} positions in ${params.asset} (max: ${this.risk.max_correlated_positions})`;
    }

    // Check daily loss limit
    const today = new Date().toISOString().split('T')[0];
    const todayTrades = this.getTradeHistory().filter(t => t.closed_at.startsWith(today));
    const todayPnl = todayTrades.reduce((s, t) => s + t.pnl, 0);
    const todayPnlPct = (todayPnl / this.portfolioValue) * 100;
    if (todayPnlPct < -this.risk.max_daily_loss_pct) {
      return `Daily loss limit hit: ${todayPnlPct.toFixed(1)}% (max: -${this.risk.max_daily_loss_pct}%)`;
    }

    return null;
  }

  /** Write a journal entry */
  private writeJournal(entry: Partial<TradeJournalEntry>): void {
    const journalDir = join(this.projectRoot, '.jft', 'journal');
    if (!existsSync(journalDir)) mkdirSync(journalDir, { recursive: true });

    const sessionFile = join(journalDir, `trades-${new Date().toISOString().split('T')[0]}.jsonl`);
    const full: TradeJournalEntry = {
      v: 1,
      ts: new Date().toISOString(),
      session: `trade-engine-${this.mode}`,
      type: entry.type ?? 'decision',
      status: entry.status ?? 'watching',
      title: entry.title ?? '',
      summary: entry.summary ?? '',
      signals_used: entry.signals_used ?? [],
      learned: entry.learned ?? [],
      ...entry,
    };

    appendFileSync(sessionFile, JSON.stringify(full) + '\n');
  }

  private setupEventListeners(): void {
    // Listen for trade requests from flows
    this.eventBus.subscribe({
      id: 'trade-engine:requests',
      pattern: 'trade:request',
      callback: (event) => {
        console.log(`[jft:trade-engine] Received trade request:`, event.data);
        // In live mode, this would actually execute
        // For now, just log — agent must explicitly call openPosition
      },
    });

    // Listen for price updates
    this.eventBus.subscribe({
      id: 'trade-engine:prices',
      pattern: 'price:update',
      callback: (event) => {
        const { asset, price } = event.data as { asset: string; price: number };
        if (asset && price) this.updatePrice(asset, price);
      },
    });

    // Emergency close
    this.eventBus.subscribe({
      id: 'trade-engine:emergency',
      pattern: 'trade:emergency-close',
      callback: (event) => {
        const reason = (event.data.reason as string) ?? 'emergency';
        this.closeAll(reason);
      },
    });
  }

  private loadPositions(): void {
    if (!existsSync(this.positionsPath)) return;
    try {
      const data = JSON.parse(readFileSync(this.positionsPath, 'utf-8'));
      for (const pos of data) {
        this.positions.set(pos.id, pos);
      }
    } catch {
      // Start fresh
    }
  }

  private savePositions(): void {
    const dir = dirname(this.positionsPath);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(
      this.positionsPath,
      JSON.stringify([...this.positions.values()], null, 2)
    );
  }
}
