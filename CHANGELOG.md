# Changelog

## 0.1.0 — 2026-11-27

Initial GitHub distribution of the repaired DSH session relay plugin.

- Prepare a persisted handoff at 85 model attempts and roll over after 90 attempts.
- Handle explicit `session_turn_limit_exceeded` failures before the local threshold.
- Preserve requested rollover across persistence failures and reloads; prevent stale error reports from overwriting newer handoffs.
- Wait for idle state, owned jobs and subagents before creating a unique successor.
- Preserve workspace membership, effective working directory, pending input attachments and eligible goal budgets.
- Show a compact composer status bar, retry control and successor navigation using DSH RPC.
- Scope session identity headers to the configured default provider, model and exact gateway route.
- Include 113 regression tests in the source repository. Runtime modules are identical to the repaired local plugin; distribution adds metadata and portable documentation.

Supplier-side counter reset and full desktop navigation remain environment-dependent and are not claimed as verified.
