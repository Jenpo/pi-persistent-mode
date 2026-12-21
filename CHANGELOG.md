# Changelog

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
