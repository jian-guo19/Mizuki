// Cloudflare Pages Function — AI Agent 聊天流式接口
// 移植自本地项目 web-练习-01/server.js（Agent 循环 + Function Calling 工具调用 + SSE）
//
// 安全设计：
// - mock 优先：未配置 LLM_API_KEY 环境变量时自动进入演示模式，不产生任何模型调用费用
//   （启用真模型：Cloudflare Pages 控制台 → Settings → Environment variables → 添加 LLM_API_KEY）
// - 请求体上限 64KB；messages ≤ 50 条；单条内容 ≤ 4000 字符
// - 计算器：白名单 + 手写递归下降解析器，不使用 eval / new Function
// - 密钥仅存在于 Function 运行环境，前端零接触
//
// 已知限制（真模型开启前必须处理，见博客技术文档）：
// - 无按 IP 限流（Workers 免费版内存不跨实例持久）；真模型开启时建议叠加 Cloudflare WAF 规则或 Turnstile
// - 工具调用结果会以 tool 事件推送给前端展示（仅展示名称与结果摘要）

const MAX_STEPS = 5;
const MAX_MESSAGES = 50;
const MAX_CONTENT_LEN = 4000;
const MAX_BODY_LEN = 64 * 1024;

const DEFAULT_BASE_URL = "https://api.deepseek.com/v1";

// ---------- 工具定义（OpenAI Function Calling 格式） ----------
const TOOLS = [
	{
		type: "function",
		function: {
			name: "get_current_time",
			description: "获取当前的日期和时间（当用户问「现在几点」时使用）",
			parameters: { type: "object", properties: {}, required: [] },
		},
	},
	{
		type: "function",
		function: {
			name: "calculate",
			description: "计算数学表达式，支持加减乘除和括号。当用户需要精确计算时使用。",
			parameters: {
				type: "object",
				properties: {
					expression: { type: "string", description: "要计算的表达式，例如 (1234 * 5678) / 2" },
				},
				required: ["expression"],
			},
		},
	},
];

// ---------- 工具实现 ----------

function get_current_time() {
	return new Date().toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" });
}

// 递归下降解析器（白名单 + 不用 eval）
// 文法：expr := term (('+'|'-') term)* ; term := factor (('*'|'/') factor)*
//       factor := '(' expr ')' | ('+'|'-') factor | number ; number := [0-9.]+
export function calculate(src) {
	const EXPR_WHITELIST = /^[0-9.+\-*/() ]+$/;
	const s = String(src ?? "");
	if (!s || !EXPR_WHITELIST.test(s)) throw new Error("表达式非法");

	let i = 0;
	const skip = () => {
		while (i < s.length && s[i] === " ") i++;
	};
	function parseNumber() {
		let j = i;
		while (j < s.length && /[0-9.]/.test(s[j])) j++;
		const str = s.slice(i, j);
		if (!str || isNaN(Number(str)) || (str.match(/\./g) || []).length > 1) {
			throw new Error("表达式非法");
		}
		i = j;
		return Number(str);
	}
	function parseFactor() {
		skip();
		if (s[i] === "(") {
			i++;
			const v = parseExpr();
			skip();
			if (s[i] !== ")") throw new Error("表达式非法");
			i++;
			return v;
		}
		if (s[i] === "+") {
			i++;
			return parseFactor();
		}
		if (s[i] === "-") {
			i++;
			return -parseFactor();
		}
		return parseNumber();
	}
	function parseTerm() {
		let v = parseFactor();
		for (;;) {
			skip();
			if (s[i] === "*") {
				i++;
				v = v * parseFactor();
			} else if (s[i] === "/") {
				i++;
				const d = parseFactor();
				if (d === 0) throw new Error("除数不能为 0");
				v = v / d;
			} else break;
		}
		return v;
	}
	function parseExpr() {
		let v = parseTerm();
		for (;;) {
			skip();
			if (s[i] === "+") {
				i++;
				v = v + parseTerm();
			} else if (s[i] === "-") {
				i++;
				v = v - parseTerm();
			} else break;
		}
		return v;
	}
	const result = parseExpr();
	skip();
	if (i !== s.length) throw new Error("表达式非法"); // 残余检查：1+(2*3 、1..2 等
	return result;
}

function runTool(name, argsJson) {
	let args = {};
	try {
		args = JSON.parse(argsJson || "{}");
	} catch {
		return "工具参数解析失败";
	}
	try {
		if (name === "get_current_time") return get_current_time();
		if (name === "calculate") return String(calculate(args.expression));
		return "未知工具";
	} catch (e) {
		return String((e && e.message) || e); // 错误作为工具结果回灌，让模型向用户解释
	}
}

// ---------- 上游流式调用（OpenAI 兼容 /chat/completions, stream:true） ----------
// 兼容两种配置习惯：LLM_BASE_URL 填 base（如 https://中转站域名/v1）
// 或填完整接口地址（如 https://中转站域名/v1/chat/completions）都能正确拼出最终端点
function resolveEndpoint(env) {
	let base = String(env.LLM_BASE_URL || DEFAULT_BASE_URL).trim().replace(/\/+$/, "");
	if (base.endsWith("/chat/completions")) base = base.slice(0, -"/chat/completions".length);
	return `${base}/chat/completions`;
}

async function* callLLMStream(messages, withTools, env) {
	const body = { model: env.LLM_MODEL || "deepseek-chat", messages, stream: true };
	if (withTools) body.tools = TOOLS;

	const resp = await fetch(resolveEndpoint(env), {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Authorization: `Bearer ${env.LLM_API_KEY}`,
		},
		body: JSON.stringify(body),
	});

	if (!resp.ok || !resp.body) {
		const detail = await resp.text().catch(() => "");
		throw new Error(`LLM 流式请求失败: ${resp.status} ${detail.slice(0, 200)}`);
	}

	const decoder = new TextDecoder();
	let buffer = "";
	let toolCallMap = new Map();

	for await (const chunk of resp.body) {
		buffer += decoder.decode(chunk, { stream: true });
		let idx;
		while ((idx = buffer.indexOf("\n")) !== -1) {
			const line = buffer.slice(0, idx).replace(/\r$/, "");
			buffer = buffer.slice(idx + 1);
			if (!line.startsWith("data:")) continue;
			const payload = line.slice(5).trim();
			if (payload === "[DONE]") {
				const toolCalls = [...toolCallMap.values()].sort((a, b) => a._index - b._index);
				yield { type: "end", toolCalls };
				return;
			}
			let json;
			try {
				json = JSON.parse(payload);
			} catch {
				continue; // 上游偶发心跳/空行，静默跳过
			}
			const delta = json.choices?.[0]?.delta;
			if (!delta) continue;
			if (delta.content) yield { type: "text", text: delta.content };
			if (delta.tool_calls) {
				for (const tc of delta.tool_calls) {
					const cur = toolCallMap.get(tc.index) || { _index: tc.index, id: "", function: { name: "", arguments: "" } };
					if (tc.id) cur.id = tc.id;
					if (tc.function?.name) cur.function.name = tc.function.name;
					if (tc.function?.arguments) cur.function.arguments += tc.function.arguments; // 分片拼接
					toolCallMap.set(tc.index, cur);
				}
			}
		}
	}
	// 流自然结束但没收到 [DONE]，也要交出已累积的工具调用
	const toolCalls = [...toolCallMap.values()].sort((a, b) => a._index - b._index);
	yield { type: "end", toolCalls };
}

// ---------- SSE 工具 ----------
function json(status, obj) {
	return new Response(JSON.stringify(obj), {
		status,
		headers: { "Content-Type": "application/json; charset=utf-8" },
	});
}

// ---------- 演示模式文案 ----------
function mockText() {
	const now = get_current_time();
	return (
		"你好，我是站长部署在博客上的 AI Agent（演示模式）。\n\n" +
		"你现在看到的每个字，都是通过 Cloudflare Pages Function 以 SSE 流式逐段推送的——" +
		"后端链路（Function Calling 循环 + 流式输出）已经真实接通，只是尚未配置模型密钥，" +
		"所以这段回复是预置文案的流式播放。\n\n" +
		"站长在 Cloudflare 后台配置 LLM_API_KEY 环境变量后，我会切换为真实的 DeepSeek 模型，" +
		"支持多轮工具调用（当前时间查询 + 数学表达式精确计算）。\n\n" +
		"当前服务器时间：" + now + "（这条是真的，不是模型生成的——它来自 Function 内的时间工具）。"
	);
}

// ---------- 入口 ----------
export async function onRequestPost({ request, env }) {
	// 请求体防护
	const len = parseInt(request.headers.get("content-length") || "0", 10);
	if (len > MAX_BODY_LEN) return json(413, { error: "请求体过大" });

	let body;
	try {
		body = await request.json();
	} catch {
		return json(400, { error: "请求体必须是 JSON" });
	}

	const raw = Array.isArray(body && body.messages) ? body.messages : null;
	if (!raw || raw.length === 0 || raw.length > MAX_MESSAGES) {
		return json(400, { error: "messages 数组缺失或超限（1~" + MAX_MESSAGES + " 条）" });
	}
	const messages = [];
	for (const m of raw) {
		if (!m || (m.role !== "user" && m.role !== "assistant") || typeof m.content !== "string") {
			return json(400, { error: "消息格式非法" });
		}
		if (m.content.length > MAX_CONTENT_LEN) return json(400, { error: "单条消息过长（≤4000 字符）" });
		messages.push({ role: m.role, content: m.content });
	}

	const hasKey = !!(env && env.LLM_API_KEY);

	const { readable, writable } = new TransformStream();
	const writer = writable.getWriter();
	const encoder = new TextEncoder();
	const writeSSE = async (obj) => {
		await writer.write(encoder.encode(`data: ${JSON.stringify(obj)}\n\n`));
	};
	const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

	(async () => {
		try {
			if (!hasKey) {
				// ---------- 演示模式：预置文案流式播放 ----------
				const text = mockText();
				for (let k = 0; k < text.length; k += 3) {
					await writeSSE({ type: "delta", text: text.slice(k, k + 3), mock: true });
					await sleep(28);
				}
				await writeSSE({ type: "done", mock: true });
				return;
			}

			// ---------- 真实模型：Agent 循环（想 → 做 → 再想） ----------
			let step = 0;
			while (step < MAX_STEPS) {
				step++;
				let finalToolCalls = null;
				for await (const evt of callLLMStream(messages, true, env)) {
					if (evt.type === "text") await writeSSE({ type: "delta", text: evt.text });
					if (evt.type === "end") finalToolCalls = evt.toolCalls;
				}

				if (finalToolCalls && finalToolCalls.length > 0) {
					// assistant 消息（content 允许为 null，但字段要在）
					messages.push({ role: "assistant", content: null, tool_calls: finalToolCalls });
					for (const tc of finalToolCalls) {
						const output = runTool(tc.function?.name, tc.function?.arguments);
						await writeSSE({ type: "tool", name: tc.function?.name || "?", result: String(output).slice(0, 120) });
						messages.push({ role: "tool", tool_call_id: tc.id, content: String(output) });
					}
					continue; // 工具结果回灌，进入下一轮
				}

				await writeSSE({ type: "done" });
				return;
			}
			await writeSSE({ type: "error", message: "已达到工具调用上限（5 轮），未收敛到最终回答" });
		} catch (e) {
			try {
				await writeSSE({ type: "error", message: String((e && e.message) || e) });
			} catch {
				/* writer 已关闭 */
			}
		} finally {
			try {
				await writer.close();
			} catch {
				/* 忽略重复关闭 */
			}
		}
	})();

	return new Response(readable, {
		headers: {
			"Content-Type": "text/event-stream; charset=utf-8",
			"Cache-Control": "no-cache",
		},
	});
}

export async function onRequestGet() {
	return json(405, { error: "请使用 POST" });
}
