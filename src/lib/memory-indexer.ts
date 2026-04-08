/**
 * Memory indexer — automatically indexes journal entries and strategy documents
 * into the memory database. Adapted from JFL's indexer.
 *
 * Runs periodically during agent sessions to keep memory current with
 * latest trades, signals, and market observations.
 */

import { readFileSync, readdirSync, existsSync } from 'fs';
import { join } from 'path';
import { MemoryDB } from './memory-db.js';
import { TradeJournalEntry } from '../types/journal.js';

/** Extract searchable text from a journal entry */
function extractText(entry: TradeJournalEntry): string {
  const parts = [
    entry.title,
    entry.summary,
    entry.detail,
    entry.thesis,
    entry.invalidation,
    entry.hypothesis,
    entry.outcome,
    ...(entry.learned ?? []),
    ...(entry.mistakes ?? []),
    entry.next,
    entry.asset,
    entry.market_conditions?.regime,
    entry.market_conditions?.sentiment,
  ].filter(Boolean);

  return parts.join(' ');
}

/** Compute simple TF-IDF tokens from text */
function computeTfidfTokens(text: string): string {
  const stopwords = new Set([
    'the', 'a', 'an', 'is', 'was', 'are', 'were', 'be', 'been', 'have',
    'has', 'had', 'do', 'does', 'did', 'will', 'would', 'could', 'should',
    'to', 'of', 'in', 'for', 'on', 'with', 'at', 'by', 'from', 'and',
    'but', 'or', 'not', 'this', 'that', 'it', 'its',
  ]);

  const tokens = text
    .toLowerCase()
    .replace(/[^\w\s.-]/g, ' ')
    .split(/\s+/)
    .filter(t => t.length > 1 && !stopwords.has(t));

  // Simple term frequency weighting
  const freq = new Map<string, number>();
  for (const t of tokens) {
    freq.set(t, (freq.get(t) ?? 0) + 1);
  }

  // Return unique tokens sorted by frequency (most frequent first)
  return [...freq.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([token]) => token)
    .join(' ');
}

/** Map journal entry type to memory type */
function journalTypeToMemoryType(type: string): string {
  const mapping: Record<string, string> = {
    signal: 'signal',
    analysis: 'market',
    strategy: 'strategy',
    backtest: 'strategy',
    entry: 'trade',
    adjustment: 'trade',
    exit: 'trade',
    review: 'lesson',
    decision: 'decision',
    'market-regime': 'market',
    'risk-event': 'lesson',
    lesson: 'lesson',
  };
  return mapping[type] ?? 'trade';
}

export class MemoryIndexer {
  private lastIndexTs: string | null = null;
  private indexInterval: ReturnType<typeof setInterval> | null = null;

  constructor(
    private db: MemoryDB,
    private projectRoot: string,
  ) {}

  /** Index all journal entries that haven't been indexed yet */
  async indexJournalEntries(): Promise<number> {
    const journalDir = join(this.projectRoot, '.jft', 'journal');
    if (!existsSync(journalDir)) return 0;

    const files = readdirSync(journalDir).filter(f => f.endsWith('.jsonl'));
    let indexed = 0;

    for (const file of files) {
      const content = readFileSync(join(journalDir, file), 'utf-8');
      const lines = content.split('\n').filter(l => l.trim());

      for (const line of lines) {
        try {
          const entry: TradeJournalEntry = JSON.parse(line);

          // Skip if already indexed and not newer
          if (this.lastIndexTs && entry.ts <= this.lastIndexTs) continue;

          const text = extractText(entry);
          const sourceId = `journal:${entry.session}:${entry.ts}`;

          this.db.upsert({
            source_id: sourceId,
            type: journalTypeToMemoryType(entry.type),
            title: entry.title,
            content: text,
            asset: entry.asset,
            ts: entry.ts,
            session: entry.session,
            tfidf_tokens: computeTfidfTokens(text),
            tags: [
              entry.type,
              entry.status,
              ...(entry.side ? [entry.side] : []),
              ...(entry.market_conditions?.regime ? [entry.market_conditions.regime] : []),
            ],
            metadata: {
              trade_id: entry.trade_id,
              pnl: entry.pnl,
              pnl_pct: entry.pnl_pct,
              r_multiple: entry.r_multiple,
              confidence: entry.confidence,
              signals_used: entry.signals_used,
              indicators: entry.indicators,
            },
          });

          indexed++;
        } catch {
          // Skip malformed lines
        }
      }
    }

    if (indexed > 0) {
      this.lastIndexTs = new Date().toISOString();
      this.db.save();
    }

    return indexed;
  }

  /** Index knowledge documents (THESIS.md, MARKET_VIEW.md, etc.) */
  async indexKnowledge(): Promise<number> {
    const knowledgeDir = join(this.projectRoot, 'knowledge');
    if (!existsSync(knowledgeDir)) return 0;

    const files = readdirSync(knowledgeDir).filter(
      f => f.endsWith('.md') || f.endsWith('.txt') || f.endsWith('.yaml')
    );
    let indexed = 0;

    for (const file of files) {
      const content = readFileSync(join(knowledgeDir, file), 'utf-8');
      const sourceId = `knowledge:${file}`;
      const name = file.replace(/\.[^.]+$/, '');

      this.db.upsert({
        source_id: sourceId,
        type: 'strategy',
        title: name,
        content: content.slice(0, 5000), // Cap for indexing
        ts: new Date().toISOString(),
        session: 'knowledge-index',
        tfidf_tokens: computeTfidfTokens(content.slice(0, 5000)),
        tags: ['knowledge', name.toLowerCase()],
      });

      indexed++;
    }

    if (indexed > 0) this.db.save();
    return indexed;
  }

  /** Index strategy files */
  async indexStrategies(): Promise<number> {
    const strategiesDir = join(this.projectRoot, '.jft', 'strategies');
    if (!existsSync(strategiesDir)) return 0;

    const files = readdirSync(strategiesDir).filter(f => f.endsWith('.json'));
    let indexed = 0;

    for (const file of files) {
      try {
        const strategy = JSON.parse(
          readFileSync(join(strategiesDir, file), 'utf-8')
        );

        const text = [
          strategy.name,
          strategy.thesis,
          strategy.edge_description,
          ...(strategy.entry_rules ?? []).map((r: { description: string }) => r.description),
          ...(strategy.exit_rules ?? []).map((r: { description: string }) => r.description),
        ].filter(Boolean).join(' ');

        this.db.upsert({
          source_id: `strategy:${strategy.id}`,
          type: 'strategy',
          title: strategy.name,
          content: text,
          ts: strategy.updated_at ?? new Date().toISOString(),
          session: 'strategy-index',
          tfidf_tokens: computeTfidfTokens(text),
          tags: ['strategy', strategy.type, strategy.status],
          metadata: {
            strategy_id: strategy.id,
            status: strategy.status,
            assets: strategy.assets,
            type: strategy.type,
          },
        });

        indexed++;
      } catch {
        // Skip malformed strategies
      }
    }

    if (indexed > 0) this.db.save();
    return indexed;
  }

  /** Start periodic indexing (every 2 minutes) */
  startPeriodicIndexing(): void {
    if (this.indexInterval) return;

    // Index immediately
    this.runFullIndex();

    // Then every 2 minutes
    this.indexInterval = setInterval(() => this.runFullIndex(), 2 * 60 * 1000);
  }

  stopPeriodicIndexing(): void {
    if (this.indexInterval) {
      clearInterval(this.indexInterval);
      this.indexInterval = null;
    }
  }

  private async runFullIndex(): Promise<void> {
    try {
      await this.indexJournalEntries();
      await this.indexKnowledge();
      await this.indexStrategies();
    } catch (err) {
      // Silent fail — indexing is best-effort
      console.error('[jft] indexing error:', err);
    }
  }
}
