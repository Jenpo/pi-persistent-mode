/**
 * auto-continue 回合内提醒：每条用户消息最多 3 次（2026-11-29 四方会审 P1）。
 *
 * 背景：7 天回放里「todo 回合内提醒」注入 360 条，模型多次是刷新 todo 后进入新一轮
 * 12 次工具又触发，形成提醒churn；同一提示重复注入只烧 token。现在按用户消息设硬上限
 * 3 次，超出的只写 `injected:false` 回执（守恒：事件不丢，只是不注入）。
 */
process.env.PI_AUTO_CONTINUE_STATE_DIR = `/tmp/pi-auto-continue-iso-${process.pid}-${Date.now()}`;

import assert from "node:assert/strict";
import { TODO_TAIL_TOOLS } from "../extensions/auto-continue.ts";

const hooks = new Map<string, Function[]>();
const receipts: any[] = [];
const pi: any = {
  on: (event: string, fn: Function) => hooks.set(event, [...(hooks.get(event) || []), fn]),
  appendEntry: (type: string, data: any) => receipts.push({ type, data }),
  registerCommand: () => {},
  sendMessage: () => {},
};
const autoContinue = (await import("../extensions/auto-continue.ts")).default;
autoContinue(pi);

const ctx: any = { hasUI: false, ui: { notify: () => {} } };
async function emit(name: string, event: any) {
  let result: any;
  for (const hook of hooks.get(name) || []) result = (await hook(event, ctx)) ?? result;
  return result;
}
const work = (i: number) => ({ role: "toolResult", toolName: "bash", toolCallId: `w-${i}`, content: [{ type: "text", text: "ok" }] });
const todoResult = (idx: number, subject: string) => ({
  role: "toolResult",
  toolName: "todo",
  toolCallId: `t-${idx}`,
  details: { tasks: [
    { id: 1, status: "in_progress", subject, description: "", blockedBy: [] },
    { id: 2, status: "pending", subject: "b", description: "", blockedBy: [] },
  ] },
});
/** 一个回合：先刷 todo（指纹变化，会重置 inTurnTodoDebt），再连续 12 次非 todo 工具。 */
const cycle = (idx: number, subject: string) => ({
  type: "turn_end",
  turnIndex: idx,
  message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall" }] },
  toolResults: [todoResult(idx, subject), ...Array.from({ length: TODO_TAIL_TOOLS }, (_, i) => work(idx * 100 + i))],
});

await emit("session_start", {});
await emit("before_agent_start", { messageType: "user", prompt: "多步任务：改两个文件并跑验收" });

const results = [];
for (let i = 0; i < 5; i += 1) results.push(Boolean((await emit("turn_end", cycle(i + 1, `subject-${i}`)))?.continue));
assert.deepEqual(results, [true, true, true, false, false], "同一用户消息内最多注入 3 次");

const suppressed = receipts.filter((r) => r.data?.reason === "todo_in_turn_nudge_suppressed");
assert.equal(suppressed.length, 2, "被抑制的两次必须有 injected:false 回执");
assert.ok(suppressed.every((r) => r.data.injected === false));

// 新的用户消息重开预算
await emit("before_agent_start", { messageType: "user", prompt: "继续" });
const afterNewPrompt = await emit("turn_end", cycle(9, "subject-after"));
assert.equal(Boolean(afterNewPrompt?.continue), true, "新的用户消息应重开提醒预算");

console.log("PASS: 回合内提醒按用户消息封顶 3 次（超出只记 injected:false 回执）");
