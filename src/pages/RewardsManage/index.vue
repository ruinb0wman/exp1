<script setup lang="ts">
import { computed, ref } from "vue";
import { useRouter } from "vue-router";
import { storeToRefs } from "pinia";
import Header from "@/components/Header.vue";
import { ChevronDown, ChevronUp } from "@lucide/vue";
import { RChipGroup, RModal } from "@ruinb0w/ui";
import { useUserStore } from "@/store";
import {
	useRewardTemplates,
	useRewardTemplateActions,
} from "@/composables/useRewards";
import { resolveCategoryOrder } from "@/libs/reward";
import {
	collectTemplateCategories,
	rewardFilters,
	filterTemplatesByEnabled,
	getRewardStats,
	type RewardFilter,
} from "./lib";
import RewardList from "./components/RewardList.vue";

/**
 * 奖品管理：列出全部奖品（含已停用），行内开关启用状态
 *
 * 商店只列启用的奖品，所以停用后必须从这里找回来 —— 这也是奖品不再提供
 * 「删除」的原因：删除会连带清掉补货记录，且重新建同名奖品会让消费页出现
 * 两个同名分组。
 */
const router = useRouter();
const userStore = useUserStore();
const { user } = storeToRefs(userStore);

const {
	templates,
	isLoading,
	error,
	refresh,
} = useRewardTemplates(() => user.value?.id);
const {
	toggleEnabled,
	isLoading: isActionLoading,
} = useRewardTemplateActions();

const filter = ref<RewardFilter>("All");

const filteredTemplates = computed(() =>
	filterTemplatesByEnabled(templates.value, filter.value),
);

const stats = computed(() => getRewardStats(templates.value));

/** 分类排序弹窗：按当前生效顺序列出，↑↓ 调整后写回 users.rewardCategoryOrder */
const isSortOpen = ref(false);
const sortDraft = ref<string[]>([]);

const categories = computed(() =>
	resolveCategoryOrder(
		collectTemplateCategories(templates.value),
		user.value?.rewardCategoryOrder,
	),
);

function openSort() {
	sortDraft.value = [...categories.value];
	isSortOpen.value = true;
}

function moveCategory(index: number, delta: number) {
	const target = index + delta;
	if (target < 0 || target >= sortDraft.value.length) return;
	const next = [...sortDraft.value];
	[next[index], next[target]] = [next[target], next[index]];
	sortDraft.value = next;
}

async function saveSort() {
	// 拷贝成普通数组：响应式 Proxy 进 Dexie 会抛 DataCloneError
	await userStore.updateUser({ rewardCategoryOrder: [...sortDraft.value] });
	isSortOpen.value = false;
}

async function handleToggleEnabled(id: string, currentEnabled: boolean) {
	try {
		await toggleEnabled(id, !currentEnabled);
		void refresh();
	} catch (err) {
		console.error("Failed to toggle reward:", err);
	}
}
</script>

<template>
	<div class="min-h-screen pb-24 bg-background">
		<Header title="Reward Management" back />

		<!-- Filter Tabs -->
		<div class="px-4 pb-4">
			<RChipGroup
				:options="rewardFilters.map((o) => ({ label: o, value: o }))"
				:model-value="filter"
				@change="(v) => (filter = v as RewardFilter)"
			/>
		</div>

		<!-- Stats Summary -->
		<div class="px-4 pb-4">
			<div
				class="rounded-xl bg-surface border border-border px-4 py-3 flex items-center justify-between text-sm"
			>
				<span class="text-text-secondary">
					{{ stats.enabledCount }} enabled
				</span>
				<span class="text-text-muted">
					{{ stats.disabledCount }} disabled · {{ stats.totalCount }} total
				</span>
			</div>
			<button
				class="mt-2 w-full rounded-xl bg-surface border border-border px-4 py-2 text-sm text-primary"
				@click="openSort"
			>
				Sort categories
			</button>
		</div>

		<main class="px-4">
			<RewardList
				:templates="filteredTemplates"
				:is-loading="isLoading"
				:error="error"
				:is-action-loading="isActionLoading"
				:filter="filter"
				@refresh="refresh"
				@edit="(id) => router.push(`/rewards/${id}`)"
				@toggle-enabled="handleToggleEnabled"
			/>
		</main>

		<!-- 分类排序弹窗 -->
		<RModal
			:visible="isSortOpen"
			direction="center"
			title="Sort categories"
			@close="isSortOpen = false"
		>
			<div class="flex flex-col gap-2">
				<p v-if="sortDraft.length === 0" class="text-text-muted text-sm">
					No categories yet
				</p>
				<div
					v-for="(name, index) in sortDraft"
					:key="name"
					class="flex items-center gap-3 rounded-lg bg-surface-light px-3 py-2"
				>
					<span class="flex-1 min-w-0 truncate text-text-primary text-sm">{{ name }}</span>
					<button
						:disabled="index === 0"
						class="p-1 text-text-secondary disabled:opacity-30"
						aria-label="Move up"
						@click="moveCategory(index, -1)"
					>
						<ChevronUp class="w-4 h-4" />
					</button>
					<button
						:disabled="index === sortDraft.length - 1"
						class="p-1 text-text-secondary disabled:opacity-30"
						aria-label="Move down"
						@click="moveCategory(index, 1)"
					>
						<ChevronDown class="w-4 h-4" />
					</button>
				</div>
				<button
					class="mt-2 w-full h-11 rounded-xl bg-primary text-white font-medium"
					@click="saveSort"
				>
					Done
				</button>
			</div>
		</RModal>
	</div>
</template>
