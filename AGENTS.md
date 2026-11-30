# Cortex project instructions

## Decision questions in OhMyOpenAgent

Default requested by the user on November 3, 2026:

- Present material decisions needing user input in a clickable questionnaire.
  Use the host's native question tool, not a prose-only list of choices.
- Batch independent, non-urgent decisions into one questionnaire when practical.
  Do not interrupt for routine details already settled by source or prior answers.
- For an urgent or blocking decision, pause the affected work, send the question
  immediately, and wait for the user's answer or the delegated architect's ruling.
  Continue unrelated work only when it does not depend on that answer.
- The user explicitly authorizes consulting the project's Google/Argon architect
  through Agent Bridge for these decisions. Its session name may change: verify
  the sender's session identity, architect role, and Google/Argon provider/model
  metadata rather than relying on a display name alone.
- Record the question, answer, source, and scope. Distinguish the user's own
  answer from a delegated architect ruling; do not attribute one as the other.
- Apply this default unless the user explicitly overrides it for the current
  task, including an overnight/autonomous grant covering the relevant decisions.
  An exception applies only within its stated scope. Silence, timeouts, a
  resumed session, or merely mentioning bedtime does not grant autonomy.
- Use the host's supported approval mechanism for permission grants. A
  questionnaire answer or delegated ruling does not manufacture a missing
  capability or expand authorization beyond its stated scope.

The ownership and composition boundaries relevant to current decisions are in
[docs/cortex-ownership.md](docs/cortex-ownership.md).
The user's accepted integration choices and work order are recorded in
[docs/cortex-decisions.md](docs/cortex-decisions.md).

<!-- OPENWIKI:START -->

## OpenWiki

This repository has a generated `openwiki/` evidence index. It is optional just-in-time context, not required startup reading.

- Do not enumerate, preload, or search wikis at task start. Use retrieval when the user asks for it, when unfamiliar architecture or dependency behavior materially affects the task, or when source inspection leaves an important uncertainty. Stop once the question is grounded.
- When those conditions apply and OpenWiki retrieval tools are available, use `openwiki_search` for just-in-time context and `openwiki_read` for the relevant complete sections. If search returns `workspace_required`, ask which listed workspace to use and retry with its ID.
- Use `openwiki_list_workspaces` or `openwiki_list_wikis` when workspace membership itself needs to be discovered.
- If the retrieval tools are unavailable, read `openwiki/quickstart.md` and follow its links to the relevant pages.
- Treat source code and tests as authoritative. A brief's unknowns and review items are verification gaps, not automatic requirements.
- Prefer the narrowest quiet validation that proves the changed behavior. Preserve complete failure output.

The scheduled OpenWiki GitHub Actions workflow refreshes the repository wiki. Do not hand-edit generated OpenWiki pages unless explicitly asked; prefer updating source code/docs and letting OpenWiki regenerate.

<!-- OPENWIKI:END -->
