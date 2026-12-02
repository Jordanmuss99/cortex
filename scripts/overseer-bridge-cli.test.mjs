import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { inspectBridgeExchange, parseJsonl, runBridgeExchange } from "./overseer-bridge-cli.mjs";

function makeTempFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-bridge-cli-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const exchangeDir = path.join(root, "cortex-exchange");
  const agentsRoot = path.join(root, "agents");
  fs.mkdirSync(exchangeDir, { recursive: true });
  fs.mkdirSync(agentsRoot, { recursive: true });
  return { root, exchangeDir, agentsRoot };
}

test("inbound dry-run classifies Overseer records, swarm episodes, echoes, priorities, and secrets without mutating disk", (t) => {
  const { exchangeDir, agentsRoot } = makeTempFixture(t);
  const inboundPath = path.join(exchangeDir, "overseer-export.jsonl");
  const lines = [
    JSON.stringify({
      project: "overseer",
      agent: "builder-1",
      provenance: "overseer",
      source_type: "note",
      priority: 2,
      content: "Overseer routing note approved.",
    }),
    JSON.stringify({
      project: "overseer",
      agent: "studio-1",
      provenance: "overseer",
      source_type: "swarm_episode",
      priority: 2,
      content: "Swarm episode [done]: updated Studio widget validation.",
    }),
    JSON.stringify({
      project: "overseer",
      agent: "echo-agent",
      provenance: "cortex",
      priority: 2,
      content: "Echo back from Cortex.",
    }),
    JSON.stringify({
      project: "overseer",
      agent: "rule-agent",
      provenance: "overseer",
      priority: 0,
      content: "Standing P0 rule should stay local.",
    }),
    JSON.stringify({
      project: "overseer",
      agent: "tag-agent",
      provenance: "overseer",
      priority: 2,
      tags: ["always_follow"],
      content: "Pinned always_follow note.",
    }),
    JSON.stringify({
      project: "overseer",
      agent: "leak-agent",
      provenance: "overseer",
      priority: 2,
      content: "Do not export tok ghp_1234567890abcdefghij",
    }),
    JSON.stringify({
      project: "overseer",
      agent: "file-agent",
      provenance: "overseer",
      priority: 2,
      source: "C:/ProgramData/Overseer/secrets.toml",
      content: "Path leaks secret filename.",
    }),
    "{not-valid-json",
  ];
  fs.writeFileSync(inboundPath, `${lines.join("\n")}\n`, "utf8");

  const report = inspectBridgeExchange({ exchangeDir, agentsRoot });
  assert.equal(report.mode, "dry_run");
  assert.equal(report.inbound.exists, true);
  assert.equal(report.inbound.read, 7);
  assert.equal(report.inbound.invalidJson, 1);
  assert.equal(report.inbound.eligible, 2);
  assert.equal(report.inbound.swarmEpisodes, 1);
  assert.equal(report.inbound.skippedEcho, 1);
  assert.equal(report.inbound.rejectedPriority, 2);
  assert.equal(report.inbound.rejectedSecret, 2);
  assert.deepEqual(report.inbound.projects, ["overseer"]);
  assert.deepEqual(report.inbound.agents, ["builder-1", "studio-1"]);
  assert.equal(fs.existsSync(path.join(exchangeDir, "cortex-export.jsonl")), false);
});

test("outbound dry-run vs apply exports valid active CortexEngram JSONL and filters suppressed nodes", (t) => {
  const { exchangeDir, agentsRoot } = makeTempFixture(t);
  const runtimeDir = path.join(agentsRoot, "overseer-abc12345", "runtime");
  fs.mkdirSync(runtimeDir, { recursive: true });

  const nodes = [
    {
      id: 101,
      source: "workspace/decision.md",
      content: "Keep Cortex and AgentBridge separated cleanly.",
      createdMs: 1764600000000,
      priority: 1,
      resonance: 8.5,
      status: "active",
      valid_from: "2026-12-01T00:00:00.000Z",
      valid_until: null,
    },
    {
      id: 102,
      source: "workspace/old.md",
      content: "Superseded draft that must be excluded.",
      createdMs: 1764600000100,
      priority: 2,
      resonance: 5.0,
      status: "active",
      valid_until: null,
    },
    {
      id: 103,
      source: "overseer:import",
      content: "Imported from Overseer; must skip echo.",
      createdMs: 1764600000200,
      priority: 2,
      resonance: 6.0,
      status: "active",
    },
    {
      id: 104,
      source: "iron-laws/p0.md",
      content: "Local P0 invariant.",
      createdMs: 1764600000300,
      priority: 0,
      resonance: 9.0,
      status: "active",
    },
    {
      id: 105,
      source: "config/.env",
      content: "Credential file reference must not export.",
      createdMs: 1764600000400,
      priority: 2,
      resonance: 5.0,
      status: "active",
    },
  ];
  fs.writeFileSync(path.join(runtimeDir, "cortex-nodes.json"), JSON.stringify(nodes), "utf8");
  fs.writeFileSync(
    path.join(runtimeDir, "cortex-artifacts.json"),
    JSON.stringify([{ artifactId: 1, memoryId: 102 }]),
    "utf8",
  );

  const dry = runBridgeExchange({ exchangeDir, agentsRoot, project: "overseer", apply: false });
  assert.equal(dry.mode, "dry_run");
  assert.equal(dry.outbound.agentsScanned, 1);
  assert.equal(dry.outbound.nodesScanned, 5);
  assert.equal(dry.outbound.eligible, 1);
  assert.equal(dry.outbound.skippedSuperseded, 1);
  assert.equal(dry.outbound.skippedEcho, 1);
  assert.equal(dry.outbound.rejectedPriority, 1);
  assert.equal(dry.outbound.rejectedSecret, 1);
  assert.equal(dry.outbound.wroteFile, false);
  assert.equal(dry.outbound.readyForApply, true);
  assert.equal(fs.existsSync(path.join(exchangeDir, "cortex-export.jsonl")), false);

  const applied = runBridgeExchange({ exchangeDir, agentsRoot, project: "overseer", apply: true });
  assert.equal(applied.mode, "apply");
  assert.equal(applied.outbound.wroteFile, true);
  assert.ok(applied.outbound.wroteBytes > 0);
  const outPath = path.join(exchangeDir, "cortex-export.jsonl");
  assert.equal(fs.existsSync(outPath), true);

  const { records, invalidJson } = parseJsonl(fs.readFileSync(outPath, "utf8"));
  assert.equal(invalidJson, 0);
  assert.equal(records.length, 1);
  assert.equal(records[0].project, "overseer");
  assert.equal(records[0].agent, "overseer-abc12345");
  assert.equal(records[0].provenance, "cortex");
  assert.equal(records[0].cortex_id, "101");
  assert.equal(records[0].external_id, "cortex:omo:overseer-abc12345:101");
  assert.equal(records[0].priority, 1);
  assert.equal(records[0].resonance, 0.85);
  assert.equal(records[0].status, "active");
  assert.match(records[0].content_sha, /^[0-9a-f]{64}$/);
});

test("auto project inference maps OmO agent slugs to Overseer project IDs when --project is omitted", (t) => {
  const { exchangeDir, agentsRoot } = makeTempFixture(t);
  const samples = [
    ["lucid-salk-7cfd8649", "Deadlock coordinate invariance note."],
    ["spaces-project-tracker-ce94d6b8", "Spaces API route note."],
    ["tools-41d5763e", "Tooling workflow memory."],
  ];
  for (const [slug, content] of samples) {
    const dir = path.join(agentsRoot, slug, "runtime");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "cortex-nodes.json"),
      JSON.stringify([{ id: 1, source: "note.md", content, priority: 2, resonance: 6.0, status: "active" }]),
      "utf8",
    );
  }
  const report = runBridgeExchange({ exchangeDir, agentsRoot, apply: false, includeRecords: true });
  assert.equal(report.outbound.eligible, 3);
  assert.deepEqual(report.outbound.byProject, {
    "deadlock-ai": 1,
    "spaces-project-tracker": 1,
    tooling: 1,
  });
  assert.deepEqual(
    report.records.map((r) => [r.agent, r.project]),
    [
      ["lucid-salk-7cfd8649", "deadlock-ai"],
      ["spaces-project-tracker-ce94d6b8", "spaces-project-tracker"],
      ["tools-41d5763e", "tooling"],
    ],
  );
});
