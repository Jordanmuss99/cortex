import { readFileSync } from "fs";
import { basename } from "path";
import { db, schema } from "../db/index.js";
import { chunkText } from "./chunker.js";
import { embedTexts } from "./embeddings.js";
import { extractEntities, extractSemanticTags } from "./entities.js";
import { formSynapses } from "./synapse-formation.js";
import { hippocampalEncode } from "../hippocampus/index.js";
import { analyzeValence } from "../valence/index.js";
import { eq, and, sql } from "drizzle-orm";

/**
 * Parse telegram export markdown into message blocks.
 * Telegram exports typically have format:
 *   **Sender Name** [timestamp]
 *   Message text
 */
function parseTelegramMessages(content: string): string[] {
  const blocks: string[] = [];
  const lines = content.split("\n");
  let current = "";

  for (const line of lines) {
    // New message block starts with bold name pattern or date header
    if (
      (line.match(/^\*\*[^*]+\*\*/) || line.match(/^#{1,3}\s/)) &&
      current.trim()
    ) {
      blocks.push(current.trim());
      current = "";
    }
    current += line + "\n";
  }
  if (current.trim()) {
    blocks.push(current.trim());
  }

  return blocks;
}

/**
 * Ingest a telegram export file.
 * Groups messages into chunks maintaining conversation context.
 */
export async function ingestTelegramFile(
  agentId: number,
  filePath: string
): Promise<number> {
  const content = readFileSync(filePath, "utf-8");
  if (!content.trim()) return 0;

  // Clear previous ingestion of this file
  const existing = await db
    .select({ id: schema.memoryNodes.id })
    .from(schema.memoryNodes)
    .where(
      and(
        eq(schema.memoryNodes.agentId, agentId),
        eq(schema.memoryNodes.source, filePath)
      )
    );

  if (existing.length > 0) {
    await db
      .delete(schema.memoryNodes)
      .where(
        and(
          eq(schema.memoryNodes.agentId, agentId),
          eq(schema.memoryNodes.source, filePath)
        )
      );
  }

  // Chunk the full content (telegram messages flow naturally)
  const chunks = chunkText(content);
  console.error(
    `[telegram] ${basename(filePath)}: ${chunks.length} chunks`
  );

  const embeddings = await embedTexts(chunks.map((c) => c.text));

  const insertedIds: number[] = [];
  for (let i = 0; i < chunks.length; i++) {
    const entities = await extractEntities(chunks[i].text);
    const tags = extractSemanticTags(chunks[i].text);

    // Hippocampal encoding: DG pattern separation + CA1 novelty detection.
    // This path used to be "bare" (no sparse code, no valence), leaving telegram
    // memories invisible to CA3 and unboosted until the backfill scripts ran.
    // Transcripts start at P3; CA1 adjusts priority/resonance exactly as the
    // markdown pipeline does (novel content elevates).
    const { sparseCode, noveltyResult } = await hippocampalEncode(
      agentId,
      embeddings[i],
      3
    );

    const [inserted] = await db
      .insert(schema.memoryNodes)
      .values({
        agentId,
        content: chunks[i].text,
        source: filePath,
        sourceType: "telegram",
        chunkIndex: chunks[i].index,
        embedding: embeddings[i],
        entities,
        semanticTags: tags,
        priority: noveltyResult.adjustedPriority,
        resonanceScore: noveltyResult.resonanceScore,
        status: "active",
      })
      .returning({ id: schema.memoryNodes.id });

    // Store novelty score on memory node
    await db.execute(
      sql`UPDATE memory_nodes SET novelty_score = ${noveltyResult.noveltyScore} WHERE id = ${inserted.id}`
    );

    // Store hippocampal code (DG sparse representation)
    await db.insert(schema.hippocampalCodes).values({
      memoryId: inserted.id,
      agentId,
      sparseIndices: sparseCode.indices,
      sparseValues: sparseCode.values,
      sparseDim: sparseCode.dim,
      noveltyScore: noveltyResult.noveltyScore,
    });

    // Emotional valence analysis (feeds recall ranking + dream salience-protection)
    const { vector: ev, salience } = analyzeValence(chunks[i].text);
    await db.insert(schema.emotionalValence).values({
      memoryId: inserted.id,
      agentId,
      valence: ev.valence,
      arousal: ev.arousal,
      dominance: ev.dominance,
      certainty: ev.certainty,
      relevance: ev.relevance,
      urgency: ev.urgency,
      intensity: salience.intensity,
      decayResistance: salience.decayResistance,
      recallBoost: salience.recallBoost,
      dominantDimension: salience.dominantDimension,
    });

    insertedIds.push(inserted.id);
  }

  await formSynapses(agentId, insertedIds);
  return insertedIds.length;
}
