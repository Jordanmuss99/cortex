import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  assertAlignedOutboundWritePath,
  assertCortexOwnedWritePath,
  DEFAULT_INBOUND_STAGED_FILENAME,
  defaultExchangeDir,
  defaultSharedExchangeDir,
  inferProjectFromAgentSlug,
  inspectBridgeExchange,
  inspectInboundExchange,
  isAlignedOutboundWritePath,
  isCortexOwnedWritePath,
  parseJsonl,
  parseMemoryTomlCortexSync,
  runBridgeDoctor,
  runBridgeExchange,
  VALID_PROJECT_IDS,
  validateProjectId,
} from "./overseer-bridge-cli.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CLI_PATH = path.join(__dirname, "overseer-bridge-cli.mjs");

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
      project: "tooling",
      agent: "builder-1",
      provenance: "overseer",
      source_type: "note",
      priority: 2,
      content: "Overseer routing note approved.",
    }),
    JSON.stringify({
      project: "tooling",
      agent: "studio-1",
      provenance: "overseer",
      source_type: "swarm_episode",
      priority: 2,
      content: "Swarm episode [done]: updated Studio widget validation.",
    }),
    JSON.stringify({
      project: "tooling",
      agent: "echo-agent",
      provenance: "cortex",
      priority: 2,
      content: "Echo back from Cortex.",
    }),
    JSON.stringify({
      project: "tooling",
      agent: "rule-agent",
      provenance: "overseer",
      priority: 0,
      content: "Standing P0 rule should stay local.",
    }),
    JSON.stringify({
      project: "tooling",
      agent: "tag-agent",
      provenance: "overseer",
      priority: 2,
      tags: ["always_follow"],
      content: "Pinned always_follow note.",
    }),
    JSON.stringify({
      project: "tooling",
      agent: "leak-agent",
      provenance: "overseer",
      priority: 2,
      content: "Do not export tok ghp_1234567890abcdefghij",
    }),
    JSON.stringify({
      project: "tooling",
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
  assert.equal(report.dryRun, true);
  assert.equal(report.direction, "both");
  assert.equal(report.inbound.exists, true);
  assert.equal(report.inbound.read, 7);
  assert.equal(report.inbound.invalidJson, 1);
  assert.equal(report.inbound.eligible, 2);
  assert.equal(report.inbound.swarmEpisodes, 1);
  assert.equal(report.inbound.skippedEcho, 1);
  assert.equal(report.inbound.rejectedPriority, 2);
  assert.equal(report.inbound.rejectedSecret, 2);
  assert.equal(report.inbound.rejectedProject, 0);
  assert.deepEqual(report.inbound.projects, ["tooling"]);
  assert.deepEqual(report.inbound.agents, ["builder-1", "studio-1"]);
  assert.equal(fs.existsSync(path.join(exchangeDir, "cortex-export.jsonl")), false);
  assert.equal(fs.existsSync(path.join(exchangeDir, DEFAULT_INBOUND_STAGED_FILENAME)), false);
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

  const dry = runBridgeExchange({ exchangeDir, agentsRoot, project: "tooling", apply: false });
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

  const applied = runBridgeExchange({ exchangeDir, agentsRoot, project: "tooling", apply: true });
  assert.equal(applied.mode, "apply");
  assert.equal(applied.outbound.wroteFile, true);
  assert.ok(applied.outbound.wroteBytes > 0);
  const outPath = path.join(exchangeDir, "cortex-export.jsonl");
  assert.equal(fs.existsSync(outPath), true);

  const { records, invalidJson } = parseJsonl(fs.readFileSync(outPath, "utf8"));
  assert.equal(invalidJson, 0);
  assert.equal(records.length, 1);
  assert.equal(records[0].project, "tooling");
  assert.equal(records[0].agent, "overseer-abc12345");
  assert.equal(records[0].provenance, "cortex");
  assert.equal(records[0].cortex_id, "101");
  assert.equal(records[0].external_id, "cortex:omo:overseer-abc12345:101");
  assert.equal(records[0].priority, 1);
  assert.equal(records[0].resonance, 0.85);
  assert.equal(records[0].status, "active");
  assert.match(records[0].content_sha, /^[0-9a-f]{64}$/);
});

test("auto project inference maps OmO agent slugs to canonical Overseer project IDs and rejects unmapped slugs", (t) => {
  const { exchangeDir, agentsRoot } = makeTempFixture(t);
  const samples = [
    ["lucid-salk-7cfd8649", "Deadlock coordinate invariance note."],
    ["simsonline-dev-11223344", "SimsOnline lot cache note."],
    ["spaces-project-tracker-ce94d6b8", "Spaces API route note."],
    ["tools-41d5763e", "Tooling workflow memory."],
    ["xcl-ee7bd35b", "Unmapped workspace note should be rejected."],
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
  assert.equal(report.outbound.eligible, 4);
  assert.equal(report.outbound.rejectedProject, 1);
  assert.deepEqual(report.outbound.invalidProjects, ["xcl"]);
  assert.deepEqual(report.outbound.invalidProjectCounts, { xcl: 1 });
  assert.deepEqual(report.outbound.invalidProjectByAgent, { "xcl-ee7bd35b": { xcl: 1 } });
  assert.deepEqual(report.outbound.byProject, {
    "deadlock-ai": 1,
    simsonline: 1,
    "spaces-project-tracker": 1,
    tooling: 1,
  });
  assert.deepEqual(
    report.records.map((r) => [r.agent, r.project]),
    [
      ["lucid-salk-7cfd8649", "deadlock-ai"],
      ["simsonline-dev-11223344", "simsonline"],
      ["spaces-project-tracker-ce94d6b8", "spaces-project-tracker"],
      ["tools-41d5763e", "tooling"],
    ],
  );
  assert.equal(inferProjectFromAgentSlug("cortex-99aabbcc"), "tooling");
  assert.equal(inferProjectFromAgentSlug("overseer-00112233"), "tooling");
  assert.equal(inferProjectFromAgentSlug("deadlock-ai"), "deadlock-ai");
});

test("inbound mode validates canonical project IDs, blocks echo variants, deduplicates, and produces safe preview", (t) => {
  const { exchangeDir, agentsRoot } = makeTempFixture(t);
  const inboundPath = path.join(exchangeDir, "overseer-export.jsonl");
  const lines = [
    JSON.stringify({
      project: "deadlock-ai",
      agent: "architect",
      provenance: "overseer",
      priority: 1,
      confidence: 0.9,
      external_id: "ov:node:1",
      content: "Deadlock Lyapunov invariant stays bounded.",
    }),
    JSON.stringify({
      project: "simsonline",
      agent: "builder",
      provenance: "overseer:ruling",
      priority: 2,
      content: "SimsOnline roof mesh rebuilds on edit.",
    }),
    JSON.stringify({
      project: "spaces-project-tracker",
      agent: "reviewer",
      provenance: "overseer",
      source_type: "swarm_episode",
      priority: 2,
      content: "Swarm episode [done]: verified spaces API auth.",
    }),
    JSON.stringify({
      project: "tooling",
      agent: "lead",
      provenance: "overseer",
      priority: 3,
      content: "Cortex bridge dry-run defaults to read-only.",
    }),
    // Duplicate of ov:node:1
    JSON.stringify({
      project: "deadlock-ai",
      agent: "architect",
      provenance: "overseer",
      priority: 1,
      external_id: "ov:node:1",
      content: "Deadlock Lyapunov invariant stays bounded.",
    }),
    // Echo variants
    JSON.stringify({
      project: "tooling",
      agent: "echo-1",
      provenance: "cortex:omo",
      priority: 2,
      content: "Cortex prefixed provenance echo.",
    }),
    JSON.stringify({
      project: "tooling",
      agent: "echo-2",
      provenance: "overseer",
      tags: ["provenance:cortex"],
      priority: 2,
      content: "Tagged provenance:cortex echo.",
    }),
    JSON.stringify({
      project: "tooling",
      agent: "echo-3",
      provenance: "overseer",
      source: "cortex:omo:tools/42",
      priority: 2,
      content: "Cortex source prefix echo.",
    }),
    JSON.stringify({
      project: "tooling",
      agent: "echo-4",
      provenance: "overseer",
      external_id: "cortex:node:42",
      priority: 2,
      content: "Cortex external_id echo.",
    }),
    // Invalid / missing projects
    JSON.stringify({
      project: "overseer",
      agent: "legacy-proj",
      provenance: "overseer",
      priority: 2,
      content: "Legacy project name overseer must be rejected in favor of tooling.",
    }),
    JSON.stringify({
      project: "unknown-project",
      agent: "bad-proj",
      provenance: "overseer",
      priority: 2,
      content: "Unknown project must be rejected.",
    }),
    JSON.stringify({
      agent: "missing-proj",
      provenance: "overseer",
      priority: 2,
      content: "Missing project ID must be rejected.",
    }),
    // Superseded record
    JSON.stringify({
      project: "tooling",
      agent: "old-agent",
      provenance: "overseer",
      status: "superseded",
      priority: 2,
      content: "Superseded note must be skipped.",
    }),
  ];
  fs.writeFileSync(inboundPath, `${lines.join("\n")}\n`, "utf8");

  const report = runBridgeExchange({
    mode: "inbound",
    exchangeDir,
    agentsRoot,
    apply: false,
    previewLimit: 2,
    includeRecords: true,
  });

  assert.equal(report.mode, "dry_run");
  assert.equal(report.direction, "inbound");
  assert.equal(report.outbound, null);
  assert.equal(report.inbound.read, 13);
  assert.equal(report.inbound.eligible, 4);
  assert.equal(report.inbound.swarmEpisodes, 1);
  assert.equal(report.inbound.duplicates, 1);
  assert.equal(report.inbound.skippedEcho, 4);
  assert.equal(report.inbound.rejectedProject, 3);
  assert.equal(report.inbound.skippedSuperseded, 1);
  assert.deepEqual(report.inbound.projects, [...VALID_PROJECT_IDS]);
  assert.deepEqual(report.inbound.invalidProjects, ["(missing)", "overseer", "unknown-project"]);
  assert.deepEqual(report.inbound.byProject, {
    "deadlock-ai": 1,
    simsonline: 1,
    "spaces-project-tracker": 1,
    tooling: 1,
  });
  assert.equal(report.inbound.preview.length, 2);
  assert.equal(report.inbound.preview[0].project, "deadlock-ai");
  assert.equal(report.inbound.wroteFile, false);
  assert.equal(fs.existsSync(path.join(exchangeDir, DEFAULT_INBOUND_STAGED_FILENAME)), false);

  // Project filter on inbound
  const filtered = inspectInboundExchange(inboundPath, "simsonline");
  assert.equal(filtered.eligible, 1);
  assert.equal(filtered.skippedProjectFilter, 4);
  assert.deepEqual(filtered.projects, ["simsonline"]);

  // Inbound --apply writes staged file in allowed temp path
  const applied = runBridgeExchange({
    mode: "inbound",
    exchangeDir,
    agentsRoot,
    apply: true,
  });
  assert.equal(applied.mode, "apply");
  assert.equal(applied.inbound.wroteFile, true);
  const stagedPath = path.join(exchangeDir, DEFAULT_INBOUND_STAGED_FILENAME);
  assert.equal(fs.existsSync(stagedPath), true);
  const staged = parseJsonl(fs.readFileSync(stagedPath, "utf8"));
  assert.equal(staged.invalidJson, 0);
  assert.equal(staged.records.length, 4);
  assert.equal(staged.records[1].provenance, "overseer:ruling");
});

test("project ID validation and CLI mode/project validation reject invalid values", () => {
  for (const id of VALID_PROJECT_IDS) {
    assert.equal(validateProjectId(id).valid, true);
  }
  assert.equal(validateProjectId("").valid, false);
  assert.equal(validateProjectId("overseer").valid, false);
  assert.equal(validateProjectId("xcl").valid, false);

  assert.throws(
    () => runBridgeExchange({ mode: "invalid-mode" }),
    /Invalid --mode/,
  );
  assert.throws(
    () => runBridgeExchange({ project: "not-a-project" }),
    /invalid project ID/,
  );
});

test("dry-run safety refuses --apply against C:\\ProgramData\\Overseer and non-Cortex paths", (t) => {
  const { root, agentsRoot } = makeTempFixture(t);
  const forbiddenServiceDir = "C:\\ProgramData\\Overseer\\cortex-exchange";
  const forbiddenOverseerRepo = path.join(os.homedir(), "Workspace", "Tools", "overseer", "cortex-exchange");
  const forbiddenRandom = path.join(os.homedir(), "some-unrelated-dir");

  assert.equal(isCortexOwnedWritePath(forbiddenServiceDir), false);
  assert.equal(isCortexOwnedWritePath("C:/ProgramData/Overseer/cortex-exchange"), false);
  assert.equal(isCortexOwnedWritePath(forbiddenOverseerRepo), false);
  assert.equal(isCortexOwnedWritePath(forbiddenRandom), false);
  assert.equal(isCortexOwnedWritePath(path.join(root, "cortex-exchange")), true);
  assert.equal(
    isCortexOwnedWritePath(path.resolve(__dirname, "..", ".omo", "evidence", "overseer-bridge")),
    true,
  );

  assert.throws(
    () => assertCortexOwnedWritePath(forbiddenServiceDir),
    /C:\\ProgramData\\Overseer is strictly read-only/,
  );
  assert.throws(
    () => runBridgeExchange({ exchangeDir: forbiddenServiceDir, agentsRoot, apply: true }),
    /Refusing --apply/,
  );
  assert.throws(
    () => runBridgeExchange({ mode: "inbound", exchangeDir: forbiddenServiceDir, agentsRoot, apply: true }),
    /Refusing --apply/,
  );
  assert.throws(
    () => runBridgeExchange({ exchangeDir: forbiddenOverseerRepo, agentsRoot, apply: true }),
    /Refusing --apply/,
  );
});

test("--doctor detects Windows service vs repo-local staging divergence and reports alignment when unified", (t) => {
  const { root } = makeTempFixture(t);
  const overseerRepoDir = path.join(root, "overseer-repo");
  const serviceDataDir = path.join(root, "programdata-overseer");
  const memTomlPath = path.join(overseerRepoDir, "config", "memory.toml");
  fs.mkdirSync(path.dirname(memTomlPath), { recursive: true });
  fs.mkdirSync(path.join(serviceDataDir, "cortex-exchange"), { recursive: true });
  fs.mkdirSync(path.join(overseerRepoDir, "cortex-exchange"), { recursive: true });

  fs.writeFileSync(
    memTomlPath,
    [
      "[cortex_sync]",
      "enabled = true",
      'exchange_dir = "cortex-exchange"',
      'export_file = "overseer-export.jsonl"',
      'import_file = "cortex-export.jsonl"',
      "bridge_omo_memory = true",
    ].join("\n"),
    "utf8",
  );

  const parsed = parseMemoryTomlCortexSync(fs.readFileSync(memTomlPath, "utf8"));
  assert.equal(parsed.enabled, true);
  assert.equal(parsed.exchange_dir, "cortex-exchange");
  assert.equal(parsed.export_file, "overseer-export.jsonl");

  const diverged = runBridgeDoctor({
    overseerRepoDir,
    memoryTomlPath: memTomlPath,
    serviceDataDir,
    exchangeDir: path.join(overseerRepoDir, "cortex-exchange"),
  });
  assert.equal(diverged.mode, "doctor");
  assert.equal(diverged.readOnly, true);
  assert.equal(diverged.aligned, false);
  assert.equal(diverged.status, "diverged");
  assert.equal(diverged.memoryToml.isRelative, true);
  assert.match(diverged.reason, /Windows service mode resolves relative exchange_dir/);
  assert.ok(diverged.divergences.length >= 2);
  assert.ok(diverged.fixes.some((f) => f.id === "set_cortex_env_read_only"));
  assert.ok(diverged.fixes.some((f) => f.id === "align_memory_toml_shared_dir"));

  // Now align using a single shared absolute exchange_dir
  const sharedDir = path.join(root, "shared-exchange");
  fs.writeFileSync(
    memTomlPath,
    `[cortex_sync]\nenabled = true\nexchange_dir = "${sharedDir.replace(/\\/g, "/")}"\n`,
    "utf8",
  );
  const aligned = runBridgeDoctor({
    overseerRepoDir,
    memoryTomlPath: memTomlPath,
    serviceDataDir,
    exchangeDir: sharedDir,
  });
  assert.equal(aligned.aligned, true);
  assert.equal(aligned.status, "aligned");
  assert.equal(aligned.memoryToml.isRelative, false);
  assert.equal(aligned.paths.windowsService.exchangeDir, sharedDir);
  assert.equal(aligned.fixes[0].id, "aligned");
});

test("CLI --inbound --dry-run --json and --doctor --json run cleanly as read-only subprocesses", (t) => {
  const { exchangeDir, agentsRoot } = makeTempFixture(t);
  const inboundPath = path.join(exchangeDir, "overseer-export.jsonl");
  fs.writeFileSync(
    inboundPath,
    `${JSON.stringify({
      project: "tooling",
      agent: "worker-1",
      provenance: "overseer",
      priority: 2,
      content: "Subprocess CLI inbound dry-run check.",
    })}\n`,
    "utf8",
  );

  const inboundRaw = execFileSync(
    process.execPath,
    [CLI_PATH, "--inbound", "--dry-run", "--exchange-dir", exchangeDir, "--agents-root", agentsRoot, "--json"],
    { encoding: "utf8" },
  );
  const inboundJson = JSON.parse(inboundRaw);
  assert.equal(inboundJson.mode, "dry_run");
  assert.equal(inboundJson.direction, "inbound");
  assert.equal(inboundJson.outbound, null);
  assert.equal(inboundJson.inbound.eligible, 1);
  assert.equal(fs.existsSync(path.join(exchangeDir, DEFAULT_INBOUND_STAGED_FILENAME)), false);

  const doctorRaw = execFileSync(process.execPath, [CLI_PATH, "--doctor", "--json"], { encoding: "utf8" });
  const doctorJson = JSON.parse(doctorRaw);
  assert.equal(doctorJson.mode, "doctor");
  assert.equal(doctorJson.readOnly, true);
  assert.ok(Array.isArray(doctorJson.fixes));
  assert.deepEqual(doctorJson.validProjectIds, [...VALID_PROJECT_IDS]);
});

test("--doctor --fix-plan emits structured remediation steps, memory.toml snippet, and PowerShell snippet", (t) => {
  const { root } = makeTempFixture(t);
  const overseerRepoDir = path.join(root, "overseer-repo");
  const serviceDataDir = path.join(root, "programdata-overseer");
  const memTomlPath = path.join(overseerRepoDir, "config", "memory.toml");
  fs.mkdirSync(path.dirname(memTomlPath), { recursive: true });
  fs.mkdirSync(path.join(serviceDataDir, "cortex-exchange"), { recursive: true });
  fs.mkdirSync(path.join(overseerRepoDir, "cortex-exchange"), { recursive: true });

  fs.writeFileSync(
    memTomlPath,
    [
      "[cortex_sync]",
      "enabled = true",
      'exchange_dir = "cortex-exchange"',
      'export_file = "overseer-export.jsonl"',
      'import_file = "cortex-export.jsonl"',
      "sync_interval_minutes = 15",
      "bridge_omo_memory = true",
    ].join("\n"),
    "utf8",
  );

  const divergedPlan = runBridgeDoctor({
    overseerRepoDir,
    memoryTomlPath: memTomlPath,
    serviceDataDir,
    exchangeDir: path.join(overseerRepoDir, "cortex-exchange"),
    fixPlan: true,
  });
  assert.equal(divergedPlan.status, "diverged");
  assert.ok(divergedPlan.fixPlan);
  assert.equal(divergedPlan.fixPlan.status, "remediation_required");
  assert.equal(divergedPlan.fixPlan.readOnly, true);
  assert.equal(divergedPlan.fixPlan.requiresManualServiceUpdate, true);
  const expectedShared = defaultSharedExchangeDir();
  assert.equal(divergedPlan.fixPlan.recommendedExchangeDir, expectedShared);
  assert.equal(divergedPlan.fixPlan.serviceMemoryTomlPath, path.join(serviceDataDir, "memory.toml"));
  assert.ok(divergedPlan.fixPlan.steps.some((s) => s.id === "update_service_memory_toml" && s.actor === "human_or_admin"));
  assert.ok(divergedPlan.fixPlan.steps.some((s) => s.id === "set_cortex_exchange_env"));
  assert.match(divergedPlan.fixPlan.snippets.memoryToml, /\[cortex_sync\]/);
  assert.ok(divergedPlan.fixPlan.snippets.memoryToml.includes(`exchange_dir = "${expectedShared.replace(/\\/g, "/")}"`));
  assert.match(divergedPlan.fixPlan.snippets.powershell, /CORTEX_OVERSEER_EXCHANGE_DIR/);
  assert.match(divergedPlan.fixPlan.snippets.powershell, /--outbound --apply/);
  assert.match(divergedPlan.fixPlan.snippets.readOnlyFallbackPowershell, /--inbound --dry-run/);

  // Aligned state with --fix-plan using canonical shared dir
  fs.writeFileSync(
    memTomlPath,
    `[cortex_sync]\nenabled = true\nexchange_dir = "${expectedShared.replace(/\\/g, "/")}"\n`,
    "utf8",
  );
  const alignedPlan = runBridgeDoctor({
    overseerRepoDir,
    memoryTomlPath: memTomlPath,
    serviceDataDir,
    exchangeDir: expectedShared,
    fixPlan: true,
  });
  assert.equal(alignedPlan.aligned, true);
  assert.equal(alignedPlan.fixPlan.status, "aligned");
  assert.equal(alignedPlan.fixPlan.requiresManualServiceUpdate, false);

  // CLI subprocess --doctor --fix-plan (JSON and human text) with CORTEX_OVERSEER_EXCHANGE_DIR unset
  const cleanEnv = { ...process.env };
  delete cleanEnv.CORTEX_OVERSEER_EXCHANGE_DIR;
  const fixJsonRaw = execFileSync(process.execPath, [CLI_PATH, "--doctor", "--fix-plan", "--json"], {
    encoding: "utf8",
    env: cleanEnv,
  });
  const fixJson = JSON.parse(fixJsonRaw);
  assert.equal(fixJson.mode, "doctor");
  assert.equal(fixJson.readOnly, true);
  assert.equal(fixJson.paths.cortexCliDefault.exchangeDir, expectedShared);
  assert.equal(fixJson.fixPlan.recommendedExchangeDir, expectedShared);
  assert.ok(fixJson.fixPlan);
  assert.ok(Array.isArray(fixJson.fixPlan.steps));
  assert.match(fixJson.fixPlan.snippets.memoryToml, /\[cortex_sync\]/);
  assert.match(fixJson.fixPlan.snippets.powershell, /CORTEX_OVERSEER_EXCHANGE_DIR/);

  const fixText = execFileSync(process.execPath, [CLI_PATH, "--doctor", "--fix-plan"], {
    encoding: "utf8",
    env: cleanEnv,
  });
  assert.match(fixText, /Fix Plan \(/);
  assert.match(fixText, /config\/memory\.toml \(\[cortex_sync\]\) snippet/);
  assert.match(fixText, /PowerShell remediation snippet/);
});

test("defaultExchangeDir() and outbound/inbound path guards align on C:\\Users\\Public\\overseer-cortex-exchange", (t) => {
  const { agentsRoot } = makeTempFixture(t);
  const prevEnv = process.env.CORTEX_OVERSEER_EXCHANGE_DIR;
  t.after(() => {
    if (prevEnv === undefined) delete process.env.CORTEX_OVERSEER_EXCHANGE_DIR;
    else process.env.CORTEX_OVERSEER_EXCHANGE_DIR = prevEnv;
  });

  delete process.env.CORTEX_OVERSEER_EXCHANGE_DIR;
  if (process.platform === "win32") {
    assert.equal(
      defaultExchangeDir().toLowerCase(),
      path.resolve("C:\\Users\\Public\\overseer-cortex-exchange").toLowerCase(),
    );
  } else {
    assert.equal(defaultExchangeDir(), defaultSharedExchangeDir());
  }

  const externalCustom = path.resolve("D:\\ExternalShared\\cortex-exchange");
  process.env.CORTEX_OVERSEER_EXCHANGE_DIR = externalCustom;
  assert.equal(defaultExchangeDir(), externalCustom);

  // Outbound --apply explicitly permits C:\Users\Public\overseer-cortex-exchange (+ cortex-export.jsonl)
  // and external user-writable cortex-exchange dirs outside ProgramData and tracked repo files
  const publicDir = "C:\\Users\\Public\\overseer-cortex-exchange";
  assert.equal(isAlignedOutboundWritePath(publicDir), true);
  assert.equal(isAlignedOutboundWritePath("C:/Users/Public/overseer-cortex-exchange"), true);
  assert.equal(isAlignedOutboundWritePath(path.join(publicDir, "cortex-export.jsonl")), true);
  assert.equal(isAlignedOutboundWritePath(path.join(publicDir, "overseer-export.jsonl")), false);
  assert.equal(isAlignedOutboundWritePath(externalCustom), true);
  assert.equal(isAlignedOutboundWritePath(path.join(externalCustom, "cortex-export.jsonl")), true);
  assert.equal(isAlignedOutboundWritePath(path.join(os.homedir(), "some-unrelated-dir")), false);

  // Hard refusal for C:\ProgramData\Overseer (even with cortex-exchange or overseer-cortex-exchange basename)
  assert.equal(isAlignedOutboundWritePath("C:\\ProgramData\\Overseer\\overseer-cortex-exchange"), false);
  assert.equal(isAlignedOutboundWritePath("C:\\ProgramData\\Overseer\\overseer-cortex-exchange\\cortex-export.jsonl"), false);
  assert.throws(
    () => assertAlignedOutboundWritePath("C:\\ProgramData\\Overseer\\overseer-cortex-exchange"),
    /C:\\ProgramData\\Overseer is strictly read-only/,
  );

  // Inbound --apply stays strictly inside Cortex-owned paths (never C:\Users\Public\overseer-cortex-exchange)
  assert.equal(isCortexOwnedWritePath(publicDir), false);
  assert.equal(isCortexOwnedWritePath(externalCustom), false);
  assert.throws(
    () => runBridgeExchange({ mode: "inbound", exchangeDir: publicDir, agentsRoot, apply: true }),
    /Refusing --apply write outside Cortex-owned paths/,
  );
});

test("outbound --apply stages cortex-export.jsonl into gitignored cortex-exchange or CORTEX_OVERSEER_EXCHANGE_DIR while enforcing safety guards", (t) => {
  const { root, agentsRoot } = makeTempFixture(t);
  const runtimeDir = path.join(agentsRoot, "overseer-abc12345", "runtime");
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.writeFileSync(
    path.join(runtimeDir, "cortex-nodes.json"),
    JSON.stringify([
      {
        id: 201,
        source: "workspace/bridge.md",
        content: "Aligned outbound exchange directory test note.",
        createdMs: 1764600000000,
        priority: 2,
        resonance: 7.0,
        status: "active",
      },
    ]),
    "utf8",
  );

  // Create a synthetic git repo with gitignored /cortex-exchange/ and an unignored tracked dir
  const fakeRepo = path.join(root, "fake-overseer-repo");
  const gitignoredExchange = path.join(fakeRepo, "cortex-exchange");
  const trackedConfigDir = path.join(fakeRepo, "config");
  const unignoredExchange = path.join(fakeRepo, "nested", "cortex-exchange");
  fs.mkdirSync(path.join(fakeRepo, ".git"), { recursive: true });
  fs.mkdirSync(gitignoredExchange, { recursive: true });
  fs.mkdirSync(trackedConfigDir, { recursive: true });
  fs.mkdirSync(unignoredExchange, { recursive: true });
  fs.writeFileSync(path.join(fakeRepo, ".gitignore"), "/cortex-exchange/\n", "utf8");

  // Guard checks on synthetic repo and real repo paths
  assert.equal(isAlignedOutboundWritePath(gitignoredExchange), true);
  assert.equal(isAlignedOutboundWritePath(trackedConfigDir), false);
  assert.equal(isAlignedOutboundWritePath(unignoredExchange), false);
  assert.equal(isAlignedOutboundWritePath(path.resolve(__dirname, "..", "src")), false);
  assert.equal(isAlignedOutboundWritePath("C:\\ProgramData\\Overseer\\cortex-exchange"), false);
  assert.equal(isAlignedOutboundWritePath("C:/ProgramData/Overseer/cortex-exchange"), false);
  assert.equal(isCortexOwnedWritePath(path.resolve(__dirname, "..", "src")), false);

  const realOverseerExchange = path.join(os.homedir(), "Workspace", "Tools", "overseer", "cortex-exchange");
  if (fs.existsSync(path.join(os.homedir(), "Workspace", "Tools", "overseer", ".gitignore"))) {
    assert.equal(isAlignedOutboundWritePath(realOverseerExchange), true);
    assert.equal(isCortexOwnedWritePath(realOverseerExchange), false);
  }

  // Hard refusal for C:\ProgramData\Overseer on outbound --apply
  assert.throws(
    () => assertAlignedOutboundWritePath("C:\\ProgramData\\Overseer\\cortex-exchange"),
    /C:\\ProgramData\\Overseer is strictly read-only/,
  );
  assert.throws(
    () =>
      runBridgeExchange({
        mode: "outbound",
        exchangeDir: "C:\\ProgramData\\Overseer\\cortex-exchange",
        agentsRoot,
        apply: true,
      }),
    /Refusing --apply/,
  );

  // Hard refusal for tracked / unignored repo paths on outbound --apply
  assert.throws(
    () => runBridgeExchange({ mode: "outbound", exchangeDir: trackedConfigDir, agentsRoot, apply: true }),
    /Refusing --apply/,
  );
  assert.throws(
    () => runBridgeExchange({ mode: "outbound", exchangeDir: unignoredExchange, agentsRoot, apply: true }),
    /Refusing --apply/,
  );
  assert.throws(
    () =>
      runBridgeExchange({
        mode: "outbound",
        exchangeDir: path.resolve(__dirname, "..", "src"),
        agentsRoot,
        apply: true,
      }),
    /Refusing --apply/,
  );

  // Hard refusal for non-Cortex-owned inbound writes (even into gitignored Overseer cortex-exchange)
  const nonCortexRepoExchange = path.join(os.homedir(), "Workspace", "Tools", "overseer", "cortex-exchange");
  assert.throws(
    () => runBridgeExchange({ mode: "inbound", exchangeDir: nonCortexRepoExchange, agentsRoot, apply: true }),
    /Refusing --apply write outside Cortex-owned paths/,
  );

  // Explicit --exchange-dir outbound --apply succeeds for gitignored cortex-exchange
  const outboundApplied = runBridgeExchange({
    mode: "outbound",
    exchangeDir: gitignoredExchange,
    agentsRoot,
    project: "tooling",
    apply: true,
  });
  assert.equal(outboundApplied.mode, "apply");
  assert.equal(outboundApplied.direction, "outbound");
  assert.equal(outboundApplied.outbound.wroteFile, true);
  const exportedPath = path.join(gitignoredExchange, "cortex-export.jsonl");
  assert.equal(fs.existsSync(exportedPath), true);
  const parsed = parseJsonl(fs.readFileSync(exportedPath, "utf8"));
  assert.equal(parsed.invalidJson, 0);
  assert.equal(parsed.records.length, 1);
  assert.equal(parsed.records[0].cortex_id, "201");

  // CORTEX_OVERSEER_EXCHANGE_DIR env var also works for outbound --apply and still refuses ProgramData
  fs.rmSync(exportedPath, { force: true });
  const envApplyRaw = execFileSync(
    process.execPath,
    [CLI_PATH, "--outbound", "--apply", "--agents-root", agentsRoot, "--project", "tooling", "--json"],
    {
      encoding: "utf8",
      env: { ...process.env, CORTEX_OVERSEER_EXCHANGE_DIR: gitignoredExchange },
    },
  );
  const envApplyJson = JSON.parse(envApplyRaw);
  assert.equal(envApplyJson.mode, "apply");
  assert.equal(envApplyJson.applyDir, gitignoredExchange);
  assert.equal(envApplyJson.outbound.wroteFile, true);
  assert.equal(fs.existsSync(exportedPath), true);

  assert.throws(
    () =>
      execFileSync(process.execPath, [CLI_PATH, "--outbound", "--apply", "--agents-root", agentsRoot, "--json"], {
        encoding: "utf8",
        env: { ...process.env, CORTEX_OVERSEER_EXCHANGE_DIR: "C:\\ProgramData\\Overseer\\cortex-exchange" },
        stdio: "pipe",
      }),
    /Refusing --apply/,
  );

  // When CORTEX_OVERSEER_EXCHANGE_DIR is unset on Windows, --outbound --apply writes to defaultExchangeDir()
  if (process.platform === "win32") {
    const publicOverrideEnv = { ...process.env, PUBLIC: root };
    delete publicOverrideEnv.CORTEX_OVERSEER_EXCHANGE_DIR;
    const defaultApplyRaw = execFileSync(
      process.execPath,
      [CLI_PATH, "--outbound", "--apply", "--agents-root", agentsRoot, "--project", "tooling", "--json"],
      {
        encoding: "utf8",
        env: publicOverrideEnv,
      },
    );
    const defaultApplyJson = JSON.parse(defaultApplyRaw);
    const expectedDefaultDir = path.join(root, "overseer-cortex-exchange");
    const expectedDefaultExport = path.join(expectedDefaultDir, "cortex-export.jsonl");
    assert.equal(defaultApplyJson.mode, "apply");
    assert.equal(defaultApplyJson.applyDir, expectedDefaultDir);
    assert.equal(defaultApplyJson.outbound.targetPath, expectedDefaultExport);
    assert.equal(defaultApplyJson.outbound.wroteFile, true);
    assert.equal(fs.existsSync(expectedDefaultExport), true);
  }
});
