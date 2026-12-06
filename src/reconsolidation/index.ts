/**
 * Memory Reconsolidation (Append-Only Lineage)
 *
 * When a memory is retrieved, it enters a labile (malleable) state where
 * it can be updated with new information. Rather than mutating content in place
 * and erasing point-in-time history, reconsolidation appends an immutable
 * successor node (`valid_from = NOW()`), retires the prior node in the same
 * transaction (`valid_until = NOW(), superseded_by = successorId`), carries
 * active synapses forward, and preserves `(project, agent, provenance)`.
 *
 * Biological basis:
 *   - Nader et al. (2000): Retrieved memories require protein synthesis
 *     to restabilize. During this window, they can be modified.
 *   - Lee (2009): Reconsolidation is triggered by prediction error at
 *     recall. The memory must be activated AND new information present.
 */

import { db, schema } from "../db/index.js";
import { scrubEmDashes } from "../lib/scrub.js";
import { sql } from "drizzle-orm";
import { embedTexts } from "../ingestion/embeddings.js";
import {
  extractEntitiesSync as extractEntities,
  extractSemanticTags,
} from "../ingestion/entities.js";
import { hippocampalEncode } from "../hippocampus/index.js";

/** How long a recalled memory remains labile (modifiable) */
const LABILE_WINDOW_MS = 60 * 60 * 1000; // 1 hour

/** Structured identity/provenance tag prefixes preserved verbatim across supersession */
const PROVENANCE_TAG_PREFIX = /^(project|agent|provenance|worktree|session|prompt):/i;

export interface ReconsolidationResult {
  memoryId: number;
  successorMemoryId?: number;
  supersededBy?: number;
  status: "reconsolidated" | "window_closed" | "not_found" | "not_labile";
  previousContent?: string;
  newContent?: string;
  artifactId?: number;
  resonanceBoost: number;
  synapsesCarriedForward?: number;
}

interface SqlExecResult {
  rows: Record<string, unknown>[];
  rowCount: number;
}

interface TxRunner {
  execute: (query: ReturnType<typeof sql>) => Promise<SqlExecResult>;
  insert: typeof db.insert;
}

function normalizeRows(res: unknown): Record<string, unknown>[] {
  if (Array.isArray(res)) return res as Record<string, unknown>[];
  if (
    res &&
    typeof res === "object" &&
    "rows" in res &&
    Array.isArray((res as { rows: unknown }).rows)
  ) {
    return (res as { rows: Record<string, unknown>[] }).rows;
  }
  return [];
}

/**
 * Execute work inside a single atomic database transaction.
 * Uses Drizzle's native `db.transaction` (normalizing raw postgres-js RowList outputs)
 * when available, and falls back to explicit `BEGIN` / `COMMIT` / `ROLLBACK` on
 * lightweight unit-test stubs that expose only `db.execute` + `db.insert`.
 */
async function withTransaction<T>(fn: (tx: TxRunner) => Promise<T>): Promise<T> {
  const maybeTx = (
    db as unknown as {
      transaction?: (cb: (tx: any) => Promise<T>) => Promise<T>;
    }
  ).transaction;

  if (typeof maybeTx === "function") {
    return maybeTx.call(db, async (tx: any) => {
      const execute = async (query: ReturnType<typeof sql>): Promise<SqlExecResult> => {
        const raw = await tx.execute(query);
        const rows = normalizeRows(raw);
        return { rows, rowCount: rows.length };
      };
      return fn({ execute, insert: tx.insert.bind(tx) });
    });
  }

  await db.execute(sql`BEGIN`);
  try {
    const result = await fn({
      execute: async (query) => {
        const raw = await db.execute(query);
        const rows = normalizeRows(raw);
        return { rows, rowCount: rows.length };
      },
      insert: db.insert.bind(db),
    });
    await db.execute(sql`COMMIT`);
    return result;
  } catch (err) {
    await db.execute(sql`ROLLBACK`);
    throw err;
  }
}

function formatPgTextArray(items: string[]): string {
  return `{${items.map((item) => `"${item.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`).join(",")}}`;
}

/**
 * Mark memories as labile after recall.
 * Called automatically when memories are delivered via search/recall.
 */
export async function markLabile(memoryIds: number[]): Promise<void> {
  if (memoryIds.length === 0) return;

  const safeIds = memoryIds.filter(
    (id) => typeof id === "number" && Number.isFinite(id) && Number.isInteger(id)
  );
  if (safeIds.length === 0) return;

  const idsLiteral = `ARRAY[${safeIds.join(",")}]::int[]`;
  await db.execute(sql`
    UPDATE memory_nodes
    SET last_recalled_at = NOW()
    WHERE id = ANY(${sql.raw(idsLiteral)})
      AND valid_until IS NULL
  `);
}

/**
 * Check if a memory is currently in its labile window.
 */
export async function isLabile(memoryId: number): Promise<boolean> {
  const result = await db.execute(sql`
    SELECT last_recalled_at
    FROM memory_nodes
    WHERE id = ${memoryId}
      AND status = 'active'
      AND valid_until IS NULL
      AND superseded_by IS NULL
      AND last_recalled_at IS NOT NULL
      AND last_recalled_at > NOW() - INTERVAL '1 hour'
    LIMIT 1
  `);

  return result.rows.length > 0;
}

/**
 * Reconsolidate a memory via append-only supersession lineage.
 *
 * The memory must be active, non-superseded, and recalled within the 1-hour labile window.
 * Within a single transaction:
 *   1. Creates an immutable successor node (`valid_from = NOW()`, `valid_until = NULL`)
 *      preserving `(project, agent, provenance)` (`agent_id`, `source`, `source_type`,
 *      `chunk_index`, `summary`, and structured namespace/provenance `semantic_tags`).
 *   2. Marks the prior node superseded (`valid_until = NOW()`, `superseded_by = successorId`,
 *      `last_recalled_at = NULL`) without mutating its historical `content` or `embedding`.
 *   3. Carries active synapses forward to `successorId`.
 *   4. Writes the successor's DG `hippocampal_codes` row (keeping prior codes intact).
 *   5. Stores a `correction` `cognitive_artifacts` record referencing both IDs.
 */
export async function reconsolidate(
  memoryId: number,
  newContent: string,
  reason: string = "belief_update",
  agentId?: number
): Promise<ReconsolidationResult> {
  // Step 1: Verify memory exists, is current (non-superseded), and is within the caller's agent namespace
  const memResult = await db.execute(sql`
    SELECT
      id,
      agent_id,
      content,
      summary,
      source,
      source_type,
      chunk_index,
      entities,
      semantic_tags,
      priority,
      resonance_score,
      last_recalled_at,
      valid_until,
      superseded_by
    FROM memory_nodes
    WHERE id = ${memoryId}
      AND status = 'active'
      AND valid_until IS NULL
      AND superseded_by IS NULL
      ${agentId !== undefined ? sql`AND agent_id = ${agentId}` : sql``}
    LIMIT 1
  `);

  const rows = memResult.rows as Array<{
    id: number;
    agent_id: number;
    content: string;
    summary?: string | null;
    source: string | null;
    source_type?: string | null;
    chunk_index?: number | null;
    entities?: string[] | null;
    semantic_tags?: string[] | null;
    priority: number;
    resonance_score: number;
    last_recalled_at: Date | string | null;
    valid_until?: Date | string | null;
    superseded_by?: number | null;
  }>;

  if (rows.length === 0) {
    return { memoryId, status: "not_found", resonanceBoost: 0 };
  }

  const memory = rows[0];
  if (memory.valid_until || memory.superseded_by) {
    return { memoryId, status: "not_found", resonanceBoost: 0 };
  }

  // Check labile window
  if (!memory.last_recalled_at) {
    return { memoryId, status: "not_labile", resonanceBoost: 0 };
  }

  const recalledAt = new Date(memory.last_recalled_at).getTime();
  const now = Date.now();
  if (now - recalledAt > LABILE_WINDOW_MS) {
    return { memoryId, status: "window_closed", resonanceBoost: 0 };
  }

  // Step 2: Re-embed and encode through DG + CA1 before opening the DB write transaction
  const [newEmbedding] = await embedTexts([newContent]);
  const { sparseCode, noveltyResult } = await hippocampalEncode(
    memory.agent_id,
    newEmbedding,
    memory.priority
  );

  const resonanceBoost = 1.5;
  const newResonance = Math.min(
    (Number(memory.resonance_score) || 5) + resonanceBoost,
    10
  );

  // Preserve structured (project, agent, provenance, worktree, session, prompt) tags
  const preservedProvenanceTags = (memory.semantic_tags || []).filter((t) =>
    PROVENANCE_TAG_PREFIX.test(t)
  );
  const extractedTags = extractSemanticTags(newContent);
  const mergedTags = [...new Set([...preservedProvenanceTags, ...extractedTags])];
  const newEntities = extractEntities(newContent);

  const entitiesLiteral = formatPgTextArray(newEntities);
  const tagsLiteral = formatPgTextArray(mergedTags);
  const embeddingLiteral = `[${newEmbedding.join(",")}]`;
  const preservedSource = memory.source ?? null;
  const preservedSourceType = memory.source_type ?? "api";
  const preservedChunkIndex = memory.chunk_index ?? 0;
  const preservedSummary = memory.summary ?? null;

  // Step 3: Atomically append successor, retire predecessor, carry active synapses, and log artifact
  const { successorId, artifactId, synapsesCarried } = await withTransaction(
    async (tx) => {
      // 3a. Insert immutable successor node (valid_from = NOW(), valid_until = NULL)
      const insertedRes = await tx.execute(sql`
        INSERT INTO memory_nodes (
          agent_id,
          content,
          summary,
          source,
          source_type,
          chunk_index,
          embedding,
          entities,
          semantic_tags,
          priority,
          resonance_score,
          novelty_score,
          status,
          valid_from,
          valid_until,
          superseded_by,
          last_recalled_at,
          created_at,
          updated_at
        ) VALUES (
          ${memory.agent_id},
          ${newContent},
          ${preservedSummary},
          ${preservedSource},
          ${preservedSourceType},
          ${preservedChunkIndex},
          ${embeddingLiteral}::vector,
          ${entitiesLiteral}::text[],
          ${tagsLiteral}::text[],
          ${memory.priority},
          ${newResonance},
          ${noveltyResult.noveltyScore},
          'active',
          NOW(),
          NULL,
          NULL,
          NULL,
          NOW(),
          NOW()
        )
        RETURNING id
      `);

      const insertedId = Number(insertedRes.rows[0]?.id);
      if (!Number.isInteger(insertedId) || insertedId <= 0) {
        throw new Error(
          `reconsolidate: failed to obtain successor id for memory #${memoryId}`
        );
      }

      // 3b. Retire prior node immutably (content & embedding untouched; owner & concurrency guarded)
      const retiredRes = await tx.execute(sql`
        UPDATE memory_nodes
        SET valid_until = NOW(),
            superseded_by = ${insertedId},
            last_recalled_at = NULL,
            updated_at = NOW()
        WHERE id = ${memoryId}
          AND agent_id = ${memory.agent_id}
          AND valid_until IS NULL
          AND superseded_by IS NULL
        RETURNING id
      `);

      if (retiredRes.rows.length === 0) {
        throw new Error(
          `reconsolidate: concurrent supersession conflict for memory #${memoryId}`
        );
      }

      // 3c. Carry active synapses forward from prior node to successor node
      const synapseRes = await tx.execute(sql`
        INSERT INTO memory_synapses (
          memory_a,
          memory_b,
          connection_type,
          connection_strength,
          activation_count,
          decay_rate,
          last_activated_at,
          created_at
        )
        SELECT
          LEAST(${insertedId}, CASE WHEN ms.memory_a = ${memoryId} THEN ms.memory_b ELSE ms.memory_a END) AS memory_a,
          GREATEST(${insertedId}, CASE WHEN ms.memory_a = ${memoryId} THEN ms.memory_b ELSE ms.memory_a END) AS memory_b,
          ms.connection_type,
          ms.connection_strength,
          ms.activation_count,
          ms.decay_rate,
          NOW(),
          NOW()
        FROM memory_synapses ms
        JOIN memory_nodes other
          ON other.id = (CASE WHEN ms.memory_a = ${memoryId} THEN ms.memory_b ELSE ms.memory_a END)
        WHERE (ms.memory_a = ${memoryId} OR ms.memory_b = ${memoryId})
          AND other.id != ${insertedId}
          AND other.agent_id = ${memory.agent_id}
          AND other.status = 'active'
          AND other.valid_until IS NULL
        ON CONFLICT (memory_a, memory_b, connection_type) DO UPDATE
        SET connection_strength = GREATEST(memory_synapses.connection_strength, EXCLUDED.connection_strength),
            last_activated_at = NOW()
        RETURNING id
      `);

      // 3d. Store hippocampal sparse code for the successor node (prior code remains intact)
      await tx.insert(schema.hippocampalCodes).values({
        memoryId: insertedId,
        agentId: memory.agent_id,
        sparseIndices: sparseCode.indices,
        sparseValues: sparseCode.values,
        sparseDim: sparseCode.dim,
        noveltyScore: noveltyResult.noveltyScore,
      });

      // 3e. Record correction cognitive artifact linking predecessor -> successor with provenance
      const [artifact] = await tx
        .insert(schema.cognitiveArtifacts)
        .values({
          agentId: memory.agent_id,
          artifactType: "correction",
          content: scrubEmDashes({
            memoryId: memory.id,
            successorMemoryId: insertedId,
            agentId: memory.agent_id,
            source: preservedSource,
            sourceType: preservedSourceType,
            provenance: preservedProvenanceTags,
            originalContent: memory.content,
            newContent,
            reason,
            reconsolidatedAt: new Date().toISOString(),
          }),
          resonanceScore: 3.0,
        })
        .returning({ id: schema.cognitiveArtifacts.id });

      return {
        successorId: insertedId,
        artifactId: artifact.id,
        synapsesCarried: synapseRes.rowCount,
      };
    }
  );

  console.error(
    `[reconsolidation] Memory #${memoryId} superseded by #${successorId}. Reason: ${reason}. Resonance: ${Number(memory.resonance_score ?? 5).toFixed(1)} → ${newResonance.toFixed(1)}`
  );

  return {
    memoryId,
    successorMemoryId: successorId,
    supersededBy: successorId,
    status: "reconsolidated",
    previousContent: memory.content,
    newContent,
    artifactId,
    resonanceBoost,
    synapsesCarriedForward: synapsesCarried,
  };
}

/**
 * Get all currently labile (active, non-superseded) memories for an agent.
 */
export async function getLabileMemories(
  agentId: number
): Promise<Array<{ id: number; content: string; recalledAt: Date }>> {
  const result = await db.execute(sql`
    SELECT id, content, last_recalled_at
    FROM memory_nodes
    WHERE agent_id = ${agentId}
      AND status = 'active'
      AND valid_until IS NULL
      AND superseded_by IS NULL
      AND last_recalled_at IS NOT NULL
      AND last_recalled_at > NOW() - INTERVAL '1 hour'
    ORDER BY last_recalled_at DESC
  `);

  return (
    result.rows as Array<{
      id: number;
      content: string;
      last_recalled_at: Date;
    }>
  ).map((r) => ({
    id: r.id,
    content: r.content,
    recalledAt: r.last_recalled_at,
  }));
}
