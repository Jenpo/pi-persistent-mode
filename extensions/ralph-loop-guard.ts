/**
 * ralph-loop-guard — Pi 版 Ralph Stop-Hook（owner 2026-12-18）
 *
 * 来源：Air M5 Claude Code 官方插件 ralph-loop 的 hooks/stop-hook.sh。
 * Claude 的机制 = Stop hook 拦截「会话退出」，读 transcript 最后一条 assistant 文本；
 *   未命中 completion_promise 就把输出喂回去继续跑，直到 promise 命中或 max_iterations。
 * Pi 的等价物 = agent_settled 事件（回合结束边界）。
 *
 * 本扩展只做一件事：如果「循环激活文件」存在且 promise 未命中，就强制 followUp 续跑。
 * 不参与 auto-continue.ts 的 DONE/owner_question 等闸门判断，只加一层「没到 promise 不许收」。
 *
 * 激活文件：$PI_RALPH_LOOP_FILE 或 <cwd>/.pi-ralph-loop.json
 *   { "promise": "ALL_DONE", "max_iterations": 100, "iteration": 0, "goal": "..." }
 * 结束时删文件或写 promise。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type LoopState = { promise: string; max_iterations: number; iteration: number; goal?: string };

function loopFile(cwd: string): string {
  return process.env.PI_RALPH_LOOP_FILE || path.join(cwd || process.cwd(), ".pi-ralph-loop.json");
}

function readState(file: string): LoopState | null {
  try {
    const s = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<LoopState>;
    if (!s || typeof s.promise !== "string" || !s.promise) return null;
    return {
      promise: s.promise,
      max_iterations: Number.isFinite(s.max_iterations) ? Number(s.max_iterations) : 100,
      iteration: Number.isFinite(s.iteration) ? Number(s.iteration) : 0,
      goal: typeof s.goal === "string" ? s.goal : undefined,
    };
  } catch {
    return null;
  }
}

function writeState(file: string, st: LoopState): void {
  try {
    fs.writeFileSync(file, JSON.stringify(st, null, 2) + "\n");
  } catch {
    /* fail-open */
  }
}

function lastText(ctx: any): string {
  try {
    const branch = typeof ctx?.sessionManager?.getBranch === "function" ? ctx.sessionManager.getBranch() : [];
    for (let i = branch.length - 1; i >= 0; i--) {
      const m = branch[i]?.message;
      if (!m || m.role !== "assistant") continue;
      const parts = Array.isArray(m.content) ? m.content : [];
      const txt = parts.filter((p: any) => p?.type === "text").map((p: any) => p.text).join("\n");
      if (txt) return txt;
    }
  } catch {
    /* ignore */
  }
  return "";
}

export default function register(pi: ExtensionAPI): void {
  // /ralph-loop <promise> [max_iterations] [goal] —— 开一个循环
  pi.registerCommand?.("ralph-loop", {
    description: "开始一个 Ralph 循环：未命中 <promise> 前不许收口。用法 /ralph-loop <PROMISE> [maxN] [goal]",
    handler: async (args: string, ctx: any) => {
      const m = String(args || "").trim().split(/\s+/);
      const promise = m[0] || "ALL_DONE";
      const maxN = Number.isFinite(Number(m[1])) && Number(m[1]) > 0 ? Number(m[1]) : 100;
      const goal = m.slice(2).join(" ") || String(args || "");
      const file = loopFile(ctx?.cwd || "");
      writeState(file, { promise, max_iterations: maxN, iteration: 0, goal });
      ctx?.ui?.notify?.(`ralph-loop 已激活：promise=${promise} max=${maxN} file=${file}`);
    },
  });

  pi.registerCommand?.("ralph-stop", {
    description: "结束 Ralph 循环（删除激活文件）",
    handler: async (_args: string, ctx: any) => {
      const file = loopFile(ctx?.cwd || "");
      try { fs.rmSync(file, { force: true }); } catch { /* ignore */ }
      ctx?.ui?.notify?.(`ralph-loop 已清除 ${file}`);
    },
  });

  // 等价 Stop-Hook：回合结束时若 promise 未命中，强制续跑
  pi.on("agent_settled", async (_event: any, ctx: any) => {
    const file = loopFile(ctx?.cwd || "");
    const st = readState(file);
    if (!st) return;
    const text = lastText(ctx);
    if (text.includes(st.promise)) {
      ctx?.ui?.notify?.(`ralph-loop 完成：promise=${st.promise} hit at iteration=${st.iteration}`);
      try { fs.rmSync(file, { force: true }); } catch { /* ignore */ }
      return;
    }
    if (st.iteration >= st.max_iterations) {
      ctx?.ui?.notify?.(`ralph-loop 到达 max_iterations=${st.max_iterations}，停止`);
      try { fs.rmSync(file, { force: true }); } catch { /* ignore */ }
      return;
    }
    st.iteration += 1;
    writeState(file, st);
    try {
      await ctx?.sendMessage?.({
        customType: "ralph-loop",
        content:
          `[ralph-loop ${st.iteration}/${st.max_iterations}] 尚未命中完成承诺 ${st.promise}。` +
          `继续推进任务直到输出中包含 ${st.promise}（或写入该文件并在正文里写出它）。` +
          (st.goal ? `\n目标: ${st.goal}` : "") +
          `\n不许把「下一步」当成收口：要么做完，要么写出 promise。`,
      });
    } catch {
      /* ignore */
    }
  });
}
