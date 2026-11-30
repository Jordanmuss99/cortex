---
type: evidence
title: Benchmarks and Paper Artifacts
description: What CORTEX publishes as evidence — LongMemEval and LoCoMo retrieval scores (two conflicting sets), the CogBench cognitive suite with its committed results file, reproduction paths, and the v2.4 paper artifacts.
tags: [benchmarks, longmemeval, locomo, cogbench, paper, evidence, reproduction]
verified:
  - by: openwiki/0.7.2
    at: 2026-11-06T03:25:06.240Z
sources:
  - id: openwiki-source-53bda653b3b0455274701b8f
    resource: repo://BENCHMARKS.md
  - id: openwiki-source-981fd5d66f08a3ed46380b72
    resource: repo://benchmarks/cogbench/README.md
  - id: openwiki-source-5de3cbf0a96792f90b731128
    resource: repo://benchmarks/cogbench/results.json
  - id: openwiki-source-0cb8213d2a0f2968bcc13e5f
    resource: repo://benchmarks/cogbench/run.ts
  - id: openwiki-source-ae21ee7f8a066028dca71cff
    resource: repo://benchmarks/locomo/run.ts
  - id: openwiki-source-77b98b632e3adb14472f4966
    resource: repo://paper/artifacts/v2-baseline/v2_ts_lme_s_top10_20260417T005342Z.json
  - id: openwiki-source-88e5cb03330533304ca711b0
    resource: repo://paper/drafts/cortex-v2-4-technical-note.md
  - id: openwiki-source-726102636b750f334ecfd06f
    resource: repo://paper/reproducer/README.md
  - id: openwiki-source-23775c3de52f3ab95a13cb8b
    resource: repo://README.md
generated: { by: "qoder", at: "2026-11-06T03:25:06.240Z" }
---

# Benchmarks and Paper Artifacts

This page answers: which numbers does the project publish, where do they come from, how can they be re-run, and where do the published sources disagree with each other?

Everything here is a **project-published claim** unless stated. This wiki has not re-executed the benchmark suites; the runners, datasets, and raw JSON artifacts are the evidence chain, and they occasionally disagree.

## Published retrieval scores — two conflicting sets

| Source | LongMemEval | LoCoMo | Notes |
|---|---|---|---|
| `BENCHMARKS.md` (headline) | **500/500** — R@1/R@5/R@10/MRR all 100% | R@1 57.9 / R@5 88.6 / R@10 93.6 / MRR 70.4 | "Zero LLM reranking", leaderboard comparisons vs MemPalace/Supermemory/Mastra |
| `paper/drafts/cortex-v2-4-technical-note.md` (abstract) | R@1 **89.4** / R@5 97.8 / R@10 97.8 / MRR 93.0 (`longmemeval_s` full-haystack, 500 q) | R@1 58.0 / R@5 88.6 / R@10 93.7 / MRR 70.5 (1,536 q) | Same v2.4, different run |

The LoCoMo numbers are near-identical across the two (93.6 vs 93.7 — plausibly dataset-version/question-count differences: 1,540 "categories 1-4" vs 1,536). **The LongMemEval claim conflicts sharply**: 100% everywhere versus 89.4% R@1. The headline README also omits which split/setting produced 500/500. This conflict is unresolved; treat the paper's full-haystack numbers as the more precisely specified claim and the README's perfect score as requiring verification against a named run artifact before repeating it.

Methodology both sources share (tied to runner code): retrieval-only session scoring, Voyage-3 1024-dim embeddings, no LLM reranking, no per-question patches, and an explicit "honest top_k=10" policy stated in `benchmarks/locomo/run.ts` (top_k=50 would bypass retrieval on 19–32-session conversations).

## Reproduction paths

- LongMemEval: download `longmemeval_oracle.json` (HuggingFace `xiaowu0162/longmemeval-cleaned`) into `benchmarks/longmemeval/`, then `npx tsx benchmarks/longmemeval/run.ts --topk 10 --dataset oracle` (per BENCHMARKS.md; `run-retrieval.ts` also exists).
- LoCoMo: download `locomo10.json` (snap-research), then `npx tsx benchmarks/locomo/run-retrieval.ts --topk 10`.
- Paper reproducer: `bash paper/reproducer/run_full.sh` runs LongMemEval-s full-haystack (≈4 h) then LoCoMo (≈15 min), writing timestamped JSON into `paper/artifacts/v2-baseline/` — two committed artifacts from 2026-04-17 are in the tree.
- **Drift:** the technical note claims "reproducible from a single `make bench` invocation"; there is **no Makefile in this repository**. The shell reproducer above is the real entry point.

## CogBench — capability benchmark

`benchmarks/cogbench/` is a generated dataset (49 scenarios / 135 queries, `generate.ts --seed 42`) plus a live-instance evaluator (`run.ts`) scoring **seven capabilities** retrieval benchmarks don't cover: temporal validity, reconsolidation, novelty detection, emotional recall, cross-agent transfer, compounding intelligence, procedural learning. Composite = **geometric mean** of per-task means (one zero collapses the score), with bootstrap 95% CIs (2000 resamples). Tasks talk to Cortex through `client.ts`; `--skip-dream` skips the two dream-dependent tasks.

Committed results (`benchmarks/cogbench/results.json`, system "CORTEX V2.4", timestamp 2026-04-08): composite **0.785**. Per task: temporal validity 100% (10/10), reconsolidation 99.3%, novelty 88.9% (4/5), **emotional recall 58.0% mean (4/8 passed)**, transfer 81.6%, **compounding intelligence 44.0% (mean)**, procedural 100%. Note a further small conflict: BENCHMARKS.md's table lists emotional recall at **56.5%** while results.json records **0.58** — the table and the raw artifact were generated from different runs or edits. The two weak tasks are the honest signal regardless: emotional-salience recall and dream-driven retrieval improvement are the least-proven capabilities, and README prose ("emotional experiences resist forgetting", "wake up smarter") outpaces these numbers.

Note: BENCHMARKS.md's CogBench table says "Results generated April 7, 2026"; results.json timestamps 2026-04-08 — a day apart, immaterial but indicative of how these artifacts drift.

## Paper artifacts

`paper/` holds the v2.4 arXiv-style LaTeX + PDF, the technical note, `cogbench.tex`, and the v2-baseline JSON artifacts. The note describes the architecture accurately against source in most respects (DG separation, CA1 comparator, CA3 blended into a six-factor score — matching the actual hybrid weights) and positions the three-product family (TS flagship, schema-compatible cortex-python, SQLite cortex-lite) as parity claims that are **not verified by this repo's tests**.

## Evidence-status summary

- **Verified in-tree:** runners, dataset loaders, scoring code, and committed JSON artifacts exist and match their documented file paths.
- **Published, not re-verified here:** every headline number (needs a live DB + Voyage spend + hours of compute).
- **Contested:** LongMemEval 100% vs 89.4 R@1; `make bench` command that doesn't exist.
- **Explicitly weak:** emotional recall (58.0% per results.json / 56.5% per BENCHMARKS.md) and compounding intelligence (44.0%) per the project's own CogBench results.
- **Contested minor:** BENCHMARKS.md's CogBench table mean (56.5%) differs from the committed results.json (58.0%).

Related: Testing and Verification Evidence · Project Overview · Known Limitations and Documentation Drift.
