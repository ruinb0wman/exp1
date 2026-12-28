import { beforeEach, describe, expect, it } from "vitest";
import { getDB } from "@/db";
import type { TaskTemplate } from "@/db/types";
import {
	agentBridge,
	expectedDailyPoints,
	MONTH_DAYS,
	planHash,
	projectMonthlyPoints,
} from "./agentBridge";

const db = getDB();

function makeTemplate(overrides: Partial<TaskTemplate> & { id: string }): TaskTemplate {
	return {
		userId: 1,
		title: overrides.id,
		repeatMode: "daily",
		endCondition: "manual",
		enabled: true,
		level: 1,
		subtasks: [],
		createdAt: "2026-01-01T00:00:00.000Z",
		completeRule: { type: "simple", stages: [], completionPoints: 1 },
		...overrides,
	};
}

beforeEach(async () => {
	await Promise.all([
		db.users.clear(),
		db.taskTemplates.clear(),
		db.taskInstances.clear(),
		db.pointsHistory.clear(),
	]);
});

describe("expectedDailyPoints / projectMonthlyPoints", () => {
	it("按重复频率折算每日期望积分", () => {
		const daily = makeTemplate({
			id: "daily",
			completeRule: { type: "simple", stages: [], completionPoints: 25 },
		});
		expect(expectedDailyPoints(daily)).toBe(25);

		const weekly = makeTemplate({
			id: "weekly",
			repeatMode: "weekly",
			repeatDaysOfWeek: [0],
			completeRule: { type: "simple", stages: [], completionPoints: 7 },
		});
		expect(expectedDailyPoints(weekly)).toBeCloseTo(1);

		const everyOtherDay = makeTemplate({
			id: "bi-daily",
			repeatInterval: 2,
			completeRule: { type: "simple", stages: [], completionPoints: 10 },
		});
		expect(expectedDailyPoints(everyOtherDay)).toBe(5);

		const monthly = makeTemplate({
			id: "monthly",
			repeatMode: "monthly",
			repeatDaysOfMonth: [1],
			completeRule: { type: "simple", stages: [], completionPoints: 3 },
		});
		expect(expectedDailyPoints(monthly)).toBeCloseTo(3 / MONTH_DAYS);

		const oneOff = makeTemplate({
			id: "one-off",
			repeatMode: "none",
			completeRule: { type: "simple", stages: [], completionPoints: 50 },
		});
		expect(expectedDailyPoints(oneOff)).toBe(0);

		const disabled = makeTemplate({
			id: "disabled",
			enabled: false,
			completeRule: { type: "simple", stages: [], completionPoints: 50 },
		});
		expect(expectedDailyPoints(disabled)).toBe(0);
	});

	it("阶段/子任务类型按上限折算", () => {
		const count = makeTemplate({
			id: "count",
			completeRule: {
				type: "count",
				stages: [
					{ id: "s1", threshold: 1, points: 1 },
					{ id: "s2", threshold: 2, points: 2 },
				],
				completionPoints: 1,
			},
		});
		expect(expectedDailyPoints(count)).toBe(4);

		const subtask = makeTemplate({
			id: "subtask",
			completeRule: {
				type: "subtask",
				stages: [],
				completionPoints: 1,
				subtaskConfig: { mode: "all", pointsPerSubtask: [1, 1] },
			},
		});
		expect(expectedDailyPoints(subtask)).toBe(3);
	});

	it("总和按月 = 日均 * MONTH_DAYS", () => {
		const templates = [
			makeTemplate({ id: "a", completeRule: { type: "simple", stages: [], completionPoints: 25 } }),
			makeTemplate({ id: "b", completeRule: { type: "simple", stages: [], completionPoints: 10 } }),
		];
		expect(projectMonthlyPoints(templates)).toBeCloseTo(35 * MONTH_DAYS);
	});
});

describe("planHash", () => {
	it("与调整顺序无关、与 rule key 顺序无关", () => {
		const a = planHash([
			{ templateId: "t1", rule: { completionPoints: 12, stages: [] } },
			{ templateId: "t2", rule: { completionPoints: 3 } },
		]);
		const b = planHash([
			{ templateId: "t2", rule: { completionPoints: 3 } },
			{ templateId: "t1", rule: { stages: [], completionPoints: 12 } },
		]);
		expect(a).toBe(b);
		expect(a).not.toBe(planHash([{ templateId: "t1", rule: { completionPoints: 13 } }]));
	});
});

describe("previewAdjust / applyAdjust", () => {
	beforeEach(async () => {
		await db.taskTemplates.bulkAdd([
			makeTemplate({
				id: "bookkeeping",
				title: "统计兑换",
				completeRule: { type: "simple", stages: [], completionPoints: 25 },
			}),
			makeTemplate({
				id: "quit-smoking",
				title: "戒烟",
				completeRule: { type: "simple", stages: [], completionPoints: 10 },
			}),
			makeTemplate({
				id: "other",
				title: "其它",
				completeRule: { type: "simple", stages: [], completionPoints: 18 },
			}),
		]);
	});

	it("preview 只算 diff，不写库", async () => {
		const preview = await agentBridge.previewAdjust({
			adjustments: [{ templateId: "quit-smoking", rule: { completionPoints: 23 } }],
		});
		if (!preview.ok) throw new Error(preview.error);
		expect(preview.projectedMonthly).toBeCloseTo(66 * MONTH_DAYS, 1);
		expect(preview.withinTarget).toBe(true);
		expect(preview.changes).toEqual([
			{
				templateId: "quit-smoking",
				title: "戒烟",
				oldPoints: 10,
				newPoints: 23,
				oldDaily: 10,
				newDaily: 23,
			},
		]);
		const stored = await db.taskTemplates.get("quit-smoking");
		expect(stored?.completeRule?.completionPoints).toBe(10);
	});

	it("预算超出 ±5% 时 preview 报 withinTarget=false 且 apply 拒绝", async () => {
		const adjustments = [{ templateId: "other", rule: { completionPoints: 100 } }];
		const preview = await agentBridge.previewAdjust({ adjustments });
		if (!preview.ok) throw new Error(preview.error);
		expect(preview.withinTarget).toBe(false);

		const applied = await agentBridge.applyAdjust({
			adjustments,
			planHash: preview.planHash,
			confirm: true,
		});
		expect(applied.ok).toBe(false);
		if (!applied.ok) expect(applied.error).toContain("outside target");
		expect((await db.taskTemplates.get("other"))?.completeRule?.completionPoints).toBe(18);
	});

	it("apply 需要 confirm + 匹配的 planHash，成功后幂等", async () => {
		const adjustments = [{ templateId: "quit-smoking", rule: { completionPoints: 23 } }];
		const preview = await agentBridge.previewAdjust({ adjustments });
		if (!preview.ok) throw new Error(preview.error);

		const noConfirm = await agentBridge.applyAdjust({
			adjustments,
			planHash: preview.planHash,
		});
		expect(noConfirm.ok).toBe(false);

		const wrongHash = await agentBridge.applyAdjust({
			adjustments,
			planHash: "deadbeef",
			confirm: true,
		});
		expect(wrongHash.ok).toBe(false);

		const applied = await agentBridge.applyAdjust({
			adjustments,
			planHash: preview.planHash,
			confirm: true,
		});
		if (!applied.ok) throw new Error(applied.error);
		expect(applied.applied).toBe(1);
		expect((await db.taskTemplates.get("quit-smoking"))?.completeRule?.completionPoints).toBe(23);

		const again = await agentBridge.applyAdjust({
			adjustments,
			planHash: preview.planHash,
			confirm: true,
		});
		if (!again.ok) throw new Error(again.error);
		expect(again.noop).toBe(true);
	});

	it("统计兑换模板禁止自动调分", async () => {
		const preview = await agentBridge.previewAdjust({
			adjustments: [{ templateId: "bookkeeping", rule: { completionPoints: 30 } }],
		});
		expect(preview.ok).toBe(false);
		if (!preview.ok) expect(preview.error).toContain("protected");
	});

	it("非法积分值被拒绝", async () => {
		const preview = await agentBridge.previewAdjust({
			adjustments: [{ templateId: "quit-smoking", rule: { completionPoints: -1 } }],
		});
		expect(preview.ok).toBe(false);
	});
});

describe("snapshot / templates", () => {
	it("读库返回预计日均/月合计", async () => {
		await db.taskTemplates.bulkAdd([
			makeTemplate({
				id: "t1",
				title: "统计兑换",
				completeRule: { type: "simple", stages: [], completionPoints: 25 },
			}),
			makeTemplate({
				id: "t2",
				title: "戒烟",
				enabled: false,
				completeRule: { type: "simple", stages: [], completionPoints: 10 },
			}),
		]);
		const snapshot = await agentBridge.snapshot();
		if (!snapshot.ok) throw new Error(snapshot.error);
		expect(snapshot.expectedDaily).toBe(25);
		expect(snapshot.expectedMonthly).toBeCloseTo(25 * MONTH_DAYS, 1);
		expect(snapshot.templates).toEqual({ total: 2, enabled: 1 });
	});
});
