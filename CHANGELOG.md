# Changelog

## Unreleased

- Sync the repository mirror with the live production extensions (2026-12-25):
  - `auto-continue`: add long-run timeboxes (`parseRunUntil`, `RUN_UNTIL`,
    `loadRunUntil`/`saveRunUntil`, deadline wrap-up turn, `run_until`,
    `run_until_next`, `run_until_verify`, `run_until_exhausted`), gate triage
    (`gateTriageKind` → `gate_triage_credential` / `gate_triage_object`),
    closeout evidence (`isCloseoutCall` → `done_closeout`), residual-work and
    wait-aware DONE handling (`done_residual`, `bg_wait_parallel`,
    `DONE_WAITING`), persistent-blocker deduplication (`blockerSeen` →
    `blocker_standing`), bounded `done_long_run` reviews, lane recovery after
    transport aborts (`lane_recover`, `classifyAbort`, `nextLaneStepMs`),
    implicit long-run detection for colloquial owner requests, automatic
    rotation resume prompts (`rotateResumePrompt`), `research_skipped` using
    `search_reach`/`market_recall`, and `done_long_run` nudges that always
    include the original task and ask for item-by-item verification.
  - `background-tasks`: persist `session_file`/`owner_pid`, and add
    `adoptTasks` so `/pi-rotate` moves unnotified background tasks to the new
    session.
  - Keep the live production regression suites mirrored (`tests/auto-continue*.test.ts`,
    `tests/background-tasks.test.ts`); all 17 tests pass.

- Remove todo-staleness stop interceptions (owner 2026-12-24/25): todos that
  are stale, never created, not progressing, or unrefreshed at closeout now
  always continue with a `todo_force_refresh` nudge instead of stopping
  (`stale_todo_unrefreshed`, `todo_never_started_unrefreshed`,
  `todo_no_progress_unrefreshed`, `todo_tail_unrefreshed_stuck`) or warning
  `todo 连续没刷新：已停止续跑…`. The `wave_none` fuse likewise switches from
  `checkpoint` to `todo_force_refresh` instead of stopping as `wave_none_fuse`
  and no longer emits the owner warning. `todo_force_refresh` is exempt from
  `same_reason_loop`; budget, wall clock, and generic `no_progress` remain
  bounded backstops. The `external_wait`/`wait_register` detour for
  `todo_no_progress` was removed since todo gates never stop; external-wait
  `BLOCKED`/`DONE` handling still routes to `wait_register`.
- Fix `rotate_session` repeatedly stopping the same session: persist
  `rotated_at` and treat rotation as a one-time handoff per session.
- Notify when stopping with `bg_wait`, so users know completion notifications
  will wake the session.
- Add `docs/AUDIT-2026-12.md` with aggregated production replay findings from
  real Pi long-task sessions.
- Refine authorization/D4 gate handling for technical/project autonomy:
  credential/login/permission asks and requests to authorize non-D4 objects
  (code, config, scripts, files, switches, tests, local deployment, document
  reversion) first route to one self-triage nudge (`gate_triage_credential` /
  `gate_triage_object`) instead of immediately hard-stopping. Genuine D4
  boundaries (payment, irreversible deletion of important content/assets,
  public release/launch, credentials or login/captcha, permission expansion,
  cross-machine or production writes, physical power actions) remain hard
  stops.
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
- Residual fixes from live replay (2026-12-24):
  - Rotation guards: skip rotation when already rotated, when a long run is
    active, when todos remain pending, when subagents are pending, or when
    unverified edits exist; persist `rotated_at` so one session stops at most
    once. Also treat an existing handoff file on disk
    (`~/.pi/agent/handoff/<sessionId>.md`) as permanent proof of rotation:
    rotation state keeps only the latest 40 records, so active old sessions
    were evicted and kept stopping with `rotate_session` every step. Prevents
    repeated `rotate_session` interruptions mid-long-run.
  - `same_reason_loop` fuse now exempts bounded long-run reasons
    (`long_run`, `done_long_run`, `run_until`, `run_until_next`).
  - Waiting/status-only `DONE` explanations (`验收依据沿用`, `挂机状态`,
    `不需要再验收`, etc.) count as no-verify explanations; `PENDING_WAIT`
    with pending todos settles quietly as `done_wait`.
  - Non-retryable provider errors (400 `invalid_request_error`, image count,
    context length, request too large) stop immediately as
    `outcome:error_fatal` instead of retrying three times.
  - Fix pacing false positive: `睡眠呼吸暂停通知` / `暂停通知` no longer match
    the owner "stop" pattern.
  - Broaden `VERIFY_COMMAND` for read-only verification: `tar -t*`,
    `gzip -t`, `diff`, `cmp`, `wc`, `stat`, `file`, `launchctl list`,
    `pgrep`, `unzip -l`.
  - Hot reload in long tasks: when a tested release is waiting to reload
    (`state/hot-reload/<sid>.json` mark), the continuation gate now yields once
    so the run reaches idle and the reload command can execute; the mark is
    updated with `resume: true` so the task resumes automatically after reload.
    Previously long-running turns kept the session busy and old code stayed
    loaded indefinitely. Failed reloads clear the stale mark and retry on the
    next `agent_end`.
  - Strict closing-marker parsing: `closingMarkerText` strips fenced code
    blocks and quote lines and keeps only the last 12 visible non-empty lines
    for `DONE`/`BLOCKER`/`NEED_DECISION`/`RUN_EXHAUSTED` checks, so example
    markers inside code blocks, quotes, or buried mid-message text no longer
    control continuation decisions.
  - Optional external completion verification: set
    `PI_COMPLETION_VERIFY_CMD` or write `state/completion-verify/<sid>.cmd`.
    When configured, a `DONE` is trusted only after the command exits `0`;
    failure sends one corrective continuation with the command and output,
    then stops as `done_completion_verify_failed`.
  - Timebox deadline wrap-up: when a deadline expires without a closing
    marker, emit one `run_until_wrapup` turn; afterward stop as
    `run_until_deadline` regardless of pending todos. Expired deadlines are
    cleared on a new owner message.
  - Rate-limit/quota waiting: `429`/quota/`rate_limit` errors route to
    `error_rate_limit_wait`, parsing `Retry-After` or human durations
    (`try again in 2m 30s`) with exponential backoff and a bounded wait count
    (`RATE_LIMIT_WAIT_MAX`, default 3), then stop as
    `outcome:error_rate_limit_exhausted`. Non-retryable 400 errors still stop
    immediately as `outcome:error_fatal`.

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
