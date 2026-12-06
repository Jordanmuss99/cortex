import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
import {
  assertApplyGuardrails,
  buildReconsolidationPlan,
  formatReconsolidationSummary,
  MAX_APPLY_BATCH_LIMIT,
  parseReconsolidateArgs,
  runReconsolidationWorkflow,
} from "./reconsolidate-dupes.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CLI_PATH = path.join(__dirname, "reconsolidate-dupes.mjs");

async function startMockServer(t, handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const addr = server.address();
  return `http://127.0.0.1:${addr.port}`;
}

test("parseReconsolidateArgs defaults strictly to dry-run and parses flags", () => {
  const defaults = parseReconsolidateArgs([]);
  assert.equal(defaults.apply, false);
  assert.equal(defaults.confirm, false);
  assert.equal(defaults.threshold, 0.88);
  assert.equal(defaults.fetchLimit, 100);

  const custom = parseReconsolidateArgs([
    "--apply",
    "--confirm",
    "--agent",
    "tools-41d5763e",
    "--limit",
    "5",
    "--threshold",
    "0.92",
    "--json",
  ]);
  assert.equal(custom.apply, true);
  assert.equal(custom.confirm, true);
  assert.equal(custom.agent, "tools-41d5763e");
  assert.equal(custom.limit, 5);
  assert.equal(custom.threshold, 0.92);
  assert.equal(custom.json, true);
});

test("assertApplyGuardrails blocks --apply without --confirm, bounded --limit, and --agent scope", () => {
  assert.throws(
    () => assertApplyGuardrails({ apply: true, confirm: false, limit: 5, agent: "tools-41d5763e" }),
    /--confirm/,
  );
  assert.throws(
    () => assertApplyGuardrails({ apply: true, confirm: true, agent: "tools-41d5763e" }),
    /--limit/,
  );
  assert.throws(
    () => assertApplyGuardrails({ apply: true, confirm: true, limit: MAX_APPLY_BATCH_LIMIT + 1, agent: "tools-41d5763e" }),
    /--limit/,
  );
  assert.throws(
    () => assertApplyGuardrails({ apply: true, confirm: true, limit: 5 }),
    /--agent/,
  );
  assert.doesNotThrow(() =>
    assertApplyGuardrails({ apply: true, confirm: true, limit: 5, agent: "tools-41d5763e" }),
  );
  assert.doesNotThrow(() =>
    assertApplyGuardrails({ apply: true, confirm: true, limit: 5, allAgents: true }),
  );
});

test("buildReconsolidationPlan resolves merge conflicts deterministically and builds workspace/project breakdowns", () => {
  const plan = buildReconsolidationPlan([
    {
      workspace: "tools-41d5763e",
      leftId: 16,
      rightId: 20,
      dgSimilarity: 0.993,
      leftPriority: 1,
      rightPriority: 1,
      recommendedKeepId: 20,
      recommendedMergeId: 16,
      reason: "dg_similarity>=0.88",
    },
    {
      // Duplicate merge target 16 should be skipped deterministically
      workspace: "tools-41d5763e",
      leftId: 16,
      rightId: 21,
      dgSimilarity: 0.94,
      leftPriority: 1,
      rightPriority: 1,
      recommendedKeepId: 21,
      recommendedMergeId: 16,
      reason: "dg_similarity>=0.88",
    },
    {
      // Conflict: trying to merge #20 which was already kept above
      workspace: "tools-41d5763e",
      leftId: 20,
      rightId: 25,
      dgSimilarity: 0.91,
      leftPriority: 1,
      rightPriority: 1,
      recommendedKeepId: 25,
      recommendedMergeId: 20,
      reason: "dg_similarity>=0.88",
    },
    {
      workspace: "xcl-ee7bd35b",
      leftId: 3,
      rightId: 9,
      dgSimilarity: 0.92,
      leftPriority: 2,
      rightPriority: 1,
      recommendedKeepId: 9,
      recommendedMergeId: 3,
      reason: "dg_similarity>=0.88",
    },
  ]);

  assert.equal(plan.totalCandidates, 4);
  assert.equal(plan.totalPlanned, 2);
  assert.equal(plan.shown, 2);
  assert.deepEqual(plan.byWorkspace, { "tools-41d5763e": 1, "xcl-ee7bd35b": 1 });
  assert.deepEqual(plan.byProject, { tooling: 1, xcl: 1 });
  assert.equal(plan.actions[0].enrolledProject, true);
  assert.equal(plan.actions[1].enrolledProject, false);
  assert.equal(plan.skippedConflicts.length, 2);
  assert.deepEqual(
    plan.skippedConflicts.map((c) => c.reason),
    ["duplicate_merge_target", "keep_merge_conflict"],
  );
});

test("dry-run queries /api/v1/reconsolidate/candidates without mutating or leaking raw content", async (t) => {
  const requests = [];
  const baseUrl = await startMockServer(t, (req, res) => {
    requests.push(`${req.method} ${req.url}`);
    if (req.method === "GET" && req.url.startsWith("/api/v1/reconsolidate/candidates")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          readOnly: true,
          threshold: 0.88,
          totalCandidates: 2,
          shown: 2,
          byWorkspace: { "cortex-5d90bf04": 1, "simsonline-omo-wave13-seal-a004fc3e": 1 },
          candidates: [
            {
              workspace: "cortex-5d90bf04",
              leftId: 73,
              rightId: 98,
              dgSimilarity: 0.991,
              leftPriority: 1,
              rightPriority: 1,
              recommendedKeepId: 98,
              recommendedMergeId: 73,
              reason: "dg_similarity>=0.88",
            },
            {
              workspace: "simsonline-omo-wave13-seal-a004fc3e",
              leftId: 39,
              rightId: 92,
              dgSimilarity: 0.999,
              leftPriority: 1,
              rightPriority: 1,
              recommendedKeepId: 92,
              recommendedMergeId: 39,
              reason: "dg_similarity>=0.88",
            },
          ],
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const { stdout } = await execFileAsync(
    process.execPath,
    [CLI_PATH, "--dry-run", "--cortex-url", baseUrl],
    { encoding: "utf8" },
  );
  assert.match(stdout, /dry_run/);
  assert.match(stdout, /cortex-5d90bf04=1/);
  assert.match(stdout, /keep=#98\(P1\) <- merge\/supersede=#73\(P1\)/);
  assert.deepEqual(requests, ["GET /api/v1/reconsolidate/candidates?threshold=0.88&limit=100"]);
});

test("bounded --apply with --confirm, --agent, and --limit posts reconsolidate updates without logging content", async (t) => {
  const posted = [];
  const canarySecret = "SECRET_MEMORY_TEXT_MUST_NOT_APPEAR_IN_REPORT";
  const baseUrl = await startMockServer(t, async (req, res) => {
    if (req.method === "GET" && req.url.startsWith("/api/v1/reconsolidate/candidates")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          readOnly: true,
          threshold: 0.88,
          totalCandidates: 2,
          shown: 2,
          byWorkspace: { "tools-41d5763e": 2 },
          candidates: [
            {
              workspace: "tools-41d5763e",
              leftId: 16,
              rightId: 20,
              dgSimilarity: 0.993,
              leftPriority: 1,
              rightPriority: 1,
              recommendedKeepId: 20,
              recommendedMergeId: 16,
              reason: "dg_similarity>=0.88",
            },
            {
              workspace: "tools-41d5763e",
              leftId: 15,
              rightId: 21,
              dgSimilarity: 0.952,
              leftPriority: 1,
              rightPriority: 1,
              recommendedKeepId: 21,
              recommendedMergeId: 15,
              reason: "dg_similarity>=0.88",
            },
          ],
        }),
      );
      return;
    }

    if (req.method === "GET" && req.url.startsWith("/api/v1/graph")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          nodes: [
            { numericId: 20, content: `${canarySecret} authoritative keep node 20` },
            { numericId: 21, content: `${canarySecret} authoritative keep node 21` },
          ],
        }),
      );
      return;
    }

    if (req.method === "POST" && req.url === "/api/v1/reconsolidate") {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      posted.push(body);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          agentId: body.agentId,
          status: "refused_duplicate",
          previousId: body.memoryId,
          supersededId: body.memoryId,
          artifactId: 7,
        }),
      );
      return;
    }

    res.writeHead(404);
    res.end();
  });

  const report = await runReconsolidationWorkflow({
    apply: true,
    confirm: true,
    agent: "tools-41d5763e",
    limit: 1,
    cortexUrl: baseUrl,
    apiToken: "secret-bearer-token-xyz",
  });

  assert.equal(report.mode, "apply");
  assert.equal(report.shown, 1);
  assert.equal(report.truncatedByLimit, true);
  assert.equal(posted.length, 1);
  assert.deepEqual(posted[0], {
    agentId: "tools-41d5763e",
    memoryId: 16,
    content: `${canarySecret} authoritative keep node 20`,
  });
  assert.equal(report.appliedSummary.attempted, 1);
  assert.equal(report.appliedSummary.supersededDuplicate, 1);
  assert.equal(report.appliedSummary.failed, 0);

  const summary = formatReconsolidationSummary(report);
  const serialized = JSON.stringify(report) + "\n" + summary;
  assert.doesNotMatch(serialized, /SECRET_MEMORY_TEXT/);
  assert.doesNotMatch(serialized, /secret-bearer-token-xyz/);
});
