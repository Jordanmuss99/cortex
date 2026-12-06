import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { join } from "path";
import * as schema from "../db/schema.js";

type CapturedSqlCall = { sql: string; params: unknown[] };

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

function parseIntArrayLiteral(text: string, pattern: RegExp): number[] {
  const m = text.match(pattern);
  if (!m || !m[1].trim()) return [];
  return m[1]
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n));
}

function parseRealArrayLiteral(text: string, pattern: RegExp): number[] {
  const m = text.match(pattern);
  if (!m || !m[1].trim()) return [];
  return m[1]
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n));
}

interface MockMemoryNode {
  id: number;
  agent_id: number;
  status: string;
  valid_until: string | null;
}

interface MockHippocampalCode {
  memory_id: number;
  agent_id: number;
  sparse_indices: number[];
  sparse_values: number[];
}

interface MockSynapse {
  memory_a: number;
  memory_b: number;
  connection_strength: number;
}

let sqlCalls: CapturedSqlCall[] = [];
let mockNodes: MockMemoryNode[] = [];
let mockCodes: MockHippocampalCode[] = [];
let mockSynapses: MockSynapse[] = [];
let mockProcRow: { last_created: string | Date | null; ms_since_last_proc: string | number | null } | undefined;
let insertedDiagnostics: Array<Record<string, unknown>> = [];

const MOCK_WIN_HOMEDIR = "C:\\Users\\win-tester";
const accessedPaths: string[] = [];
const readFilePaths: string[] = [];

function sqlRouter(query: unknown): { rows: unknown[]; rowCount: number } {
  const params: unknown[] = [];
  const text = renderQuery(query, params).replace(/\s+/g, " ").trim();
  sqlCalls.push({ sql: text, params });

  // 1. CA3 initial sparse overlap query (`findSparseOverlapMatches`)
  if (/FROM hippocampal_codes hc/i.test(text) && /overlap_scores/i.test(text)) {
    const agentId = Number(params[0]);
    const topN = Number(params[params.length - 1] ?? 20);
    const qIndices = parseIntArrayLiteral(text, /unnest\(ARRAY\[([\d,\s]*)\]::int\[\]\)/i);
    const qValues = parseRealArrayLiteral(text, /unnest\(ARRAY\[([\d.,\s+-eE]*)\]::real\[\]\)/i);
    const qMap = new Map<number, number>();
    qIndices.forEach((idx, i) => qMap.set(idx, qValues[i] ?? 0.05));

    const requiresValidUntilNull = /mn\.valid_until IS NULL/i.test(text);
    const requiresActiveStatus = /mn\.status = 'active'/i.test(text);

    const rows = mockCodes
      .filter((hc) => {
        if (hc.agent_id !== agentId) return false;
        const node = mockNodes.find((n) => n.id === hc.memory_id);
        if (!node || node.agent_id !== agentId) return false;
        if (requiresActiveStatus && node.status !== "active") return false;
        if (requiresValidUntilNull && node.valid_until !== null) return false;
        return true;
      })
      .map((hc) => {
        let score = 0;
        hc.sparse_indices.forEach((idx, i) => {
          const qv = qMap.get(idx);
          if (qv !== undefined) {
            score += Math.min(qv, hc.sparse_values[i] ?? 0.05);
          }
        });
        return { memory_id: hc.memory_id, overlap_score: score };
      })
      .filter((r) => r.overlap_score > 0)
      .sort((a, b) => b.overlap_score - a.overlap_score)
      .slice(0, topN);

    return { rows, rowCount: rows.length };
  }

  // 2. CA3 batched neighbor overlap query (`computeBatchOverlap`)
  if (/SELECT hc\.memory_id,\s*hc\.sparse_indices,\s*hc\.sparse_values\s+FROM hippocampal_codes hc/i.test(text)) {
    const requestedIds = new Set(parseIntArrayLiteral(text, /hc\.memory_id = ANY\(ARRAY\[([\d,\s]*)\]::int\[\]\)/i));
    const hcAgentId = Number(params[0]);
    const mnAgentId = Number(params[1]);
    const joinsMemoryNodes = /JOIN memory_nodes mn ON mn\.id = hc\.memory_id/i.test(text);
    const requiresValidUntilNull = /mn\.valid_until IS NULL/i.test(text);
    const requiresActiveStatus = /mn\.status = 'active'/i.test(text);

    const rows = mockCodes
      .filter((hc) => {
        if (!requestedIds.has(hc.memory_id)) return false;
        if (hc.agent_id !== hcAgentId) return false;
        if (joinsMemoryNodes) {
          const node = mockNodes.find((n) => n.id === hc.memory_id);
          if (!node || node.agent_id !== mnAgentId) return false;
          if (requiresActiveStatus && node.status !== "active") return false;
          if (requiresValidUntilNull && node.valid_until !== null) return false;
        }
        return true;
      })
      .map((hc) => ({
        memory_id: hc.memory_id,
        sparse_indices: hc.sparse_indices,
        sparse_values: hc.sparse_values,
      }));

    return { rows, rowCount: rows.length };
  }

  // 3. CA3 synapse graph lookup (`loadSynapseGraph`)
  if (/FROM memory_synapses ms/i.test(text)) {
    const frontierIds = new Set(parseIntArrayLiteral(text, /ARRAY\[([\d,\s]*)\]::int\[\]/i));
    const minStrength = Number(params[0] ?? 0.15);
    const agentId = Number(params[1]);
    const requiresValidUntilNull = /mn_a\.valid_until IS NULL/i.test(text) && /mn_b\.valid_until IS NULL/i.test(text);

    const isAllowed = (id: number): boolean => {
      const node = mockNodes.find((n) => n.id === id);
      if (!node || node.agent_id !== agentId || node.status !== "active") return false;
      if (requiresValidUntilNull && node.valid_until !== null) return false;
      return true;
    };

    const rows = mockSynapses.filter(
      (s) =>
        (frontierIds.has(s.memory_a) || frontierIds.has(s.memory_b)) &&
        s.connection_strength >= minStrength &&
        isAllowed(s.memory_a) &&
        isAllowed(s.memory_b)
    );
    return { rows, rowCount: rows.length };
  }

  // 4. Self-check cognitive integrity queries
  if (/FROM memory_nodes mn/i.test(text) && /COUNT\(\*\)/i.test(text)) {
    return { rows: [{ cnt: "0" }], rowCount: 1 };
  }
  if (/AVG\(ms\.connection_strength\)/i.test(text)) {
    return { rows: [{ avg_strength: "0.65" }], rowCount: 1 };
  }
  if (/FROM procedural_memories/i.test(text)) {
    return mockProcRow ? { rows: [mockProcRow], rowCount: 1 } : { rows: [], rowCount: 0 };
  }

  return { rows: [], rowCount: 0 };
}

const actualOs = await import("os");
const actualFsPromises = await import("fs/promises");

jest.unstable_mockModule("os", () => ({
  ...actualOs,
  default: { ...actualOs, homedir: () => MOCK_WIN_HOMEDIR },
  homedir: () => MOCK_WIN_HOMEDIR,
}));

jest.unstable_mockModule("fs/promises", () => ({
  ...actualFsPromises,
  access: jest.fn(async (p: string) => {
    accessedPaths.push(String(p));
    throw new Error("ENOENT");
  }),
  readFile: jest.fn(async (p: string) => {
    const filePath = String(p);
    readFilePaths.push(filePath);
    if (filePath.endsWith("jobs.json")) {
      return JSON.stringify({ jobs: [] });
    }
    if (filePath.endsWith("openclaw.json")) {
      return JSON.stringify({ channels: {} });
    }
    throw new Error("ENOENT");
  }),
}));

jest.unstable_mockModule("../db/index.js", () => ({
  schema,
  db: {
    execute: jest.fn(async (q: unknown) => sqlRouter(q)),
    select: jest.fn(() => ({
      from: () => ({
        where: () => ({
          orderBy: () => ({
            limit: async () => [],
          }),
        }),
      }),
    })),
    insert: jest.fn(() => ({
      values: async (vals: Record<string, unknown>) => {
        insertedDiagnostics.push(vals);
        return [];
      },
    })),
  },
}));

let dgEncode: typeof import("../hippocampus/dentate-gyrus.js").dgEncode;
let sparseOverlap: typeof import("../hippocampus/dentate-gyrus.js").sparseOverlap;
let DG_CONFIG: typeof import("../hippocampus/dentate-gyrus.js").DG_CONFIG;
let patternComplete: typeof import("../hippocampus/ca3-pattern-completion.js").patternComplete;
let runSelfCheck: typeof import("../proprioception/self-check.js").runSelfCheck;

const savedHome = process.env.HOME;

beforeAll(async () => {
  delete process.env.HOME;
  ({ dgEncode, sparseOverlap, DG_CONFIG } = await import("../hippocampus/dentate-gyrus.js"));
  ({ patternComplete } = await import("../hippocampus/ca3-pattern-completion.js"));
  ({ runSelfCheck } = await import("../proprioception/self-check.js"));
});

afterAll(() => {
  if (savedHome === undefined) {
    delete process.env.HOME;
  } else {
    process.env.HOME = savedHome;
  }
});

beforeEach(() => {
  sqlCalls = [];
  mockNodes = [];
  mockCodes = [];
  mockSynapses = [];
  mockProcRow = { last_created: new Date().toISOString(), ms_since_last_proc: 60_000 };
  insertedDiagnostics = [];
  accessedPaths.length = 0;
  readFilePaths.length = 0;
});

function makeTestEmbedding(dim: number, seed: number): number[] {
  const vec = new Array<number>(dim);
  for (let i = 0; i < dim; i++) {
    vec[i] = Math.sin(seed * (i + 1) * 0.017 + 0.31) * 0.5;
  }
  return vec;
}

function referenceColumnMajorDgEncode(denseEmbedding: number[]) {
  const inputDim = denseEmbedding.length;
  const expandedDim = DG_CONFIG.EXPANDED_DIM;
  const seed =
    inputDim === DG_CONFIG.INPUT_DIM
      ? DG_CONFIG.SEED
      : (DG_CONFIG.SEED ^ Math.imul(inputDim, 0x9e3779b1)) >>> 0;

  let s = seed | 0;
  const rng = () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  const W = new Float32Array(inputDim * expandedDim);
  const scale = 1.0 / Math.sqrt(inputDim);
  for (let i = 0; i < W.length; i += 2) {
    const u1 = rng();
    const u2 = rng();
    const r = Math.sqrt(-2.0 * Math.log(u1 || 1e-10));
    const theta = 2.0 * Math.PI * u2;
    W[i] = r * Math.cos(theta) * scale;
    if (i + 1 < W.length) W[i + 1] = r * Math.sin(theta) * scale;
  }

  const z = new Float32Array(expandedDim);
  for (let j = 0; j < expandedDim; j++) {
    let sum = 0;
    for (let i = 0; i < inputDim; i++) {
      sum += denseEmbedding[i] * W[i * expandedDim + j];
    }
    z[j] = sum;
  }

  const activations: Array<{ idx: number; val: number }> = [];
  for (let j = 0; j < expandedDim; j++) {
    if (z[j] > 0) activations.push({ idx: j, val: z[j] });
  }
  activations.sort((a, b) => b.val - a.val);
  const topK = activations.slice(0, DG_CONFIG.K);

  let normSq = 0;
  for (const entry of topK) normSq += entry.val * entry.val;
  const norm = Math.sqrt(normSq) || 1e-10;

  return {
    indices: topK.map((e) => e.idx),
    values: topK.map((e) => e.val / norm),
    dim: expandedDim,
  };
}

describe("Dentate Gyrus row-major perf parity & L2 cosine overlap", () => {
  it.each([768, 1024, 1536])(
    "matches column-major DG encoding for %id embeddings",
    (dim) => {
      const emb = makeTestEmbedding(dim, 123);
      const fastCode = dgEncode(emb);
      const refCode = referenceColumnMajorDgEncode(emb);

      expect(fastCode.dim).toBe(refCode.dim);
      expect(fastCode.indices).toEqual(refCode.indices);
      expect(fastCode.values.length).toBe(refCode.values.length);
      for (let i = 0; i < fastCode.values.length; i++) {
        expect(fastCode.values[i]).toBeCloseTo(refCode.values[i], 5);
      }
      expect(sparseOverlap(fastCode, refCode)).toBeCloseTo(1.0, 5);
    }
  );

  it("preserves L2 cosine sparseOverlap normalization in [0, 1]", () => {
    const code = dgEncode(makeTestEmbedding(1024, 77));
    expect(sparseOverlap(code, code)).toBeCloseTo(1.0, 6);

    const partial = {
      indices: code.indices.slice(0, 51),
      values: code.values.slice(0, 51),
      dim: code.dim,
    };
    const asym = sparseOverlap(partial, code);
    expect(asym).toBeGreaterThan(0);
    expect(asym).toBeLessThanOrEqual(1.0);
  });
});

describe("CA3 batched overlap & valid_until IS NULL preservation", () => {
  it("batches neighbor overlap queries per hop while enforcing valid_until IS NULL and 2-hop spread", async () => {
    const queryEmb = makeTestEmbedding(1024, 42);
    const querySparse = dgEncode(queryEmb);

    // Disjoint indices pool for 1-hop bridge with zero direct overlap
    const activeSet = new Set(querySparse.indices);
    const disjoint: number[] = [];
    for (let i = 0; i < 4096 && disjoint.length < 10; i++) {
      if (!activeSet.has(i)) disjoint.push(i);
    }

    mockNodes = [
      { id: 10, agent_id: 42, status: "active", valid_until: null }, // seed
      { id: 20, agent_id: 42, status: "active", valid_until: null }, // 1-hop active w/ overlap
      { id: 21, agent_id: 42, status: "active", valid_until: null }, // 1-hop active w/ overlap
      { id: 22, agent_id: 42, status: "active", valid_until: null }, // 1-hop bridge (disjoint)
      { id: 23, agent_id: 42, status: "active", valid_until: "2026-06-01T00:00:00Z" }, // superseded
      { id: 24, agent_id: 99, status: "active", valid_until: null }, // foreign agent
      { id: 30, agent_id: 42, status: "active", valid_until: null }, // 2-hop active target
      { id: 31, agent_id: 42, status: "active", valid_until: null }, // blocked behind superseded #23
    ];

    mockCodes = [
      {
        memory_id: 10,
        agent_id: 42,
        sparse_indices: querySparse.indices.slice(0, 40),
        sparse_values: querySparse.values.slice(0, 40),
      },
      // 1-hop neighbors with some shared sparse indices to prove batch overlap scoring works
      {
        memory_id: 20,
        agent_id: 42,
        sparse_indices: querySparse.indices.slice(50, 70),
        sparse_values: querySparse.values.slice(50, 70),
      },
      {
        memory_id: 21,
        agent_id: 42,
        sparse_indices: querySparse.indices.slice(80, 100),
        sparse_values: querySparse.values.slice(80, 100),
      },
      {
        memory_id: 22,
        agent_id: 42,
        sparse_indices: disjoint.slice(0, 2),
        sparse_values: [0.7, 0.7],
      },
      {
        memory_id: 23,
        agent_id: 42,
        sparse_indices: querySparse.indices.slice(100, 120),
        sparse_values: querySparse.values.slice(100, 120),
      },
      {
        memory_id: 24,
        agent_id: 99,
        sparse_indices: querySparse.indices.slice(120, 140),
        sparse_values: querySparse.values.slice(120, 140),
      },
      {
        memory_id: 30,
        agent_id: 42,
        sparse_indices: querySparse.indices.slice(140, 155),
        sparse_values: querySparse.values.slice(140, 155),
      },
      {
        memory_id: 31,
        agent_id: 42,
        sparse_indices: querySparse.indices.slice(155, 175),
        sparse_values: querySparse.values.slice(155, 175),
      },
    ];

    // Prevent #20, #21, #30 from being picked in INITIAL_TOP_N by giving only #10 overlap above?
    // Wait: #20/#21/#30 share indices with querySparse so they WOULD be in INITIAL_TOP_N unless INITIAL_TOP_N is full.
    // Fill INITIAL_TOP_N (20) with higher-overlap active seeds so #20, #21, #22, #30 are only reached via hop expansion!
    for (let k = 0; k < 20; k++) {
      const seedId = 100 + k;
      mockNodes.push({ id: seedId, agent_id: 42, status: "active", valid_until: null });
      mockCodes.push({
        memory_id: seedId,
        agent_id: 42,
        sparse_indices: querySparse.indices.slice(0, 45),
        sparse_values: querySparse.values.slice(0, 45),
      });
    }

    mockSynapses = [
      // Hop 1 from #100 (top seed) to #20, #21, #22, #23 (superseded), #24 (foreign)
      { memory_a: 100, memory_b: 20, connection_strength: 0.8 },
      { memory_a: 100, memory_b: 21, connection_strength: 0.7 },
      { memory_a: 100, memory_b: 22, connection_strength: 0.8 },
      // Multi-path convergence from #101 onto #20 as well
      { memory_a: 101, memory_b: 20, connection_strength: 0.6 },
      { memory_a: 100, memory_b: 23, connection_strength: 0.95 },
      { memory_a: 100, memory_b: 24, connection_strength: 0.95 },
      // Hop 2 from #22 -> #30 (valid), and #23 -> #31 (blocked behind superseded #23)
      { memory_a: 22, memory_b: 30, connection_strength: 0.85 },
      { memory_a: 23, memory_b: 31, connection_strength: 0.95 },
    ];

    const results = await patternComplete(42, queryEmb, 30);
    const resultIds = results.map((r) => r.memoryId);

    // Active 1-hop (#20, #21, #22) and 2-hop (#30) nodes are recalled
    expect(resultIds).toContain(20);
    expect(resultIds).toContain(21);
    expect(resultIds).toContain(22);
    expect(resultIds).toContain(30);

    // Superseded #23, foreign #24, and blocked 2-hop #31 are excluded
    expect(resultIds).not.toContain(23);
    expect(resultIds).not.toContain(24);
    expect(resultIds).not.toContain(31);

    // #20 receives BOTH batched sparseOverlap (>0) AND multi-path synaptic spread (> #21's overlap alone)
    const hit20 = results.find((r) => r.memoryId === 20)!;
    const hit21 = results.find((r) => r.memoryId === 21)!;
    expect(hit20.activationScore).toBeGreaterThan(hit21.activationScore);

    // Verify batched overlap queries: 1 per hop (2 total for 2-hop expansion), NOT N+1 per neighbor,
    // and every query enforces valid_until IS NULL on memory_nodes.
    const batchOverlapCalls = sqlCalls.filter(
      (c) =>
        !/overlap_scores/i.test(c.sql) &&
        /SELECT hc\.memory_id,\s*hc\.sparse_indices,\s*hc\.sparse_values\s+FROM hippocampal_codes hc/i.test(c.sql) &&
        /hc\.memory_id = ANY\(/i.test(c.sql)
    );
    expect(batchOverlapCalls.length).toBe(2);
    expect(batchOverlapCalls[0].sql).toContain("ARRAY[20,21,22]::int[]");
    expect(batchOverlapCalls[1].sql).toContain("ARRAY[30]::int[]");
    for (const call of batchOverlapCalls) {
      expect(call.sql).toMatch(/JOIN memory_nodes mn ON mn\.id = hc\.memory_id/i);
      expect(call.sql).toMatch(/mn\.valid_until IS NULL/i);
      expect(call.sql).toMatch(/mn\.status = 'active'/i);
    }

    const hcQueries = sqlCalls.filter((c) => /FROM hippocampal_codes/i.test(c.sql));
    expect(hcQueries.length).toBeGreaterThanOrEqual(2);
    for (const call of hcQueries) {
      expect(call.sql).toMatch(/valid_until IS NULL/i);
    }
  });
});

describe("Proprioception self-check Windows os.homedir() & ms_since_last_proc", () => {
  it("resolves OPENCLAW_DIR via os.homedir() when process.env.HOME is unset", async () => {
    expect(process.env.HOME).toBeUndefined();

    await runSelfCheck(42);

    const expectedPrefix = join(MOCK_WIN_HOMEDIR, ".openclaw");
    expect(accessedPaths.length).toBeGreaterThan(0);
    for (const p of accessedPaths) {
      expect(p.startsWith(expectedPrefix)).toBe(true);
    }
    expect(readFilePaths).toContain(join(expectedPrefix, "cron", "jobs.json"));
    expect(readFilePaths).toContain(join(expectedPrefix, "openclaw.json"));
  });

  it("uses ms_since_last_proc to detect recent vs stalled procedural learning", async () => {
    // Recent procedural memory with Postgres timestamp lacking 'Z'
    mockProcRow = {
      last_created: "2026-12-06 08:30:00",
      ms_since_last_proc: 60_000,
    };
    const healthyRes = await runSelfCheck(42);
    expect(healthyRes.alerts).not.toContain(
      "Learning stall: no new procedural memories in 7+ days"
    );

    // Stale procedural memory (> 7 days)
    mockProcRow = {
      last_created: "2026-11-20 08:30:00",
      ms_since_last_proc: 10 * 24 * 60 * 60 * 1000,
    };
    const stalledRes = await runSelfCheck(42);
    expect(stalledRes.alerts).toContain(
      "Learning stall: no new procedural memories in 7+ days"
    );

    // Missing / null procedural memory row
    mockProcRow = { last_created: null, ms_since_last_proc: null };
    const nullRes = await runSelfCheck(42);
    expect(nullRes.alerts).toContain(
      "Learning stall: no new procedural memories in 7+ days"
    );
  });
});
