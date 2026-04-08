/**
 * Hybrid search engine for trade memories.
 * Adapted from JFL: BM25+ lexical search + cosine embedding similarity,
 * fused with Reciprocal Rank Fusion (RRF).
 *
 * Trading-specific boosts: recency matters more (markets move fast),
 * and winning trades get higher weight.
 */

import { MemoryDB, MemoryRecord } from './memory-db.js';

export interface SearchOptions {
  query: string;
  type?: string;         // Filter by memory type
  asset?: string;        // Filter by asset
  since?: string;        // ISO date
  limit?: number;
  method?: 'hybrid' | 'bm25' | 'embedding';
}

export interface SearchResult {
  record: MemoryRecord;
  score: number;
  method: string;
}

/** Tokenize text for BM25 search */
function tokenize(text: string): string[] {
  const stopwords = new Set([
    'the', 'a', 'an', 'is', 'was', 'are', 'were', 'be', 'been', 'being',
    'have', 'has', 'had', 'do', 'does', 'did', 'will', 'would', 'could',
    'should', 'may', 'might', 'can', 'shall', 'to', 'of', 'in', 'for',
    'on', 'with', 'at', 'by', 'from', 'as', 'into', 'through', 'during',
    'before', 'after', 'above', 'below', 'between', 'and', 'but', 'or',
    'not', 'no', 'nor', 'so', 'yet', 'both', 'either', 'neither', 'each',
    'this', 'that', 'these', 'those', 'it', 'its',
  ]);

  return text
    .toLowerCase()
    .replace(/[^\w\s.-]/g, ' ')
    .split(/\s+/)
    .filter(t => t.length > 1 && !stopwords.has(t));
}

/** BM25+ scoring with trading-specific boosts */
function bm25Score(
  queryTokens: string[],
  docTokens: string[],
  corpusStats: { avgDocLen: number; docCount: number; docFreq: Map<string, number> }
): number {
  const k1 = 1.2;
  const b = 0.75;
  const delta = 1; // BM25+ floor

  const termFreq = new Map<string, number>();
  for (const token of docTokens) {
    termFreq.set(token, (termFreq.get(token) ?? 0) + 1);
  }

  let score = 0;
  for (const term of queryTokens) {
    const tf = termFreq.get(term) ?? 0;
    if (tf === 0) continue;

    const df = corpusStats.docFreq.get(term) ?? 0;
    // IDF with positive floor (BM25+)
    const idf = Math.max(
      Math.log((corpusStats.docCount - df + 0.5) / (df + 0.5) + 1),
      0
    );

    const numerator = tf * (k1 + 1);
    const denominator = tf + k1 * (1 - b + b * (docTokens.length / corpusStats.avgDocLen));
    score += idf * (numerator / denominator + delta);
  }

  return score;
}

/** Cosine similarity between two vectors */
function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  let dot = 0, normA = 0, normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

/** Apply trading-specific boosts */
function applyBoosts(record: MemoryRecord, baseScore: number): number {
  let score = baseScore;

  // Recency boost — markets move fast, recent memories matter more
  const ageHours = (Date.now() - new Date(record.ts).getTime()) / (1000 * 60 * 60);
  if (ageHours < 24) score *= 1.5;       // Last 24h: 50% boost
  else if (ageHours < 168) score *= 1.3;  // Last week: 30% boost
  else if (ageHours < 720) score *= 1.1;  // Last month: 10% boost

  // Type boosts — lessons and decisions are high-signal
  if (record.type === 'lesson') score *= 1.4;
  if (record.type === 'decision') score *= 1.3;
  if (record.type === 'strategy') score *= 1.2;

  // Winning trade boost
  if (record.metadata) {
    const pnl = (record.metadata as Record<string, unknown>).pnl;
    if (typeof pnl === 'number' && pnl > 0) score *= 1.2;
  }

  return score;
}

export class MemorySearch {
  constructor(private db: MemoryDB) {}

  /** Main search entry point — hybrid by default */
  search(options: SearchOptions): SearchResult[] {
    const { query, type, asset, limit = 20, method = 'hybrid' } = options;
    const allRecords = this.getFilteredRecords(type, asset, options.since);
    if (allRecords.length === 0) return [];

    const queryTokens = tokenize(query);

    if (method === 'bm25' || method === 'hybrid') {
      // Build corpus stats
      const docFreq = new Map<string, number>();
      const docTokensMap = new Map<number, string[]>();
      let totalLen = 0;

      for (const rec of allRecords) {
        const tokens = rec.tfidf_tokens
          ? rec.tfidf_tokens.split(' ')
          : tokenize(`${rec.title} ${rec.content}`);
        docTokensMap.set(rec.id, tokens);
        totalLen += tokens.length;

        const seen = new Set<string>();
        for (const t of tokens) {
          if (!seen.has(t)) {
            docFreq.set(t, (docFreq.get(t) ?? 0) + 1);
            seen.add(t);
          }
        }
      }

      const corpusStats = {
        avgDocLen: totalLen / allRecords.length,
        docCount: allRecords.length,
        docFreq,
      };

      // BM25 scoring
      const bm25Results: SearchResult[] = allRecords.map(rec => ({
        record: rec,
        score: applyBoosts(
          rec,
          bm25Score(queryTokens, docTokensMap.get(rec.id)!, corpusStats)
        ),
        method: 'bm25',
      }));

      if (method === 'bm25') {
        return bm25Results
          .sort((a, b) => b.score - a.score)
          .slice(0, limit);
      }

      // Hybrid: RRF fusion with embedding results
      const embeddingResults = this.embeddingSearch(allRecords, query);

      return this.rrfFusion(bm25Results, embeddingResults, limit);
    }

    // Embedding-only
    return this.embeddingSearch(allRecords, query).slice(0, limit);
  }

  /** Embedding-based search (cosine similarity) */
  private embeddingSearch(records: MemoryRecord[], _query: string): SearchResult[] {
    // In production, generate query embedding via OpenAI
    // For now, fall back to records that have embeddings with a basic score
    return records
      .filter(r => r.embedding)
      .map(rec => ({
        record: rec,
        score: applyBoosts(rec, 0.5), // Placeholder until embeddings are generated
        method: 'embedding',
      }));
  }

  /** Reciprocal Rank Fusion — merge results without score normalization */
  private rrfFusion(
    listA: SearchResult[],
    listB: SearchResult[],
    limit: number,
    k = 60
  ): SearchResult[] {
    const scoreMap = new Map<number, { result: SearchResult; rrfScore: number }>();

    const sortedA = [...listA].sort((a, b) => b.score - a.score);
    const sortedB = [...listB].sort((a, b) => b.score - a.score);

    for (let i = 0; i < sortedA.length; i++) {
      const id = sortedA[i].record.id;
      const existing = scoreMap.get(id);
      const rrfScore = 1 / (k + i + 1);
      if (existing) {
        existing.rrfScore += rrfScore;
      } else {
        scoreMap.set(id, { result: sortedA[i], rrfScore });
      }
    }

    for (let i = 0; i < sortedB.length; i++) {
      const id = sortedB[i].record.id;
      const existing = scoreMap.get(id);
      const rrfScore = 1 / (k + i + 1);
      if (existing) {
        existing.rrfScore += rrfScore;
      } else {
        scoreMap.set(id, { result: { ...sortedB[i], method: 'hybrid' }, rrfScore });
      }
    }

    return [...scoreMap.values()]
      .sort((a, b) => b.rrfScore - a.rrfScore)
      .slice(0, limit)
      .map(({ result, rrfScore }) => ({ ...result, score: rrfScore, method: 'hybrid' }));
  }

  private getFilteredRecords(type?: string, asset?: string, since?: string): MemoryRecord[] {
    if (type) return this.db.getByType(type, asset, 500);
    return this.db.getAll(500).filter(r => {
      if (asset && r.asset !== asset) return false;
      if (since && r.ts < since) return false;
      return true;
    });
  }
}
