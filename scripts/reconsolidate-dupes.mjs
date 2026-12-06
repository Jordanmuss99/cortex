#!/usr/bin/env node
/**
 * Safe, Dry-Run-First DG >= 0.88 Near-Duplicate Reconsolidation CLI.
 *
 * Defaults strictly to `--dry-run`: queries `/api/v1/reconsolidate/candidates`
 * (metadata only, zero raw memory content), builds a deterministic conflict-free
 * keep-vs-merge plan, and prints workspace/project breakdowns.
 *
 * Guardrails for `--apply`:
 *   - Requires `--confirm`
 *   - Requires a bounded `--limit <N>` (1..25)
 *   - Requires `--agent <id>` (or explicit `--all-agents`)
 *   - Never prints or logs raw memory content or API tokens
 */

import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { inferProjectFromAgentSlug, VALID_PROJECT_SET } from "./overseer-bridge-cli.mjs";

export const DEFAULT_CORTEX_URL = "http://127.0.0.1:3100";
export const DEFAULT_DG_THRESHOLD = 0.88;
export const DEFAULT_CANDIDATE_FETCH_LIMIT = 100;
export const MAX_APPLY_BATCH_LIMIT = 25;

/** Build Cortex REST headers with optional Bearer token without ever logging the token. */
export function buildCortexRestHeaders(apiToken) {
  const headers = { "Content-Type": "application/json" };
  const token = apiToken ?? (process.env.CORTEX_MCP_TOKEN || process.env.CORTEX_API_TOKEN || "");
  if (token && String(token).trim()) {
    headers.Authorization = `Bearer ${String(token).trim()}`;
  }
  return headers;
}

/** Clamp DG similarity threshold to [0.5, 0.99] matching dashboard/server.mjs. */
export function clampDgThreshold(raw, fallback = DEFAULT_DG_THRESHOLD) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  const parsed = Number.parseFloat(String(raw));
  if (!Number.isFinite(parsed)) return fallback;
  return Number(Math.min(0.99, Math.max(0.5, parsed)).toFixed(4));
}

/** Parse CLI arguments for reconsolidate-dupes.mjs. Defaults strictly to dryRun=true. */
export function parseReconsolidateArgs(argv) {
  const opts = {
    apply: false,
    confirm: false,
    allAgents: false,
    json: false,
    threshold: DEFAULT_DG_THRESHOLD,
    fetchLimit: DEFAULT_CANDIDATE_FETCH_LIMIT,
    limit: undefined,
    agent: undefined,
    cortexUrl: undefined,
    help: false,
  };

  const requireValue = (flag, idx) => {
    if (idx + 1 >= argv.length) {
      throw new Error(`Missing value for ${flag}`);
    }
    return argv[idx + 1];
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dry-run") opts.apply = false;
    else if (arg === "--apply") opts.apply = true;
    else if (arg === "--confirm") opts.confirm = true;
    else if (arg === "--all-agents") opts.allAgents = true;
    else if (arg === "--json") opts.json = true;
    else if (arg === "--help" || arg === "-h") opts.help = true;
    else if (arg === "--agent") {
      opts.agent = requireValue(arg, i).trim();
      i++;
    } else if (arg.startsWith("--agent=")) {
      opts.agent = arg.slice("--agent=".length).trim();
    } else if (arg === "--limit") {
      opts.limit = Number.parseInt(requireValue(arg, i), 10);
      i++;
    } else if (arg.startsWith("--limit=")) {
      opts.limit = Number.parseInt(arg.slice("--limit=".length), 10);
    } else if (arg === "--threshold") {
      opts.threshold = clampDgThreshold(requireValue(arg, i));
      i++;
    } else if (arg.startsWith("--threshold=")) {
      opts.threshold = clampDgThreshold(arg.slice("--threshold=".length));
    } else if (arg === "--fetch-limit") {
      opts.fetchLimit = Number.parseInt(requireValue(arg, i), 10);
      i++;
    } else if (arg.startsWith("--fetch-limit=")) {
      opts.fetchLimit = Number.parseInt(arg.slice("--fetch-limit=".length), 10);
    } else if (arg === "--cortex-url") {
      opts.cortexUrl = requireValue(arg, i).trim();
      i++;
    } else if (arg.startsWith("--cortex-url=")) {
      opts.cortexUrl = arg.slice("--cortex-url=".length).trim();
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return opts;
}

/** Validate `--apply` guardrails before executing any mutation. */
export function assertApplyGuardrails(opts) {
  if (!opts.apply) return;
  if (!opts.confirm) {
    throw new Error(
      "Refusing --apply without explicit --confirm flag. Run with --dry-run first to inspect planned actions.",
    );
  }
  if (!Number.isInteger(opts.limit) || opts.limit < 1 || opts.limit > MAX_APPLY_BATCH_LIMIT) {
    throw new Error(
      `Refusing --apply without a bounded --limit <N> (1..${MAX_APPLY_BATCH_LIMIT}). Received: ${opts.limit ?? "(unset)"}`,
    );
  }
  const hasAgent = typeof opts.agent === "string" && opts.agent.trim().length > 0 && opts.agent.trim() !== "all";
  if (!hasAgent && !opts.allAgents) {
    throw new Error(
      "Refusing --apply without --agent <id> scope (or explicit --all-agents override).",
    );
  }
}

/** Build a deterministic, conflict-free keep-vs-merge plan from metadata candidates. */
export function buildReconsolidationPlan(candidates, { agent, limit } = {}) {
  const targetAgent = typeof agent === "string" && agent.trim() && agent.trim() !== "all" ? agent.trim() : null;
  const filtered = (Array.isArray(candidates) ? candidates : []).filter(
    (c) => c && (!targetAgent || c.workspace === targetAgent),
  );

  const scheduledKeepKeys = new Set();
  const scheduledMergeKeys = new Set();
  const planned = [];
  const skippedConflicts = [];
  const byWorkspace = {};
  const byProject = {};

  for (const c of filtered) {
    const workspace = String(c.workspace || "");
    const keepId = c.recommendedKeepId;
    const mergeId = c.recommendedMergeId;
    if (!workspace || keepId == null || mergeId == null || keepId === mergeId) {
      continue;
    }

    const keepKey = `${workspace}::${keepId}`;
    const mergeKey = `${workspace}::${mergeId}`;
    const inferredProject = inferProjectFromAgentSlug(workspace) || "(unknown)";
    const enrolledProject = VALID_PROJECT_SET.has(inferredProject);

    if (scheduledMergeKeys.has(mergeKey)) {
      skippedConflicts.push({ workspace, keepId, mergeId, dgSimilarity: c.dgSimilarity, reason: "duplicate_merge_target" });
      continue;
    }
    if (scheduledMergeKeys.has(keepKey)) {
      skippedConflicts.push({ workspace, keepId, mergeId, dgSimilarity: c.dgSimilarity, reason: "keep_already_superseded" });
      continue;
    }
    if (scheduledKeepKeys.has(mergeKey)) {
      skippedConflicts.push({ workspace, keepId, mergeId, dgSimilarity: c.dgSimilarity, reason: "keep_merge_conflict" });
      continue;
    }

    scheduledKeepKeys.add(keepKey);
    scheduledMergeKeys.add(mergeKey);

    const keepPriority = keepId === c.leftId ? c.leftPriority ?? null : c.rightPriority ?? null;
    const mergePriority = mergeId === c.leftId ? c.leftPriority ?? null : c.rightPriority ?? null;

    byWorkspace[workspace] = (byWorkspace[workspace] || 0) + 1;
    byProject[inferredProject] = (byProject[inferredProject] || 0) + 1;

    planned.push({
      step: planned.length + 1,
      workspace,
      project: inferredProject,
      enrolledProject,
      keepId,
      mergeId,
      dgSimilarity: Number(c.dgSimilarity),
      keepPriority,
      mergePriority,
      action: "supersede_merge_into_keep",
      reason: c.reason || `dg_similarity>=${DEFAULT_DG_THRESHOLD}`,
    });
  }

  const maxActions = Number.isInteger(limit) && limit > 0 ? limit : planned.length;
  const actions = planned.slice(0, maxActions);

  return {
    totalCandidates: filtered.length,
    totalPlanned: planned.length,
    shown: actions.length,
    truncatedByLimit: planned.length > actions.length,
    byWorkspace,
    byProject,
    actions,
    skippedConflicts,
  };
}

/** Run the dry-run-first DG >= 0.88 reconsolidation workflow against a Cortex dashboard/REST server. */
export async function runReconsolidationWorkflow(options = {}) {
  const apply = Boolean(options.apply);
  const opts = {
    apply,
    confirm: Boolean(options.confirm),
    allAgents: Boolean(options.allAgents),
    threshold: clampDgThreshold(options.threshold, DEFAULT_DG_THRESHOLD),
    fetchLimit: Number.isInteger(options.fetchLimit) && options.fetchLimit > 0 ? Math.min(100, options.fetchLimit) : DEFAULT_CANDIDATE_FETCH_LIMIT,
    limit: options.limit,
    agent: typeof options.agent === "string" && options.agent.trim() ? options.agent.trim() : undefined,
    cortexUrl: (options.cortexUrl || process.env.CORTEX_REST_URL || DEFAULT_CORTEX_URL).replace(/\/+$/, ""),
  };

  if (apply) {
    assertApplyGuardrails(opts);
  }

  const fetchFn = options.fetchFn || fetch;
  const headers = buildCortexRestHeaders(options.apiToken);

  const params = new URLSearchParams({
    threshold: String(opts.threshold),
    limit: String(opts.fetchLimit),
  });
  if (opts.agent && opts.agent !== "all") {
    params.set("agent", opts.agent);
  }

  const candidatesUrl = `${opts.cortexUrl}/api/v1/reconsolidate/candidates?${params.toString()}`;
  const candResp = await fetchFn(candidatesUrl, { method: "GET", headers });
  if (!candResp.ok) {
    throw new Error(`GET /api/v1/reconsolidate/candidates failed: HTTP ${candResp.status}`);
  }
  const candData = await candResp.json();
  const plan = buildReconsolidationPlan(candData?.candidates || [], {
    agent: opts.agent,
    limit: opts.limit,
  });

  const baseReport = {
    mode: apply ? "apply" : "dry_run",
    dryRun: !apply,
    checkedAt: new Date().toISOString(),
    cortexUrl: opts.cortexUrl,
    threshold: candData?.threshold ?? opts.threshold,
    agentFilter: opts.agent && opts.agent !== "all" ? opts.agent : null,
    serverTotalCandidates: candData?.totalCandidates ?? plan.totalCandidates,
    serverByWorkspace: candData?.byWorkspace ?? plan.byWorkspace,
    totalCandidates: plan.totalCandidates,
    totalPlanned: plan.totalPlanned,
    shown: plan.shown,
    truncatedByLimit: plan.truncatedByLimit,
    byWorkspace: plan.byWorkspace,
    byProject: plan.byProject,
    actions: plan.actions,
    skippedConflicts: plan.skippedConflicts,
    applied: [],
    appliedSummary: {
      attempted: 0,
      reconsolidated: 0,
      supersededDuplicate: 0,
      skipped: 0,
      failed: 0,
    },
  };

  if (!apply || plan.actions.length === 0) {
    return baseReport;
  }

  // Fetch keep-node content per workspace in-memory only for the bounded apply batch;
  // never serialize or print raw memory text in the report or logs.
  const keepContentByWorkspace = new Map();
  const workspacesInBatch = [...new Set(plan.actions.map((a) => a.workspace))];
  for (const ws of workspacesInBatch) {
    const graphUrl = `${opts.cortexUrl}/api/v1/graph?agentId=${encodeURIComponent(ws)}&limit=5000`;
    const graphResp = await fetchFn(graphUrl, { method: "GET", headers });
    if (!graphResp.ok) {
      throw new Error(`GET /api/v1/graph?agentId=${ws} failed: HTTP ${graphResp.status}`);
    }
    const graphData = await graphResp.json();
    const idMap = new Map();
    for (const node of Array.isArray(graphData?.nodes) ? graphData.nodes : []) {
      const id = node?.numericId ?? node?.id;
      if (id != null && typeof node?.content === "string") {
        idMap.set(String(id), node.content);
      }
    }
    keepContentByWorkspace.set(ws, idMap);
  }

  for (const action of plan.actions) {
    const idMap = keepContentByWorkspace.get(action.workspace);
    const keepContent = idMap?.get(String(action.keepId))?.trim() || "";
    if (keepContent.length < 15) {
      baseReport.appliedSummary.skipped++;
      baseReport.applied.push({
        step: action.step,
        workspace: action.workspace,
        keepId: action.keepId,
        mergeId: action.mergeId,
        status: "skipped_missing_keep_content",
      });
      continue;
    }

    baseReport.appliedSummary.attempted++;
    const reconResp = await fetchFn(`${opts.cortexUrl}/api/v1/reconsolidate`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        agentId: action.workspace,
        memoryId: action.mergeId,
        content: keepContent,
      }),
    });

    if (!reconResp.ok) {
      baseReport.appliedSummary.failed++;
      baseReport.applied.push({
        step: action.step,
        workspace: action.workspace,
        keepId: action.keepId,
        mergeId: action.mergeId,
        httpStatus: reconResp.status,
        status: `http_${reconResp.status}`,
      });
      continue;
    }

    const resJson = await reconResp.json();
    if (resJson?.status === "reconsolidated") {
      baseReport.appliedSummary.reconsolidated++;
    } else if (resJson?.status === "refused_duplicate" && resJson?.supersededId === action.mergeId) {
      baseReport.appliedSummary.supersededDuplicate++;
    } else {
      baseReport.appliedSummary.failed++;
    }

    baseReport.applied.push({
      step: action.step,
      workspace: action.workspace,
      keepId: action.keepId,
      mergeId: action.mergeId,
      httpStatus: reconResp.status,
      status: resJson?.status || "unknown",
      supersededId: resJson?.supersededId ?? null,
      newId: resJson?.newId ?? null,
      artifactId: resJson?.artifactId ?? null,
    });
  }

  return baseReport;
}

export function formatReconsolidationSummary(report) {
  const lines = [
    `Cortex DG >= ${report.threshold} Reconsolidation (${report.mode}, url=${report.cortexUrl})`,
    `Candidates   : total=${report.serverTotalCandidates} planned=${report.totalPlanned} shown=${report.shown}${report.truncatedByLimit ? " (truncated by --limit)" : ""}${report.agentFilter ? ` agent=${report.agentFilter}` : ""}`,
  ];

  const wsEntries = Object.entries(report.byWorkspace || {}).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  if (wsEntries.length > 0) {
    lines.push(`By workspace : ${wsEntries.map(([ws, count]) => `${ws}=${count}`).join(", ")}`);
  }
  const projEntries = Object.entries(report.byProject || {}).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  if (projEntries.length > 0) {
    lines.push(`By project   : ${projEntries.map(([proj, count]) => `${proj}=${count}`).join(", ")}`);
  }

  if (report.actions.length > 0) {
    lines.push(`Planned actions (${report.actions.length}):`);
    for (const a of report.actions) {
      const enrollFlag = a.enrolledProject ? "" : " [un-enrolled project]";
      lines.push(
        `  ${a.step}. [${a.workspace} | ${a.project}${enrollFlag}] dg=${a.dgSimilarity.toFixed(3)} keep=#${a.keepId}(P${a.keepPriority ?? "?"}) <- merge/supersede=#${a.mergeId}(P${a.mergePriority ?? "?"})`,
      );
    }
  } else {
    lines.push("Planned actions: none");
  }

  if (report.skippedConflicts?.length > 0) {
    lines.push(`Skipped conflicts (${report.skippedConflicts.length}):`);
    for (const c of report.skippedConflicts) {
      lines.push(`  - [${c.workspace}] keep=#${c.keepId} merge=#${c.mergeId} (${c.reason})`);
    }
  }

  if (report.mode === "apply") {
    const s = report.appliedSummary;
    lines.push(
      `Applied      : attempted=${s.attempted} reconsolidated=${s.reconsolidated} superseded_dup=${s.supersededDuplicate} skipped=${s.skipped} failed=${s.failed}`,
    );
  } else if (report.totalPlanned > 0) {
    lines.push(
      `Next (safe)  : run with --apply --confirm --agent <workspace> --limit <1..${MAX_APPLY_BATCH_LIMIT}> to apply a bounded batch.`,
    );
  }

  return lines.join("\n");
}

const isDirectRun =
  typeof process.argv[1] === "string" &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isDirectRun) {
  (async () => {
    const opts = parseReconsolidateArgs(process.argv.slice(2));
    if (opts.help) {
      console.log(
        "Usage: node scripts/reconsolidate-dupes.mjs [--dry-run] [--apply --confirm --limit <1..25> (--agent <id>|--all-agents)] [--agent <id>] [--limit <n>] [--threshold <0.5..0.99>] [--cortex-url <url>] [--json]",
      );
      process.exit(0);
    }
    const report = await runReconsolidationWorkflow(opts);
    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(formatReconsolidationSummary(report));
    }
  })().catch((err) => {
    console.error(`reconsolidate-dupes error: ${err?.message || err}`);
    process.exit(1);
  });
}
