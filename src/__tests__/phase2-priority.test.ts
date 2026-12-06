import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from "@jest/globals";
import * as schema from "../db/schema.js";
import { dgEncode } from "../hippocampus/dentate-gyrus.js";

type ExecutedCall = { sql: string; params: unknown[] };

interface MockMemoryNode {
  id: number;
  agent_id: number;
  status: string;
  valid_until: string | null;
  priority: number;
  resonance_score: number;
  novelty_score: number | null;
  access_count: number;
  source_type: string;
  content: string;
  embedding: number[] | null;
  entities: string[];
  semantic_tags: string[];
  source: string | null;
  created_at: Date;
  updated_at: Date;
  last_accessed_at: Date | null;
}

interface MockEmotionalValence {
  memory_id: number;
  decay_resistance: number;
}

let nowMs = Date.parse("2026-12-06T12:00:00Z");
let executedCalls: ExecutedCall[] = [];
let mockNodes: MockMemoryNode[] = [];
let mockValence: MockEmotionalValence[] = [];
let dreamLogUpdates: Array<Record<string, unknown>> = [];

const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;

function renderQuery(node: unknown, params: unknown[], isLiteral = false): string {
  if (node === null || node === undefined) {
    if (!isLiteral) {
      params.push(node);
      return "?";
    }
    return "";
  }
  if (typeof node === "string") {
    if (isLiteral) return node;
    params.push(node);
    return "?";
  }
  if (typeof node === "number" || typeof node === "boolean") {
    if (isLiteral) return String(node);
    params.push(node);
    return "?";
  }
  if (Array.isArray(node)) {
    return node.map((n) => renderQuery(n, params, isLiteral)).join("");
  }
  if (typeof node === "object" && "queryChunks" in node) {
    return (node as { queryChunks: unknown[] }).queryChunks
      .map((c) => renderQuery(c, params, false))
      .join("");
  }
  if (typeof node === "object" && "value" in node) {
    return renderQuery((node as { value: unknown }).value, params, true);
  }
  params.push(node);
  return "?";
}

function parseVectorParam(raw: unknown): number[] {
  const s = String(raw ?? "");
  if (!s.startsWith("[") || !s.endsWith("]")) return [];
  return s.slice(1, -1).split(",").map(Number);
}

function cosineSim(a: number[], b: number[]): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

function percentileSorted(values: number[], pct: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = pct * (sorted.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

function isEmotionallyProtected(memoryId: number, threshold: number): boolean {
  return mockValence.some(
    (ev) => ev.memory_id === memoryId && ev.decay_resistance > threshold
  );
}

function makeVec(dim: number, activeIndex: number, extraIndex?: number): number[] {
  const vec = new Array<number>(dim).fill(0);
  vec[activeIndex] = 1;
  if (extraIndex !== undefined) {
    vec[extraIndex] = 0.5;
  }
  return vec;
}

function makeNode(
  id: number,
  overrides: Partial<MockMemoryNode> = {}
): MockMemoryNode {
  return {
    id,
    agent_id: 1,
    status: "active",
    valid_until: null,
    priority: 2,
    resonance_score: 5.0,
    novelty_score: 0.5,
    access_count: 0,
    source_type: "memory",
    content: `Memory #${id}`,
    embedding: null,
    entities: [],
    semantic_tags: [],
    source: "session.md",
    created_at: new Date(nowMs - 45 * DAY_MS),
    updated_at: new Date(nowMs - 2 * DAY_MS),
    last_accessed_at: null,
    ...overrides,
  };
}

/**
 * In-memory PostgreSQL query router faithfully modeling the SQL filters
 * in ca1-novelty.ts and dream-cycle.ts (including valid_until IS NULL).
 */
function routeSql(query: unknown): { rows: unknown[]; rowCount: number } {
  const params: unknown[] = [];
  const text = renderQuery(query, params).replace(/\s+/g, " ").trim();
  executedCalls.push({ sql: text, params });

  // ── CA1 novelty neighbor lookup ──
  if (/1 - \(embedding <=> \?::vector\) AS similarity/i.test(text)) {
    const targetVec = parseVectorParam(params[0]);
    const agentId = Number(params[1]);
    const requiresValidNull = /\bvalid_until IS NULL\b/i.test(text);

    const rows = mockNodes
      .filter(
        (n) =>
          n.agent_id === agentId &&
          n.status === "active" &&
          n.embedding !== null &&
          (!requiresValidNull || n.valid_until === null)
      )
      .map((n) => ({
        id: n.id,
        embedding: `[${n.embedding!.join(",")}]`,
        similarity: cosineSim(targetVec, n.embedding!),
      }))
      .sort((a, b) => b.similarity - a.similarity)
      .slice(0, 5);

    return { rows, rowCount: rows.length };
  }

  // ── Phase 1: Resonance Analysis ──
  if (/WITH synapse_strength AS/i.test(text) && /UPDATE memory_nodes mn/i.test(text)) {
    const agentId = Number(params[0]);
    const requiresMnValidNull = /\bmn\.valid_until IS NULL\b/i.test(text);
    let updated = 0;
    for (const n of mockNodes) {
      if (n.agent_id !== agentId || n.status !== "active") continue;
      if (requiresMnValidNull && n.valid_until !== null) continue;
      // Preserve test fixture resonance scores when deterministic values are set
      // while verifying Phase 1 visits only valid_until IS NULL active rows.
      n.updated_at = new Date(nowMs);
      updated++;
    }
    return { rows: [], rowCount: updated };
  }

  // ── Phase 1b Step 1: Percentile threshold ──
  if (
    /PERCENTILE_CONT\(\?\) WITHIN GROUP \(ORDER BY resonance_score\) AS p\b/i.test(text)
  ) {
    const pct = Number(params[0]);
    const agentId = Number(params[1]);
    const requiresValidNull = /\bvalid_until IS NULL\b/i.test(text);
    const eligible = mockNodes
      .filter(
        (n) =>
          n.agent_id === agentId &&
          n.status === "active" &&
          (!requiresValidNull || n.valid_until === null)
      )
      .map((n) => n.resonance_score);
    const p = percentileSorted(eligible, pct);
    return { rows: [{ p }], rowCount: 1 };
  }

  // ── Phase 1b Step 1: Demote P1 -> P2 ──
  if (
    /UPDATE memory_nodes mn SET priority = 2, updated_at = NOW\(\)/i.test(text) &&
    /mn\.priority = 1/i.test(text)
  ) {
    const agentId = Number(params[0]);
    const resonanceThreshold = Number(params[1]);
    const minAgeDays = Number(params[2]);
    const requiresValidNull = /\bmn\.valid_until IS NULL\b/i.test(text);
    let count = 0;
    for (const n of mockNodes) {
      if (n.agent_id !== agentId || n.status !== "active" || n.priority !== 1) continue;
      if (requiresValidNull && n.valid_until !== null) continue;
      if (n.resonance_score >= resonanceThreshold) continue;
      if (n.created_at.getTime() >= nowMs - minAgeDays * DAY_MS) continue;
      if (n.access_count > 1) continue;
      if (isEmotionallyProtected(n.id, 0.5)) continue;
      n.priority = 2;
      n.updated_at = new Date(nowMs);
      count++;
    }
    return { rows: [], rowCount: count };
  }

  // ── Phase 1b Step 1: Demote P0 -> P1 ──
  if (
    /UPDATE memory_nodes mn SET priority = 1, updated_at = NOW\(\)/i.test(text) &&
    /mn\.priority = 0/i.test(text)
  ) {
    const agentId = Number(params[0]);
    const p0Threshold = Number(params[1]);
    const minAgeDays = Number(params[2]);
    const requiresValidNull = /\bmn\.valid_until IS NULL\b/i.test(text);
    let count = 0;
    for (const n of mockNodes) {
      if (n.agent_id !== agentId || n.status !== "active" || n.priority !== 0) continue;
      if (requiresValidNull && n.valid_until !== null) continue;
      if (n.resonance_score >= p0Threshold) continue;
      if (n.created_at.getTime() >= nowMs - minAgeDays * DAY_MS) continue;
      if (n.access_count !== 0) continue;
      if (isEmotionallyProtected(n.id, 0.5)) continue;
      n.priority = 1;
      n.updated_at = new Date(nowMs);
      count++;
    }
    return { rows: [], rowCount: count };
  }

  // ── Phase 1b Step 2: P0+P1 distribution query ──
  if (/COUNT\(\*\) FILTER \(WHERE priority IN \(0, 1\)\) AS p01_count/i.test(text)) {
    const agentId = Number(params[0]);
    const requiresValidNull = /\bvalid_until IS NULL\b/i.test(text);
    const active = mockNodes.filter(
      (n) =>
        n.agent_id === agentId &&
        n.status === "active" &&
        (!requiresValidNull || n.valid_until === null)
    );
    const p01Count = active.filter((n) => n.priority === 0 || n.priority === 1).length;
    return {
      rows: [{ p01_count: String(p01Count), total: String(active.length) }],
      rowCount: 1,
    };
  }

  // ── Phase 1b Step 2: Cap guard demotion ──
  if (
    /UPDATE memory_nodes mn SET priority = 2, updated_at = NOW\(\) WHERE mn\.id IN/i.test(text)
  ) {
    const agentId = Number(params[0]);
    const limit = Number(params[1]);
    const requiresSubqueryValidNull = /SELECT id FROM memory_nodes[\s\S]*valid_until IS NULL/i.test(
      text
    );
    const candidates = mockNodes
      .filter(
        (n) =>
          n.agent_id === agentId &&
          n.status === "active" &&
          n.priority === 1 &&
          (!requiresSubqueryValidNull || n.valid_until === null) &&
          !isEmotionallyProtected(n.id, 0.5)
      )
      .sort((a, b) => a.resonance_score - b.resonance_score)
      .slice(0, limit);

    for (const n of candidates) {
      n.priority = 2;
      n.updated_at = new Date(nowMs);
    }
    return { rows: [], rowCount: candidates.length };
  }

  // ── Phase 1b Step 3: Re-promote P2 -> P1 ──
  if (
    /UPDATE memory_nodes mn SET priority = 1, updated_at = NOW\(\)/i.test(text) &&
    /mn\.priority = 2/i.test(text)
  ) {
    const agentId = Number(params[0]);
    const promoteThreshold = Number(params[1]);
    const excludeAgentId = Number(params[2]);
    const requiresOuterValidNull = /\bmn\.valid_until IS NULL\b/i.test(text);
    const hasRecentGuard = /updated_at > NOW\(\) - INTERVAL '5 minutes'/i.test(text);
    const minAccessMatch = text.match(/mn\.access_count >= (\d+)/i);
    const minAccess = minAccessMatch ? Number(minAccessMatch[1]) : 1;
    const recentAccessDays = /INTERVAL '1 day'/i.test(text) ? 1 : 7;

    const excludedIds = new Set<number>();
    if (hasRecentGuard) {
      for (const n of mockNodes) {
        if (
          n.agent_id === excludeAgentId &&
          n.priority === 2 &&
          n.updated_at.getTime() > nowMs - 5 * MINUTE_MS
        ) {
          excludedIds.add(n.id);
        }
      }
    }

    let count = 0;
    for (const n of mockNodes) {
      if (n.agent_id !== agentId || n.status !== "active" || n.priority !== 2) continue;
      if (requiresOuterValidNull && n.valid_until !== null) continue;
      if (n.resonance_score <= promoteThreshold) continue;
      if (!n.last_accessed_at || n.last_accessed_at.getTime() <= nowMs - recentAccessDays * DAY_MS) {
        continue;
      }
      if (n.access_count < minAccess) continue;
      if (excludedIds.has(n.id)) continue;
      n.priority = 1;
      n.updated_at = new Date(nowMs);
      count++;
    }
    return { rows: [], rowCount: count };
  }

  // ── Phase 2: Pruning percentiles ──
  if (/PERCENTILE_CONT\(0\.05\) WITHIN GROUP/i.test(text)) {
    const agentId = Number(params[0]);
    const requiresValidNull = /\bvalid_until IS NULL\b/i.test(text);
    const minPriority = /priority > 0/i.test(text) ? 0 : 1;
    const eligible = mockNodes
      .filter(
        (n) =>
          n.agent_id === agentId &&
          n.status === "active" &&
          n.priority > minPriority &&
          (!requiresValidNull || n.valid_until === null)
      )
      .map((n) => n.resonance_score);

    return {
      rows: [
        {
          p5: percentileSorted(eligible, 0.05),
          p15: percentileSorted(eligible, 0.15),
          total: String(eligible.length),
        },
      ],
      rowCount: 1,
    };
  }

  // ── Phase 2 Tier 1: Delete ──
  if (
    /UPDATE memory_nodes mn SET status = 'deleted', updated_at = NOW\(\)/i.test(text)
  ) {
    const agentId = Number(params[0]);
    const deleteThreshold = Number(params[1]);
    const requiresValidNull = /\bmn\.valid_until IS NULL\b/i.test(text);
    const allowsGuardedP1 = /\bmn\.priority > 0\b/i.test(text);
    let count = 0;
    for (const n of mockNodes) {
      if (n.agent_id !== agentId || n.status !== "active") continue;
      if (requiresValidNull && n.valid_until !== null) continue;
      if (allowsGuardedP1) {
        if (n.priority <= 0) continue;
        if (
          !(
            n.priority > 1 ||
            (n.priority === 1 &&
              n.access_count === 0 &&
              n.created_at.getTime() < nowMs - 60 * DAY_MS)
          )
        ) {
          continue;
        }
      } else if (n.priority <= 1) {
        continue;
      }
      if (n.resonance_score >= deleteThreshold) continue;
      if (n.created_at.getTime() >= nowMs - 30 * DAY_MS) continue;
      if (isEmotionallyProtected(n.id, 0.5)) continue;
      n.status = "deleted";
      n.updated_at = new Date(nowMs);
      count++;
    }
    return { rows: [], rowCount: count };
  }

  // ── Phase 2 Tier 2: Archive ──
  if (
    /UPDATE memory_nodes mn SET status = 'archived', updated_at = NOW\(\)/i.test(text)
  ) {
    const agentId = Number(params[0]);
    const archiveThreshold = Number(params[1]);
    const requiresValidNull = /\bmn\.valid_until IS NULL\b/i.test(text);
    const allowsGuardedP1 = /\bmn\.priority > 0\b/i.test(text);
    let count = 0;
    for (const n of mockNodes) {
      if (n.agent_id !== agentId || n.status !== "active") continue;
      if (requiresValidNull && n.valid_until !== null) continue;
      if (allowsGuardedP1) {
        if (n.priority <= 0) continue;
        if (
          !(
            n.priority > 1 ||
            (n.priority === 1 &&
              n.access_count === 0 &&
              n.created_at.getTime() < nowMs - 30 * DAY_MS)
          )
        ) {
          continue;
        }
      } else if (n.priority <= 1) {
        continue;
      }
      if (n.resonance_score >= archiveThreshold) continue;
      if (n.created_at.getTime() >= nowMs - 14 * DAY_MS) continue;
      if (isEmotionallyProtected(n.id, 0.4)) continue;
      n.status = "archived";
      n.updated_at = new Date(nowMs);
      count++;
    }
    return { rows: [], rowCount: count };
  }

  // ── Phase 2 Tier 4: Prune old observations ──
  if (/source_type = 'observation'/i.test(text)) {
    const agentId = Number(params[0]);
    const requiresValidNull = /\bvalid_until IS NULL\b/i.test(text);
    let count = 0;
    for (const n of mockNodes) {
      if (n.agent_id !== agentId || n.status !== "active") continue;
      if (requiresValidNull && n.valid_until !== null) continue;
      if (n.source_type !== "observation") continue;
      if (n.created_at.getTime() >= nowMs - 7 * DAY_MS) continue;
      n.status = "deleted";
      n.updated_at = new Date(nowMs);
      count++;
    }
    return { rows: [], rowCount: count };
  }

  return { rows: [], rowCount: 0 };
}

jest.unstable_mockModule("../db/index.js", () => ({
  schema,
  initDatabase: jest.fn(async () => undefined),
  db: {
    execute: jest.fn(async (q: unknown) => routeSql(q)),
    insert: jest.fn(() => ({
      values: () => ({
        returning: async () => [{ id: 1 }],
      }),
    })),
    update: jest.fn(() => ({
      set: (values: Record<string, unknown>) => ({
        where: async () => {
          dreamLogUpdates.push(values);
        },
      }),
    })),
  },
}));

let computeNovelty: typeof import("../hippocampus/ca1-novelty.js").computeNovelty;
let runDreamCycle: typeof import("../dream/dream-cycle.js").runDreamCycle;

beforeAll(async () => {
  ({ computeNovelty } = await import("../hippocampus/ca1-novelty.js"));
  ({ runDreamCycle } = await import("../dream/dream-cycle.js"));
});

beforeEach(() => {
  nowMs = Date.parse("2026-12-06T12:00:00Z");
  executedCalls = [];
  mockNodes = [];
  mockValence = [];
  dreamLogUpdates = [];
  jest.spyOn(console, "error").mockImplementation(() => undefined);
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("Phase 2 priority de-inflation, cap guard, race prevention, and lineage filtering", () => {
  describe("CA1 novelty priority de-inflation", () => {
    it("does not promote basePriority on cold start (0 active neighbors) and filters valid_until IS NULL", async () => {
      // Only a superseded memory exists in DB; valid_until IS NULL must exclude it.
      const vec = makeVec(1024, 0);
      mockNodes = [
        makeNode(1, {
          embedding: vec,
          valid_until: "2026-12-01T00:00:00Z",
        }),
      ];

      const res = await computeNovelty(1, vec, dgEncode(vec), 2);

      expect(res.noveltyScore).toBe(0.8);
      expect(res.resonanceScore).toBeCloseTo(6.5, 5);
      expect(res.adjustedPriority).toBe(2);
      expect(executedCalls[0]?.sql).toMatch(/\bvalid_until IS NULL\b/i);
    });

    it("boosts resonance instead of priority for highly novel content against active neighbors", async () => {
      const existingVec = makeVec(1024, 0);
      const novelVec = makeVec(1024, 512); // orthogonal in dense space -> high mismatch
      mockNodes = [makeNode(10, { embedding: existingVec })];

      const res = await computeNovelty(1, novelVec, dgEncode(novelVec), 2);

      expect(res.noveltyScore).toBeGreaterThan(0.7);
      expect(res.resonanceScore).toBeCloseTo(8.0, 5);
      expect(res.adjustedPriority).toBe(2);
    });

    it("reduces resonance for redundant content while preserving basePriority", async () => {
      const vec = makeVec(1024, 7, 8);
      mockNodes = [makeNode(11, { embedding: vec })];

      const res = await computeNovelty(1, vec, dgEncode(vec), 3);

      expect(res.noveltyScore).toBeLessThanOrEqual(0.3);
      expect(res.resonanceScore).toBeCloseTo(3.0, 5);
      expect(res.adjustedPriority).toBe(3);
    });
  });

  describe("Dream cycle Phase 1b priority reconciliation & cap-guard race fix", () => {
    it("demotes stale low-resonance P1->P2 and P0->P1 while protecting emotionally salient and superseded nodes", async () => {
      mockNodes = [
        // Stale P1, low resonance, old (>=30d), access <= 1 -> should demote to P2
        makeNode(1, { priority: 1, resonance_score: 1.2, access_count: 1 }),
        // Emotionally salient P1 -> protected, stays P1
        makeNode(2, { priority: 1, resonance_score: 1.0, access_count: 0 }),
        // Very old P0 (>=60d), low resonance (<4.0), access 0 -> demote to P1
        makeNode(3, {
          priority: 0,
          resonance_score: 2.5,
          access_count: 0,
          created_at: new Date(nowMs - 75 * DAY_MS),
        }),
        // Superseded P1 -> MUST NOT be demoted or counted
        makeNode(4, {
          priority: 1,
          resonance_score: 0.5,
          access_count: 0,
          valid_until: "2026-11-20T00:00:00Z",
        }),
        // Healthy P2s to keep active P0+P1 <= 25% after Step 1 so cap guard does not trigger
        ...Array.from({ length: 8 }, (_, idx) =>
          makeNode(10 + idx, {
            priority: 2,
            resonance_score: 6.0 + idx * 0.2,
            access_count: 2,
          })
        ),
      ];
      mockValence = [{ memory_id: 2, decay_resistance: 0.8 }];

      const stats = await runDreamCycle(1, "resonance_only");

      expect(mockNodes.find((n) => n.id === 1)?.priority).toBe(2);
      expect(mockNodes.find((n) => n.id === 2)?.priority).toBe(1);
      expect(mockNodes.find((n) => n.id === 3)?.priority).toBe(1);
      expect(mockNodes.find((n) => n.id === 4)?.priority).toBe(1);
      expect(stats.phase1b_prioritiesReconciled).toBe(2);
    });

    it("enforces 25% P0+P1 cap guard and blocks immediate re-promotion within 5 minutes (32178e1)", async () => {
      // 8 active valid_until IS NULL nodes: 5 are P0/P1 (62.5% -> target ceil(0.25*8)=2, excess=3)
      // Plus 4 superseded P0/P1 nodes that must be ignored by cap guard counts.
      mockNodes = [
        // 1 P0 (protected from cap guard since cap guard only demotes P1)
        makeNode(1, { priority: 0, resonance_score: 9.0, access_count: 5 }),
        // 3 P1s with recent access & high access_count (would re-promote if 5-min guard were missing!)
        makeNode(2, {
          priority: 1,
          resonance_score: 2.5,
          access_count: 15,
          last_accessed_at: new Date(nowMs - 2 * 60 * 60 * 1000),
          created_at: new Date(nowMs - 5 * DAY_MS), // young, so Step 1 won't demote it
        }),
        makeNode(3, {
          priority: 1,
          resonance_score: 2.8,
          access_count: 12,
          last_accessed_at: new Date(nowMs - 3 * 60 * 60 * 1000),
          created_at: new Date(nowMs - 5 * DAY_MS),
        }),
        makeNode(4, {
          priority: 1,
          resonance_score: 3.0,
          access_count: 11,
          last_accessed_at: new Date(nowMs - 4 * 60 * 60 * 1000),
          created_at: new Date(nowMs - 5 * DAY_MS),
        }),
        // 1 highest-resonance P1 (kept by cap guard)
        makeNode(5, {
          priority: 1,
          resonance_score: 8.5,
          access_count: 10,
          created_at: new Date(nowMs - 5 * DAY_MS),
        }),
        // 3 P2s (P25 of active resonance [2.5,2.8,3.0,8.5,9.0,9.7,9.8,9.9] is 2.95 -> promoteThreshold = 5.90):
        // - id=6: genuinely active P2 updated 2 hours ago, access_count=12, last_accessed 2h ago, high resonance -> re-promoted
        // - id=7: search-bumped P2 with access_count=7 (<10) -> must NOT re-promote
        // - id=8: stale-access P2 with last_accessed 3 days ago -> must NOT re-promote
        makeNode(6, {
          priority: 2,
          resonance_score: 9.8,
          access_count: 12,
          last_accessed_at: new Date(nowMs - 2 * 60 * 60 * 1000),
          updated_at: new Date(nowMs - 2 * 60 * 60 * 1000),
        }),
        makeNode(7, {
          priority: 2,
          resonance_score: 9.9,
          access_count: 7,
          last_accessed_at: new Date(nowMs - 2 * 60 * 60 * 1000),
          updated_at: new Date(nowMs - 2 * 60 * 60 * 1000),
        }),
        makeNode(8, {
          priority: 2,
          resonance_score: 9.7,
          access_count: 20,
          last_accessed_at: new Date(nowMs - 3 * DAY_MS),
          updated_at: new Date(nowMs - 2 * 60 * 60 * 1000),
        }),
        // Superseded P0/P1 nodes (valid_until IS NOT NULL) must not distort cap math
        makeNode(90, { priority: 1, resonance_score: 1.0, valid_until: "2026-11-01T00:00:00Z" }),
        makeNode(91, { priority: 1, resonance_score: 1.0, valid_until: "2026-11-02T00:00:00Z" }),
        makeNode(92, { priority: 0, resonance_score: 1.0, valid_until: "2026-11-03T00:00:00Z" }),
      ];

      const stats = await runDreamCycle(1, "pruning_only");

      // Cap guard demoted the 3 least-resonant P1s (ids 2, 3, 4) -> they MUST stay P2 (5-min race fix)
      expect(mockNodes.find((n) => n.id === 2)?.priority).toBe(2);
      expect(mockNodes.find((n) => n.id === 3)?.priority).toBe(2);
      expect(mockNodes.find((n) => n.id === 4)?.priority).toBe(2);
      // Highest-resonance P1 and P0 remained P1/P0
      expect(mockNodes.find((n) => n.id === 1)?.priority).toBe(0);
      expect(mockNodes.find((n) => n.id === 5)?.priority).toBe(1);
      // Genuinely active P2 (id 6, updated 2h ago) was re-promoted, while id 7 (access<10) and id 8 (>1d) stayed P2
      expect(mockNodes.find((n) => n.id === 6)?.priority).toBe(1);
      expect(mockNodes.find((n) => n.id === 7)?.priority).toBe(2);
      expect(mockNodes.find((n) => n.id === 8)?.priority).toBe(2);
      // Superseded nodes untouched
      expect(mockNodes.find((n) => n.id === 90)?.priority).toBe(1);
      expect(stats.phase1b_prioritiesReconciled).toBe(3);
    });
  });

  describe("Phase 2 forgetting/demotion pruning path", () => {
    it("allows pruning of dead former/never-accessed P1s while protecting P0, salient, and superseded rows", async () => {
      mockNodes = [
        // P0 <60d old stays P0 through Phase 1b and is structurally protected in Phase 2
        makeNode(1, {
          priority: 0,
          resonance_score: 0.1,
          access_count: 0,
          created_at: new Date(nowMs - 45 * DAY_MS),
        }),
        // Dead P0 (>60d, access=0, bottom resonance): Phase 1b demotes P0->P1, then Phase 2's
        // guarded P1 branch (priority=1, access=0, >60d) deletes it
        makeNode(2, {
          priority: 0,
          resonance_score: 0.2,
          access_count: 0,
          created_at: new Date(nowMs - 70 * DAY_MS),
        }),
        // Moderately old P1 (>30d, <=60d, access=0, low resonance): Phase 1b demotes P1->P2, Phase 2 archives it
        makeNode(3, {
          priority: 1,
          resonance_score: 0.6,
          access_count: 0,
          created_at: new Date(nowMs - 40 * DAY_MS),
        }),
        // Superseded low-resonance P2 -> MUST NOT be deleted or archived
        makeNode(4, {
          priority: 2,
          resonance_score: 0.1,
          access_count: 0,
          created_at: new Date(nowMs - 90 * DAY_MS),
          valid_until: "2026-10-01T00:00:00Z",
        }),
        // Corpus filler so P5/P15 sit around 0.5 / 1.5
        ...Array.from({ length: 18 }, (_, i) =>
          makeNode(20 + i, {
            priority: 2,
            resonance_score: 2.5 + i * 0.4,
            access_count: 2,
            created_at: new Date(nowMs - 5 * DAY_MS),
          })
        ),
      ];

      const stats = await runDreamCycle(1, "pruning_only");

      expect(mockNodes.find((n) => n.id === 1)?.status).toBe("active");
      expect(mockNodes.find((n) => n.id === 1)?.priority).toBe(0);
      expect(mockNodes.find((n) => n.id === 2)?.status).toBe("deleted");
      expect(mockNodes.find((n) => n.id === 3)?.status).toBe("archived");
      expect(mockNodes.find((n) => n.id === 4)?.status).toBe("active");
      expect(stats.phase1b_prioritiesReconciled).toBe(2);
      expect(stats.phase2_memoriesDeleted).toBe(1);
      expect(stats.phase2_memoriesArchived).toBe(1);
    });
  });

  describe("SQL lineage invariant & stdio safety", () => {
    it("enforces valid_until IS NULL on every memory_nodes query in runDreamCycle and avoids console.log", async () => {
      const logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
      mockNodes = [makeNode(1, { priority: 2, resonance_score: 5.0 })];

      await runDreamCycle(1, "full");

      const memoryNodeQueries = executedCalls.filter((c) =>
        /\bmemory_nodes\b/i.test(c.sql)
      );
      expect(memoryNodeQueries.length).toBeGreaterThanOrEqual(10);

      for (const call of memoryNodeQueries) {
        expect(call.sql).toMatch(/\bvalid_until IS NULL\b/i);
      }
      expect(logSpy).not.toHaveBeenCalled();
    });
  });
});
