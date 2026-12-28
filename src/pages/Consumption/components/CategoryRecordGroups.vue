<script setup lang="ts">
import { ref } from "vue";
import { ChevronDown, ReceiptText } from "@lucide/vue";
import { REmptyState } from "@ruinb0w/ui";
import { formatMoney } from "@/libs/reward";
import type { RewardCategoryGroup } from "../lib";
import RewardRecordGroups from "./RewardRecordGroups.vue";

const props = defineProps<{
	categories: RewardCategoryGroup[];
}>();

const emit = defineEmits<{ delete: [purchaseId: string] }>();

/** 展开的分类键；不在集合里 = 默认折叠 */
const expanded = ref(new Set<string>());

function isExpanded(key: string): boolean {
	return expanded.value.has(key);
}

function toggle(key: string) {
	// 替换整个 Set，避免依赖 Set 的响应式追踪
	const next = new Set(expanded.value);
	if (next.has(key)) next.delete(key);
	else next.add(key);
	expanded.value = next;
}
</script>

<template>
	<REmptyState v-if="props.categories.length === 0" title="No spending in this period">
		<ReceiptText class="w-8 h-8" />
	</REmptyState>

	<div v-else class="flex flex-col gap-3">
		<div
			v-for="category in props.categories"
			:key="category.key"
			:data-category-group="category.key"
			class="rounded-xl bg-surface border border-border overflow-hidden"
		>
			<button
				class="w-full flex items-center gap-3 p-3 text-left hover:bg-surface-light transition-colors"
				:aria-expanded="isExpanded(category.key)"
				@click="toggle(category.key)"
			>
				<div class="flex-1 min-w-0">
					<p class="text-text-primary font-medium truncate">{{ category.label }}</p>
					<p class="text-text-muted text-xs">
						{{ `${category.count} purchases · ${category.quantity} items` }}
						<span v-if="category.uncountedCount > 0" class="text-text-secondary">
							· {{ category.uncountedCount }} not counted
						</span>
					</p>
				</div>

				<div class="text-right shrink-0">
					<p class="text-primary font-bold">{{ category.pointsSpent.toLocaleString() }}</p>
					<p class="text-green-400 text-xs">{{ formatMoney(category.moneyAmount) }}</p>
				</div>

				<ChevronDown
					class="w-4 h-4 shrink-0 text-text-muted transition-transform"
					:class="{ '-rotate-90': !isExpanded(category.key) }"
				/>
			</button>

			<div v-if="isExpanded(category.key)" class="px-3 pt-1 pb-3">
				<RewardRecordGroups :groups="category.groups" @delete="(id) => emit('delete', id)" />
			</div>
		</div>
	</div>
</template>
