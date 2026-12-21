# Use cases and playbooks

This guide turns the feature list into concrete workflows. Each section covers
the situation, what goes wrong without `pi-persistent-mode`, what the package
does, a sample prompt, and how to tune it.

All examples assume the package is installed:

```bash
pi install git:github.com/Jenpo/pi-persistent-mode
```

## 1. Multi-step refactor, migration, or feature work

**Situation.** The model plans work, edits several files, runs tests, fixes
failures, and writes a status summary between phases.

**Without it.** Every phase summary ends the run. The model may leave the todo
board stale, declare `DONE` without re-running tests after the last edit, or
end with "next step: run the integration tests" and hand control back.

**With it.**

- Pending todos keep the run moving until they are cleared or explicitly
  deferred.
- Editing files increments an edit version. A verification command only counts
  for the current edit version and must be relevant: tests/typechecks/linters
  count anywhere; `curl`, `grep`, or scripts must be tied to a changed path.
- If the last edit is unverified, a `DONE` gets one `verify_first` nudge. If the
  model still does not verify, the stop is labelled `done_unverified` (visible
  in status) rather than pretending success.
- A `DONE` that still mentions "next: …" gets one `done_contradiction` nudge.
- Todo boards that are never created or never moved trigger a bounded reminder;
  repeated fake updates do not reset the progress fuses indefinitely.

**Sample prompt.**

```text
Migrate the settings loader from JSON to YAML, update all call sites and tests,
and run the full test suite until it passes. Don't stop at a plan — implement
and verify it.
```

**What you might see.**

- During the task, `/autocontinue status` shows counters such as `used 7/40`,
  checkpoint cap, wall-clock limit, and todo state.
- At the end, the final verification command and its result should be in the
  transcript; a paused run stops with a reason you can inspect.

**Tuning.** Defaults are usually right. For a very large migration with many
legitimate phases, raise `PI_AUTO_CONTINUE_MAX` (or `/autocontinue max 80`).
Keep zero-progress fuses enabled.

## 2. Waits: builds, renders, downloads, training, deployment readiness

**Situation.** The next step depends on a long-running command or an external
condition (artifact exists, service responds, build finishes).

**Without it.** The model either blocks in a foreground command, writes a
`DONE: started the job, waiting for it` that ends the session, or polls with
`sleep` for many model turns.

**With it.** Use the background tools explicitly:

```text
# 1. Start the long job
bg_run(command="npm run build", label="production build", timeout_ms=1800000)

# 2. Do independent work while it runs (optional)

# 3. Register a completion condition for an external process or artifact
bg_watch(check="test -f dist/index.js && test -d dist/assets", label="build artifacts", interval_s=20, max_hours=1)
```

Behavior:

- `bg_run` returns immediately with `task_id`, `pid`, `log_dir`, and timeout.
  Output goes to `<stateDir>/<task_id>/stdout.log` and `stderr.log`; the wrapper
  writes `exit_code` when the command ends.
- A terminal task (`completed`, `failed`, `timed_out`, `cancelled`, `orphaned`)
  produces exactly one follow-up notification with `event_id`, status, exit
  code, and a short output tail. If delivery throws, the notification is retried
  on a later sweep.
- The notification instructs the model to call `bg_status(id=...)` and verify
  real output before claiming success. A dead process with no exit code is
  `orphaned`, never `completed`.
- While a task is still `running` and there are no pending todos,
  `auto-continue` settles quietly (`bg_wait`) instead of spending model turns
  polling. The completion notification wakes the session.
- `timeout_ms` kills the whole process group; exit code 124 maps to `timed_out`.
- `bg_watch` accepts `interval_s` down to 10 seconds, and `max_hours` up to 24.
  Defaults are 120 seconds and 6 hours.

**Tuning.** Prefer longer `max_hours` and independent `bg_watch` conditions over
larger continuation budgets. Keep `PI_BG_NOTIFY=1` (default). In interactive Pi,
notifications wake the session directly. In headless `pi -p`, notifications are
suppressed by default because no turn can run after exit; set
`PI_BG_NOTIFY_HEADLESS=1` only when your runner provides re-entry for the
notification turn.

## 3. Research-heavy tasks and fact-finding

**Situation.** You ask for an upstream issue check, a competitor comparison, or
"SOTA approaches for X".

**Without it.** The model sometimes writes a plausible summary from memory and
never calls a search/fetch tool. In our 7-day replay, only 25 of 81 research
requests actually called a research tool.

**With it.** If the user's message clearly asks for external research (words
like "search", "research", "compare", "upstream issue", "best practices", "paper",
"open-source implementation") and the run ends with `DONE` without any recognized
research call, `auto-continue` nudges once to actually search. Recognized
research tools include `web_search`, `web_fetch`, `deep_research`, `tavily`,
`exa_search`, and `x_search`-style names, either as direct tools or invoked from
a shell command.

A local-only task is not blocked if the final message explicitly says research
was not needed (for example "未外搜：only local config changed" or an equivalent
no-external-search explanation). The nudge happens at most once per run, so it
cannot loop on a broken search tool.

**Sample prompt.**

```text
Research how the top three open-source queue libraries handle exactly-once
delivery, cite primary sources, and recommend one for our workload.
```

**Tuning.** No extra configuration. If you use custom search tool names not
matched by the built-in patterns, mention the tool name in your prompt so the
model calls it; the rule only checks whether a recognized call occurred.

## 4. Long unattended runs (overnight or backlog mode)

**Situation.** You want bounded progress without sitting at the keyboard, but
you still want human gates respected.

```bash
PI_AUTO_CONTINUE=auto \
PI_AUTO_CONTINUE_MAX=80 \
PI_AUTO_CONTINUE_MAX_MINUTES=480 \
pi
```

What remains enforced regardless of budget:

- Authorization-sensitive requests (payment, deletion, publishing, credential
  entry, cross-machine writes, required human verification) stop the run after
  at most one bounded nudge.
- Explicit stop/ban instructions set a latch for 24 hours; only a clear later
  "continue" or `/autocontinue on` releases it.
- Aborted runs are not automatically revived by the normal settlement path.
- Repeated identical stop reasons and zero todo progress hit fuses.
- Background waits use event notifications instead of model polling.

**Tuning.** Raise `PI_AUTO_CONTINUE_JUDGE` only if you want an LLM second opinion
on eligible stop decisions; it is off by default and capped at
`PI_AUTO_CONTINUE_JUDGE_MAX` calls per user request (default 2). The judge cannot
override authorization asks or hard gates.

## 5. Long sessions that hit context compaction

**Situation.** A session runs long enough to be compacted, sometimes repeatedly.

**Without it.** Compaction lands between events, and the run stops right after
compaction even though the task is alive. In our 10-day replay, 198 of 287
compactions were followed by a manual "continue".

**With it.** `auto-continue` re-evaluates after compaction, with bounded waiting
(`PI_POST_COMPACT_WAIT_MS`, default 20 seconds) for the session to settle. If a
run would continue on a session that has been compacted at least 3 times or is at
least 8 hours old, it writes a handoff document to
`~/.pi/agent/handoff/<...>.md` containing the goal, pending items, last message,
edit/verification status, and reason. Only if that atomic write succeeds does it
stop the old session and tell you to continue in a fresh session from the
handoff. If the write fails, it keeps working.

**Note.** Compaction on an otherwise healthy, short session continues normally;
rotation is reserved for old or repeatedly compacted sessions.

## 6. Strict completion-promise loops (Ralph style)

**Situation.** You have a well-defined completion marker — a generated file, a
passing suite printed as `ALL_DONE`, a migration summary containing
`MIGRATION_COMPLETE` — and you want iteration until that marker exists.

```text
/ralph-loop ALL_DONE 50 Finish the migration and make all tests pass
```

- The guard writes `.pi-ralph-loop.json` in the session working directory (or
  `$PI_RALPH_LOOP_FILE`).
- On every `agent_settled`, it reads the last assistant text. If the promise is
  absent and iterations remain, it increments the counter and sends a follow-up
  telling the model the iteration count, missing promise, and goal.
- When the promise appears, or `iteration >= max_iterations` (default 100), the
  loop file is deleted and a notice is shown.
- `/ralph-stop` deletes the loop file immediately.

**When to use which:** use `auto-continue` for ordinary goal-driven work where
stopping at completion and blockers makes sense. Use `ralph-loop-guard` when the
completion condition is a literal promise and you want a simple stop-hook
contract. The guard is orthogonal: it does not evaluate todos or authorization
gates, so avoid arming both for the same run unless you explicitly want the
promise contract to dominate.

## 7. Blocked vs. waiting vs. hand-back

These three endings look similar in transcript text but need different handling:

| Ending | Example | Package behavior |
| --- | --- | --- |
| Real blocker / decision gate | `BLOCKED: staging credentials are missing` or `NEED_DECISION: approve the paid plan?` | Honored. Authorization asks get at most one bounded nudge. An explicit next step in a blocker with remaining work can get a bounded nudge (up to 3 blocker nudges), never an unbounded retry. |
| Waiting on time/external process | "waiting for the render to finish" | If a background task is running and no todo remains → settle quietly (`bg_wait`). If no background task exists, a `DONE` claiming work is still running gets one nudge to register `bg_watch` (or explain the process is irrelevant and re-state `DONE`). |
| Unnecessary hand-back | "Which approach do you prefer?" for a choice the goal already determines | One `owner_question` correction to decide and proceed; second occurrence stops. Genuine human-decision asks are excluded. |

A wait condition should be registered with `bg_watch` rather than written as
`BLOCKED: waiting for build`, because the event wake-up is what lets the session
continue without you.

## 8. Verification false positives and shell edits

Edits made by shell commands (`sed -i`, `perl -i`, `patch`, `git apply`,
`git checkout/restore`, `mv/cp/rm/mkdir/touch/chmod/ln`, redirections outside
tmp, `dd of=`) count as dirtying the workspace just like `edit`/`write` tools.
Verification commands in `/tmp`, test fixtures, or looking only at
`git status`/`git diff` do not count as functional verification. Temporary-only
commands are scrubbed before shell-edit classification.

Relevance rules:

- Strong verifiers (pytest, npm test, node --test, tsc, eslint, biome, go test,
  cargo test, swift test, vitest, jest, bun test/run, bash -n, python -m pytest /
  compileall) always count as verification.
- Other commands (`curl`, `grep -c`, `rg -c`, scripts) must reference a changed
  file name/path, unless paths are unknown (shell-only edits fall back to
  lenient matching).
- If the final `DONE` explains why verification is unnecessary (pure docs,
  read-only audit, no code involved), the run can stop `done`.

## 9. Choosing settings by workload

| Workload | Suggested settings | Why |
| --- | --- | --- |
| Normal interactive coding | Defaults | Conservative budget and fuses. |
| Large multi-phase migration | `PI_AUTO_CONTINUE_MAX=60..80` | More phase boundaries without removing fuses. |
| Builds/downloads/renders | Keep defaults; use `bg_run` + `bg_watch` | Event-driven waits, no model polling. |
| Cost-sensitive / exploratory | `PI_AUTO_CONTINUE_CHECKPOINT_MAX=6`, judge off | Fewer speculative continuations. |
| Long unattended run | Larger `PI_AUTO_CONTINUE_MAX_MINUTES`, judge optional | More autonomy; auth gates and latches unchanged. |
| Strict promise loop | `/ralph-loop PROMISE 50 goal` | Explicit completion contract. |

## 10. Diagnosing behavior

- Check `/autocontinue status` first: it shows enabled state, `used/budget`,
  checkpoint cap, wall-clock limit, todo status, last settle decision, and any
  active stop latch.
- Structured receipts are recorded in the session for continue/stop decisions,
  lane waits, judge verdicts, and pending-subagent expiry. They include reason
  codes such as `pending_todos`, `verify_first`, `done_unverified`,
  `done_contradiction`, `owner_question`, `research_skipped`, `bg_wait`,
  `wave_none_fuse`, `same_reason_loop`, `no_progress`, `budget`, and `wall_clock`.
- Background tasks: inspect `~/.pi/agent/state/bg-tasks/<task-id>/` for
  `task.json`, logs, and `exit_code`, or call `bg_status(id=...)`.
- Ralph loop: check or delete `.pi-ralph-loop.json` (or run `/ralph-stop`).
- Stop latch: `~/.pi/agent/state/auto-continue/agent-stop-latch.json`; a clear
  "continue" or `/autocontinue on` releases it. TTL is 24 hours.

## 11. Common pitfalls

- **`bg_watch` condition never becomes true:** it runs until `max_hours`, then
  becomes `timed_out` (rc=124). Use a condition that is specific and testable
  from a shell (`test -f`, `curl -sf`, a health endpoint, a marker file).
- **Headless runs never receive completion wake-ups:** interactive defaults
  suppress them when there is no UI to avoid impossible turns. See
  `PI_BG_NOTIFY_HEADLESS` and provide an external re-entry runner if needed.
- **Model ignores the todo board:** the reminders are hints, not proof. After
  repeated no-movement the fuses stop the run rather than burning budget.
- **Expecting English nudge text:** current nudge templates are Chinese; see
  Limitations in the README.
- **Relying on `auto-continue` for irreversible approvals:** it stops at them by
  design. Always keep real approval controls for destructive or paid actions.
