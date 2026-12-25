import { test } from "node:test";
import assert from "node:assert/strict";
import { decidePostCompaction, type PostCompactionInput, nudge } from "../extensions/auto-continue.ts";

const base: PostCompactionInput = {
	enabled: true,
	willRetry: false,
	compactReason: "threshold",
	byContextCap: false,
	stopLatched: false,
	pacingStop: false,
	used: 0,
	budget: 24,
	wallExceeded: false,
	idle: true,
	hasPendingMessages: false,
	settledAfterCompaction: false,
	settleBeforeCompaction: null,
	lastText: "",
	lastStop: "toolUse",
	lastHasTool: true,
	pendingTodos: 1,
	longRun: false,
	segmentTools: 3,
};
const d = (o: Partial<PostCompactionInput>) => decidePostCompaction({ ...base, ...o });

test("Mac case 1: post-run threshold compaction, settle never ran, progress text + 1 pending todo -> resume", () => {
	const r = d({ lastStop: "stop", lastHasTool: false, lastText: "▸ 已查到：sweep 正在按批重裁，前 3 批成功。", pendingTodos: 1 });
	assert.equal(r.resume, true);
	assert.equal(r.reason, "pending_todos");
});

test("Mac case 2: compaction mid tool loop, run went idle -> resume (interrupted)", () => {
	assert.deepEqual(d({}), { resume: true, reason: "interrupted_by_compaction" });
});

test("Mac case 3: context-cap manual compaction after lane error -> resume", () => {
	const r = d({ compactReason: "manual", byContextCap: true, lastStop: "error", lastHasTool: false, lastText: "" });
	assert.equal(r.resume, true);
});

test("settle said continue but compaction swallowed it -> resume", () => {
	const r = d({ lastStop: "stop", lastHasTool: false, lastText: "进度", pendingTodos: -1, segmentTools: 0,
		settleBeforeCompaction: { action: "continue", reason: "checkpoint" } });
	assert.deepEqual(r, { resume: true, reason: "continuation_swallowed" });
});

test("no resume: user /compact, pi retries, run still active, settle gate already handled", () => {
	assert.equal(d({ compactReason: "manual", byContextCap: false }).reason, "user_manual_compact");
	assert.equal(d({ willRetry: true }).reason, "pi_retries");
	assert.equal(d({ idle: false }).reason, "run_active");
	assert.equal(d({ hasPendingMessages: true }).reason, "run_active");
	assert.equal(d({ settledAfterCompaction: true }).reason, "settle_gate_handled");
});

test("no resume: explicit settle stop, DONE/BLOCKED text, latches, budget", () => {
	assert.equal(d({ settleBeforeCompaction: { action: "stop", reason: "authorization_ask" } }).reason, "settle_stop:authorization_ask");
	assert.equal(d({ lastStop: "stop", lastHasTool: false, lastText: "DONE: 全部完成，验收通过" }).reason, "closed_by_text");
	assert.equal(d({ stopLatched: true }).reason, "stop_latched");
	assert.equal(d({ pacingStop: true }).reason, "pacing_stop");
	assert.equal(d({ used: 24 }).reason, "budget_exhausted");
	assert.equal(d({ enabled: false }).reason, "disabled");
	assert.equal(d({ wallExceeded: true }).reason, "wall_exceeded");
});

test("merged Mac rule: DONE-family settle stop before compaction -> one resume (re-confirm at smaller context)", () => {
	for (const reason of ["done", "done_unverified", "done_with_pending_todos", "done_with_pending_subagent"]) {
		const r = d({ compactReason: "manual", byContextCap: true, lastStop: "stop", lastHasTool: false,
			lastText: "DONE: 已完成", settleBeforeCompaction: { action: "stop", reason } });
		assert.deepEqual(r, { resume: true, reason: "done_after_compaction" }, reason);
	}
	// non-DONE hard stops stay stopped
	assert.equal(d({ settleBeforeCompaction: { action: "stop", reason: "no_progress_fuse" } }).resume, false);
	assert.equal(d({ settleBeforeCompaction: { action: "stop", reason: "blocker" } }).resume, false);
});

test("non-interactive modes never resume", () => {
	assert.equal(d({ mode: "print" }).reason, "non_interactive");
	assert.equal(d({ mode: "json" }).reason, "non_interactive");
	assert.equal(d({ mode: "tui" }).resume, true);
});

test("no resume: chat-style end with no work signal", () => {
	const r = d({ lastStop: "stop", lastHasTool: false, lastText: "好的", pendingTodos: -1, segmentTools: 0 });
	assert.deepEqual(r, { resume: false, reason: "no_work_signal" });
});

test("nudge text for post_compaction_resume", () => {
	const t = nudge(1, 24, "post_compaction_resume", { pending: 2 });
	assert.match(t, /AUTO-CONTINUE 1\/24 · post_compaction_resume/);
	assert.match(t, /压缩/);
});
