#!/usr/bin/env bun
/**
 * exp1 MCP server (host side, stdio)
 *
 * 通过 adb forward + WebView devtools (CDP) 调手机 App 里的 window.__exp1 桥，
 * 手机上不起任何服务/端口。依赖：adb 已连接设备、exp1 在前台运行（含 agentBridge）。
 *
 * 环境变量：
 *   EXP1_SERIAL      指定 adb 设备序列号（默认取第一个 device）
 *   EXP1_PAGE_URL_PART  页面 url 匹配片段（默认 tauri.localhost）
 *   EXP1_MCP_HOME    备份/审计目录（默认 ~/.local/share/exp1-mcp）
 */
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const SERIAL = process.env.EXP1_SERIAL ?? "";
const PAGE_URL_PART = process.env.EXP1_PAGE_URL_PART ?? "tauri.localhost";
const MCP_HOME = process.env.EXP1_MCP_HOME ?? join(homedir(), ".local/share/exp1-mcp");
const BACKUP_DIR = join(MCP_HOME, "backups");
const AUDIT_LOG = join(MCP_HOME, "audit.jsonl");

const PROTECTED_TITLE_PARTS = ["统计兑换"];
const TARGET_MONTHLY = 2000;
const TOLERANCE = 0.05;

// ---------- adb ----------

function adb(args: string[]): { ok: boolean; out: string } {
	const result = spawnSync("adb", args, { encoding: "utf8" });
	if (result.error) {
		return { ok: false, out: `adb spawn failed: ${result.error.message}` };
	}
	return { ok: result.status === 0, out: (result.stdout ?? "").trim() };
}

function resolveSerial(): string {
	if (SERIAL) return SERIAL;
	const { ok, out } = adb(["devices"]);
	if (!ok) throw new Error(out);
	const serials = out
		.split("\n")
		.filter((line) => /\tdevice$/.test(line.trim()))
		.map((line) => line.split("\t")[0].trim());
	if (serials.length === 0) throw new Error("no android device attached (check `adb devices`)");
	return serials[0];
}

let forwardCache: { serial: string; pid: number; port: number } | null = null;

/** 找到 exp1 进程并保证 adb forward 指向它的 webview devtools socket */
function ensureForward(): string {
	const serial = resolveSerial();
	const { ok: pidResultOk, out: pidOut } = adb([
		"-s",
		serial,
		"shell",
		"pidof",
		"com.ruinb0w.exp1",
	]);
	const pidText = pidResultOk ? pidOut.split(/\s+/).filter(Boolean)[0] : "";
	const pid = Number.parseInt(pidText ?? "", 10);
	if (!Number.isFinite(pid)) throw new Error("exp1 is not running on device");
	if (forwardCache && forwardCache.serial === serial && forwardCache.pid === pid) {
		return `http://127.0.0.1:${forwardCache.port}`;
	}
	if (forwardCache) {
		adb(["-s", forwardCache.serial, "forward", "--remove", `tcp:${forwardCache.port}`]);
		forwardCache = null;
	}
	const { ok, out } = adb([
		"-s",
		serial,
		"forward",
		"tcp:0",
		`localabstract:webview_devtools_remote_${pid}`,
	]);
	const port = Number.parseInt(out, 10);
	if (!ok || !Number.isFinite(port)) throw new Error(`adb forward failed: ${out}`);
	forwardCache = { serial, pid, port };
	return `http://127.0.0.1:${port}`;
}

// ---------- CDP ----------

interface PendingWaiter {
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
}

let socket: WebSocket | null = null;
let cdpMessageId = 0;
const pending = new Map<number, PendingWaiter>();

function sendCdp(
	socketRef: WebSocket,
	method: string,
	params: Record<string, unknown>,
	timeoutMs = 30000
): Promise<unknown> {
	return new Promise((resolve, reject) => {
		const id = ++cdpMessageId;
		const timer = setTimeout(() => {
			pending.delete(id);
			reject(new Error(`CDP timeout after ${timeoutMs}ms: ${method}`));
		}, timeoutMs);
		pending.set(id, {
			resolve: (value) => {
				clearTimeout(timer);
				resolve(value);
			},
			reject: (error) => {
				clearTimeout(timer);
				reject(error);
			},
		});
		socketRef.send(JSON.stringify({ id, method, params }));
	});
}

function resetSocket(): void {
	if (socket) {
		try {
			socket.close();
		} catch {
			// ignore
		}
	}
	socket = null;
}

async function ensureSocket(): Promise<WebSocket> {
	if (socket && socket.readyState === WebSocket.OPEN) return socket;
	const base = ensureForward();
	const listResponse = await fetch(`${base}/json/list`);
	if (!listResponse.ok) throw new Error(`devtools /json/list failed: HTTP ${listResponse.status}`);
	const targets = (await listResponse.json()) as Array<{
		type?: string;
		url?: string;
		webSocketDebuggerUrl?: string;
	}>;
	const page =
		targets.find((t) => t.type === "page" && (t.url ?? "").includes(PAGE_URL_PART)) ??
		targets.find((t) => t.type === "page");
	if (!page?.webSocketDebuggerUrl) {
		throw new Error("no exp1 page target on device (is the app alive / in foreground?)");
	}
	const next = new WebSocket(page.webSocketDebuggerUrl);
	await new Promise<void>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("CDP websocket open timeout")), 10000);
		next.addEventListener(
			"open",
			() => {
				clearTimeout(timer);
				resolve();
			},
			{ once: true }
		);
		next.addEventListener(
			"error",
			() => {
				clearTimeout(timer);
				reject(new Error("CDP websocket connection failed"));
			},
			{ once: true }
		);
	});
	next.addEventListener("message", (event: MessageEvent) => {
		const raw = typeof event.data === "string" ? event.data : String(event.data);
		let message: { id?: number; result?: unknown; error?: { message?: string } };
		try {
			message = JSON.parse(raw);
		} catch {
			return;
		}
		if (message.id === undefined) return;
		const waiter = pending.get(message.id);
		if (!waiter) return;
		pending.delete(message.id);
		if (message.error) waiter.reject(new Error(message.error.message ?? "CDP error"));
		else waiter.resolve(message.result);
	});
	next.addEventListener("close", () => {
		if (socket === next) socket = null;
	});
	socket = next;
	return next;
}

async function evaluate(expression: string, timeoutMs = 30000): Promise<unknown> {
	let lastError: unknown;
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			const socketRef = await ensureSocket();
			const result = (await sendCdp(
				socketRef,
				"Runtime.evaluate",
				{ expression, awaitPromise: true, returnByValue: true },
				timeoutMs
			)) as {
				exceptionDetails?: { text?: string; exception?: { description?: string } };
				result?: { value?: unknown };
			};
			if (result.exceptionDetails) {
				throw new Error(
					result.exceptionDetails.exception?.description ??
						result.exceptionDetails.text ??
						"Runtime.evaluate exception"
				);
			}
			return result.result?.value;
		} catch (error) {
			lastError = error;
			resetSocket();
		}
	}
	throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

// ---------- bridge ----------

async function callBridge(
	method: string,
	args: Record<string, unknown> = {},
	timeoutMs = 30000
): Promise<any> {
	const payload = JSON.stringify(args ?? {});
	const expression = `(async () => {
		const bridge = window.__exp1;
		if (!bridge || typeof bridge.${method} !== "function") {
			return { ok: false, error: "window.__exp1.${method} missing: install a build of exp1 that includes agentBridge" };
		}
		try {
			return await bridge.${method}(${payload});
		} catch (error) {
			return { ok: false, error: String((error && error.message) || error) };
		}
	})()`;
	const result = await evaluate(expression, timeoutMs);
	if (!result || typeof result !== "object") {
		throw new Error(`unexpected bridge response for ${method}: ${JSON.stringify(result)}`);
	}
	if ((result as { ok?: boolean }).ok === false) {
		throw new Error((result as { error?: string }).error ?? `${method} failed`);
	}
	return result;
}

// ---------- helpers ----------

function round2(value: number): number {
	return Math.round(value * 100) / 100;
}

function scaleRulePatch(rule: any, factor: number): Record<string, unknown> | null {
	const patch: Record<string, unknown> = {};
	if (Array.isArray(rule.stages) && rule.stages.length > 0) {
		const stages = rule.stages.map((stage: any) => ({
			...stage,
			points: Math.round(Number(stage.points ?? 0) * factor),
		}));
		if (JSON.stringify(stages) !== JSON.stringify(rule.stages)) patch.stages = stages;
	}
	if (rule.subtaskConfig && Array.isArray(rule.subtaskConfig.pointsPerSubtask)) {
		const pointsPerSubtask = rule.subtaskConfig.pointsPerSubtask.map((points: number) =>
			Math.round(Number(points ?? 0) * factor)
		);
		if (JSON.stringify(pointsPerSubtask) !== JSON.stringify(rule.subtaskConfig.pointsPerSubtask)) {
			patch.subtaskConfig = { ...rule.subtaskConfig, pointsPerSubtask };
		}
	}
	if (typeof rule.completionPoints === "number") {
		const completionPoints = Math.round(rule.completionPoints * factor);
		if (completionPoints !== rule.completionPoints) patch.completionPoints = completionPoints;
	}
	return Object.keys(patch).length > 0 ? patch : null;
}

function makeBackupPath(prefix: string): string {
	mkdirSync(BACKUP_DIR, { recursive: true });
	const stamp = new Date().toISOString().replace(/[:.]/g, "-");
	// 同毫秒内连续两次备份会撞名，补随机后缀
	return join(BACKUP_DIR, `${prefix}-${stamp}-${Math.random().toString(36).slice(2, 6)}.json`);
}

function appendAudit(entry: Record<string, unknown>): void {
	try {
		mkdirSync(MCP_HOME, { recursive: true });
		appendFileSync(AUDIT_LOG, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
	} catch (error) {
		console.error("[exp1-mcp] audit write failed:", error);
	}
}

// ---------- tools ----------

async function monthlyReview(args: { anchor?: string }): Promise<unknown> {
	const reportResult = await callBridge("report", { scope: "month", anchor: args.anchor });
	const templatesResult = await callBridge("templates", {});
	const report = reportResult.report;
	const templates: any[] = templatesResult.items ?? [];
	const templateById = new Map<string, any>(templates.map((t) => [t.id, t]));

	const templateStats: any[] = [];
	const adjustments: Array<{ templateId: string; rule: Record<string, unknown> }> = [];

	for (const bucket of report.templates ?? []) {
		const template = templateById.get(bucket.templateId);
		const planned = Number(bucket.planned ?? 0);
		const completed = Number(bucket.completed ?? 0);
		const rate = typeof bucket.completionRate === "number" ? bucket.completionRate : null;
		const row: Record<string, unknown> = {
			templateId: bucket.templateId,
			title: bucket.title,
			planned,
			completed,
			completionRate: rate === null ? null : round2(rate),
			maxPoints: template?.maxPoints,
			expectedDaily: template?.expectedDaily,
			action: "skip",
		};
		if (!template || !template.enabled || !template.completeRule) {
			row.action = "skip: disabled or no completeRule";
			templateStats.push(row);
			continue;
		}
		if (PROTECTED_TITLE_PARTS.some((part) => String(template.title).includes(part))) {
			row.action = "skip: protected (应急收入)";
			templateStats.push(row);
			continue;
		}
		if (planned < 10) {
			row.action = "skip: planned < 10 (样本不足)";
			templateStats.push(row);
			continue;
		}
		if (rate === null) {
			row.action = "skip: no completionRate";
			templateStats.push(row);
			continue;
		}
		let factor: number | null = null;
		if (rate >= 0.6) {
			factor = 0.8;
			row.action = "lower 20% (完成率 >= 60%)";
		} else if (rate >= 0.3) {
			factor = 1.3;
			row.action = "raise 30% (完成率 30%~60%)";
		} else {
			row.action = "no add (完成率 < 30%：先拆小/降频，不加分)";
		}
		if (factor !== null) {
			const patch = scaleRulePatch(template.completeRule, factor);
			if (patch) {
				adjustments.push({ templateId: template.id, rule: patch });
				row.patch = patch;
			} else {
				row.action = "no numeric change (分值四舍五入后不变)";
			}
		}
		templateStats.push(row);
	}

	let preview: any = null;
	if (adjustments.length > 0) {
		preview = await callBridge("previewAdjust", {
			adjustments,
			targetMonthly: TARGET_MONTHLY,
			tolerance: TOLERANCE,
		});
	}
	return {
		period: report.period,
		metrics: {
			plannedCount: report.metrics?.plannedCount,
			completedCount: report.metrics?.completedCount,
			completionRate: report.metrics?.completionRate,
			pointsEarned: report.metrics?.pointsEarned,
			pointsSpent: report.metrics?.pointsSpent,
		},
		templateStats,
		adjustments,
		budget: {
			targetMonthly: TARGET_MONTHLY,
			tolerance: TOLERANCE,
			currentMonthly: preview?.currentMonthly ?? null,
			projectedMonthly: preview?.projectedMonthly ?? null,
			withinTarget: preview?.withinTarget ?? null,
		},
		planHash: preview?.planHash ?? null,
		next: adjustments.length
			? "检查 budget.withinTarget 后，调用 exp1_apply_adjust 传相同的 adjustments + planHash + confirm:true"
			: "本期无可自动调整项",
	};
}

async function applyAdjustTool(args: any): Promise<unknown> {
	if (args.confirm !== true) {
		throw new Error("confirm: true is required to apply adjustments");
	}
	// 先备份（失败则中止）
	const backupResult = await callBridge("exportBackup", {}, 120000);
	const backupPath = makeBackupPath("exp1-backup");
	writeFileSync(backupPath, JSON.stringify(backupResult.backup));
	const applied = await callBridge("applyAdjust", {
		adjustments: args.adjustments,
		planHash: args.planHash,
		confirm: true,
		targetMonthly: args.targetMonthly,
		tolerance: args.tolerance,
	});
	appendAudit({
		action: "applyAdjust",
		planHash: args.planHash,
		adjustments: args.adjustments,
		backupPath,
		applied: applied.applied,
		noop: applied.noop,
		projectedMonthly: applied.projectedMonthly,
	});
	return { backupPath, result: applied };
}

async function exportBackupTool(): Promise<unknown> {
	const backupResult = await callBridge("exportBackup", {}, 120000);
	const backupPath = makeBackupPath("exp1-backup");
	writeFileSync(backupPath, JSON.stringify(backupResult.backup));
	appendAudit({ action: "exportBackup", backupPath });
	return { backupPath, stats: backupResult.stats };
}

const TOOL_DEFS = [
	{
		name: "exp1_snapshot",
		description: "exp1 设备总览：用户/当前积分、今日任务统计与预计分、模板数、预计日均与月均积分",
		inputSchema: { type: "object", properties: {} },
	},
	{
		name: "exp1_templates",
		description: "列出 exp1 任务模板（含 completeRule、满分值、折算日均期望积分）",
		inputSchema: { type: "object", properties: {} },
	},
	{
		name: "exp1_instances",
		description: "按用户日区间查询任务实例（默认近 30 天）",
		inputSchema: {
			type: "object",
			properties: {
				start: { type: "string", description: "起始用户日 YYYY-MM-DD" },
				end: { type: "string", description: "结束用户日 YYYY-MM-DD" },
				limit: { type: "number", description: "最多返回条数，默认 200" },
			},
		},
	},
	{
		name: "exp1_points",
		description: "积分流水与收支统计（默认近 30 天）",
		inputSchema: {
			type: "object",
			properties: {
				from: { type: "string", description: "ISO 起始时间（含）" },
				to: { type: "string", description: "ISO 结束时间（含）" },
				days: { type: "number", description: "未给 from/to 时取近 N 天，默认 30" },
				type: {
					type: "string",
					enum: [
						"all",
						"task_undo",
						"task_stage",
						"task_reward",
						"task_completion",
						"task_deduction",
						"reward_exchange",
						"achievement",
						"admin_adjustment",
					],
				},
				limit: { type: "number", description: "最多返回条数，默认 100" },
			},
		},
	},
	{
		name: "exp1_report",
		description: "生成 exp1 周期报告（周/月/年/自定义），含每模板与每等级完成率、趋势、积分明细",
		inputSchema: {
			type: "object",
			properties: {
				scope: { type: "string", enum: ["week", "month", "year", "custom"] },
				anchor: { type: "string", description: "锚点用户日 YYYY-MM-DD，默认今天" },
				start: { type: "string", description: "scope=custom 时起始用户日" },
				end: { type: "string", description: "scope=custom 时结束用户日" },
			},
		},
	},
	{
		name: "exp1_monthly_review",
		description:
			"月度积分再平衡评审：按近一月完成率给出调分方案（>=60% 降 20%、30~60% 加 30%、<30% 不加分、统计兑换不参与、样本<10 跳过），并附预算 2000±5%/月 校验与 planHash。只读，不改数据。",
		inputSchema: {
			type: "object",
			properties: {
				anchor: { type: "string", description: "锚点用户日 YYYY-MM-DD，默认今天（取该月）" },
			},
		},
	},
	{
		name: "exp1_preview_adjust",
		description: "预览模板调分（不写库）：返回改前/改后分值、预计月合计、是否在 2000±5% 预算内、planHash",
		inputSchema: {
			type: "object",
			required: ["adjustments"],
			properties: {
				adjustments: {
					type: "array",
					items: {
						type: "object",
						required: ["templateId", "rule"],
						properties: {
							templateId: { type: "string" },
							rule: {
								type: "object",
								properties: {
									completionPoints: { type: "number" },
									stages: { type: "array", items: { type: "object" } },
									subtaskConfig: { type: "object" },
								},
							},
						},
					},
				},
				targetMonthly: { type: ["number", "null"], description: "默认 2000；null 跳过预算校验" },
				tolerance: { type: "number", description: "默认 0.05" },
			},
		},
	},
	{
		name: "exp1_apply_adjust",
		description:
			"应用模板调分：要求 confirm:true + 来自 preview 的 planHash；会先自动导出全量备份，预算超 2000±5% 或模板受保护(统计兑换)会被拒绝。",
		inputSchema: {
			type: "object",
			required: ["adjustments", "planHash", "confirm"],
			properties: {
				adjustments: { type: "array", items: { type: "object" } },
				planHash: { type: "string" },
				confirm: { type: "boolean" },
				targetMonthly: { type: ["number", "null"] },
				tolerance: { type: "number" },
			},
		},
	},
	{
		name: "exp1_complete_instance",
		description: "把某个任务实例标记为完成（走 App service 层，按规则发分）",
		inputSchema: {
			type: "object",
			required: ["instanceId"],
			properties: { instanceId: { type: "string" } },
		},
	},
	{
		name: "exp1_set_progress",
		description: "设置 count/time 类任务的进度（触发阶段发分/回退扣分）",
		inputSchema: {
			type: "object",
			required: ["instanceId", "progress"],
			properties: {
				instanceId: { type: "string" },
				progress: { type: "number" },
			},
		},
	},
	{
		name: "exp1_export_backup",
		description: "导出设备全量数据备份到本机（~/.local/share/exp1-mcp/backups/），返回文件路径与统计",
		inputSchema: { type: "object", properties: {} },
	},
];

const TOOL_HANDLERS: Record<string, (args: any) => Promise<unknown>> = {
	exp1_snapshot: () => callBridge("snapshot"),
	exp1_templates: () => callBridge("templates"),
	exp1_instances: (args) => callBridge("instances", args),
	exp1_points: (args) => callBridge("points", args),
	exp1_report: (args) => callBridge("report", args),
	exp1_monthly_review: (args) => monthlyReview(args),
	exp1_preview_adjust: (args) => callBridge("previewAdjust", args),
	exp1_apply_adjust: (args) => applyAdjustTool(args),
	exp1_complete_instance: (args) => callBridge("completeInstance", args),
	exp1_set_progress: (args) => callBridge("setProgress", args),
	exp1_export_backup: () => exportBackupTool(),
};

async function runTool(name: string, args: any): Promise<unknown> {
	const handler = TOOL_HANDLERS[name];
	if (!handler) {
		return {
			content: [{ type: "text", text: `Unknown tool: ${name}` }],
			isError: true,
		};
	}
	try {
		const result = await handler(args ?? {});
		const text = typeof result === "string" ? result : JSON.stringify(result, null, 2);
		return { content: [{ type: "text", text }] };
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return { content: [{ type: "text", text: `Error: ${message}` }], isError: true };
	}
}

// ---------- MCP stdio ----------

function sendMessage(message: unknown): void {
	process.stdout.write(`${JSON.stringify(message)}\n`);
}

async function dispatch(method: string, params: any): Promise<unknown> {
	switch (method) {
		case "initialize":
			return {
				protocolVersion: params?.protocolVersion ?? "2024-11-05",
				capabilities: { tools: {} },
				serverInfo: { name: "exp1-mcp", version: "0.1.0" },
			};
		case "ping":
			return {};
		case "tools/list":
			return { tools: TOOL_DEFS };
		case "tools/call":
			return await runTool(params?.name, params?.arguments ?? {});
		default: {
			const error = new Error(`Method not found: ${method}`) as Error & { code?: number };
			error.code = -32601;
			throw error;
		}
	}
}

async function handleLine(line: string): Promise<void> {
	let message: any;
	try {
		message = JSON.parse(line);
	} catch {
		console.error("[exp1-mcp] invalid JSON line ignored");
		return;
	}
	if (message.id === undefined) return; // notification (initialized/cancelled/...) 不回包
	try {
		const result = await dispatch(message.method, message.params ?? {});
		sendMessage({ jsonrpc: "2.0", id: message.id, result });
	} catch (error) {
		const err = error as Error & { code?: number };
		console.error(`[exp1-mcp] ${message.method} failed:`, err.message);
		sendMessage({
			jsonrpc: "2.0",
			id: message.id,
			error: { code: err.code ?? -32603, message: err.message ?? String(error) },
		});
	}
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
	buffer += chunk;
	let newlineIndex = buffer.indexOf("\n");
	while (newlineIndex >= 0) {
		const line = buffer.slice(0, newlineIndex).trim();
		buffer = buffer.slice(newlineIndex + 1);
		if (line) void handleLine(line);
		newlineIndex = buffer.indexOf("\n");
	}
});
process.stdin.on("end", () => {
	resetSocket();
	if (forwardCache) {
		adb(["-s", forwardCache.serial, "forward", "--remove", `tcp:${forwardCache.port}`]);
		forwardCache = null;
	}
});
