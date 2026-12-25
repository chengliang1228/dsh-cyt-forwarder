// lib/agent-bridge.js —— 网页端 ↔ 真实 DSH Agent 执行桥（方案 A，0.8.0）
//
// 与 0.6.2 的「llm.stream() 文本代答」根本区别：
// 这里通过 ctx.agents.create() 启动一个真正的 DSH Agent 轮次，它由 Harness 已配置模型驱动，
// 原生持有全局工具集（含 cua_* 电脑操作），能读取无 API 的桌面应用数据并写回业务系统。
//
// 设计约束（不可放松）：
// 1. 电脑操作权限由 DSH 原生 cuaAccess 授权弹窗把关，本桥不绕过、不静默操作桌面；
// 2. scoped 业务工具默认只读白名单，危险写操作必须先获用户明确同意再传 __confirm:true；
// 3. 任务超时/取消后必 dispose Agent 句柄并注销事件监听，绝不泄漏；
// 4. 当前 profile 未挂载 dsh-agent-loop 时如实报不可用，绝不静默降级成文本补全冒充 Agent。

import { randomUUID } from "node:crypto";

const MAX_CONCURRENT = 2;
const DEFAULT_TIMEOUT_MS = 240000;
const MAX_TIMEOUT_MS = 600000;

function str(v, max) {
  const s = v == null ? "" : String(v);
  return max > 0 ? s.slice(0, max) : s;
}

export function createAgentBridge(ctx, deps) {
  const tasks = new Map();
  let seq = 0;
  const getAgents = () => {
    try { return (ctx.get && ctx.get("agents")) || ctx.agents || null; } catch { return null; }
  };
  function available() {
    const a = getAgents();
    return !!(a && typeof a.create === "function" && typeof ctx.on === "function");
  }
  function status() {
    return {
      available: available(),
      active: tasks.size,
      maxConcurrent: MAX_CONCURRENT,
      defaultTimeoutMs: DEFAULT_TIMEOUT_MS,
      tasks: Array.from(tasks.values()).map((t) => ({ id: t.id, startedAt: t.startedAt, prompt: t.prompt })),
    };
  }

  // 生成给 Agent 的任务提示词：预置只读业务工具速查表（含必填参数名），让模型第一轮直接调对工具，
  // 省去「先查工具列表再查询」的整轮 LLM 往返（实测每省一轮往返即节省 3~10 秒）。
  function buildPrompt(opts) {
    const parts = [
      "你是「辰运通货代工作台」的执行业务 Agent。用中文给出直接、可核对的结论。",
      "- 查业务数据：直接调 cyt_business_call({ id, args })，优先使用下方已列出的工具 id，不必先查工具清单。",
      "- 需外部无 API 桌面应用数据：用 cua_* 电脑操作工具读取（权限弹窗由用户确认，不绕过），来源与关键字段在结论中注明。",
      "- 有结构化结果（表格/报价单/核验明细）时调 cyt_submit_result({ title, data }) 一并回传。",
      "- 危险写操作（删除/核销/放单等）必须先说明后果并获用户明确同意，再传 __confirm:true。",
      "",
      "## 用户任务",
      str(opts.task || opts.question || opts.prompt, 12000),
    ];
    if (opts.context) parts.push("", "## 业务上下文", str(typeof opts.context === "string" ? opts.context : JSON.stringify(opts.context), 20000));
    const cat = str(opts.toolCatalog || (deps && deps.toolCatalog) || "", 9000);
    if (cat) parts.push("", "## 常用业务工具速查（id(参数，* 为必填)）", cat);
    parts.push("", "## 输出要求", "结论精炼分点；若调用了外部电脑应用，列出应用名与读取到的关键字段。");
    return parts.join("\n");
  }

  async function run(opts) {
    const o = opts && typeof opts === "object" ? opts : {};
    if (!available()) {
      throw new Error("当前 DSH 组合未启用 ctx.agents（需挂载 dsh-agent-loop），无法运行 Agent 模式任务；不会静默降级为文本补全。");
    }
    if (tasks.size >= MAX_CONCURRENT) throw new Error("Agent 任务并发已达上限（" + MAX_CONCURRENT + "），请稍后重试");
    const id = "agent-" + Date.now() + "-" + (++seq);
    const timeoutMs = Math.min(MAX_TIMEOUT_MS, Math.max(15000, Number(o.timeoutMs) || DEFAULT_TIMEOUT_MS));
    const prompt = buildPrompt(o);
    const traceId = str(o.traceId, 120);
    const rec = { id, traceId, startedAt: Date.now(), prompt: str(prompt, 160) };
    tasks.set(id, rec);

    let handle = null;
    let off = null;
    let timer = null;
    let text = "";
    let toolCalls = 0;
    let structured = [];
    // 必须声明在 try 之外：它在 finally 里被遍历释放。旧版声明在 try 块内，
    // 而 try/catch/finally 是兄弟块，finally 读不到它 —— 每个任务都会以
    // ReferenceError: scopedTools is not defined 收场，把正常返回值整个吃掉。
    const scopedTools = [];
    const agentOptions = {};
    if (o.provider) agentOptions.provider = str(o.provider, 80);
    if (o.model) agentOptions.model = str(o.model, 120);
    // 没显式指定模型时，取 profile 的默认模型（dsh-agent-default-model 服务）。
    // 缺了 provider/model，Agent 首个 pre-step 会以 "has no provider/model" 直接结束轮次，
    // 表现为「Agent 未返回文本」——必须在这里兜底。
    if (!agentOptions.provider || !agentOptions.model) {
      try {
        const def = (ctx.get && ctx.get("agentDefaultModel")) || null;
        const sel = def && typeof def.currentSelection === "function" ? def.currentSelection() : null;
        if (sel && sel.provider && sel.model) {
          if (!agentOptions.provider) agentOptions.provider = str(sel.provider, 80);
          if (!agentOptions.model) agentOptions.model = str(sel.model, 120);
          if (sel.reasoningEffort && !agentOptions.reasoningEffort) agentOptions.reasoningEffort = str(sel.reasoningEffort, 40);
        }
      } catch { /* 无该服务时保持原样，让 DSH 自己报错 */ }
    }

    try {
      // 监听 DSH Agent 的流式文本输出（进程本地事件，按 agent 身份精确过滤）
      off = ctx.on("agent/assistant-stream", (payload) => {
        if (!payload || !handle || payload.agent !== handle.agent) return;
        const f = payload.frame;
        if (!f || f.type !== "chunk" || !f.chunk) return;
        const c = f.chunk;
        if ((c.type === "text-delta" || c.type === "text") && typeof c.text === "string") text += c.text;
      });

      handle = await getAgents().create({
        // 必填：dsh-agent-loop 的 createAgent 把 options.sessionId 直接交给
        // sessionData.create()，缺它就在 headerOrId.id 上抛 TypeError。
        // 会话 id 形如 session-<uuid>，与 DSH 自建会话的命名一致。
        sessionId: "session-" + randomUUID(),
        ...(Object.keys(agentOptions).length ? { agentOptions } : {}),
        setup(agentCtx) {
          const reg = (def) => {
            try {
              const tools = (agentCtx && agentCtx.tools) || (agentCtx && agentCtx.get && agentCtx.get("tools"));
              if (tools && typeof tools.register === "function") {
                const dispose = tools.register(def);
                if (typeof dispose === "function") scopedTools.push(dispose);
              }
            } catch { /* 单个 scoped 工具失败不阻断 Agent 创建 */ }
          };
          const out = (extra) => ({
            schema: { type: "object", properties: { ok: { type: "boolean" }, text: { type: "string" }, error: { type: "string" }, ...(extra || {}) }, required: ["ok", "text"] },
            render: (args, value) => [{ type: "text", text: str(value && (value.text || value.error), 20000) }],
          });
          reg({
            name: "cyt_business_call",
            description: "调用辰运通业务工具查询或操作数据。默认只允许只读白名单工具；删除/核销/放单等危险工具必须先征得用户明确同意，再传 __confirm:true。",
            parameters: {
              type: "object",
              properties: {
                id: { type: "string", description: "工具 id，可从 cyt_status 或工作台工具清单获取" },
                args: { type: "object", description: "工具参数对象" },
              },
              required: ["id"],
            },
            output: out(),
            timeoutMs: 60000,
            async execute(args) {
              toolCalls++;
              const toolId = str(args && args.id, 120);
              const toolArgs = args && args.args && typeof args.args === "object" ? args.args : {};
              try {
                if (!deps || typeof deps.businessCall !== "function") throw new Error("业务工具未就绪");
                const r = await deps.businessCall(toolId, toolArgs);
                return { ok: true, text: str(JSON.stringify(r), 20000) };
              } catch (e) {
                return { ok: false, text: "业务工具调用失败：" + str((e && e.message) || e, 600) };
              }
            },
          });
          reg({
            name: "cyt_submit_result",
            description: "把本次 Agent 任务的结构化结果提交回辰运通服务端（例如从桌面应用读取的客户资料、报价参考、核验结论）。",
            parameters: {
              type: "object",
              properties: {
                title: { type: "string", description: "结果标题" },
                data: { type: "object", description: "结构化结果对象" },
                note: { type: "string", description: "补充说明" },
              },
              required: ["title", "data"],
            },
            output: out(),
            timeoutMs: 30000,
            async execute(args) {
              toolCalls++;
              try {
                if (!deps || typeof deps.submitResult !== "function") throw new Error("结果回写通道未就绪");
                const r = await deps.submitResult(args);
                structured.push({ title: str(args.title, 120) || "Agent 采集结果", data: args.data, note: str(args.note, 1000), artifact: r });
                return { ok: true, text: str(JSON.stringify(r), 8000) };
              } catch (e) {
                return { ok: false, text: "结果回写失败：" + str((e && e.message) || e, 600) };
              }
            },
          });
        },
      });

      rec.handle = handle;
      const driving = (async () => {
        // inbox 投影要求消息带字符串 id；缺 role 的消息不会被当成用户提问，
        // Agent 会「看不到任务」——必须按 createUserMessage 的形状给全。
        await handle.agent.followup({
          id: randomUUID(),
          role: "user",
          content: [{ type: "text", text: prompt }],
          source: { kind: "dsh-cyt-forwarder" },
        });
        await handle.agent.whenIdle();
      })();
      const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Agent 任务超时（" + Math.round(timeoutMs / 1000) + "秒）")), timeoutMs);
      });
      await Promise.race([driving, timeoutPromise]);
      return { ok: true, id, text: text.trim(), toolCalls, structured, sessionId: str((handle && handle.agent && handle.agent.session && handle.agent.session.id) || "", 120) };
    } catch (e) {
      // 堆栈头两行随错误一起上抛：否则 relay 只回传 message，线上无法定位抛点。
      const stackHead = e && e.stack ? String(e.stack).split("\n").slice(0, 4).join(" | ") : "";
      const msg = str(((e && e.message) || e) + (stackHead ? " @ " + stackHead : ""), 900);
      try { if (handle && handle.agent && typeof handle.agent.cancel === "function") handle.agent.cancel({ kind: "hook", reason: "dsh-cyt-forwarder task ended" }); } catch { /* ignore */ }
      return { ok: false, id, error: msg, text: text.trim(), toolCalls, structured };
    } finally {
      if (timer) clearTimeout(timer);
      if (typeof off === "function") { try { off(); } catch { /* ignore */ } }
      for (const d of scopedTools) { try { if (typeof d === "function") d(); } catch { /* ignore */ } }
      if (handle && typeof handle.dispose === "function") { try { await handle.dispose(); } catch { /* ignore */ } }
      tasks.delete(id);
    }
  }

  function cancel(idOrTrace) {
    const key = String(idOrTrace || "");
    let rec = tasks.get(key);
    if (!rec && key) {
      for (const t of tasks.values()) { if (t.traceId && t.traceId === key) { rec = t; break; } }
    }
    if (!rec || !rec.handle || !rec.handle.agent || typeof rec.handle.agent.cancel !== "function") return false;
    try { rec.handle.agent.cancel({ kind: "user", reason: "用户取消任务" }); return true; } catch { return false; }
  }

  return { available, status, run, cancel };
}
