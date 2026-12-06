# Cortex <-> Overseer `exchange_dir` Alignment Guide

This document explains why Cortex and the Overseer Windows service can diverge on relative `cortex-exchange` paths, how both sides align on the canonical shared directory **`C:\Users\Public\overseer-cortex-exchange`** (`"C:/Users/Public/overseer-cortex-exchange"` in `config/memory.toml`), and how to remediate safely without agents modifying `C:\ProgramData\Overseer`.

## Why relative `exchange_dir = "cortex-exchange"` diverges

If `Tools/overseer/config/memory.toml` or `C:\ProgramData\Overseer\memory.toml` uses a relative directory name (`exchange_dir = "cortex-exchange"`), three different path resolutions occur:

1. **Overseer Windows service (`ov-daemon-memory`)**
   - In `Tools/overseer/crates/ov-daemon-memory/src/memory.rs`, `try_load_memory_file_config` loads `<data_dir>/memory.toml` (or `<data_dir>/config/memory.toml`).
   - `run_cortex_sync_with_mode` checks `raw_dir.is_absolute()`. When `exchange_dir` is relative (`"cortex-exchange"`), it resolves `self.data_dir.join(raw_dir)`.
   - In Windows service mode (`data_dir = C:\ProgramData\Overseer`), that resolves to **`C:\ProgramData\Overseer\cortex-exchange`**. The service writes `overseer-export.jsonl` there and reads `cortex-export.jsonl` from there.
2. **Overseer repo-local staging**
   - Relative `"cortex-exchange"` from the Overseer repo resolves to `C:\Users\jorda\Workspace\Tools\overseer\cortex-exchange` (gitignored via `/cortex-exchange/` in `Tools/overseer/.gitignore`).
3. **Isolated Cortex git worktrees**
   - Inside a worktree (for example `C:\Users\jorda\.gemini\antigravity\worktrees\<id>\<worktree>-cortex`), a worktree-relative `../../overseer/cortex-exchange` shifts to `<worktree-parent>\overseer\cortex-exchange`, which typically does not exist.

Because of this split, the canonical aligned configuration uses **`C:\Users\Public\overseer-cortex-exchange`** (`exchange_dir = "C:/Users/Public/overseer-cortex-exchange"` in `config/memory.toml`) as the single shared directory across the Overseer Windows service, `Tools/overseer/config/memory.toml`, and `scripts/overseer-bridge-cli.mjs` (`defaultExchangeDir()` defaults to `C:\Users\Public\overseer-cortex-exchange` on Windows when `CORTEX_OVERSEER_EXCHANGE_DIR` is unset).

## Safety boundaries enforced by `scripts/overseer-bridge-cli.mjs`

- **Dry-run by default:** `scripts/overseer-bridge-cli.mjs` defaults to `--dry-run` (read-only).
- **`C:\ProgramData\Overseer` is strictly read-only for Cortex CLI:** Any `--apply` write targeting `C:\ProgramData\Overseer` (including `--outbound --apply` or `--inbound --apply`) is hard-refused. Agents must never edit `C:\ProgramData\Overseer` or run Windows installer scripts.
- **Tracked repo paths are hard-refused:** `--apply` refuses writes inside `.git` or any non-gitignored path inside a git repository.
- **Inbound staging stays Cortex-owned:** `--inbound --apply` writes `overseer-inbound-staged.jsonl` only to Cortex-owned staging paths (such as `.omo/evidence/overseer-bridge` or temp test directories), never to `C:\Users\Public\overseer-cortex-exchange`, `Tools/overseer`, or external shared directories.
- **Outbound staging into the canonical or aligned shared `exchange_dir`:** `--outbound --apply` explicitly permits writing `cortex-export.jsonl` to `C:\Users\Public\overseer-cortex-exchange` (the Windows CLI default when `CORTEX_OVERSEER_EXCHANGE_DIR` is unset), or via `--exchange-dir <path>` / `CORTEX_OVERSEER_EXCHANGE_DIR` pointing to an external user-writable `cortex-exchange` directory (or gitignored `cortex-exchange` directory) outside `C:\ProgramData\Overseer` and outside tracked repo files.

## Remediation option A: Align on `C:\Users\Public\overseer-cortex-exchange` (canonical)

Use the canonical shared user- and service-writable directory outside `C:\ProgramData\Overseer` and outside tracked repositories:

```text
C:\Users\Public\overseer-cortex-exchange
```

> **Permissions note:** On Windows, grant both `NT AUTHORITY\INTERACTIVE` and `NT SERVICE\Overseer` modify + delete-child inherited permissions (`(OI)(CI)(M,DC)`) on `C:\Users\Public\overseer-cortex-exchange`.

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
exchange_dir = "C:/Users/Public/overseer-cortex-exchange"
export_file = "overseer-export.jsonl"
import_file = "cortex-export.jsonl"
sync_interval_minutes = 15
bridge_omo_memory = true
```

Edits to `memory.toml` take effect in `ov-daemon-memory` without an Inbox tap. `Tools/overseer/config/memory.toml` uses the same `exchange_dir = "C:/Users/Public/overseer-cortex-exchange"` setting for repo parity.

### Step 3: Point Cortex CLI and dashboard to the same path

On Windows, `scripts/overseer-bridge-cli.mjs` defaults to `C:\Users\Public\overseer-cortex-exchange` when `CORTEX_OVERSEER_EXCHANGE_DIR` is unset (including from isolated git worktrees). To override or pin `CORTEX_OVERSEER_EXCHANGE_DIR` explicitly across shells and `dashboard/server.mjs`:

```powershell
New-Item -ItemType Directory -Force -Path "C:\Users\Public\overseer-cortex-exchange" | Out-Null
$env:CORTEX_OVERSEER_EXCHANGE_DIR = "C:\Users\Public\overseer-cortex-exchange"
[Environment]::SetEnvironmentVariable("CORTEX_OVERSEER_EXCHANGE_DIR", "C:\Users\Public\overseer-cortex-exchange", "User")
```

### Step 4: Verify alignment and stage outbound memories

```powershell
# 1. Confirm doctor reports ALIGNED
node scripts/overseer-bridge-cli.mjs --doctor --fix-plan

# 2. Preview inbound records from Overseer (read-only)
node scripts/overseer-bridge-cli.mjs --inbound --dry-run

# 3. Stage outbound Cortex memories into C:\Users\Public\overseer-cortex-exchange\cortex-export.jsonl
node scripts/overseer-bridge-cli.mjs --outbound --apply
```

If you also want to materialize `overseer-inbound-staged.jsonl` locally during `--inbound --apply`, omit `--exchange-dir` (or pass `--apply-dir .omo/evidence/overseer-bridge`) so inbound writes stay inside Cortex-owned staging.

## Remediation option B: Read-only inspection without changing `C:\ProgramData\Overseer`

If the Windows service must keep `C:\ProgramData\Overseer\cortex-exchange` unchanged, you can still inspect live Overseer exports from Cortex CLI and the dashboard in read-only mode:

```powershell
$env:CORTEX_OVERSEER_EXCHANGE_DIR = "C:\ProgramData\Overseer\cortex-exchange"
node scripts/overseer-bridge-cli.mjs --inbound --dry-run --exchange-dir "C:\ProgramData\Overseer\cortex-exchange"
```

Never pass `--apply` against `C:\ProgramData\Overseer`; stage Cortex outbound files only into Cortex-owned `.omo/evidence/overseer-bridge`, `C:\Users\Public\overseer-cortex-exchange`, or an external aligned `cortex-exchange` directory outside `C:\ProgramData\Overseer`.
