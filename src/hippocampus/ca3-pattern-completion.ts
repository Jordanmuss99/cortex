/**
 * CA3 — Pattern Completion / Autoassociative Recall
 *
 * Biological CA3 is a recurrent autoassociative network. Given a partial
 * or degraded cue, it reconstructs the full memory by iteratively activating
 * a network of memories through their synaptic connections.
 *
 * Unlike cosine similarity search (nearest neighbor in vector space), CA3:
 *   1. Activates memories via sparse overlap (DG codes)
 *   2. Spreads activation through the synapse graph across 2 hops (recurrent connections)
 *   3. Converges on a coherent recalled pattern in 2 iterations
 *
 * References:
 *   - Ramsauer et al. (2020) "Hopfield Networks is All You Need"
 *   - Rolls (2013) CA3 autoassociative recall model
 */

import { db } from "../db/index.js";
import { sql } from "drizzle-orm";
import { dgEncode, sparseOverlap } from "./dentate-gyrus.js";
import type { SparseCode, CompletionResult } from "./types.js";

const RECURRENT_BETA = 0.3; // Synapse influence weight
const ITERATIONS = 2; // Convergence iterations (2-hop associative spread)
const INITIAL_TOP_N = 20; // Initial activation set size
const MIN_SYNAPSE_STRENGTH = 0.15; // Minimum synapse to load
const EXPAND_SYNAPSE_STRENGTH = 0.35; // Minimum synapse strength to pull in unactivated bridge neighbor

function mergeSynapseGraphs(
  target: Map<number, Array<{ neighborId: number; strength: number }>>,
  addition: Map<number, Array<{ neighborId: number; strength: number }>>
): void {
  for (const [nodeId, edges] of addition) {
    const existing = target.get(nodeId);
    if (!existing) {
      target.set(nodeId, [...edges]);
      continue;
    }
    const seen = new Map(existing.map((e) => [e.neighborId, e]));
    for (const edge of edges) {
      const prev = seen.get(edge.neighborId);
      if (!prev) {
        existing.push(edge);
        seen.set(edge.neighborId, edge);
      } else if (edge.strength > prev.strength) {
        prev.strength = edge.strength;
      }
    }
  }
}

/**
 * Run CA3 pattern completion given a query.
 *
 * @param agentId - Agent whose memory graph to search
 * @param queryEmbedding - Dense embedding of the query (768d, 1024d, or 1536d)
 * @param limit - Max results to return
 * @returns Ranked memories by CA3 activation score
 */
export async function patternComplete(
  agentId: number,
  queryEmbedding: number[],
  limit: number = 10
): Promise<CompletionResult[]> {
  // Step 1: Encode query through DG
  const querySparse = dgEncode(queryEmbedding);

  // Step 2: Find initial activation set via sparse overlap
  const initialActivation = await findSparseOverlapMatches(
    agentId,
    querySparse,
    INITIAL_TOP_N
  );

  if (initialActivation.length === 0) {
    return [];
  }

  // Step 3: Load synapse graph for initial frontier and spread across 2 recurrent hops
  const memoryIds = initialActivation.map((m) => m.memoryId);
  const synapseGraph = await loadSynapseGraph(agentId, memoryIds);

  let activationScores = new Map<number, number>();
  for (const m of initialActivation) {
    activationScores.set(m.memoryId, m.overlapScore);
  }

  const expandedIds = new Set<number>(memoryIds);
  let frontierIds = [...memoryIds];

  for (let iter = 0; iter < ITERATIONS; iter++) {
    if (iter > 0 && frontierIds.length > 0) {
      const frontierGraph = await loadSynapseGraph(agentId, frontierIds);
      mergeSynapseGraphs(synapseGraph, frontierGraph);
    }

    const newScores = new Map<number, number>();

    // Recurrent synaptic input among already-activated memories
    for (const [memId, score] of activationScores) {
      let activation = score;
      const connections = synapseGraph.get(memId) || [];
      for (const conn of connections) {
        const neighborScore = activationScores.get(conn.neighborId) || 0;
        activation += RECURRENT_BETA * conn.strength * neighborScore;
      }
      newScores.set(memId, activation);
    }

    // Expand frontier one associative hop outward per iteration (enables 2-hop graph bridges)
    const nextFrontier: number[] = [];
    const pendingSpread = new Map<number, number>();
    const hopAttenuation = iter === 0 ? 1.0 : 0.75;
    for (const memId of frontierIds) {
      const sourceScore = activationScores.get(memId) || 0;
      if (sourceScore <= 0) continue;

      const connections = synapseGraph.get(memId) || [];
      for (const conn of connections) {
        if (conn.strength < EXPAND_SYNAPSE_STRENGTH) continue;

        const spreadContribution =
          RECURRENT_BETA * hopAttenuation * conn.strength * sourceScore;

        if (!expandedIds.has(conn.neighborId)) {
          expandedIds.add(conn.neighborId);
          nextFrontier.push(conn.neighborId);
          pendingSpread.set(conn.neighborId, spreadContribution);
        } else if (pendingSpread.has(conn.neighborId)) {
          // Multi-path convergence onto the same newly discovered bridge node
          pendingSpread.set(
            conn.neighborId,
            (pendingSpread.get(conn.neighborId) || 0) + spreadContribution
          );
        }
      }
    }

    if (nextFrontier.length > 0) {
      const overlapMap = await computeBatchOverlap(
        agentId,
        nextFrontier,
        querySparse
      );
      for (const neighborId of nextFrontier) {
        const neighborOverlap = overlapMap.get(neighborId) || 0;
        const spreadContribution = pendingSpread.get(neighborId) || 0;
        newScores.set(neighborId, neighborOverlap + spreadContribution);
      }
    }

    activationScores = newScores;
    frontierIds = nextFrontier;
  }

  // Step 5: Rank by final activation score
  const initialMap = new Map(
    initialActivation.map((m) => [m.memoryId, m.overlapScore])
  );
  const results: CompletionResult[] = [];
  for (const [memId, score] of activationScores) {
    const baseOverlap = initialMap.get(memId) || 0;
    results.push({
      memoryId: memId,
      activationScore: score,
      sparseOverlap: baseOverlap,
      synapticBoost: score - baseOverlap,
    });
  }

  results.sort((a, b) => b.activationScore - a.activationScore);
  return results.slice(0, limit);
}

/**
 * Find memories with highest sparse overlap using GIN-indexed array intersection.
 */
async function findSparseOverlapMatches(
  agentId: number,
  querySparse: SparseCode,
  topN: number
): Promise<Array<{ memoryId: number; overlapScore: number }>> {
  if (querySparse.indices.length === 0) return [];

  const queryIndicesLiteral = `ARRAY[${querySparse.indices.join(",")}]::int[]`;
  const queryValuesLiteral = `ARRAY[${querySparse.values.join(",")}]::real[]`;

  const result = await db.execute(sql`
    WITH query_entries AS (
      SELECT
        unnest(${sql.raw(queryIndicesLiteral)}) AS idx,
        unnest(${sql.raw(queryValuesLiteral)}) AS val
    ),
    candidates AS (
      SELECT hc.memory_id, hc.sparse_indices, hc.sparse_values
      FROM hippocampal_codes hc
      JOIN memory_nodes mn ON mn.id = hc.memory_id
      WHERE hc.agent_id = ${agentId}
        AND mn.agent_id = ${agentId}
        AND mn.status = 'active'
        AND mn.valid_until IS NULL
        AND hc.sparse_indices && ${sql.raw(queryIndicesLiteral)}
    ),
    expanded AS (
      SELECT
        c.memory_id,
        unnest(c.sparse_indices) AS idx,
        unnest(c.sparse_values) AS val
      FROM candidates c
    ),
    overlap_scores AS (
      SELECT
        e.memory_id,
        SUM(LEAST(q.val, e.val)) AS overlap_score
      FROM expanded e
      JOIN query_entries q ON q.idx = e.idx
      GROUP BY e.memory_id
    )
    SELECT memory_id, overlap_score
    FROM overlap_scores
    ORDER BY overlap_score DESC
    LIMIT ${topN}
  `);

  return (result.rows as Array<{ memory_id: number; overlap_score: number }>).map(
    (r) => ({
      memoryId: Number(r.memory_id),
      overlapScore: Number(r.overlap_score),
    })
  );
}

/**
 * Compute sparse overlap for a batch of stored memories against a query.
 * Used for pulling in neighbors during recurrent activation without N+1 queries,
 * restricting to active, non-superseded memories owned by `agentId`.
 */
async function computeBatchOverlap(
  agentId: number,
  memoryIds: number[],
  querySparse: SparseCode
): Promise<Map<number, number>> {
  const overlapMap = new Map<number, number>();
  const safeIds = Array.from(
    new Set(
      memoryIds.filter(
        (id) => typeof id === "number" && Number.isFinite(id) && Number.isInteger(id)
      )
    )
  );
  if (safeIds.length === 0) return overlapMap;

  const idsLiteral = `ARRAY[${safeIds.join(",")}]::int[]`;
  const result = await db.execute(sql`
    SELECT hc.memory_id, hc.sparse_indices, hc.sparse_values
    FROM hippocampal_codes hc
    JOIN memory_nodes mn ON mn.id = hc.memory_id
    WHERE hc.memory_id = ANY(${sql.raw(idsLiteral)})
      AND hc.agent_id = ${agentId}
      AND mn.agent_id = ${agentId}
      AND mn.status = 'active'
      AND mn.valid_until IS NULL
  `);

  for (const row of result.rows as Array<{
    memory_id: number;
    sparse_indices: number[];
    sparse_values: number[];
  }>) {
    const stored: SparseCode = {
      indices: row.sparse_indices,
      values: row.sparse_values,
      dim: querySparse.dim,
    };
    overlapMap.set(Number(row.memory_id), sparseOverlap(querySparse, stored));
  }

  return overlapMap;
}

/**
 * Load synapse graph for a set of memory IDs, restricting both endpoints to active,
 * non-superseded memories owned by `agentId` so superseded/archived/cross-agent nodes
 * cannot leak into CA3 results or act as phantom 2-hop relays.
 * Returns adjacency list: memoryId → [{neighborId, strength}]
 */
async function loadSynapseGraph(
  agentId: number,
  memoryIds: number[]
): Promise<Map<number, Array<{ neighborId: number; strength: number }>>> {
  const graph = new Map<number, Array<{ neighborId: number; strength: number }>>();

  const safeIds = memoryIds.filter(
    (id) => typeof id === "number" && Number.isFinite(id) && Number.isInteger(id)
  );
  if (safeIds.length === 0) return graph;

  const idsLiteral = `ARRAY[${safeIds.join(",")}]::int[]`;
  const result = await db.execute(sql`
    SELECT ms.memory_a, ms.memory_b, ms.connection_strength
    FROM memory_synapses ms
    JOIN memory_nodes mn_a ON mn_a.id = ms.memory_a
    JOIN memory_nodes mn_b ON mn_b.id = ms.memory_b
    WHERE (ms.memory_a = ANY(${sql.raw(idsLiteral)}) OR ms.memory_b = ANY(${sql.raw(idsLiteral)}))
      AND ms.connection_strength >= ${MIN_SYNAPSE_STRENGTH}
      AND mn_a.agent_id = ${agentId}
      AND mn_a.status = 'active'
      AND mn_a.valid_until IS NULL
      AND mn_b.agent_id = ${agentId}
      AND mn_b.status = 'active'
      AND mn_b.valid_until IS NULL
  `);

  for (const row of result.rows as Array<{
    memory_a: number;
    memory_b: number;
    connection_strength: number;
  }>) {
    const a = Number(row.memory_a);
    const b = Number(row.memory_b);
    const strength = Number(row.connection_strength);

    if (!graph.has(a)) graph.set(a, []);
    if (!graph.has(b)) graph.set(b, []);
    graph.get(a)!.push({ neighborId: b, strength });
    graph.get(b)!.push({ neighborId: a, strength });
  }

  return graph;
}
