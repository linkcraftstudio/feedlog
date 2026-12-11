<script setup lang="ts">
defineOptions({ name: 'CommentItem' })

const props = defineProps<{
  comment: CommentItem
  postId?: string
  depth?: number
  replyingTo?: string // commentId that is being replied to
  editingId?: string // commentId that is being edited
  submitting?: boolean
  replyAuthorMap?: Map<string, string> // commentId → author name, for @username display
}>()

const emit = defineEmits<{
  reply: [commentId: string]
  like: [commentId: string]
  replySubmit: [content: string]
  replyCancel: []
  edit: [commentId: string]
  editSubmit: [commentId: string, content: string]
  editCancel: []
  delete: [commentId: string]
  loadMoreChildren: [parentId: string]
  unmerge: [postId: string]
}>()

const { authorName } = useAuthorDisplay()

const isMergedPost = computed(() => props.comment.type === 'mergedPost')

const hasMoreChildren = computed(() => {
  const c = props.comment
  return !props.depth && (c.replyCount ?? 0) > (c.children?.length ?? 0)
})

const authorId = computed(() => props.comment.author?.id)
const { canEdit, canDelete, showMenu } = usePermission(authorId, 'comment')

const isEditing = computed(() => props.editingId === props.comment.id)

// Build author map for children (only at top-level)
const childReplyAuthorMap = computed(() => {
  if (props.depth) return undefined
  const map = new Map<string, string>()
  for (const child of props.comment.children ?? []) {
    if (child.author) {
      map.set(child.id, authorName(child.author))
    }
  }
  return map
})

// Resolve @username for flattened replies
const replyToName = computed(() => {
  const { replyToId, parentId } = props.comment
  if (!replyToId || replyToId === parentId) return null
  return props.replyAuthorMap?.get(replyToId) ?? null
})

// Delete confirmation
const { confirm } = useConfirmDialog()
const { t } = useI18n()
const timeAgo = useTimeAgo()
const feedbackTranslations = useFeedbackTranslations()

const commentShowingTranslation = computed(() =>
  feedbackTranslations.isShowingTranslation('comment', props.comment.id, { content: props.comment.content }),
)

const commentCanTranslate = computed(() =>
  feedbackTranslations.canTranslate('comment', props.comment.id, { content: props.comment.content }),
)

const displayedContent = computed(() => {
  if (!commentShowingTranslation.value) return props.comment.content
  const entry = feedbackTranslations.getEntry('comment', props.comment.id)
  return (entry?.status === 'ready' && entry.payload?.content) ? entry.payload.content : props.comment.content
})

const commentTranslationBadge = computed(() =>
  feedbackTranslations.formatBadgeLabel('comment', props.comment.id, { content: props.comment.content }),
)

const commentTranslating = computed(() =>
  feedbackTranslations.isTranslating('comment', props.comment.id, props.comment.content),
)

async function handleDelete() {
  const ok = await confirm({
    title: t('post.comment.deleteTitle'),
    description: t('post.comment.deleteDescription'),
    cancelText: t('common.cancel'),
    confirmText: t('common.delete'),
    variant: 'destructive',
  })
  if (!ok) return
  emit('delete', props.comment.id)
}


</script>

<template>
  <!-- Merged post type: render MergedPostCard instead -->
  <MergedPostCard
    v-if="isMergedPost"
    :comment="comment"
    :is-admin="usePermission(computed(() => ''), 'post').isOrgManager.value"
    @unmerge="$emit('unmerge', $event)"
  />

  <!-- Regular comment -->
  <div v-else class="relative flex flex-col gap-4">
    <div class="flex gap-4" :class="depth ? 'ml-10' : ''">
      <!-- Avatar -->
      <UserAvatar :author="comment.author" :size="depth ? 8 : 10" shadow />

      <!-- Content -->
      <div
        class="flex-1 rounded-lg shadow-sm"
        :class="depth ? 'bg-secondary/30 border border-primary/10 p-3' : 'bg-card border border-border p-4'"
      >
        <div class="flex items-center gap-2 mb-2">
          <span class="font-heading font-bold" :class="depth ? 'text-xs' : 'text-sm'">
            {{ authorName(comment.author) }}
          </span>
          <span
            v-if="comment.author?.isAdmin"
            class="inline-flex items-center shrink-0 rounded-full bg-primary text-primary-foreground font-medium px-2 py-0.5"
            :class="depth ? 'text-[10px]' : 'text-xs'"
          >
            {{ $t('post.comment.adminBadge') }}
          </span>
          <span v-if="replyToName" class="inline-flex items-center gap-0.5 text-muted-foreground" :class="depth ? 'text-[10px]' : 'text-xs'">
            <Icon name="lucide:corner-down-right" :size="depth ? '10' : '12'" />
            <span class="font-medium">@{{ replyToName }}</span>
          </span>
          <span :class="depth ? 'text-[10px]' : 'text-xs'" class="text-muted-foreground">
            {{ timeAgo(comment.createdAt) }}
          </span>
          <span v-if="comment.editedAt" class="text-[10px] text-muted-foreground italic">
            {{ $t('post.comment.edited') }}
          </span>

          <!-- Three-dot menu -->
          <DropdownMenu v-if="showMenu">
            <DropdownMenuTrigger as-child>
              <button class="ml-auto p-1 rounded-md text-muted-foreground hover:text-foreground hover:bg-secondary/50 transition-colors">
                <Icon name="lucide:more-horizontal" :size="depth ? '14' : '16'" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" class="min-w-[120px]">
              <DropdownMenuItem v-if="canEdit" class="text-xs font-bold gap-2" @click="$emit('edit', comment.id)">
                <Icon name="lucide:pencil" size="14" />
                {{ $t('common.edit') }}
              </DropdownMenuItem>
              <DropdownMenuItem v-if="canDelete" class="text-xs font-bold gap-2 text-destructive" @click="handleDelete">
                <Icon name="lucide:trash-2" size="14" />
                {{ $t('common.delete') }}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>

        <!-- Edit mode -->
        <template v-if="isEditing">
          <CommentEditor
            :initial-content="comment.content"
            :placeholder="$t('post.comment.editPlaceholder')"
            :loading="submitting"
            @submit="$emit('editSubmit', comment.id, $event)"
            @cancel="$emit('editCancel')"
          />
        </template>

        <!-- Read mode -->
        <template v-else>
          <CommentContent :content="displayedContent" />
          <div v-if="commentTranslating" class="mt-2 flex items-center gap-1.5 text-[11px] text-muted-foreground">
            <Icon name="lucide:loader-2" size="12" class="animate-spin" />
            <span>{{ $t('multilingual.inbox.translating') }}</span>
          </div>
          <div v-else-if="commentShowingTranslation" class="mt-2 flex items-center gap-1.5 text-[11px] text-muted-foreground">
            <Icon name="lucide:languages" size="12" class="shrink-0" />
            <span>{{ commentTranslationBadge }}</span>
            <span aria-hidden="true">·</span>
            <button
              type="button"
              class="cursor-pointer underline-offset-2 transition-colors hover:text-foreground hover:underline"
              @click="feedbackTranslations.toggleOriginal('comment', comment.id)"
            >
              {{ $t('multilingual.feedback.showOriginal') }}
            </button>
          </div>
          <div v-else-if="postId && commentCanTranslate" class="mt-2 flex items-center gap-1.5 text-[11px] text-muted-foreground">
            <button
              type="button"
              class="inline-flex cursor-pointer items-center gap-1.5 underline-offset-2 transition-colors hover:text-foreground hover:underline"
              @click="feedbackTranslations.translateComment(postId, comment.id)"
            >
              <Icon name="lucide:languages" size="12" class="shrink-0" />
              <span>{{ feedbackTranslations.targetLanguageLabel }}</span>
            </button>
          </div>
          <div class="flex items-center gap-4" :class="depth ? 'mt-3' : 'mt-4'">
            <Button
              variant="subtle"
              size="xs"
              class="font-bold text-primary"
              :class="depth ? 'text-[11px]' : ''"
              @click="$emit('reply', comment.id)"
            >
              <Icon name="lucide:reply" :size="depth ? '12' : '14'" /> {{ $t('post.comment.reply') }}
            </Button>
            <Button
              variant="subtle"
              size="xs"
              class="font-bold"
              :class="[
                depth ? 'text-[11px]' : '',
                comment.hasLiked ? 'text-primary' : '',
              ]"
              @click="$emit('like', comment.id)"
            >
              <Icon name="lucide:thumbs-up" class="translate-y-[-1px]" :size="depth ? '12' : '14'" /> {{ comment.likeCount }}
            </Button>
          </div>
        </template>
      </div>
    </div>

    <!-- Reply editor for this top-level comment -->
    <div v-if="!depth && replyingTo === comment.id" class="ml-14">
      <CommentEditor
        :parent-id="comment.id"
        :reply-to-id="comment.id"
        :placeholder="$t('post.comment.replyPlaceholder')"
        :loading="submitting"
        @submit="$emit('replySubmit', $event)"
        @cancel="$emit('replyCancel')"
      />
    </div>

    <!-- Nested replies (recursive) -->
    <template v-for="reply in comment.children" :key="reply.id">
      <CommentItem
        :comment="reply"
        :post-id="postId"
        :depth="(depth || 0) + 1"
        :reply-author-map="childReplyAuthorMap"
        :replying-to="replyingTo"
        :editing-id="editingId"
        :submitting="submitting"
        @reply="$emit('reply', $event)"
        @like="$emit('like', $event)"
        @reply-submit="$emit('replySubmit', $event)"
        @reply-cancel="$emit('replyCancel')"
        @edit="$emit('edit', $event)"
        @edit-submit="(id: string, content: string) => $emit('editSubmit', id, content)"
        @edit-cancel="$emit('editCancel')"
        @delete="$emit('delete', $event)"
        @load-more-children="$emit('loadMoreChildren', $event)"
      />

      <!-- Reply editor for this child comment -->
      <div v-if="replyingTo === reply.id" class="ml-20">
        <CommentEditor
          :parent-id="comment.id"
          :reply-to-id="reply.id"
          :placeholder="$t('post.comment.replyPlaceholder')"
          :loading="submitting"
          @submit="$emit('replySubmit', $event)"
          @cancel="$emit('replyCancel')"
        />
      </div>
    </template>

    <!-- Load more children -->
    <div v-if="hasMoreChildren" class="ml-14">
      <button
        class="text-xs font-bold text-muted-foreground hover:text-primary transition-colors"
        @click="$emit('loadMoreChildren', comment.id)"
      >
        {{ $t('post.comment.viewMoreReplies', { count: (comment.replyCount ?? 0) - (comment.children?.length ?? 0) }) }}
      </button>
    </div>

  </div>
</template>
