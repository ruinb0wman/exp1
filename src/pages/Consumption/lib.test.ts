import { describe, expect, it } from 'vitest';
import type { RewardPurchase } from '@/db/types';
import { isCountedInConsumption } from '@/libs/reward';
import { groupPurchasesByCategory, groupPurchasesByReward, UNCATEGORIZED_LABEL } from './lib';

/** 造一条消费记录（快照用传入标题，便于测改名） */
function makePurchase(overrides: Partial<RewardPurchase> & {
	templateId: string;
	title: string;
	createdAt: string;
}): RewardPurchase {
	const { title, templateId, createdAt, ...rest } = overrides;
	return {
		id: `${templateId}-${createdAt}`,
		userId: 1,
		templateId,
		template: {
			templateId,
			title,
			icon: 'Coffee',
			iconColor: '#f56565',
			pointsCost: 100,
			moneyCost: 10,
		},
		quantity: 1,
		pointsCost: 100,
		pointsSpent: 100,
		moneyAmount: 10,
		createdAt,
		...rest,
	};
}

describe('groupPurchasesByCategory', () => {
	const withCategory = (category?: string) => ({
		templateId: 'x',
		title: 'X',
		icon: 'Coffee' as const,
		pointsCost: 100,
		moneyCost: 10,
		category,
	});
	/** 当前模板列表：分类以它为准 */
	const templatesOf = (...pairs: Array<[string, string | undefined]>) =>
		pairs.map(([id, category]) => ({ id, category }));

	it('按当前模板分类分组（改分类后历史记录跟着变），组内再按奖品分组', () => {
		const purchases = [
			makePurchase({ templateId: 'a', title: 'Coffee', createdAt: '2026-09-14T05:00:00.000Z', quantity: 2, pointsSpent: 200, moneyAmount: 20 }),
			makePurchase({ templateId: 'b', title: 'Cake', createdAt: '2026-09-13T05:00:00.000Z', moneyAmount: 30 }),
			makePurchase({ templateId: 'c', title: 'Movie', createdAt: '2026-09-12T05:00:00.000Z', moneyAmount: 5 }),
		];
		// 老消费快照上没有分类，但模板现在已经分了类 → 仍按当前分类统计
		const groups = groupPurchasesByCategory(
			purchases,
			templatesOf(['a', 'Food'], ['b', 'Food'], ['c', 'Fun']),
		);

		expect(groups.map((g) => g.label)).toEqual(['Food', 'Fun']);
		const food = groups[0];
		expect(food.count).toBe(2);
		expect(food.quantity).toBe(3);
		expect(food.pointsSpent).toBe(300);
		expect(food.moneyAmount).toBe(50);
		expect(food.groups.map((g) => g.templateId)).toEqual(['b', 'a']);

		// 改模板分类 → 历史消费重新归类（没自定义顺序时按字母序）
		const moved = groupPurchasesByCategory(purchases, templatesOf(['a', 'Drink'], ['b', 'Food'], ['c', 'Fun']));
		expect(moved.map((g) => g.label)).toEqual(['Drink', 'Food', 'Fun']);
	});

	it('奖品已删除时回退到快照分类；都没分类则归为 Uncategorized 且排最后', () => {
		const groups = groupPurchasesByCategory(
			[
				makePurchase({ templateId: 'gone', title: 'Old', createdAt: '2026-09-14T05:00:00.000Z', template: withCategory('Fun'), moneyAmount: 10 }),
				makePurchase({ templateId: 'a', title: 'A', createdAt: '2026-09-13T05:00:00.000Z', moneyAmount: 1 }),
				makePurchase({ templateId: 'b', title: 'B', createdAt: '2026-09-12T05:00:00.000Z', template: withCategory('  '), moneyAmount: 2 }),
			],
			templatesOf(['a', undefined], ['b', '  ']),
		);

		expect(groups.map((g) => g.label)).toEqual(['Fun', UNCATEGORIZED_LABEL]);
		expect(groups[1].count).toBe(2);
		expect(groups[1].moneyAmount).toBe(3);
	});

	it('分类组按用户自定义顺序排（未分类仍在最后），sortBy 只影响组内奖品排序', () => {
		const purchases = [
			makePurchase({ templateId: 'a', title: 'A', createdAt: '2026-09-14T05:00:00.000Z', pointsSpent: 1, moneyAmount: 999 }),
			makePurchase({ templateId: 'b', title: 'B', createdAt: '2026-09-13T05:00:00.000Z', pointsSpent: 999, moneyAmount: 1 }),
			makePurchase({ templateId: 'c', title: 'C', createdAt: '2026-09-12T05:00:00.000Z', pointsSpent: 500, moneyAmount: 2 }),
		];
		const templates = templatesOf(['a', 'Money'], ['b', 'Points'], ['c', 'Points']);

		// 没给顺序：分类组按字母序，sortBy 不影响分类组顺序
		expect(groupPurchasesByCategory(purchases, templates).map((g) => g.label)).toEqual(['Money', 'Points']);
		expect(groupPurchasesByCategory(purchases, templates, 'points').map((g) => g.label)).toEqual(['Money', 'Points']);

		// 给了顺序：分类组顺序固定；组内奖品仍由 sortBy 决定（money 口径下 C(¥2) 在 B(¥1) 前）
		const ordered = groupPurchasesByCategory(purchases, templates, 'money', ['Points', 'Money']);
		expect(ordered.map((g) => g.label)).toEqual(['Points', 'Money']);
		expect(ordered[0].groups.map((g) => g.templateId)).toEqual(['c', 'b']);
	});

	it('分类组金额求和与奖品分组一致（只算计入统计的）', () => {
		const purchases = [
			makePurchase({ templateId: 'a', title: 'A', createdAt: '2026-09-14T05:00:00.000Z', moneyAmount: 12.34 }),
			makePurchase({
				templateId: 'b',
				title: 'B',
				createdAt: '2026-09-13T05:00:00.000Z',
				template: { ...withCategory('Food'), countInConsumption: false },
				moneyAmount: undefined,
			}),
		];
		const templates = templatesOf(['a', 'Food'], ['b', 'Food']);

		const byCategory = groupPurchasesByCategory(purchases, templates);
		const byReward = groupPurchasesByReward(purchases);
		expect(byCategory[0].moneyAmount).toBe(12.34);
		expect(byCategory[0].uncountedCount).toBe(1);
		expect(byCategory[0].moneyAmount).toBe(byReward.reduce((s, g) => s + g.moneyAmount, 0));
	});

	it('空输入返回空数组', () => {
		expect(groupPurchasesByCategory([])).toEqual([]);
	});
});

describe('groupPurchasesByReward', () => {
	it('同一奖品的多条记录聚成一组，笔数/件数/积分累加', () => {
		const groups = groupPurchasesByReward([
			makePurchase({ templateId: 'a', title: 'Coffee', createdAt: '2026-09-14T05:00:00.000Z', quantity: 2, pointsSpent: 200, moneyAmount: 20 }),
			makePurchase({ templateId: 'a', title: 'Coffee', createdAt: '2026-09-12T05:00:00.000Z', quantity: 3, pointsSpent: 300, moneyAmount: 30 }),
		]);

		expect(groups).toHaveLength(1);
		expect(groups[0].count).toBe(2);
		expect(groups[0].quantity).toBe(5);
		expect(groups[0].pointsSpent).toBe(500);
		expect(groups[0].moneyAmount).toBe(50);
		expect(groups[0].records.map((r) => r.createdAt)).toEqual([
			'2026-09-14T05:00:00.000Z',
			'2026-09-12T05:00:00.000Z',
		]);
	});

	it('混合口径：积分含全部记录，金额只含计入统计的记录', () => {
		const groups = groupPurchasesByReward([
			makePurchase({
				templateId: 'a',
				title: 'Coffee',
				createdAt: '2026-09-14T05:00:00.000Z',
				template: {
					templateId: 'a',
					title: 'Coffee',
					icon: 'Coffee',
					pointsCost: 100,
					moneyCost: 10,
					countInConsumption: false,
				},
				moneyAmount: undefined,
			}),
			makePurchase({ templateId: 'a', title: 'Coffee', createdAt: '2026-09-12T05:00:00.000Z' }),
		]);

		expect(groups[0].count).toBe(2);
		expect(groups[0].pointsSpent).toBe(200);
		expect(groups[0].moneyAmount).toBe(10);
		expect(groups[0].uncountedCount).toBe(1);
	});

	it('奖品改名后组头用最近一次的快照标题，且不依赖入参顺序', () => {
		const purchaseA = makePurchase({ templateId: 'a', title: 'Old name', createdAt: '2026-09-12T05:00:00.000Z' });
		const purchaseB = makePurchase({ templateId: 'a', title: 'New name', createdAt: '2026-09-14T05:00:00.000Z' });

		expect(groupPurchasesByReward([purchaseB, purchaseA])[0].title).toBe('New name');
		expect(groupPurchasesByReward([purchaseA, purchaseB])[0].title).toBe('New name');
	});

	it('奖品被删除后仍能靠快照分组', () => {
		const groups = groupPurchasesByReward([
			makePurchase({ templateId: 'gone', title: 'Deleted reward', createdAt: '2026-09-14T05:00:00.000Z' }),
		]);

		expect(groups).toHaveLength(1);
		expect(groups[0].title).toBe('Deleted reward');
	});

	it('默认按折合金额降序，与最近兑换时间无关', () => {
		const groups = groupPurchasesByReward([
			makePurchase({ templateId: 'cheap', title: 'Cheap', createdAt: '2026-09-14T05:00:00.000Z', pointsSpent: 1, moneyAmount: 0 }),
			makePurchase({ templateId: 'pricey', title: 'Pricey', createdAt: '2026-09-10T05:00:00.000Z', pointsSpent: 999, moneyAmount: 999 }),
		]);

		expect(groups.map((g) => g.templateId)).toEqual(['pricey', 'cheap']);
	});

	it('sortBy 为 points 时改用消耗积分降序', () => {
		const purchases = [
			makePurchase({ templateId: 'moneyFirst', title: 'Money first', createdAt: '2026-09-14T05:00:00.000Z', pointsSpent: 1, moneyAmount: 999 }),
			makePurchase({ templateId: 'pointsFirst', title: 'Points first', createdAt: '2026-09-12T05:00:00.000Z', pointsSpent: 999, moneyAmount: 1 }),
		];

		expect(groupPurchasesByReward(purchases).map((g) => g.templateId)).toEqual([
			'moneyFirst',
			'pointsFirst',
		]);
		expect(
			groupPurchasesByReward(purchases, 'points').map((g) => g.templateId),
		).toEqual(['pointsFirst', 'moneyFirst']);
	});

	it('口径值相同时按最近兑换降序，再相同按标题升序', () => {
		const groups = groupPurchasesByReward([
			makePurchase({ templateId: 'old', title: 'Old', createdAt: '2026-09-10T05:00:00.000Z', moneyAmount: 50, pointsSpent: 50 }),
			makePurchase({ templateId: 'new', title: 'New', createdAt: '2026-09-14T05:00:00.000Z', moneyAmount: 50, pointsSpent: 50 }),
		]);

		expect(groups.map((g) => g.templateId)).toEqual(['new', 'old']);
	});

	it('金额口径下不计入统计的奖品（金额 0）排最后，积分口径不受影响', () => {
		const purchases = [
			makePurchase({
				templateId: 'free',
				title: 'Free',
				createdAt: '2026-09-16T05:00:00.000Z',
				pointsSpent: 500,
				template: {
					templateId: 'free',
					title: 'Free',
					icon: 'Coffee',
					pointsCost: 500,
					moneyCost: 0,
					countInConsumption: false,
				},
				moneyAmount: undefined,
			}),
			makePurchase({ templateId: 'paid', title: 'Paid', createdAt: '2026-09-10T05:00:00.000Z', pointsSpent: 1, moneyAmount: 1 }),
		];

		expect(groupPurchasesByReward(purchases).map((g) => g.templateId)).toEqual([
			'paid',
			'free',
		]);
		expect(
			groupPurchasesByReward(purchases, 'points').map((g) => g.templateId),
		).toEqual(['free', 'paid']);
	});

	it('空输入返回空数组', () => {
		expect(groupPurchasesByReward([])).toEqual([]);
	});

	it('分组金额求和与消费统计口径一致', () => {
		const purchases = [
			makePurchase({ templateId: 'a', title: 'A', createdAt: '2026-09-14T05:00:00.000Z', moneyAmount: 12.34 }),
			makePurchase({ templateId: 'b', title: 'B', createdAt: '2026-09-13T05:00:00.000Z', moneyAmount: 0.1 }),
			makePurchase({ templateId: 'b', title: 'B', createdAt: '2026-09-12T05:00:00.000Z', moneyAmount: 0.2 }),
			makePurchase({
				templateId: 'c',
				title: 'C',
				createdAt: '2026-09-11T05:00:00.000Z',
				template: {
					templateId: 'c',
					title: 'C',
					icon: 'Coffee',
					pointsCost: 0,
					moneyCost: 0,
					countInConsumption: false,
				},
				moneyAmount: undefined,
			}),
		];

		const groups = groupPurchasesByReward(purchases);
		const groupTotal = Math.round(
			groups.reduce((sum, group) => sum + group.moneyAmount, 0) * 100,
		) / 100;
		const countedTotal = Math.round(
			purchases
				.filter((p) => isCountedInConsumption(p.template.countInConsumption))
				.reduce((sum, p) => sum + (p.moneyAmount ?? 0), 0) * 100,
		) / 100;

		expect(groupTotal).toBe(countedTotal);
		expect(groupTotal).toBe(12.64);
	});
});
