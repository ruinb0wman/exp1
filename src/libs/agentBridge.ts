import {
	completeTaskInstance,
	exportAllData,
	generateReport,
	getAllTaskTemplates,
	getOrCreateUser,
	getPointsHistoryByDateRange,
	getPointsStats,
	getTaskInstanceById,
	getTaskInstancesByDate,
	getTaskInstancesByDateRange,
	getTaskTemplateById,
	importData,
	updateTaskProgress,
	updateTaskTemplate,
	validateImportData,
} from "@/db/services";
import type { ExportData, PointsHistoryFilterType } from "@/db/services";
import { calculateMaxPoints } from "@/db/types";
import type { CompleteRule, TaskTemplate } from "@/db/types";
import type { ReportScope } from "@/libs/report/types";
import { formatLocalDate, toUserDateString } from "@/libs/task";

/** 一个月的平均天数（365.25 / 12），月度预算统一用这个口径 */
export const MONTH_DAYS = 365.25 / 12;

/** 不参与自动调分的模板（记账是应急收入，不能因"容易完成"被自动降分） */
export const PROTECTED_TEMPLATE_TITLES = ["统计兑换"];

export const DEFAULT_TARGET_MONTHLY = 2000;
export const DEFAULT_TOLERANCE = 0.05;

export interface RulePatch {
	completionPoints?: number;
	stages?: CompleteRule["stages"];
	subtaskConfig?: CompleteRule["subtaskConfig"];
}

export interface Adjustment {
	templateId: string;
	rule: RulePatch;
}

export type BridgeResult<T> = ({ ok: true } & T) | { ok: false; error: string };

interface InstancesArgs {
	start?: string;
	end?: string;
	limit?: number;
}

interface PointsArgs {
	from?: string;
	to?: string;
	days?: number;
	type?: PointsHistoryFilterType;
	limit?: number;
}

interface ReportArgs {
	scope?: ReportScope;
	anchor?: string;
	start?: string;
	end?: string;
}

interface PreviewArgs {
	adjustments?: Adjustment[];
	targetMonthly?: number | null;
	tolerance?: number;
}

interface ApplyArgs extends PreviewArgs {
	planHash?: string;
	confirm?: boolean;
}

const round1 = (n: number): number => Math.round(n * 10) / 10;
const round2 = (n: number): number => Math.round(n * 100) / 100;

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** 模板折算成日均期望积分（按 repeatMode / interval / enabled 折算） */
export function expectedDailyPoints(template: TaskTemplate): number {
	if (!template.enabled || !template.completeRule) return 0;
	const points = calculateMaxPoints(template.completeRule);
	const interval = template.repeatInterval || 1;
	let frequency = 0;
	switch (template.repeatMode) {
		case "daily":
			frequency = 1 / interval;
			break;
		case "weekly":
			frequency = (template.repeatDaysOfWeek?.length ?? 0) / 7 / interval;
			break;
		case "monthly":
			frequency = (template.repeatDaysOfMonth?.length ?? 0) / MONTH_DAYS / interval;
			break;
		default:
			// none：一次性任务不产生每日期望
			frequency = 0;
	}
	return points * frequency;
}

export function projectMonthlyPoints(templates: TaskTemplate[]): number {
	return templates.reduce((sum, template) => sum + expectedDailyPoints(template), 0) * MONTH_DAYS;
}

function canonicalize(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(canonicalize);
	if (value && typeof value === "object") {
		return Object.fromEntries(
			Object.entries(value as Record<string, unknown>)
				.sort(([a], [b]) => a.localeCompare(b))
				.map(([key, child]) => [key, canonicalize(child)])
		);
	}
	return value;
}

/** 调分方案指纹：preview 与 apply 必须带同一个 hash，防止中途被换方案 */
export function planHash(adjustments: Adjustment[]): string {
	const sorted = [...adjustments].sort((a, b) => a.templateId.localeCompare(b.templateId));
	const text = JSON.stringify(canonicalize(sorted));
	let hash = 5381;
	for (let i = 0; i < text.length; i++) {
		hash = ((hash * 33) ^ text.charCodeAt(i)) >>> 0;
	}
	return hash.toString(16);
}

function applyRulePatch(current: CompleteRule, patch: RulePatch): CompleteRule {
	const next: CompleteRule = { ...current };
	if (patch.completionPoints !== undefined) next.completionPoints = patch.completionPoints;
	if (patch.stages !== undefined) next.stages = patch.stages;
	if (patch.subtaskConfig !== undefined) next.subtaskConfig = patch.subtaskConfig;
	return next;
}

function assertValidRule(rule: CompleteRule): void {
	const nonNegative = (value: unknown, label: string): void => {
		if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
			throw new Error(`${label} must be a finite number >= 0`);
		}
	};
	nonNegative(rule.completionPoints, "completionPoints");
	for (const stage of rule.stages ?? []) nonNegative(stage.points, `stage ${stage.id} points`);
	for (const points of rule.subtaskConfig?.pointsPerSubtask ?? []) {
		nonNegative(points, "pointsPerSubtask");
	}
	if (rule.subtaskConfig?.requiredCount !== undefined) {
		nonNegative(rule.subtaskConfig.requiredCount, "requiredCount");
	}
}

function shiftDate(date: string, days: number): string {
	const d = new Date(`${date}T00:00:00`);
	d.setDate(d.getDate() + days);
	return formatLocalDate(d);
}

function isProtectedTemplate(template: TaskTemplate): boolean {
	return PROTECTED_TEMPLATE_TITLES.some((title) => template.title.includes(title));
}

interface PreviewResult {
	planHash: string;
	currentMonthly: number;
	projectedMonthly: number;
	targetMonthly: number | null;
	tolerance: number;
	withinTarget: boolean;
	changes: Array<{
		templateId: string;
		title: string;
		oldPoints: number;
		newPoints: number;
		oldDaily: number;
		newDaily: number;
	}>;
}

async function buildPreview(input: PreviewArgs): Promise<PreviewResult> {
	const adjustments = input.adjustments ?? [];
	const user = await getOrCreateUser();
	const templates = await getAllTaskTemplates(user.id);
	const byId = new Map(templates.map((t) => [t.id, t]));
	const nextTemplates = templates.map((t) => ({ ...t }));
	const changes: PreviewResult["changes"] = [];

	for (const adjustment of adjustments) {
		const template = byId.get(adjustment.templateId);
		if (!template) throw new Error(`Template not found: ${adjustment.templateId}`);
		if (isProtectedTemplate(template)) {
			throw new Error(`Template is protected from auto-adjust: ${template.title}`);
		}
		if (!template.completeRule) throw new Error(`Template has no completeRule: ${template.title}`);
		const oldRule = template.completeRule;
		const newRule = applyRulePatch(oldRule, adjustment.rule ?? {});
		assertValidRule(newRule);
		const updatedTemplate: TaskTemplate = { ...template, completeRule: newRule };
		const index = nextTemplates.findIndex((t) => t.id === template.id);
		nextTemplates[index] = updatedTemplate;
		changes.push({
			templateId: template.id,
			title: template.title,
			oldPoints: calculateMaxPoints(oldRule),
			newPoints: calculateMaxPoints(newRule),
			oldDaily: round2(expectedDailyPoints(template)),
			newDaily: round2(expectedDailyPoints(updatedTemplate)),
		});
	}

	const currentMonthly = projectMonthlyPoints(templates);
	const projectedMonthly = projectMonthlyPoints(nextTemplates);
	const targetMonthly =
		input.targetMonthly === undefined ? DEFAULT_TARGET_MONTHLY : input.targetMonthly;
	const tolerance = input.tolerance ?? DEFAULT_TOLERANCE;
	const withinTarget =
		targetMonthly === null ||
		Math.abs(projectedMonthly - targetMonthly) <= targetMonthly * tolerance;

	return {
		planHash: planHash(adjustments),
		currentMonthly: round1(currentMonthly),
		projectedMonthly: round1(projectedMonthly),
		targetMonthly,
		tolerance,
		withinTarget,
		changes,
	};
}

const appliedPlans = new Set<string>();
const AUDIT_KEY = "exp1:agentAudit";

function audit(entry: Record<string, unknown>): void {
	try {
		if (typeof localStorage === "undefined") return;
		const list = JSON.parse(localStorage.getItem(AUDIT_KEY) ?? "[]") as unknown[];
		list.push({ at: new Date().toISOString(), ...entry });
		localStorage.setItem(AUDIT_KEY, JSON.stringify(list.slice(-50)));
	} catch (error) {
		console.warn("[agentBridge] audit 写入失败", error);
	}
}

async function guard<T>(run: () => Promise<T>): Promise<BridgeResult<T>> {
	try {
		return { ok: true, ...(await run()) };
	} catch (error) {
		return { ok: false, error: errorMessage(error) };
	}
}

export const agentBridge = {
	version: 1,

	snapshot: () =>
		guard(async () => {
			const user = await getOrCreateUser();
			const templates = await getAllTaskTemplates(user.id);
			const today = toUserDateString(new Date(), user.dayEndTime ?? "00:00");
			const todayInstances = await getTaskInstancesByDate(today, user.id);
			const ruleById = new Map(templates.map((t) => [t.id, t.completeRule]));
			let estimatedPoints = 0;
			for (const instance of todayInstances) {
				const rule = ruleById.get(instance.templateId) ?? instance.template?.completeRule;
				if (rule) estimatedPoints += calculateMaxPoints(rule);
			}
			return {
				user: {
					id: user.id,
					name: user.name,
					totalPoints: user.totalPoints,
					dayEndTime: user.dayEndTime ?? "00:00",
				},
				today,
				todaySummary: {
					total: todayInstances.length,
					completed: todayInstances.filter((i) => i.status === "completed").length,
					pending: todayInstances.filter((i) => i.status === "pending").length,
					skipped: todayInstances.filter((i) => i.status === "skipped").length,
					estimatedPoints,
				},
				templates: {
					total: templates.length,
					enabled: templates.filter((t) => t.enabled).length,
				},
				expectedDaily: round2(templates.reduce((sum, t) => sum + expectedDailyPoints(t), 0)),
				expectedMonthly: round1(projectMonthlyPoints(templates)),
			};
		}),

	templates: () =>
		guard(async () => {
			const user = await getOrCreateUser();
			const templates = await getAllTaskTemplates(user.id);
			return {
				items: templates.map((t) => ({
					id: t.id,
					title: t.title,
					enabled: t.enabled,
					repeatMode: t.repeatMode,
					repeatInterval: t.repeatInterval ?? 1,
					repeatDaysOfWeek: t.repeatDaysOfWeek,
					repeatDaysOfMonth: t.repeatDaysOfMonth,
					startAt: t.startAt,
					endCondition: t.endCondition,
					endValue: t.endValue,
					level: t.level,
					maxPoints: t.completeRule ? calculateMaxPoints(t.completeRule) : 0,
					expectedDaily: round2(expectedDailyPoints(t)),
					completeRule: t.completeRule,
				})),
				expectedMonthly: round1(projectMonthlyPoints(templates)),
			};
		}),

	instances: (args: InstancesArgs = {}) =>
		guard(async () => {
			const user = await getOrCreateUser();
			const today = toUserDateString(new Date(), user.dayEndTime ?? "00:00");
			const start = args.start ?? shiftDate(today, -29);
			const end = args.end ?? today;
			const list = await getTaskInstancesByDateRange(start, end, user.id);
			const items = list.map((i) => ({
				id: i.id,
				templateId: i.templateId,
				title: i.template?.title ?? i.templateId,
				ruleType: i.template?.completeRule?.type,
				date: i.instanceDate,
				status: i.status,
				progress: i.completeProgress ?? 0,
				pointsEarned: (i.stagePointsEarned || 0) + (i.completionPointsEarned || 0),
			}));
			const limit = args.limit ?? 200;
			return { start, end, total: items.length, items: items.slice(0, limit) };
		}),

	points: (args: PointsArgs = {}) =>
		guard(async () => {
			const user = await getOrCreateUser();
			const to = args.to ?? new Date().toISOString();
			const from =
				args.from ?? new Date(Date.now() - (args.days ?? 30) * 86_400_000).toISOString();
			const type = args.type ?? "all";
			const [stats, records] = await Promise.all([
				getPointsStats(user.id, from, to),
				getPointsHistoryByDateRange(user.id, from, to, type),
			]);
			const limit = args.limit ?? 100;
			return {
				from,
				to,
				stats,
				total: records.length,
				records: records.slice(0, limit).map((r) => ({
					at: r.createdAt,
					amount: r.amount,
					type: r.type,
					description: r.description,
				})),
			};
		}),

	report: (args: ReportArgs = {}) =>
		guard(async () => {
			const user = await getOrCreateUser();
			const dayEndTime = user.dayEndTime ?? "00:00";
			const anchor = args.anchor ?? toUserDateString(new Date(), dayEndTime);
			const model = await generateReport({
				userId: user.id,
				scope: args.scope ?? "month",
				anchor,
				customStart: args.start,
				customEnd: args.end,
			});
			return { report: model };
		}),

	previewAdjust: (args: PreviewArgs = {}) =>
		guard(async () => await buildPreview(args)),

	applyAdjust: (args: ApplyArgs = {}) =>
		guard(async () => {
			if (args.confirm !== true) throw new Error("confirm: true is required");
			if (!args.planHash) throw new Error("planHash is required (call previewAdjust first)");
			const preview = await buildPreview(args);
			if (args.planHash !== preview.planHash) {
				throw new Error("planHash mismatch: adjustments changed since preview");
			}
			if (!preview.withinTarget) {
				throw new Error(
					`Projected ${preview.projectedMonthly}/month is outside target ${preview.targetMonthly}±${Math.round(
						preview.tolerance * 100
					)}%`
				);
			}
			if (appliedPlans.has(preview.planHash)) {
				return { noop: true, applied: 0, ...preview };
			}
			for (const change of preview.changes) {
				const adjustment = (args.adjustments ?? []).find(
					(a) => a.templateId === change.templateId
				);
				const template = await getTaskTemplateById(change.templateId);
				if (!adjustment || !template?.completeRule) {
					throw new Error(`Template changed during apply: ${change.title}`);
				}
				await updateTaskTemplate(template.id, {
					completeRule: applyRulePatch(template.completeRule, adjustment.rule),
				});
			}
			appliedPlans.add(preview.planHash);
			audit({
				action: "applyAdjust",
				planHash: preview.planHash,
				adjustments: args.adjustments,
				changes: preview.changes,
			});
			return { noop: false, applied: preview.changes.length, ...preview };
		}),

	completeInstance: (args: { instanceId?: string } = {}) =>
		guard(async () => {
			if (!args.instanceId) throw new Error("instanceId is required");
			await completeTaskInstance(args.instanceId);
			const instance = await getTaskInstanceById(args.instanceId);
			audit({ action: "completeInstance", instanceId: args.instanceId });
			return {
				instance: instance && {
					id: instance.id,
					title: instance.template?.title,
					status: instance.status,
					completedAt: instance.completedAt,
				},
			};
		}),

	setProgress: (args: { instanceId?: string; progress?: number } = {}) =>
		guard(async () => {
			if (!args.instanceId) throw new Error("instanceId is required");
			if (
				typeof args.progress !== "number" ||
				!Number.isFinite(args.progress) ||
				args.progress < 0
			) {
				throw new Error("progress must be a finite number >= 0");
			}
			const result = await updateTaskProgress(args.instanceId, args.progress);
			audit({
				action: "setProgress",
				instanceId: args.instanceId,
				progress: args.progress,
				pointsEarned: result.pointsEarned,
				pointsDeducted: result.pointsDeducted,
			});
			return { result };
		}),

	exportBackup: () =>
		guard(async () => {
			const backup = await exportAllData();
			return {
				backup,
				stats: {
					taskTemplates: backup.data.taskTemplates.length,
					taskInstances: backup.data.taskInstances.length,
					pointsHistory: backup.data.pointsHistory.length,
				},
			};
		}),

	importBackup: (args: { data?: unknown; confirm?: boolean } = {}) =>
		guard(async () => {
			if (args.confirm !== true) throw new Error("confirm: true is required");
			const preview = validateImportData(args.data);
			if (!preview.isValid) throw new Error(preview.error ?? "Invalid backup data");
			const result = await importData(args.data as ExportData);
			audit({ action: "importBackup", stats: preview.stats });
			return { result, preview };
		}),
};

declare global {
	interface Window {
		__exp1?: typeof agentBridge;
	}
}

/** 挂到 window.__exp1，供 devtools / MCP 通过 CDP 调用（只在 App 内，无网络端口） */
export function installAgentBridge(): void {
	if (typeof window !== "undefined") {
		window.__exp1 = agentBridge;
	}
}
