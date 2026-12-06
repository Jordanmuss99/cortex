# Cortex <-> Overseer `exchange_dir` Alignment Guide

This document explains why Cortex and the Overseer Windows service can diverge on `cortex-exchange`, how to align both sides on a shared user-writable absolute `exchange_dir` outside `C:\ProgramData\Overseer`, and how to remediate safely without agents modifying `C:\ProgramData\Overseer`.

## Why relative `exchange_dir = "cortex-exchange"` diverges

In `Tools/overseer/config/memory.toml`, the default bridge configuration uses a relative directory name:

```toml
[cortex_sync]
enabled = true
auto_pull_on_session_start = true
auto_push_approved = true
exchange_dir = "cortex-exchange"
export_file = "overseer-export.jsonl"
import_file = "cortex-export.jsonl"
sync_interval_minutes = 15
bridge_omo_memory = true
```

Three different path resolutions occur when `exchange_dir` is relative:

1. **Overseer Windows service (`ov-daemon-memory`)**
   - In `Tools/overseer/crates/ov-daemon-memory/src/memory.rs`, `try_load_memory_file_config` loads `<data_dir>/memory.toml` (or `<data_dir>/config/memory.toml`).
   - `run_cortex_sync_with_mode` checks `raw_dir.is_absolute()`. When `exchange_dir` is relative (`"cortex-exchange"`), it resolves `self.data_dir.join(raw_dir)`.
   - In Windows service mode (`data_dir = C:\ProgramData\Overseer`), that resolves to **`C:\ProgramData\Overseer\cortex-exchange`**. The service writes `overseer-export.jsonl` there and reads `cortex-export.jsonl` from there.
2. **Overseer repo-local staging and main Cortex checkout**
   - `scripts/overseer-bridge-cli.mjs` (`defaultExchangeDir()`) and `dashboard/server.mjs` (`OVERSEER_EXCHANGE_DIR`) default to `process.env.CORTEX_OVERSEER_EXCHANGE_DIR || path.resolve(__dirname, "..", "..", "overseer", "cortex-exchange")`.
   - From the main `Tools/cortex` checkout, that resolves to **`C:\Users\jorda\Workspace\Tools\overseer\cortex-exchange`** (gitignored via `/cortex-exchange/` in `Tools/overseer/.gitignore`).
3. **Isolated Cortex git worktrees**
   - Inside a worktree (for example `C:\Users\jorda\.gemini\antigravity\worktrees\<id>\<worktree>-cortex`), relative `../../overseer/cortex-exchange` shifts to `<worktree-parent>\overseer\cortex-exchange`, which typically does not exist.

Because of this split, the Windows service exports `overseer-export.jsonl` under `C:\ProgramData\Overseer\cortex-exchange`, while Cortex CLI / dashboard defaults look in `Tools/overseer/cortex-exchange` (or a missing worktree-relative sibling), and neither side sees the other's latest JSONL file.

## Safety boundaries enforced by `scripts/overseer-bridge-cli.mjs`

- **Dry-run by default:** `scripts/overseer-bridge-cli.mjs` defaults to `--dry-run` (read-only).
- **`C:\ProgramData\Overseer` is strictly read-only for Cortex CLI:** Any `--apply` write targeting `C:\ProgramData\Overseer` (including `--outbound --apply` or `--inbound --apply`) is hard-refused. Agents must never edit `C:\ProgramData\Overseer` or run Windows installer scripts.
- **Tracked repo paths are hard-refused:** `--apply` refuses writes inside `.git` or any non-gitignored path inside a git repository.
- **Inbound staging stays Cortex-owned:** `--inbound --apply` writes `overseer-inbound-staged.jsonl` only to Cortex-owned staging paths (such as `.omo/evidence/overseer-bridge` or temp test directories), never to `Tools/overseer` or external shared directories.
- **Outbound staging into an aligned shared `exchange_dir`:** `--outbound --apply` (with `--exchange-dir <path>` or `CORTEX_OVERSEER_EXCHANGE_DIR`) is allowed to write `cortex-export.jsonl` into an explicitly aligned shared `exchange_dir` only when it is outside `C:\ProgramData\Overseer` and inside a gitignored `cortex-exchange` directory (or a Cortex-owned staging / temp path).

## Remediation option A: Align on a shared user-writable absolute `exchange_dir` (recommended)

Use a single user-writable, gitignored directory outside `C:\ProgramData\Overseer`, such as:

```text
C:\Users\jorda\Workspace\Tools\overseer\cortex-exchange
```

> **Note:** Ensure the Windows service account running `Overseer` has read/write permissions to the chosen shared directory, and keep it outside tracked source directories.

### Step 1: Diagnose and generate exact snippets (agent-safe, read-only)

Run the bridge doctor with `--fix-plan`:

```powershell
node scripts/overseer-bridge-cli.mjs --doctor --fix-plan
```

Add `--json` for machine-readable `fixPlan.steps` and `fixPlan.snippets`.

### Step 2: Update Overseer service config (human / administrator action)

Agents must not write to `C:\ProgramData\Overseer`. A human or administrator updates `C:\ProgramData\Overseer\memory.toml` (using forward slashes in TOML so Windows drive paths parse cleanly):

```toml
[cortex_sync]
enabled = true
auto_pull_on_session_start = true
auto_push_approved = true
exchange_dir = "C:/Users/jorda/Workspace/Tools/overseer/cortex-exchange"
export_file = "overseer-export.jsonl"
import_file = "cortex-export.jsonl"
sync_interval_minutes = 15
bridge_omo_memory = true
```

Edits to `memory.toml` take effect in `ov-daemon-memory` without an Inbox tap. Keep `Tools/overseer/config/memory.toml` aligned via the Overseer repo workflow so repo defaults match the service configuration.

### Step 3: Point Cortex CLI and dashboard to the same path

Set `CORTEX_OVERSEER_EXCHANGE_DIR` in PowerShell (current session and optional persistent user environment variable):

```powershell
New-Item -ItemType Directory -Force -Path "C:\Users\jorda\Workspace\Tools\overseer\cortex-exchange" | Out-Null
$env:CORTEX_OVERSEER_EXCHANGE_DIR = "C:\Users\jorda\Workspace\Tools\overseer\cortex-exchange"
[Environment]::SetEnvironmentVariable("CORTEX_OVERSEER_EXCHANGE_DIR", "C:\Users\jorda\Workspace\Tools\overseer\cortex-exchange", "User")
```

Both `scripts/overseer-bridge-cli.mjs` and `dashboard/server.mjs` honor `CORTEX_OVERSEER_EXCHANGE_DIR`, including when launched from an isolated git worktree.

### Step 4: Verify alignment and stage outbound memories

```powershell
# 1. Confirm doctor reports ALIGNED
node scripts/overseer-bridge-cli.mjs --doctor --fix-plan

# 2. Preview inbound records from Overseer (read-only)
node scripts/overseer-bridge-cli.mjs --inbound --dry-run

# 3. Stage outbound Cortex memories into the aligned shared cortex-exchange directory
node scripts/overseer-bridge-cli.mjs --outbound --apply
```

If you also want to materialize `overseer-inbound-staged.jsonl` locally during `--inbound --apply`, omit `--apply-dir` (when using `CORTEX_OVERSEER_EXCHANGE_DIR`) or pass `--apply-dir .omo/evidence/overseer-bridge` so inbound writes stay inside Cortex-owned staging.

## Remediation option B: Read-only inspection without changing `C:\ProgramData\Overseer`

If the Windows service must keep `C:\ProgramData\Overseer\cortex-exchange` unchanged, you can still inspect live Overseer exports from Cortex CLI and the dashboard in read-only mode:

```powershell
$env:CORTEX_OVERSEER_EXCHANGE_DIR = "C:\ProgramData\Overseer\cortex-exchange"
node scripts/overseer-bridge-cli.mjs --inbound --dry-run --exchange-dir "C:\ProgramData\Overseer\cortex-exchange"
```

Never pass `--apply` against `C:\ProgramData\Overseer`; stage Cortex outbound files only into Cortex-owned `.omo/evidence/overseer-bridge` or an external aligned `cortex-exchange` directory outside `C:\ProgramData\Overseer`.
