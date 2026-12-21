import { test } from "node:test";
import assert from "node:assert/strict";
import { prunePendingSubagents, PENDING_SUBAGENT_TTL_MS } from "../extensions/auto-continue.ts";

// 2026-11-29：后台子代理完成通知不走 get_subagent_result，旧逻辑会让一个已结束的 agent
// 在 pending 集合里挂 14h，父会话反复 subagent_pending_work 续跑。TTL 是兜底。

test("超过 TTL 的 pending id 被摘掉并返回", () => {
  const now = 10_000_000_000;
  const pending = new Set(["a", "b"]);
  const since = new Map([
    ["a", now - PENDING_SUBAGENT_TTL_MS - 1],
    ["b", now - 60_000],
  ]);
  assert.deepEqual(prunePendingSubagents(pending, since, now), ["a"]);
  assert.deepEqual([...pending], ["b"]);
  assert.equal(since.has("a"), false);
});

test("没有时间戳的 id 按 now 计，不误删", () => {
  const now = 10_000_000_000;
  const pending = new Set(["a"]);
  const since = new Map<string, number>();
  assert.deepEqual(prunePendingSubagents(pending, since, now), []);
  assert.deepEqual([...pending], ["a"]);
});

test("正好等于 TTL 不删（严格大于才算过期）", () => {
  const now = 10_000_000_000;
  const pending = new Set(["a"]);
  const since = new Map([["a", now - PENDING_SUBAGENT_TTL_MS]]);
  assert.deepEqual(prunePendingSubagents(pending, since, now), []);
});

test("空集合返回空", () => {
  assert.deepEqual(prunePendingSubagents(new Set(), new Map(), Date.now()), []);
});
