/**
 * CORTEX V2 — Overseer & Swarm Episode Federation MCP Tools (`stdio` surface only).
 *
 * Registers `cortex_overseer_export` and `cortex_overseer_import` on the MCP server.
 * Note: Neither tool carries `readOnlyHint: true`, and neither is included in
 * `CORTEX_READ_ONLY_TOOLS` (`src/mcp/http-server.ts`), keeping the remote HTTP `/mcp`
 * endpoint strictly read-only.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { db } from "../db/index.js";
import {
  exportForOverseer,
  importFromOverseer,
  parseOverseerJsonl,
  type OverseerBridgeRecord,
} from "../sync/overseer-bridge.js";

const WorktreeContextSchema = z.object({
  root: z.string(),
  branch: z.string().optional(),
  revision: z.string().optional(),
});

const OverseerRecordInputSchema = z.object({
  project: z.string().default("overseer"),
  agent: z.string().optional(),
  agent_id: z.string().optional(),
  provenance: z.string().default("overseer"),
  cortex_id: z.union([z.string(), z.number()]).optional(),
  external_id: z.string().optional(),
  content: z.string(),
  content_sha: z.string().optional(),
  summary: z.string().nullable().optional(),
  source: z.string().nullable().optional(),
  source_type: z.string().optional(),
  chunk_index: z.number().int().optional(),
  priority: z.number().int().min(0).max(4).optional(),
  confidence: z.number().optional(),
  resonance: z.number().optional(),
  entities: z.array(z.string()).optional(),
  tags: z.array(z.string()).optional(),
  semantic_tags: z.array(z.string()).optional(),
  worktree: WorktreeContextSchema.nullable().optional(),
  session: z.string().nullable().optional(),
  prompt_uuid: z.string().nullable().optional(),
  status: z.string().optional(),
  valid_from: z.string().nullable().optional(),
  valid_until: z.string().nullable().optional(),
  superseded_by_sha: z.string().nullable().optional(),
  created_at: z.string().optional(),
});

export function registerOverseerBridgeTools(server: McpServer): void {
  // ─── Tool: cortex_overseer_export ─────────────────────────
  server.tool(
    "cortex_overseer_export",
    "Export eligible active P1–P3 Cortex memories as an Overseer-compatible JSONL bundle (provenance = 'cortex'), strictly skipping Overseer echo nodes, P0/P4 nodes, and secret-matching payloads.",
    {
      agent_id: z
        .string()
        .default("arlo")
        .describe("Agent ID to export (`*` for all agents, default: arlo)"),
      project: z
        .string()
        .optional()
        .describe("Optional project filter / default project label (default: cortex)"),
      limit: z
        .number()
        .int()
        .min(1)
        .max(5000)
        .default(500)
        .describe("Maximum number of active memories to export (default: 500)"),
      format: z
        .enum(["json", "jsonl"])
        .default("json")
        .describe("Return structured JSON summary + records (`json`) or raw JSONL lines (`jsonl`)"),
    },
    async ({ agent_id, project, limit, format }) => {
      const exported = await exportForOverseer(db, {
        agentId: agent_id,
        project,
        limit,
      });

      if (format === "jsonl") {
        return {
          content: [{ type: "text" as const, text: exported.jsonl }],
        };
      }

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                exported: exported.exported,
                skipped_echo: exported.skippedEcho,
                skipped_priority: exported.skippedPriority,
                skipped_secret: exported.skippedSecret,
                records: exported.records,
                jsonl: exported.jsonl,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  // ─── Tool: cortex_overseer_import ─────────────────────────
  server.tool(
    "cortex_overseer_import",
    "Import Overseer memory nodes and [done] swarm episodes (source_type = 'swarm_episode') into Cortex with provenance = 'overseer', forming Hebbian/CA3 synapses across co-occurring entities and file paths while skipping Cortex echo loops and rejecting P0/P4 or secret payloads.",
    {
      jsonl: z
        .string()
        .optional()
        .describe("Newline-delimited JSONL records exported by Overseer (`overseer-export.jsonl`)"),
      records: z
        .array(OverseerRecordInputSchema)
        .optional()
        .describe("Structured Overseer exchange records to import"),
      default_agent_id: z
        .string()
        .default("arlo")
        .describe("Fallback agent ID if an incoming record omits `agent` (default: arlo)"),
      default_project: z
        .string()
        .default("overseer")
        .describe("Fallback project label if an incoming record omits `project` (default: overseer)"),
    },
    async ({ jsonl, records, default_agent_id, default_project }) => {
      const combined: OverseerBridgeRecord[] = [];
      if (jsonl && jsonl.trim().length > 0) {
        combined.push(...parseOverseerJsonl(jsonl));
      }
      if (records && records.length > 0) {
        combined.push(
          ...records.map((r) => ({
            ...r,
            agent: r.agent ?? r.agent_id ?? default_agent_id,
          })),
        );
      }

      const imported = await importFromOverseer(db, combined, {
        defaultAgentId: default_agent_id,
        defaultProject: default_project,
      });

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                read: imported.read,
                imported: imported.imported,
                imported_ids: imported.importedIds,
                swarm_episodes_imported: imported.swarmEpisodesImported,
                duplicates: imported.duplicates,
                skipped_echo: imported.skippedEcho,
                rejected_priority: imported.rejectedPriority,
                rejected_secret: imported.rejectedSecret,
                synapses_formed: imported.synapsesFormed,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );
}
