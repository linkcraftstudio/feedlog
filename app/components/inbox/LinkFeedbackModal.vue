<script setup lang="ts">
import { toast } from 'vue-sonner'
import type { InboxMessage } from '#layers/feedlog/shared/inbox/types'
import { hasKnownSamplePrefix } from '#layers/feedlog/shared/utils/sample-prefix'

interface SimilarPostItem {
  id: string
  slug: string
  title: string
  status: string
  voteCount: number
  boardId: string | null
}

const props = defineProps<{
  open: boolean
  conversationId: string
  message: InboxMessage | null
  subtitle?: string
}>()

const emit = defineEmits<{
  'update:open': [value: boolean]
  linked: []
}>()

const { t } = useI18n()
const boardStore = useBoardStore()
const { boards } = storeToRefs(boardStore)

const activeTab = ref<'create' | 'existing'>('create')
const loadingDraft = ref(false)
const submitting = ref(false)
const aiDrafted = ref(false)

const boardId = ref<string>('__none__')
const title = ref('')
const description = ref('')

const similarPosts = ref<SimilarPostItem[]>([])
const searchQuery = ref('')
const searchResults = ref<SimilarPostItem[]>([])
const searching = ref(false)
let searchTimer: ReturnType<typeof setTimeout> | undefined

const boardNameById = computed(() => new Map(boards.value.map(b => [b.id, b.name])))

async function loadDraft() {
  if (!props.conversationId || !props.message) return
  loadingDraft.value = true
  aiDrafted.value = false
  similarPosts.value = []
  searchQuery.value = ''
  searchResults.value = []
  activeTab.value = 'create'
  try {
    if (!boards.value.length) await boardStore.fetchBoards()
    const res = await useApiFetch<{
      draft: { boardId: string | null; title: string; description: string; aiGenerated: boolean }
      similarPosts: SimilarPostItem[]
    }>(`/api/admin/inbox/conversations/${props.conversationId}/feedback-draft`, {
      method: 'POST',
      body: { itemId: props.message.id },
    })
    boardId.value = res.draft.boardId || boards.value[0]?.id || '__none__'
    title.value = res.draft.title
    description.value = res.draft.description
    aiDrafted.value = res.draft.aiGenerated
    similarPosts.value = (res.similarPosts ?? []).filter(p => !hasKnownSamplePrefix(p.title))
  } catch {
    boardId.value = boards.value[0]?.id || '__none__'
    const raw = (props.message.content.parts ?? [])
      .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
      .map(p => p.text)
      .join('\n')
      .trim()
    title.value = raw.slice(0, 72)
    description.value = raw
  } finally {
    loadingDraft.value = false
  }
}

watch(
  () => [props.open, props.message?.id],
  ([isOpen]) => {
    if (isOpen && props.message) void loadDraft()
  },
  { immediate: true },
)

watch(searchQuery, (q) => {
  clearTimeout(searchTimer)
  const trimmed = q.trim()
  if (!trimmed) {
    searchResults.value = []
    searching.value = false
    return
  }
  searching.value = true
  searchTimer = setTimeout(async () => {
    try {
      const res = await useApiFetch<{ data: SimilarPostItem[] }>('/api/admin/posts', {
        query: { search: trimmed, page: 1, pageSize: 10 },
      })
      searchResults.value = (res.data ?? []).filter(p => !hasKnownSamplePrefix(p.title))
    } catch {
      searchResults.value = []
    } finally {
      searching.value = false
    }
  }, 220)
})

onBeforeUnmount(() => clearTimeout(searchTimer))

const displayedExistingList = computed(() => {
  if (searchQuery.value.trim()) return searchResults.value
  return similarPosts.value
})

async function handleCreate() {
  if (!props.message || !title.value.trim() || submitting.value) return
  submitting.value = true
  try {
    await useApiFetch(`/api/admin/inbox/conversations/${props.conversationId}/feedback-link`, {
      method: 'POST',
      body: {
        mode: 'create',
        itemId: props.message.id,
        boardId: boardId.value === '__none__' ? null : boardId.value,
        title: title.value.trim(),
        content: description.value.trim(),
      },
    })
    toast.success(t('integrations.inbox.createdToast'))
    emit('linked')
    emit('update:open', false)
  } catch {
    toast.error(t('inbox.operationFailed'))
  } finally {
    submitting.value = false
  }
}

async function handleLinkExisting(postId: string) {
  if (!props.message || submitting.value) return
  submitting.value = true
  try {
    const res = await useApiFetch<{ voteAdded?: boolean }>(
      `/api/admin/inbox/conversations/${props.conversationId}/feedback-link`,
      {
        method: 'POST',
        body: {
          mode: 'existing',
          itemId: props.message.id,
          postId,
        },
      },
    )
    toast.success(res.voteAdded ? t('integrations.inbox.linkedToast') : t('integrations.inbox.linkedNoVoteToast'))
    emit('linked')
    emit('update:open', false)
  } catch {
    toast.error(t('inbox.operationFailed'))
  } finally {
    submitting.value = false
  }
}
</script>

<template>
  <Dialog :open="open" @update:open="emit('update:open', $event)">
    <DialogContent class="sm:max-w-lg">
      <DialogHeader>
        <DialogTitle>{{ t('integrations.inbox.linkModalTitle') }}</DialogTitle>
        <DialogDescription v-if="subtitle">{{ subtitle }}</DialogDescription>
      </DialogHeader>

      <!-- Segmented Tabs -->
      <div class="inline-flex w-fit items-center rounded-full border border-border bg-secondary/50 p-1 text-xs">
        <button
          type="button"
          :disabled="loadingDraft"
          class="rounded-full px-3 py-1 font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-60"
          :class="activeTab === 'create' ? 'bg-card text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground'"
          @click="!loadingDraft && (activeTab = 'create')"
        >
          {{ t('integrations.inbox.tabCreateNew') }}
        </button>
        <button
          type="button"
          :disabled="loadingDraft"
          class="inline-flex items-center gap-1.5 rounded-full px-3 py-1 font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-60"
          :class="activeTab === 'existing' ? 'bg-card text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground'"
          @click="!loadingDraft && (activeTab = 'existing')"
        >
          <span>{{ t('integrations.inbox.tabLinkExisting') }}</span>
          <span
            v-if="similarPosts.length"
            class="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-primary/15 px-1 text-[10px] font-bold text-primary"
          >
            {{ similarPosts.length }}
          </span>
        </button>
      </div>

      <!-- Fixed-height tab body so drafting / Create new / Link existing never shift dialog height -->
      <div class="overflow-hidden" style="height: 368px">
        <!-- Tab 1: Create new (Board -> Title -> Description, matching SubmitModal.vue) -->
        <div v-if="activeTab === 'create'" class="flex h-full flex-col justify-between">
        <!-- Animated equal-height drafting skeleton + lightweight centered loading pill -->
        <div v-if="loadingDraft" class="flex min-h-0 flex-1 flex-col justify-between">
          <div class="relative flex-1">
            <div class="select-none space-y-4 opacity-75" aria-hidden="true">
              <div class="space-y-1.5">
                <div class="fdl-skeleton-strong h-3.5 w-14 rounded" />
                <div class="fdl-skeleton h-9 w-full rounded-md border border-border/70" />
              </div>

              <div class="space-y-1.5">
                <div class="fdl-skeleton-strong h-3.5 w-12 rounded" />
                <div class="fdl-skeleton h-9 w-full rounded-md border border-border/70" style="animation-delay: 120ms" />
              </div>

              <div class="space-y-1.5">
                <div class="fdl-skeleton-strong h-3.5 w-20 rounded" />
                <div class="h-[104px] space-y-2.5 rounded-md border border-border/70 bg-secondary/20 p-3">
                  <div class="fdl-skeleton-strong h-3 w-11/12 rounded" style="animation-delay: 180ms" />
                  <div class="fdl-skeleton-strong h-3 w-4/5 rounded" style="animation-delay: 260ms" />
                  <div class="fdl-skeleton-strong h-3 w-2/3 rounded" style="animation-delay: 340ms" />
                </div>
              </div>
            </div>

            <!-- Lightweight centered loading pill -->
            <div class="pointer-events-none absolute inset-0 flex items-center justify-center px-4">
              <div class="inline-flex items-center gap-2 rounded-full border border-border/80 bg-card/90 px-3.5 py-1.5 text-xs font-medium text-foreground shadow-sm backdrop-blur-xs">
                <Icon name="lucide:loader-2" size="13" class="shrink-0 animate-spin text-primary" />
                <span>{{ t('integrations.inbox.aiDrafting') }}</span>
              </div>
            </div>
          </div>

          <DialogFooter class="mt-4 gap-2 sm:justify-end">
            <Button type="button" variant="outline" @click="emit('update:open', false)">
              {{ t('inbox.cancel') }}
            </Button>
            <Button type="button" disabled>
              <Icon name="lucide:loader-2" size="14" class="mr-1.5 animate-spin" />
              {{ t('integrations.inbox.createAndLink') }}
            </Button>
          </DialogFooter>
        </div>

        <form v-else class="flex min-h-0 flex-1 flex-col justify-between" @submit.prevent="handleCreate">
          <div class="space-y-4">
            <div class="space-y-1.5">
              <div class="flex items-center justify-between gap-2">
                <label class="text-xs font-semibold">{{ t('integrations.inbox.boardLabel') }}</label>
                <span
                  v-if="aiDrafted"
                  class="inline-flex items-center gap-1 rounded-full bg-primary/10 px-2 py-0.5 text-[10px] font-medium text-primary"
                >
                  <Icon name="lucide:sparkles" size="10" />
                  {{ t('integrations.inbox.aiDraftedBadge') }}
                </span>
              </div>
              <Select v-model="boardId">
                <SelectTrigger class="w-full text-xs">
                  <SelectValue :placeholder="t('integrations.inbox.boardPlaceholder')" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem v-for="b in boards" :key="b.id" :value="b.id">{{ b.name }}</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <div class="space-y-1.5">
              <label class="block text-xs font-semibold">{{ t('integrations.inbox.titleLabel') }}</label>
              <Input
                v-model="title"
                maxlength="200"
                :placeholder="t('integrations.inbox.titlePlaceholder')"
                class="text-sm"
                required
              />
            </div>

            <div class="space-y-1.5">
              <label class="block text-xs font-semibold">{{ t('integrations.inbox.descLabel') }}</label>
              <textarea
                v-model="description"
                rows="4"
                :placeholder="t('integrations.inbox.descPlaceholder')"
                class="block h-[104px] w-full resize-none rounded-md border border-input bg-transparent px-3 py-2 text-xs leading-relaxed text-foreground shadow-xs transition-[color,box-shadow] outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-input/30"
              />
            </div>
          </div>

          <DialogFooter class="mt-4 gap-2 sm:justify-end">
            <Button type="button" variant="outline" @click="emit('update:open', false)">
              {{ t('inbox.cancel') }}
            </Button>
            <Button type="submit" :disabled="!title.trim() || submitting">
              <Icon v-if="submitting" name="lucide:loader-2" size="14" class="mr-1.5 animate-spin" />
              {{ t('integrations.inbox.createAndLink') }}
            </Button>
          </DialogFooter>
        </form>
      </div>

        <!-- Tab 2: Link existing (+1) -->
        <div v-else class="flex h-full flex-col justify-between">
        <div class="flex min-h-0 flex-1 flex-col gap-3">
          <div class="relative shrink-0">
            <Icon name="lucide:search" size="14" class="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
            <Input
              v-model="searchQuery"
              :placeholder="t('integrations.inbox.searchPlaceholder')"
              class="h-9 pl-8 text-xs"
            />
          </div>

          <div v-if="!searchQuery.trim() && similarPosts.length" class="flex shrink-0 items-center gap-1.5 text-[11px] font-semibold text-primary">
            <Icon name="lucide:sparkles" size="12" />
            <span>{{ t('integrations.inbox.similarHeading') }}</span>
          </div>

          <div v-if="searching" class="min-h-0 flex-1 space-y-2.5 overflow-y-auto pr-0.5">
            <div
              v-for="n in 3"
              :key="n"
              class="flex items-center justify-between gap-3 rounded-xl border border-border/70 bg-secondary/20 p-3"
            >
              <div class="min-w-0 flex-1 space-y-2">
                <div class="fdl-skeleton-strong h-3.5 w-3/4 rounded" :style="{ animationDelay: `${(n - 1) * 150}ms` }" />
                <div class="fdl-skeleton h-3 w-1/2 rounded" :style="{ animationDelay: `${(n - 1) * 150 + 80}ms` }" />
              </div>
              <div class="fdl-skeleton-strong h-7 w-16 shrink-0 rounded-md" :style="{ animationDelay: `${(n - 1) * 150}ms` }" />
            </div>
          </div>
          <div v-else-if="!searchQuery.trim() && loadingDraft" class="min-h-0 flex-1 space-y-2.5 overflow-y-auto pr-0.5">
            <div
              v-for="n in 3"
              :key="n"
              class="flex items-center justify-between gap-3 rounded-xl border border-border/70 bg-secondary/20 p-3"
            >
              <div class="min-w-0 flex-1 space-y-2">
                <div class="fdl-skeleton-strong h-3.5 w-3/4 rounded" :style="{ animationDelay: `${(n - 1) * 150}ms` }" />
                <div class="fdl-skeleton h-3 w-1/2 rounded" :style="{ animationDelay: `${(n - 1) * 150 + 80}ms` }" />
              </div>
              <div class="fdl-skeleton-strong h-7 w-16 shrink-0 rounded-md" :style="{ animationDelay: `${(n - 1) * 150}ms` }" />
            </div>
          </div>
          <div v-else-if="!displayedExistingList.length" class="flex flex-1 items-center justify-center text-xs text-muted-foreground">
            {{ t('integrations.inbox.noSearchResults') }}
          </div>
          <div v-else class="min-h-0 flex-1 space-y-2 overflow-y-auto pr-0.5">
            <div
              v-for="item in displayedExistingList"
              :key="item.id"
              class="flex items-center justify-between gap-3 rounded-xl border border-border bg-card p-3"
            >
              <div class="min-w-0 flex-1">
                <p class="truncate text-xs font-semibold text-foreground">{{ item.title }}</p>
                <p class="mt-0.5 flex items-center gap-1.5 text-[11px] text-muted-foreground">
                  <span v-if="item.boardId && boardNameById.get(item.boardId)">{{ boardNameById.get(item.boardId) }}</span>
                  <span v-if="item.boardId && boardNameById.get(item.boardId)" aria-hidden="true">·</span>
                  <span>{{ item.voteCount }} votes</span>
                  <span aria-hidden="true">·</span>
                  <span class="capitalize">{{ item.status.replace('_', ' ') }}</span>
                </p>
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                class="h-7 shrink-0 px-2.5 text-xs"
                :disabled="submitting"
                @click="handleLinkExisting(item.id)"
              >
                {{ t('integrations.inbox.linkVoteBtn') }}
              </Button>
            </div>
          </div>
        </div>

        <DialogFooter class="mt-4 shrink-0 sm:justify-end">
          <Button type="button" variant="outline" @click="emit('update:open', false)">
            {{ t('inbox.cancel') }}
          </Button>
        </DialogFooter>
        </div>
      </div>
    </DialogContent>
  </Dialog>
</template>

<style scoped>
@keyframes fdl-shimmer {
  0% {
    background-position: 200% 0;
  }
  100% {
    background-position: -200% 0;
  }
}

.fdl-skeleton {
  background-color: color-mix(in srgb, var(--foreground) 8%, transparent);
  background-image: linear-gradient(
    90deg,
    transparent 0%,
    color-mix(in srgb, var(--card) 75%, transparent) 50%,
    transparent 100%
  );
  background-size: 200% 100%;
  animation: fdl-shimmer 1.5s ease-in-out infinite;
}

.fdl-skeleton-strong {
  background-color: color-mix(in srgb, var(--foreground) 13%, transparent);
  background-image: linear-gradient(
    90deg,
    transparent 0%,
    color-mix(in srgb, var(--card) 75%, transparent) 50%,
    transparent 100%
  );
  background-size: 200% 100%;
  animation: fdl-shimmer 1.5s ease-in-out infinite;
}

@media (prefers-reduced-motion: reduce) {
  .fdl-skeleton,
  .fdl-skeleton-strong {
    animation: none;
  }
}
</style>
