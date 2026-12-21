# Community announcement drafts

Ready-to-post announcements for the Pi community. Adjust claims only if the
repository changes; the install command and links below are current.

Official sharing channel (from Pi's docs):

- Discord `#share-your-extensions`: <https://discord.com/channels/1456806362351669492/1457744485428629628>
- Pi Discord invite: <https://discord.com/invite/3cU7Bz4UPx>

## Discord / GitHub Discussion (English, main post)

**Title:** `pi-persistent-mode` — persistent mode for Pi: bounded auto-continue + background tasks + Ralph loop guard

```text
Hi Pi community 👋

I built pi-persistent-mode, a small package for long-running Pi tasks.

Problem: Pi settles the run whenever the model replies with text and no tool call.
On multi-step work that means typing "continue" at every phase summary — or adding
unbounded auto-retry that burns tokens or walks past a decision that needs a human.

In our own production session replays: 346 of 495 plain-text stops were followed by
a manual "continue"; 60% of "done/blocked" stops needed a push; 198 of 287 context
compactions were followed by a manual continue. So this package targets each of
those failure modes with a bounded, deterministic rule instead of one global retry.

What's in the package (3 independent extensions, opt-in together):

1. auto-continue — hooks agent_before_settle / turn_end / agent_settled.
   Deterministic rules decide continue vs stop based on pending todos, long-run
   intent, verification evidence, blockers, and safety gates.
   - Edits without a relevant successful verification command are not accepted as
     DONE on the first pass.
   - BLOCKED / NEED_DECISION / authorization-sensitive asks (payment, deletion,
     publishing, credentials, cross-machine writes) stop the loop.
   - Bounded: 40 continuations per user request, 240 min wall clock, zero-progress
     fuses, stop/ban latches. Optional one-shot LLM judge on eligible stops (off by
     default; uses the current Pi model).
   - /autocontinue on|off|status|max N|reset

2. background-tasks — bg_run / bg_status / bg_kill / bg_watch tools.
   Long commands run in their own process group with durable logs and exit codes;
   the session gets one idempotent completion notification that wakes it up.
   bg_watch wakes on a condition (exit 0) or timeout. auto-continue knows a running
   background task is a wait state, so the model doesn't poll.

3. ralph-loop-guard — /ralph-loop <PROMISE> [MAX] [goal] + /ralph-stop.
   A Ralph-style stop hook: keeps iterating until the completion promise appears
   or the iteration cap is reached.

Install from GitHub (no npm publish yet):
  pi install git:github.com/Jenpo/pi-persistent-mode
Or try once:
  pi -e git:github.com/Jenpo/pi-persistent-mode

Repo: https://github.com/Jenpo/pi-persistent-mode
Docs: README + docs/CONFIGURATION.md + docs/ARCHITECTURE.md
Tests: 17/17 passing (isolated state, Node 22+).

Feedback, edge cases, and PRs are welcome — especially if you have long-running
workflows where the continuation rules over- or under-trigger.
```

## Short Discord post

```text
**pi-persistent-mode** — keep long Pi tasks moving without babysitting the loop.

• auto-continue: bounded settle-time continuation with todo/verification gates; stops on BLOCKED, decision requests, and auth-sensitive actions
• background-tasks: bg_run / bg_status / bg_kill / bg_watch with durable logs + one-shot wake-ups
• ralph-loop-guard: /ralph-loop promise stop-hook

Install: `pi install git:github.com/Jenpo/pi-persistent-mode`
Repo: https://github.com/Jenpo/pi-persistent-mode
(MIT, 17 tests, no telemetry)
```

## GitHub release notes

```markdown
## pi-persistent-mode v1.0.0

Persistent mode for [Pi](https://pi.dev): bounded automatic continuation,
event-driven background tasks, and a promise-based Ralph loop guard.

### Included

- **auto-continue** — deterministic continue/stop decisions on `agent_before_settle`
  and related lifecycle events, with verification evidence checks, todo hygiene,
  hard safety gates, bounded budgets, and an optional LLM judge.
- **background-tasks** — `bg_run`, `bg_status`, `bg_kill`, `bg_watch` with durable
  per-task logs/exit codes and idempotent completion notifications.
- **ralph-loop-guard** — `/ralph-loop <PROMISE> [MAX] [goal]` and `/ralph-stop`.

### Install

```bash
pi install git:github.com/Jenpo/pi-persistent-mode
```

### Verification

- 17/17 unit tests passing on Node 22 (`npm test`)
- Isolated `pi install` registration verified
- Extensions use only public Pi extension APIs (`pi.on`, `registerTool`,
  `registerCommand`, `sendMessage`) and state under `~/.pi/agent/state` plus the
  workspace loop file.

### Documentation

- [README](https://github.com/Jenpo/pi-persistent-mode#readme)
- [Configuration reference](https://github.com/Jenpo/pi-persistent-mode/blob/main/docs/CONFIGURATION.md)
- [Architecture](https://github.com/Jenpo/pi-persistent-mode/blob/main/docs/ARCHITECTURE.md)
```

## Chinese short post

```text
**pi-persistent-mode** — 让 Pi 的长任务持续跑，但停在真正该停的地方。

• auto-continue：在 settle 边界按 todo、验收证据、阻塞与授权门决定续跑/停止，带续跑预算、墙钟上限和零进展熔断
• background-tasks：bg_run / bg_status / bg_kill / bg_watch，长命令落盘日志、完成事件只唤醒一次
• ralph-loop-guard：/ralph-loop 承诺词循环，未出现完成承诺或到上限前不结束

安装：`pi install git:github.com/Jenpo/pi-persistent-mode`
仓库：https://github.com/Jenpo/pi-persistent-mode
（MIT，17 项测试通过，无遥测）
```

## X / short social post

```text
Shipped pi-persistent-mode: a persistent-mode bundle for Pi.

→ auto-continue: bounded continuation on settle, with verification + safety gates
→ background-tasks: bg_run/bg_watch with durable logs and completion wake-ups
→ ralph-loop-guard: promise stop-hook

MIT. 17 tests.
pi install git:github.com/Jenpo/pi-persistent-mode
```

## After npm publish (optional follow-up)

Once the package is published to npm (`npm publish --access public`), the
`pi-package` keyword makes it eligible for the Pi package gallery at
<https://pi.dev/packages>. Replace the GitHub install line with:

```text
pi install npm:pi-persistent-mode
```
