# Changelog

## Unreleased

- Fix `rotate_session` repeatedly stopping the same session: persist
  `rotated_at` and treat rotation as a one-time handoff per session.
- Notify when stopping with `bg_wait`, so users know completion notifications
  will wake the session.
- Add `docs/AUDIT-2026-12.md` with aggregated production replay findings from
  real Pi long-task sessions.
- Refine D4 classification for technical/project autonomy: authorization or
  approval asks about code, config, scripts, files, switches, tests, local
  deployment, or implementation choices are treated as self-decidable owner
  questions (nudged once to decide and record a decision) instead of hard
  `authorization_ask` stops. Genuine D4 boundaries (payment, irreversible
  deletion of important content/assets, public release/launch, credentials or
  login/captcha, permission expansion, cross-machine or production writes,
  physical power actions) remain hard stops. Technical `NEED_DECISION:` lines
  also route to the self-decide nudge.
- Broaden external-wait detection for `BLOCKED`/`DONE` texts: device offline or
  unreachable (`WP`/host/service), sleep, scheduled windows (`白班窗口`/`夜窗`/
  `QUEUED`), still-running training steps, and "waiting for recovery/release"
  phrasings now route to the `wait_register` nudge (register `bg_watch` for an
  automatic wake-up) instead of stopping as a plain blocker. Completed/ended
  wait phrases are stripped first so a finished window is not misread as still
  waiting.
- Reduce false-block warnings found in Pi session transcripts:
  - `todo_no_progress` on a task that is explicitly waiting on an external
    condition now routes once to `wait_register` (register `bg_watch`), then
    settles quietly as `external_wait` instead of warning
    `todo_no_progress_unrefreshed`.
  - `DONE` with remaining todos that explicitly describe a future time window /
    trigger condition settles as `done_wait` instead of warning
    `done_with_pending_todos`.
  - Browser-scoped stop latch only counts as touched if browser actions occurred
    recently in the current segment (within 6 non-browser tools); older browser
    work no longer freezes unrelated long-task continuations with a stale
    `stop_latched` warning.

## 1.0.0 - 2026-12-21

Initial public release.

- `auto-continue`: bounded automatic continuation for settled runs, with safety
  gates for blockers, decisions, review-required states, and authorization
  boundaries.
- `background-tasks`: `bg_run`, `bg_status`, `bg_kill`, and `bg_watch` tools
  with completion wake-ups.
- `ralph-loop-guard`: promise-driven loop guard with `/ralph-loop` and
  `/ralph-stop`.
- Isolated unit tests: 17 passing.
- Documentation: README with background, pain-point analysis, and use cases;
  plus detailed use-case playbooks, configuration reference, architecture notes,
  and community announcement drafts under `docs/`.
