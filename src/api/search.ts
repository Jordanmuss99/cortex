import { Router, Request, Response } from "express";
import { db, schema } from "../db/index.js";
import { embedQuery } from "../ingestion/embeddings.js";
import { countTokens } from "../ingestion/chunker.js";
import { patternComplete } from "../hippocampus/index.js";
import { markLabile } from "../reconsolidation/index.js";
import { eq, sql } from "drizzle-orm";

const router = Router();

/** Reciprocal Rank Fusion smoothing constant across Dense + FTS + CA3 lanes */
export const RRF_K = 60;

export interface SearchResult {
  id: number;
  content: string;
  source: string | null;
  sourceType: string | null;
  priority: number | null;
  resonanceScore: number | null;
  entities: string[] | null;
  semanticTags: string[] | null;
  score: number;
  scoreBreakdown: {
    cosine: number;
    textMatch: number;
    recency: number;
    resonance: number;
    priorityBoost: number;
    emotionalBoost: number;
    ca3Activation: number;
    rrfScore?: number;
  };
}

export interface HybridSearchOptions {
  /** Optional token budget to trim delivered results before marking labile / updating counters */
  tokenBudget?: number;
  /** Whether to update access_count and open markLabile windows on delivered memories (default: true) */
  trackAccess?: boolean;
}

interface CandidateRow {
  id: number;
  content: string;
  source: string | null;
  source_type: string | null;
  priority: number | null;
  resonance_score: number | null;
  entities: string[] | null;
  semantic_tags: string[] | null;
  cosine_sim: number;
  text_match: number;
  recency: number;
  norm_resonance: number;
  priority_boost: number;
  emotional_boost: number;
}

function buildSafeIntArrayLiteral(ids: number[]): string {
  const safe: number[] = [];
  for (const id of ids) {
    if (typeof id !== "number" || !Number.isFinite(id) || !Number.isInteger(id)) {
      throw new TypeError(`search: expected finite integer memory id, got ${String(id)}`);
    }
    safe.push(id);
  }
  return `ARRAY[${safe.join(",")}]::int[]`;
}

/**
 * Hybrid search with Reciprocal Rank Fusion (RRF, K=60) across:
 *   1. Dense vector similarity (pgvector cosine)
 *   2. PostgreSQL Full-Text Search (websearch_to_tsquery + disjunctive ts_rank_cd)
 *   3. Hippocampal CA3 2-hop autoassociative pattern completion (hydrating pure graph-bridge nodes)
 *
 * Labile reconsolidation windows (markLabile) and access_count telemetry are deferred
 * strictly until AFTER final RRF ranking, top-k slicing, and optional token-budget trimming
 * so non-delivered pre-filter candidates never inflate access or labile state.
 */
async function hybridSearch(
  agentId: number,
  query: string,
  limit = 10,
  options: HybridSearchOptions = {}
): Promise<SearchResult[]> {
  if (limit <= 0) return [];

  const queryEmbedding = await embedQuery(query);
  const embeddingStr = `[${queryEmbedding.join(",")}]`;
  const candidateLimit = Math.max(limit * 4, 40);
  const ca3Limit = Math.max(limit * 2, 20);

  // Run primary SQL (Dense + FTS candidate pool) and CA3 pattern completion in parallel
  const [results, ca3Completions] = await Promise.all([
    db.execute(sql`
      WITH scored AS (
        SELECT
          mn.id,
          mn.content,
          mn.source,
          mn.source_type,
          mn.priority,
          mn.resonance_score,
          mn.entities,
          mn.semantic_tags,
          mn.created_at,
          1 - (mn.embedding <=> ${embeddingStr}::vector) AS cosine_sim,
          (
            0.65 * COALESCE(
              ts_rank_cd(
                to_tsvector('english', mn.content),
                websearch_to_tsquery('english', ${query}),
                32
              ),
              0.0
            )
            + 0.35 * CASE
              WHEN plainto_tsquery('english', ${query})::text = '' THEN 0.0
              ELSE COALESCE(
                ts_rank_cd(
                  to_tsvector('english', mn.content),
                  replace(plainto_tsquery('english', ${query})::text, ' & ', ' | ')::tsquery,
                  32
                ),
                0.0
              )
            END
          ) AS text_match,
          EXP(-0.023 * EXTRACT(EPOCH FROM (NOW() - mn.created_at)) / 86400) AS recency,
          LEAST(COALESCE(mn.resonance_score, 5.0) / 10.0, 1.0) AS norm_resonance,
          CASE mn.priority
            WHEN 0 THEN 1.0
            WHEN 1 THEN 0.8
            WHEN 2 THEN 0.5
            WHEN 3 THEN 0.3
            WHEN 4 THEN 0.1
            ELSE 0.5
          END AS priority_boost,
          COALESCE(ev.recall_boost, 0) AS emotional_boost
        FROM memory_nodes mn
        LEFT JOIN emotional_valence ev ON ev.memory_id = mn.id
        WHERE mn.agent_id = ${agentId}
          AND mn.status = 'active'
          AND mn.valid_until IS NULL
          AND mn.embedding IS NOT NULL
      ),
      ranked AS (
        SELECT
          s.*,
          ROW_NUMBER() OVER (ORDER BY s.cosine_sim DESC, s.id ASC) AS dense_rank,
          CASE
            WHEN s.text_match > 0 THEN ROW_NUMBER() OVER (
              ORDER BY (CASE WHEN s.text_match > 0 THEN 0 ELSE 1 END) ASC, s.text_match DESC, s.id ASC
            )
            ELSE NULL
          END AS fts_rank
        FROM scored s
      )
      SELECT *
      FROM ranked
      WHERE dense_rank <= ${candidateLimit}
         OR (fts_rank IS NOT NULL AND fts_rank <= ${candidateLimit})
      ORDER BY dense_rank ASC
    `),
    patternComplete(agentId, queryEmbedding, ca3Limit).catch(() => []),
  ]);

  const ca3Results = new Map<number, number>();
  for (const c of ca3Completions) {
    ca3Results.set(Number(c.memoryId), Number(c.activationScore));
  }

  const candidateMap = new Map<number, CandidateRow>();
  for (const raw of results.rows as unknown as CandidateRow[]) {
    candidateMap.set(Number(raw.id), {
      ...raw,
      id: Number(raw.id),
      cosine_sim: Number(raw.cosine_sim ?? 0),
      text_match: Number(raw.text_match ?? 0),
      recency: Number(raw.recency ?? 0),
      norm_resonance: Number(raw.norm_resonance ?? 0),
      priority_boost: Number(raw.priority_boost ?? 0.5),
      emotional_boost: Number(raw.emotional_boost ?? 0),
    });
  }

  // Hydrate pure CA3 multi-hop graph-bridge nodes that were not in the SQL candidate pool
  const missingCa3Ids = [...ca3Results.keys()].filter(
    (id) => Number.isInteger(id) && !candidateMap.has(id)
  );
  if (missingCa3Ids.length > 0) {
    const missingLiteral = buildSafeIntArrayLiteral(missingCa3Ids);
    const hydrated = await db.execute(sql`
      SELECT
        mn.id,
        mn.content,
        mn.source,
        mn.source_type,
        mn.priority,
        mn.resonance_score,
        mn.entities,
        mn.semantic_tags,
        mn.created_at,
        CASE
          WHEN mn.embedding IS NOT NULL THEN 1 - (mn.embedding <=> ${embeddingStr}::vector)
          ELSE 0.0
        END AS cosine_sim,
        (
          0.65 * COALESCE(
            ts_rank_cd(
              to_tsvector('english', mn.content),
              websearch_to_tsquery('english', ${query}),
              32
            ),
            0.0
          )
          + 0.35 * CASE
            WHEN plainto_tsquery('english', ${query})::text = '' THEN 0.0
            ELSE COALESCE(
              ts_rank_cd(
                to_tsvector('english', mn.content),
                replace(plainto_tsquery('english', ${query})::text, ' & ', ' | ')::tsquery,
                32
              ),
              0.0
            )
          END
        ) AS text_match,
        EXP(-0.023 * EXTRACT(EPOCH FROM (NOW() - mn.created_at)) / 86400) AS recency,
        LEAST(COALESCE(mn.resonance_score, 5.0) / 10.0, 1.0) AS norm_resonance,
        CASE mn.priority
          WHEN 0 THEN 1.0
          WHEN 1 THEN 0.8
          WHEN 2 THEN 0.5
          WHEN 3 THEN 0.3
          WHEN 4 THEN 0.1
          ELSE 0.5
        END AS priority_boost,
        COALESCE(ev.recall_boost, 0) AS emotional_boost
      FROM memory_nodes mn
      LEFT JOIN emotional_valence ev ON ev.memory_id = mn.id
      WHERE mn.id = ANY(${sql.raw(missingLiteral)})
        AND mn.agent_id = ${agentId}
        AND mn.status = 'active'
        AND mn.valid_until IS NULL
    `);

    for (const raw of hydrated.rows as unknown as CandidateRow[]) {
      const id = Number(raw.id);
      candidateMap.set(id, {
        ...raw,
        id,
        cosine_sim: Number(raw.cosine_sim ?? 0),
        text_match: Number(raw.text_match ?? 0),
        recency: Number(raw.recency ?? 0),
        norm_resonance: Number(raw.norm_resonance ?? 0),
        priority_boost: Number(raw.priority_boost ?? 0.5),
        emotional_boost: Number(raw.emotional_boost ?? 0),
      });
    }
  }

  const allCandidates = [...candidateMap.values()];
  if (allCandidates.length === 0) {
    return [];
  }

  // Compute per-lane ordinal ranks for Reciprocal Rank Fusion (K = 60)
  const denseSorted = [...allCandidates].sort(
    (a, b) => b.cosine_sim - a.cosine_sim || a.id - b.id
  );
  const denseRank = new Map<number, number>();
  denseSorted.forEach((row, idx) => denseRank.set(row.id, idx + 1));

  const ftsSorted = allCandidates
    .filter((row) => row.text_match > 0)
    .sort((a, b) => b.text_match - a.text_match || a.id - b.id);
  const ftsRank = new Map<number, number>();
  ftsSorted.forEach((row, idx) => ftsRank.set(row.id, idx + 1));

  const ca3Sorted = allCandidates
    .filter((row) => (ca3Results.get(row.id) ?? 0) > 0)
    .sort(
      (a, b) =>
        (ca3Results.get(b.id) ?? 0) - (ca3Results.get(a.id) ?? 0) || a.id - b.id
    );
  const ca3Rank = new Map<number, number>();
  ca3Sorted.forEach((row, idx) => ca3Rank.set(row.id, idx + 1));

  const scoredResults: SearchResult[] = allCandidates.map((row) => {
    const dRank = denseRank.get(row.id);
    const fRank = ftsRank.get(row.id);
    const cRank = ca3Rank.get(row.id);
    const ca3Score = ca3Results.get(row.id) ?? 0;

    // Confidence-gated RRF (K=60): prevents a tiny noise activation (e.g. 0.03) from
    // claiming the same full rank-1 RRF boost as a strong semantic, FTS, or CA3 bridge hit.
    const denseGate = Math.min(1.0, Math.max(row.cosine_sim, 0) / 0.35);
    const ftsGate = Math.min(1.0, Math.max(row.text_match, 0) / 0.15);
    const ca3Gate = Math.min(1.0, Math.max(ca3Score, 0) / 0.35);

    const rawRrf =
      (dRank ? denseGate / (RRF_K + dRank) : 0) +
      (fRank ? ftsGate / (RRF_K + fRank) : 0) +
      (cRank ? ca3Gate / (RRF_K + cRank) : 0);

    // Scale RRF by (K + 1) so a confident rank-1 hit in a lane equals 1.0
    const rrfScaled = rawRrf * (RRF_K + 1);

    const blendedScore =
      0.30 * rrfScaled +
      0.25 * Math.max(row.cosine_sim, 0) +
      0.10 * Math.min(row.text_match, 1) +
      0.10 * Math.min(ca3Score, 1) +
      0.10 * row.recency +
      0.08 * row.norm_resonance +
      0.04 * row.priority_boost +
      0.08 * row.emotional_boost;

    return {
      id: row.id,
      content: row.content,
      source: row.source,
      sourceType: row.source_type,
      priority: row.priority,
      resonanceScore: row.resonance_score,
      entities: row.entities,
      semanticTags: row.semantic_tags,
      score: blendedScore,
      scoreBreakdown: {
        cosine: row.cosine_sim,
        textMatch: row.text_match,
        recency: row.recency,
        resonance: row.norm_resonance,
        priorityBoost: row.priority_boost,
        emotionalBoost: row.emotional_boost,
        ca3Activation: ca3Score,
        rrfScore: rawRrf,
      },
    };
  });

  scoredResults.sort((a, b) => b.score - a.score || a.id - b.id);
  let delivered = scoredResults.slice(0, limit);

  // Optional token-budget slice BEFORE touching access counters or labile windows
  if (options.tokenBudget !== undefined) {
    const budgeted: SearchResult[] = [];
    let usedTokens = 0;
    for (const item of delivered) {
      const tokens = countTokens(item.content);
      if (usedTokens + tokens > options.tokenBudget) {
        if (item.score > 0.6 && usedTokens + 100 <= options.tokenBudget) {
          const truncated = item.content.slice(0, 400) + "...";
          const truncTokens = countTokens(truncated);
          if (usedTokens + truncTokens <= options.tokenBudget) {
            budgeted.push({ ...item, content: truncated });
            usedTokens += truncTokens;
          }
        }
        continue;
      }
      budgeted.push(item);
      usedTokens += tokens;
    }
    delivered = budgeted;
  }

  // Defer access_count telemetry and markLabile strictly to final delivered memories
  const shouldTrack = options.trackAccess !== false;
  const deliveredIds = [...new Set(delivered.map((r) => r.id))];
  if (shouldTrack && deliveredIds.length > 0) {
    // 1. Access-count telemetry (best-effort, non-fatal)
    try {
      const idsLiteral = buildSafeIntArrayLiteral(deliveredIds);
      await db.execute(sql`
        UPDATE memory_nodes
        SET access_count = access_count + 1,
            last_accessed_at = NOW()
        WHERE id = ANY(${sql.raw(idsLiteral)})
      `);
    } catch (err) {
      console.error("[search] access count update failed (non-fatal):", err);
    }

    // 2. Mark delivered memories as labile for reconsolidation (loud on failure)
    await markLabile(deliveredIds);
  }

  return delivered;
}

/**
 * POST /api/v1/search
 * Body: { query, agentId, limit?, tokenBudget?, readOnly? }
 */
router.post("/", async (req: Request, res: Response) => {
  try {
    const { query, agentId, limit = 10, tokenBudget, readOnly = false } = req.body;

    if (!query || !agentId) {
      res.status(400).json({ error: "query and agentId required" });
      return;
    }

    // Resolve agent (without provisioning unknown namespaces)
    const [agent] = await db
      .select()
      .from(schema.agents)
      .where(eq(schema.agents.externalId, agentId));

    if (!agent) {
      res.status(404).json({ error: `Agent '${agentId}' not found` });
      return;
    }

    const results = await hybridSearch(agent.id, query, limit, {
      tokenBudget: typeof tokenBudget === "number" ? tokenBudget : undefined,
      trackAccess: !readOnly,
    });

    res.json({
      query,
      agentId,
      resultCount: results.length,
      results,
    });
  } catch (err) {
    console.error("[search] Error:", err);
    res.status(500).json({ error: "Search failed" });
  }
});

export { router as searchRouter, hybridSearch };
