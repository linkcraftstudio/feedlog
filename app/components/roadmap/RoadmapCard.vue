<script setup lang="ts">
const props = defineProps<{
  post: PostListItem
  translate?: boolean
}>()

defineEmits<{
  click: []
}>()

const cardEl = ref<HTMLElement | null>(null)
defineExpose({ el: cardEl })

const boardStore = useBoardStore()
const { boardMap } = storeToRefs(boardStore)
const feedbackTranslations = useFeedbackTranslations()

const showingTranslation = computed(() =>
  props.translate
    ? feedbackTranslations.isShowingTranslation('post', props.post.id, {
        title: props.post.title,
        excerpt: props.post.excerpt,
      })
    : false,
)

const canTranslate = computed(() =>
  props.translate && !feedbackTranslations.isDashboard.value
    ? feedbackTranslations.canTranslate('post', props.post.id, {
        title: props.post.title,
        excerpt: props.post.excerpt,
      })
    : false,
)

const translationBadge = computed(() =>
  showingTranslation.value
    ? feedbackTranslations.formatBadgeLabel('post', props.post.id, {
        title: props.post.title,
        excerpt: props.post.excerpt,
      })
    : null,
)

const displayTitle = computed(() => {
  if (!showingTranslation.value) return props.post.title
  const entry = feedbackTranslations.getEntry('post', props.post.id)
  return (entry?.status === 'ready' && entry.payload?.title) ? entry.payload.title : props.post.title
})

const displayExcerpt = computed(() => {
  if (!showingTranslation.value) return props.post.excerpt
  const entry = feedbackTranslations.getEntry('post', props.post.id)
  return (entry?.status === 'ready' && entry.payload?.excerpt !== undefined) ? entry.payload.excerpt : props.post.excerpt
})

const boardLabel = computed(() => {
  if (!props.post.boardId) return null
  const base = boardMap.value.get(props.post.boardId)
  if (!base) return null
  return props.translate ? feedbackTranslations.getBoardName(props.post.boardId, base) : base
})

const isTranslating = computed(() =>
  props.translate
    ? feedbackTranslations.isTranslating('post', props.post.id, `${props.post.title} ${props.post.excerpt ?? ''}`)
    : false,
)
</script>

<template>
  <div
    ref="cardEl"
    class="group bg-card border border-border p-5 rounded-lg shadow-sm hover:shadow-warm transition-all cursor-pointer"
    @click="$emit('click')"
  >
    <div class="flex items-center gap-2 mb-2 min-w-0">
      <h4
        class="text-base font-bold leading-tight truncate"
      >
        {{ displayTitle }}
      </h4>
      <span
        v-if="post.visibility === 'private'"
        class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-bold text-amber-700 dark:text-amber-400 bg-amber-500/10 border border-amber-500/20 shrink-0"
      >
        <Icon name="lucide:lock" size="10" />
        {{ $t('privateFeedback.private') }}
      </span>
    </div>
    <p class="text-xs text-muted-foreground line-clamp-1 mb-4">{{ displayExcerpt }}</p>
    <p v-if="isTranslating" class="-mt-2 mb-3 flex items-center gap-1 text-[10px] text-muted-foreground" @click.stop>
      <Icon name="lucide:loader-2" size="10" class="animate-spin" />
      <span>{{ $t('multilingual.inbox.translating') }}</span>
    </p>
    <div
      v-else-if="!feedbackTranslations.isDashboard.value && showingTranslation"
      class="-mt-2 mb-3 flex items-center gap-1.5 text-[10px] text-muted-foreground"
      @click.stop
    >
      <Icon name="lucide:languages" size="11" class="shrink-0" />
      <span class="truncate">{{ translationBadge }}</span>
      <span aria-hidden="true">·</span>
      <button
        type="button"
        class="shrink-0 cursor-pointer underline-offset-2 transition-colors hover:text-foreground hover:underline"
        @click="feedbackTranslations.toggleOriginal('post', post.id)"
      >
        {{ $t('multilingual.feedback.showOriginal') }}
      </button>
    </div>
    <div
      v-else-if="canTranslate"
      class="-mt-2 mb-3 flex items-center gap-1 text-[10px] text-muted-foreground"
      @click.stop
    >
      <button
        type="button"
        class="inline-flex cursor-pointer items-center gap-1 underline-offset-2 transition-colors hover:text-foreground hover:underline"
        @click="feedbackTranslations.translatePost(post)"
      >
        <Icon name="lucide:languages" size="11" class="shrink-0" />
        <span>{{ feedbackTranslations.targetLanguageLabel }}</span>
      </button>
    </div>

    <!-- Bottom meta -->
    <div class="flex items-center justify-between mt-auto pt-4 border-t border-dashed border-border/50">
      <span
        v-if="boardLabel"
        class="text-[10px] font-bold text-muted-foreground"
      >
        {{ boardLabel }}
      </span>
      <span v-else />
      <div class="flex items-center gap-3 text-muted-foreground">
        <div
          class="flex items-center gap-1 text-[11px] font-bold"
          :title="post.visibility === 'private' ? $t('privateFeedback.votingDisabled') : undefined"
        >
          <Icon :name="post.visibility === 'private' ? 'lucide:lock' : 'lucide:chevron-up'" :size="post.visibility === 'private' ? 12 : 14" /> {{ post.voteCount }}
        </div>
        <div class="flex items-center gap-1 text-[11px] font-bold">
          <Icon name="lucide:message-square" size="14" /> {{ post.commentCount }}
        </div>
      </div>
    </div>
  </div>
</template>
