import type { RewardTemplate } from "@/db/types";
import { normalizeCategory, resolveCategoryOrder, roundMoney } from "@/libs/reward";

export interface StoreReward {
  template: RewardTemplate;
  availableCount: number;
}

/** 分类筛选的「全部」哨兵值（避开真实分类名） */
export const ALL_CATEGORY = "__all__";

/** 商店里已用过的分类（按用户自定义顺序；没排过的按字母序置后） */
export function collectStoreCategories(rewards: StoreReward[], order?: string[]): string[] {
  const names = new Set<string>();
  for (const { template } of rewards) {
    const category = normalizeCategory(template.category);
    if (category) names.add(category);
  }
  return resolveCategoryOrder([...names], order);
}

/**
 * 按分类筛选奖励
 *
 * `ALL_CATEGORY` = 全部；`''` = 未分类；其他值 = 该分类名。
 */
export function filterRewardsByCategory(
  rewards: StoreReward[],
  category: string
): StoreReward[] {
  if (category === ALL_CATEGORY) return rewards;
  return rewards.filter(
    ({ template }) => (normalizeCategory(template.category) ?? "") === category
  );
}

/**
 * 根据搜索关键词过滤奖励
 */
export function filterRewardsBySearch(
  rewards: StoreReward[],
  searchQuery: string
): StoreReward[] {
  if (!searchQuery.trim()) return rewards;
  
  const query = searchQuery.toLowerCase();
  return rewards.filter(({ template }) =>
    template.title.toLowerCase().includes(query)
  );
}

/**
 * 计算最大可购买数量（受积分与消费额度限制）
 */
export function getMaxQuantity(
  reward: StoreReward | null,
  currentPoints: number
): number {
  if (!reward) return 1;
  const { template, availableCount } = reward;

  const maxByPoints = template.pointsCost > 0
    ? Math.floor(currentPoints / template.pointsCost)
    : Infinity;

  const maxByStock = template.replenishmentMode === 'none' ? Infinity : availableCount;

  return Math.max(1, Math.min(maxByPoints, maxByStock));
}

/**
 * 计算某商品购买指定数量折合的金额（元）
 */
export function getPurchaseMoney(
  template: RewardTemplate,
  quantity: number
): number {
  return roundMoney(template.moneyCost * quantity);
}
