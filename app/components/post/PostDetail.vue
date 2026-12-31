<script setup lang="ts">
import '~/assets/css/md-editor-preview.css'
import { toast } from 'vue-sonner'
const localePath = useLocalePath()

// Event types for post mutations
export interface PostUpdatedEvent {
  id: string
  slug: string
  title?: string
  content?: string
  excerpt?: string
  status?: string
  visibility?: FeedbackVisibility
  boardId?: string | null
  commentCount?: number
  voteCount?: number
  hasVoted?: boolean
}

const props = defineProps<{
  slug: string
}>()

const emit = defineEmits<{
  updated: [post: PostUpdatedEvent]
  deleted: [postId: string]
  sourceConversation: [conversationId: string]
}>()

const { onUploadImg } = useUploadImg()
const store = usePostDetailStore()
const boardStore = useBoardStore()
const { boards } = storeToRefs(boardStore)

// Derive data from store using slug
const post = computed(() => store.getPost(props.slug))
const comments = computed(() => store.getComments(props.slug))
const hasMoreComments = computed(() => !!store.getCommentCursor(props.slug))
const loading = computed(() => store.isPostLoading(props.slug))
const commentLoading = useDebouncedLoading(computed(() => store.isCommentLoading(props.slug)))
const moreCommentLoading = computed(() => store.isMoreCommentLoading(props.slug))

// Comment sort is local UI state
const commentSort = ref<'newest' | 'oldest' | 'top'>('newest')

// Auth & login modal
const { data: session } = useAuthSession()
const loginModal = useLoginModal()
const { hasAccount, mayAct, ensureIdentity } = useGuestSession()
// The comment box is offered before an identity exists: a guest is only minted
// once they actually press submit. Whoever filed the report always keeps the box,
// switch or no switch — following up on your own feedback is part of filing it,
// which is the same exception the server makes.
const isPostAuthor = computed(() => !!session.value?.user?.id && post.value?.author?.id === session.value.user.id)
const canOpenCommentBox = computed(() => isPostAuthor.value || mayAct('allowComment'))

// Permissions
const postAuthorId = computed(() => post.value?.author?.id)
const { isTeamMember, canEdit: canEditPost, canDelete: canDeletePost, isOrgManager, showMenu: showPostMenu } = usePermission(postAuthorId, 'post')
const isPrivate = computed(() => post.value?.visibility === 'private')


const { authorName } = useAuthorDisplay()

// Board name
const boardName = computed(() => {
  if (!post.value?.boardId) return null
  const base = boardStore.boardMap.get(post.value.boardId)
  return base ? feedbackTranslations.getBoardName(post.value.boardId, base) : null
})

// ---- Post editing state ----
const editing = ref(false)
const editTitle = ref('')
const editContent = ref('')
const editSaving = ref(false)
const editError = ref('')
const { confirm } = useConfirmDialog()
const { t, locale } = useI18n()
const timeAgo = useTimeAgo()
const deleting = ref(false)
const feedbackTranslations = useFeedbackTranslations()

const postShowingTranslation = computed(() => {
  if (!post.value) return false
  return feedbackTranslations.isShowingTranslation('post', post.value.id, {
    title: post.value.title,
    content: post.value.content,
  })
})

const postCanTranslate = computed(() => {
  if (!post.value) return false
  return feedbackTranslations.canTranslate('post', post.value.id, {
    title: post.value.title,
    content: post.value.content,
  })
})

const displayedPostTitle = computed(() => {
  if (!post.value) return ''
  if (!postShowingTranslation.value) return post.value.title
  const entry = feedbackTranslations.getEntry('post', post.value.id)
  return (entry?.status === 'ready' && entry.payload?.title) ? entry.payload.title : post.value.title
})

const displayedPostContent = computed(() => {
  if (!post.value) return ''
  if (!postShowingTranslation.value) return post.value.content
  const entry = feedbackTranslations.getEntry('post', post.value.id)
  return (entry?.status === 'ready' && entry.payload?.content) ? entry.payload.content : post.value.content
})

const postTranslationBadge = computed(() => {
  if (!post.value) return null
  return feedbackTranslations.formatBadgeLabel('post', post.value.id, {
    title: post.value.title,
    content: post.value.content,
  })
})

const postTranslating = computed(() =>
  post.value
    ? feedbackTranslations.isTranslating('post', post.value.id, `${post.value.title} ${post.value.content ?? ''}`)
    : false,
)

function collectCommentItems(list: CommentItem[]): CommentItem[] {
  const out: CommentItem[] = []
  for (const item of list) {
    if (item.type !== 'mergedPost') out.push(item)
    for (const child of item.children ?? []) out.push(child)
  }
  return out
}

function hydrateDetailTranslations() {
  const autoTranslate = feedbackTranslations.isDashboard.value
  if (post.value) {
    feedbackTranslations.seedFromSsr('post', [post.value])
    if (import.meta.client && (autoTranslate || feedbackTranslations.isTranslationRequested('post', post.value.id))) {
      void feedbackTranslations.requestPostDetail(post.value)
    }
  }
  if (import.meta.client && boardStore.boards.length) {
    void feedbackTranslations.requestBoards(boardStore.boards)
  }
  const commentItems = collectCommentItems(comments.value)
  if (commentItems.length) {
    feedbackTranslations.seedFromSsr('comment', commentItems)
    if (import.meta.client && autoTranslate && post.value?.id) {
      void feedbackTranslations.requestComments(post.value.id, commentItems.map(c => c.id))
    }
  }
}

onMounted(() => hydrateDetailTranslations())
watch([() => post.value?.id, () => comments.value.length, locale], () => hydrateDetailTranslations())

function startEditPost() {
  if (!post.value) return
  editTitle.value = post.value.title
  editContent.value = post.value.content
  editError.value = ''
  editing.value = true
  replyingTo.value = null
  editingCommentId.value = null
}

function cancelEditPost() {
  editing.value = false
  editError.value = ''
}

async function saveEditPost() {
  if (!post.value) return
  const title = editTitle.value.trim()
  const content = editContent.value.trim()
  if (!title) { editError.value = t('post.detail.errors.titleRequired'); return }
  if (!content) { editError.value = t('post.detail.errors.contentRequired'); return }

  editSaving.value = true
  editError.value = ''
  try {
    await store.updatePost(props.slug, { title, content }, isOrgManager.value)
    editing.value = false
    emit('updated', { id: post.value.id, slug: post.value.slug, title, content })
  } catch (e: unknown) {
    editError.value = (e as { data?: { message?: string } })?.data?.message || t('post.detail.errors.saveFailed')
  } finally {
    editSaving.value = false
  }
}

async function handleDeletePost() {
  if (!post.value) return
  const ok = await confirm({
    title: t('post.detail.deleteTitle'),
    description: t('post.detail.deleteDescription'),
    cancelText: t('common.cancel'),
    confirmText: t('common.delete'),
    variant: 'destructive',
  })
  if (!ok) return
  const postId = post.value.id
  deleting.value = true
  try {
    await store.deletePost(props.slug)
    emit('deleted', postId)
  } catch (e: unknown) {
    // Not editError: that line only renders inside the edit form, so a delete
    // failure there was indistinguishable from the button doing nothing.
    toast.error((e as { data?: { message?: string } })?.data?.message || t('post.detail.errors.deleteFailed'))
  } finally {
    deleting.value = false
  }
}

// ---- Admin sidebar actions ----
// Status changes apply immediately and silently; this prompt (when set to the
// new status) then asks whether to mail the subscribers.
const notifyStatus = ref<string | null>(null)

async function handleStatusChange(status: string) {
  if (!post.value || !isOrgManager.value || post.value.status === status) return
  await store.updatePost(props.slug, { status }, true)
  emit('updated', { id: post.value.id, slug: post.value.slug, status })
  notifyStatus.value = status
}

async function sendStatusNotification(note: string) {
  const status = notifyStatus.value
  if (!post.value || !status) return
  notifyStatus.value = null
  try {
    await useApiFetch(`/api/admin/posts/${post.value.id}/notify-status`, {
      method: 'POST',
      body: { status, note: note || undefined },
    })
  }
  catch (err: unknown) {
    // 409 = status changed under the admin between the write and the send.
    if ((err as { statusCode?: number })?.statusCode === 409) {
      console.error('[notifications] status changed by someone else')
    }
  }
}

async function handleBoardChange(boardId: string | null) {
  if (!post.value || !isOrgManager.value) return
  await store.updatePost(props.slug, { boardId }, true)
  emit('updated', { id: post.value.id, slug: post.value.slug, boardId })
}

const hasMergeRelation = computed(() =>
  isMerged.value
  || (post.value?.mergedCount ?? 0) > 0
  || comments.value.some(c => c.type === 'mergedPost'),
)

const switchingVisibility = ref(false)

async function handleVisibilityChange(nextVisibility: FeedbackVisibility) {
  if (!post.value || !isOrgManager.value || post.value.visibility === nextVisibility || switchingVisibility.value) return
  if (hasMergeRelation.value) {
    toast.warning(t('privateFeedback.unmergeBeforeVisibility'), { closeButton: false })
    return
  }
  switchingVisibility.value = true
  try {
    const toPublic = nextVisibility === 'public'
    const ok = await confirm({
      title: toPublic ? t('privateFeedback.confirmMakePublicTitle') : t('privateFeedback.confirmMakePrivateTitle'),
      description: toPublic ? t('privateFeedback.confirmMakePublicDesc') : t('privateFeedback.confirmMakePrivateDesc'),
      cancelText: t('common.cancel'),
      confirmText: toPublic ? t('privateFeedback.confirmMakePublicBtn') : t('privateFeedback.confirmMakePrivateBtn'),
    })
    if (!ok || !post.value) return
    await store.updatePost(props.slug, { visibility: nextVisibility }, true)
    emit('updated', { id: post.value.id, slug: post.value.slug, visibility: nextVisibility })
  } catch (e: unknown) {
    // 400 here means the feedback joined a merge in the meantime.
    const status = (e as { statusCode?: number; status?: number })?.statusCode ?? (e as { status?: number })?.status
    if (status === 400) {
      toast.warning(t('privateFeedback.unmergeBeforeVisibility'), { closeButton: false })
    } else {
      toast.error(t('post.detail.errors.saveFailed'), { closeButton: false })
    }
  } finally {
    switchingVisibility.value = false
  }
}

// ---- Merge state ----
const isMerged = computed(() => !!post.value?.mergedTo)
const mergeDialogOpen = ref(false)
const mergeDirection = ref<'bring' | 'push'>('bring')

function openMergeDialog(direction: 'bring' | 'push') {
  mergeDirection.value = direction
  mergeDialogOpen.value = true
}

async function handleMerged() {
  // Refresh post data after merge
  await store.fetchPost(props.slug)
  await store.fetchComments(props.slug, commentSort.value)
}

async function handleUnmerge(postId: string) {
  try {
    await useApiFetch('/api/admin/posts/unmerge', { method: 'POST', body: { postId } })
    await store.fetchPost(props.slug)
    await store.fetchComments(props.slug, commentSort.value)
  } catch (e: unknown) {
    console.error('Unmerge failed:', e)
  }
}

async function handleSimilarMerge(direction: 'bring' | 'push', targetPost: { id: string }) {
  if (!post.value) return
  const body = direction === 'bring'
    ? { canonicalPostId: post.value.id, mergedPostId: targetPost.id }
    : { canonicalPostId: targetPost.id, mergedPostId: post.value.id }

  try {
    await useApiFetch('/api/admin/posts/merge', { method: 'POST', body })
    await handleMerged()
  } catch (e: unknown) {
    console.error('Merge failed:', e)
  }
}

// ---- Vote handler ----
async function handleVote() {
  if (!post.value) return
  if (isMerged.value || isPrivate.value) return // Block voting on merged or private posts
  if (!await ensureIdentity('allowVote')) return
  const p = post.value
  const settled = p.hasVoted ? store.unvote(props.slug) : store.vote(props.slug)
  const syncList = () => emit('updated', { id: p.id, slug: p.slug, voteCount: p.voteCount, hasVoted: p.hasVoted })
  syncList()
  settled.then(syncList)
}

// ---- Comment interaction state ----
const replyingTo = ref<{ commentId: string; parentId: string } | null>(null)
const editingCommentId = ref<string | null>(null)
const commentSubmitting = ref(false)
const commentEditorRef = ref<{ clear: () => void } | null>(null)

function emitCommentCount() {
  if (post.value) {
    emit('updated', { id: post.value.id, slug: post.value.slug, commentCount: post.value.commentCount })
  }
}

// Comment handlers
async function handleCommentSubmit(content: string, notify: boolean) {
  if (!isPostAuthor.value && !await ensureIdentity('allowComment')) return
  commentSubmitting.value = true
  try {
    await store.addComment(props.slug, content, { notify })
    commentEditorRef.value?.clear()
    emitCommentCount()
  } finally {
    commentSubmitting.value = false
  }
}

async function handleReplySubmit(content: string) {
  if (!replyingTo.value) return
  if (!isPostAuthor.value && !await ensureIdentity('allowComment')) return
  commentSubmitting.value = true
  try {
    const { parentId, commentId } = replyingTo.value
    const replyToId = commentId !== parentId ? commentId : undefined
    await store.addComment(props.slug, content, { parentId, replyToId })
    replyingTo.value = null
    emitCommentCount()
  } finally {
    commentSubmitting.value = false
  }
}

function handleReply(commentId: string) {
  if (!canOpenCommentBox.value) return loginModal.open()

  editingCommentId.value = null
  editing.value = false

  const topLevel = comments.value.find(c => c.id === commentId)
  if (topLevel) {
    replyingTo.value = { commentId, parentId: commentId }
  } else {
    const parent = comments.value.find(c => c.children?.some(ch => ch.id === commentId))
    if (parent) {
      replyingTo.value = { commentId, parentId: parent.id }
    }
  }
}

async function handleLike(commentId: string) {
  if (!await ensureIdentity('allowVote')) return

  const c = comments.value.find(item => item.id === commentId)
    || comments.value.flatMap(item => item.children ?? []).find(ch => ch.id === commentId)
  if (!c) return
  if (c.hasLiked) {
    store.unlikeComment(props.slug, commentId)
  } else {
    store.likeComment(props.slug, commentId)
  }
}

function handleEditComment(commentId: string) {
  replyingTo.value = null
  editing.value = false
  editingCommentId.value = commentId
}

async function handleEditCommentSubmit(commentId: string, content: string) {
  commentSubmitting.value = true
  try {
    await store.updateComment(props.slug, commentId, content)
    editingCommentId.value = null
  } finally {
    commentSubmitting.value = false
  }
}

function handleEditCommentCancel() {
  editingCommentId.value = null
}

async function handleDeleteComment(commentId: string) {
  try {
    await store.deleteComment(props.slug, commentId)
  }
  catch (e: unknown) {
    // Uncaught, this rejected into nowhere and the comment silently stayed put.
    toast.error((e as { data?: { message?: string } })?.data?.message || t('post.detail.errors.deleteFailed'))
    return
  }
  emitCommentCount()
}

// Watch comment sort changes → refetch
watch(commentSort, () => {
  store.fetchComments(props.slug, commentSort.value)
})

async function handleCopyEmail() {
  const email = post.value?.author?.email
  if (!email) return
  try {
    await navigator.clipboard.writeText(email)
    toast.success(t('post.detail.emailCopied'))
  } catch {
    toast.error(t('post.detail.emailCopyFailed'))
  }
}

async function handleShare() {
  // Canonical post URL — independent of current location (post may be opened in a modal)
  const url = `${window.location.origin}/p/${props.slug}`
  try {
    await navigator.clipboard.writeText(url)
    toast.success(t('post.detail.linkCopied'))
  } catch {
    toast.error(t('post.detail.linkCopyFailed'))
  }
}
</script>

<template>
  <!-- Single stable root for SSR hydration -->
  <template v-if="loading && !post">
    <div class="flex-1 min-w-0">
      <div class="bg-card border border-border rounded-lg p-6 lg:p-8 shadow-sm animate-pulse">
        <div class="flex gap-6">
          <div class="w-14 h-[72px] rounded-md bg-muted" />
          <div class="flex-1 space-y-3">
            <div class="h-4 bg-muted rounded w-1/3" />
            <div class="h-6 bg-muted rounded w-2/3" />
            <div class="h-4 bg-muted rounded w-full" />
            <div class="h-4 bg-muted rounded w-4/5" />
          </div>
        </div>
      </div>
    </div>
    <aside class="w-full md:w-[320px] shrink-0 self-start">
      <div class="bg-card border border-border rounded-lg p-6 shadow-sm animate-pulse space-y-6">
        <div class="h-4 bg-muted rounded w-1/2" />
        <div class="h-10 bg-muted rounded" />
        <div class="h-4 bg-muted rounded w-1/2" />
        <div class="h-6 bg-muted rounded w-1/3" />
      </div>
    </aside>
  </template>

  <!-- Content: use v-if (not v-else-if) so SSR always renders this when post exists -->
  <template v-if="post">
    <!-- Left column: post card + discussion -->
    <div class="flex-1 min-w-0 space-y-6">
      <!-- Private feedback notice banner -->
      <div
        v-if="isPrivate"
        class="flex items-center gap-2.5 rounded-lg border border-amber-500/25 bg-amber-500/10 px-4 py-3 text-xs font-medium text-amber-800 dark:text-amber-300"
      >
        <Icon name="lucide:lock" size="15" class="shrink-0" />
        <span>{{ isTeamMember ? $t('privateFeedback.bannerTeam') : $t('privateFeedback.bannerCustomer') }}</span>
      </div>

      <!-- Post card -->
      <div class="bg-card border border-border rounded-lg p-6 lg:p-8 shadow-sm">
        <div class="flex flex-col md:flex-row gap-6">
          <div v-if="!isMerged" class="flex flex-row md:flex-col items-center gap-3 shrink-0">
            <button
              class="upvote-btn w-14 h-[72px] rounded-md flex flex-col items-center justify-center gap-1 shadow-md border transition-transform"
              :class="isPrivate
                ? 'bg-muted/60 text-muted-foreground border-border cursor-not-allowed opacity-70'
                : post.hasVoted
                  ? 'bg-primary text-primary-foreground border-primary hover:scale-105'
                  : 'bg-background text-foreground border-border hover:border-primary hover:text-primary hover:scale-105'"
              :disabled="isPrivate"
              :title="isPrivate ? $t('privateFeedback.votingDisabled') : undefined"
              data-fdl-action="feedback_vote"
              data-fdl-source="detail"
              @click="handleVote"
            >
              <Icon :name="isPrivate ? 'lucide:lock' : 'lucide:chevron-up'" :size="isPrivate ? 20 : 28" />
              <span class="font-heading font-bold text-lg">{{ post.voteCount }}</span>
            </button>
            <p class="text-[10px] font-bold uppercase tracking-wider text-muted-foreground text-center">{{ $t('post.detail.upvotes') }}</p>
          </div>
          <div class="flex-1 min-w-0">
            <template v-if="editing">
              <div class="space-y-4">
                <Input v-model="editTitle" class="h-10 text-lg font-heading font-bold" :placeholder="$t('post.detail.titlePlaceholder')" :maxlength="200" />
                <div class="editor-preview-styled">
                  <ThemedMdEditor v-model="editContent" :placeholder="$t('post.detail.editPlaceholder')" :preview="false" :max-length="10000" :toolbars="['bold', 'italic', 'strikeThrough', '-', 'title', 'unorderedList', 'orderedList', '-', 'link', 'image', 'code', 'codeRow', 'table', '-', 'previewOnly']" :style="{ height: '280px' }" @on-upload-img="onUploadImg" />
                </div>
                <p v-if="editError" class="text-sm text-destructive">{{ editError }}</p>
                <div class="flex items-center gap-3 justify-end">
                  <button class="px-4 py-2 rounded-md text-sm font-medium text-muted-foreground hover:text-foreground transition-colors" @click="cancelEditPost">{{ $t('common.cancel') }}</button>
                  <button class="px-5 py-2 rounded-md bg-primary text-primary-foreground text-sm font-heading font-bold hover:bg-primary/90 transition-colors disabled:opacity-50" :disabled="editSaving" @click="saveEditPost">{{ editSaving ? $t('post.detail.saving') : $t('post.detail.saveChanges') }}</button>
                </div>
              </div>
            </template>
            <template v-else>
              <div class="flex items-start gap-3 mb-3">
                <div class="flex-1 min-w-0 flex items-center gap-2">
                  <h2 class="font-heading text-2xl font-bold min-w-0 break-words">{{ displayedPostTitle }}</h2>
                  <!-- <span v-if="mergedCount > 0" class="inline-flex items-center gap-1 text-xs font-bold text-muted-foreground bg-secondary px-2 py-0.5 rounded-md shrink-0">
                    <Icon name="lucide:git-merge" size="12" /> {{ mergedCount }}
                  </span> -->
                </div>
                <div class="flex items-center gap-2 shrink-0 pt-1">
                  <span class="text-xs font-medium text-muted-foreground flex items-center gap-1.5">
                    <Icon name="lucide:clock" size="14" /> {{ timeAgo(post.createdAt) }}
                  </span>
                  <DropdownMenu v-if="isOrgManager && !isMerged">
                    <DropdownMenuTrigger as-child>
                      <button class="p-1.5 rounded-md text-muted-foreground hover:text-foreground hover:bg-secondary/50 transition-colors" :title="$t('post.merge.tooltip')"><Icon name="lucide:git-merge" size="18" /></button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" class="min-w-[200px]">
                      <DropdownMenuItem class="text-xs font-bold gap-2" @click="openMergeDialog('bring')"><Icon name="lucide:arrow-down-left" size="14" /> {{ $t('post.merge.toThis') }}</DropdownMenuItem>
                      <DropdownMenuItem class="text-xs font-bold gap-2" @click="openMergeDialog('push')"><Icon name="lucide:arrow-up-right" size="14" /> {{ $t('post.merge.thisInto') }}</DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                  <DropdownMenu v-if="showPostMenu">
                    <DropdownMenuTrigger as-child>
                      <button class="p-1.5 rounded-md text-muted-foreground hover:text-foreground hover:bg-secondary/50 transition-colors"><Icon name="lucide:more-horizontal" size="18" /></button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" class="min-w-[120px]">
                      <DropdownMenuItem v-if="canEditPost" class="text-xs font-bold gap-2" @click="startEditPost"><Icon name="lucide:pencil" size="14" /> {{ $t('common.edit') }}</DropdownMenuItem>
                      <DropdownMenuItem v-if="canDeletePost" class="text-xs font-bold gap-2 text-destructive" @click="handleDeletePost"><Icon name="lucide:trash-2" size="14" /> {{ $t('common.delete') }}</DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </div>
              </div>
              <div v-if="postTranslating" class="mb-3 flex items-center gap-1.5 text-xs text-muted-foreground">
                <Icon name="lucide:loader-2" size="13" class="animate-spin" />
                <span>{{ $t('multilingual.inbox.translating') }}</span>
              </div>
              <div v-else-if="postShowingTranslation" class="mb-3 flex items-center gap-1.5 text-xs text-muted-foreground">
                <Icon name="lucide:languages" size="13" class="shrink-0" />
                <span>{{ postTranslationBadge }}</span>
                <span aria-hidden="true">·</span>
                <button
                  type="button"
                  class="cursor-pointer underline-offset-2 transition-colors hover:text-foreground hover:underline"
                  @click="feedbackTranslations.toggleOriginal('post', post.id)"
                >
                  {{ $t('multilingual.feedback.showOriginal') }}
                </button>
              </div>
              <div v-else-if="postCanTranslate" class="mb-3 flex items-center gap-1.5 text-xs text-muted-foreground">
                <button
                  type="button"
                  class="inline-flex cursor-pointer items-center gap-1.5 underline-offset-2 transition-colors hover:text-foreground hover:underline"
                  @click="feedbackTranslations.translatePostDetail(post)"
                >
                  <Icon name="lucide:languages" size="13" class="shrink-0" />
                  <span>{{ feedbackTranslations.targetLanguageLabel }}</span>
                </button>
              </div>
              <PostContent v-if="post.content" :content="displayedPostContent" />
              <div v-else class="h-20 bg-muted rounded animate-pulse" />
            </template>
          </div>
        </div>
      </div>

      <!-- Discussion -->
      <div class="space-y-4">
        <div class="flex items-center justify-between">
          <h3 class="font-heading text-lg font-bold flex items-center gap-2">
            <Icon name="lucide:message-square" size="20" /> {{ $t('post.detail.discussion', { count: post.commentCount }) }}
          </h3>
          <div class="flex items-center gap-2 bg-border/20 p-1 rounded-md">
            <button v-for="s in (['newest', 'oldest', 'top'] as const)" :key="s" class="px-3 py-1 text-[11px] font-medium rounded-md capitalize transition-colors" :class="commentSort === s ? 'bg-card shadow-sm text-foreground font-bold' : 'text-muted-foreground hover:text-foreground'" @click="commentSort = s">{{ $t(`post.detail.sort.${s}`) }}</button>
          </div>
        </div>
        <!-- Merge banner (inside discussion, per PRD) -->
        <MergeBanner v-if="isMerged && post.canonicalPost" :canonical-post="post.canonicalPost" />
        <ClientOnly v-if="!isMerged">
          <CommentEditor v-if="canOpenCommentBox" ref="commentEditorRef" :loading="commentSubmitting" :can-notify="isOrgManager && !isPrivate" @submit="handleCommentSubmit" />
          <CommentLoginPrompt v-else />
        </ClientOnly>
        <div v-if="commentLoading && comments.length === 0" class="space-y-4 pt-2">
          <div v-for="i in 3" :key="i" class="flex gap-4 animate-pulse">
            <div class="w-10 h-10 rounded-full bg-border shrink-0" />
            <div class="flex-1 bg-card border border-border rounded-lg p-4 space-y-2">
              <div class="h-3 bg-muted rounded w-1/4" /><div class="h-4 bg-muted rounded w-full" /><div class="h-4 bg-muted rounded w-3/4" />
            </div>
          </div>
        </div>
        <div v-else-if="comments.length > 0" class="space-y-4 pt-2 transition-opacity duration-200" :class="commentLoading ? 'opacity-60 pointer-events-none' : ''">
          <template v-for="comment in comments" :key="comment.id">
            <CommentItem :comment="comment" :post-id="post.id" :replying-to="replyingTo?.parentId === comment.id ? replyingTo.commentId : undefined" :editing-id="editingCommentId ?? undefined" :submitting="commentSubmitting" @reply="handleReply" @like="handleLike" @reply-submit="handleReplySubmit" @reply-cancel="replyingTo = null" @edit="handleEditComment" @edit-submit="handleEditCommentSubmit" @edit-cancel="handleEditCommentCancel" @delete="handleDeleteComment" @load-more-children="store.loadMoreChildren(slug, $event)" @unmerge="handleUnmerge" />
          </template>
        </div>
        <div v-else class="flex flex-col items-center justify-center py-12 text-center">
          <Icon name="lucide:message-circle" size="48" class="text-muted-foreground/40 mb-4" />
          <p class="text-sm font-medium text-muted-foreground">{{ $t('post.detail.noComments') }}</p>
          <p class="text-xs text-muted-foreground/60 mt-1">{{ $t('post.detail.noCommentsHint') }}</p>
        </div>
        <div v-if="hasMoreComments" class="flex justify-center mt-8">
          <button class="px-6 py-2.5 rounded-full border border-border text-sm font-heading font-semibold hover:border-primary hover:text-primary transition-colors bg-card shadow-warm" :disabled="moreCommentLoading" @click="store.loadMoreComments(slug, commentSort)">{{ moreCommentLoading ? $t('post.detail.loadingMore') : $t('post.detail.viewMoreComments') }}</button>
        </div>
      </div>
    </div>

    <!-- Right sidebar -->
    <aside class="w-full md:w-[320px] shrink-0 self-start space-y-4">
      <div class="bg-card border border-border rounded-lg p-6 shadow-sm space-y-4">
        <div>
          <h4 class="font-heading text-[11px] font-bold text-muted-foreground uppercase tracking-wider mb-2">{{ $t('post.detail.board') }}</h4>
          <DropdownMenu v-if="isOrgManager && !isMerged">
            <DropdownMenuTrigger as-child>
              <button class="flex items-center gap-3 hover:bg-secondary/50 p-2 -ml-2 rounded-md transition-colors">
                <Icon name="lucide:folder" size="16" class="text-primary shrink-0" /><span class="font-bold text-sm">{{ boardName ?? $t('post.detail.none') }}</span><Icon name="lucide:chevron-down" size="14" class="text-muted-foreground shrink-0" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" class="min-w-[200px]">
              <DropdownMenuItem class="text-xs font-medium gap-2" :class="!post.boardId ? 'font-bold' : ''" @click="handleBoardChange(null)">
                <span class="w-4 shrink-0 flex items-center justify-center"><Icon v-if="!post.boardId" name="lucide:check" size="12" /></span> {{ $t('post.detail.none') }}
              </DropdownMenuItem>
              <DropdownMenuItem v-for="board in boards" :key="board.id" class="text-xs font-medium gap-2" :class="post.boardId === board.id ? 'font-bold' : ''" @click="handleBoardChange(board.id)">
                <span class="w-4 shrink-0 flex items-center justify-center"><Icon v-if="post.boardId === board.id" name="lucide:check" size="12" /></span> {{ board.name }}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <div v-else class="flex items-center gap-3 p-2 -ml-2"><Icon name="lucide:folder" size="16" class="text-primary shrink-0" /><span class="font-bold text-sm">{{ boardName ?? $t('post.detail.none') }}</span></div>
        </div>
        <!-- Status: hidden for merged posts -->
        <div v-if="!isMerged">
          <h4 class="font-heading text-[11px] font-bold text-muted-foreground uppercase tracking-wider mb-2">{{ $t('post.detail.status') }}</h4>
          <DropdownMenu v-if="isOrgManager">
            <DropdownMenuTrigger as-child>
              <button class="flex items-center gap-3 hover:bg-secondary/50 p-2 -ml-2 rounded-md transition-colors">
                <div class="w-3 h-3 rounded-full" :style="{ backgroundColor: `var(${(STATUS_CONFIG[post.status as keyof typeof STATUS_CONFIG] ?? STATUS_CONFIG.open).cssVar})` }" />
                <span class="font-bold text-sm">{{ $t(statusLabelKey(post.status)) }}</span><Icon name="lucide:chevron-down" size="14" class="text-muted-foreground" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" class="min-w-[160px]">
              <DropdownMenuItem v-for="opt in STATUS_OPTIONS" :key="opt.value" class="text-xs font-medium gap-2" :class="post.status === opt.value ? 'font-bold' : ''" @click="handleStatusChange(opt.value)">
                <span class="w-4 shrink-0 flex items-center justify-center"><Icon v-if="post.status === opt.value" name="lucide:check" size="12" /></span>
                <div class="w-2.5 h-2.5 rounded-full" :style="{ backgroundColor: `var(${opt.cssVar})` }" /> {{ $t(statusLabelKey(opt.value)) }}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <div v-else class="flex items-center gap-3">
            <div class="w-3 h-3 rounded-full" :style="{ backgroundColor: `var(${(STATUS_CONFIG[post.status as keyof typeof STATUS_CONFIG] ?? STATUS_CONFIG.open).cssVar})` }" />
            <span class="font-bold text-sm">{{ $t(statusLabelKey(post.status)) }}</span>
          </div>
          <StatusNotifyPrompt
            v-if="notifyStatus"
            class="mt-2"
            :actor-name="session?.user?.name"
            :actor-image="session?.user?.image"
            @send="sendStatusNotification"
            @dismiss="notifyStatus = null"
          />
        </div>
        <!-- Visibility -->
        <div v-if="!isMerged && (isTeamMember || isPrivate)">
          <h4 class="font-heading text-[11px] font-bold text-muted-foreground uppercase tracking-wider mb-2">{{ $t('privateFeedback.visibility') }}</h4>
          <DropdownMenu v-if="isOrgManager">
            <DropdownMenuTrigger as-child>
              <button class="flex items-center gap-2.5 hover:bg-secondary/50 p-2 -ml-2 rounded-md transition-colors">
                <Icon :name="isPrivate ? 'lucide:lock' : 'lucide:globe'" size="15" :class="isPrivate ? 'text-amber-600 dark:text-amber-400' : 'text-muted-foreground'" class="shrink-0" />
                <span class="font-bold text-sm" :class="isPrivate ? 'text-amber-700 dark:text-amber-400' : ''">
                  {{ isPrivate ? $t('privateFeedback.private') : $t('privateFeedback.public') }}
                </span>
                <Icon name="lucide:chevron-down" size="14" class="text-muted-foreground" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" class="min-w-[160px]">
              <DropdownMenuItem class="text-xs font-medium gap-2" :class="!isPrivate ? 'font-bold' : ''" @click="handleVisibilityChange('public')">
                <span class="w-4 shrink-0 flex items-center justify-center"><Icon v-if="!isPrivate" name="lucide:check" size="12" /></span>
                <Icon name="lucide:globe" size="14" class="text-muted-foreground" />
                {{ $t('privateFeedback.public') }}
              </DropdownMenuItem>
              <DropdownMenuItem class="text-xs font-medium gap-2" :class="isPrivate ? 'font-bold' : ''" @click="handleVisibilityChange('private')">
                <span class="w-4 shrink-0 flex items-center justify-center"><Icon v-if="isPrivate" name="lucide:check" size="12" /></span>
                <Icon name="lucide:lock" size="14" class="text-amber-600 dark:text-amber-400" />
                {{ $t('privateFeedback.private') }}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <div v-else class="flex items-center gap-2.5">
            <Icon :name="isPrivate ? 'lucide:lock' : 'lucide:globe'" size="15" :class="isPrivate ? 'text-amber-600 dark:text-amber-400' : 'text-muted-foreground'" class="shrink-0" />
            <span class="font-bold text-sm" :class="isPrivate ? 'text-amber-700 dark:text-amber-400' : ''">
              {{ isPrivate ? $t('privateFeedback.private') : $t('privateFeedback.public') }}
            </span>
          </div>
          <p v-if="isPrivate && isTeamMember" class="mt-1.5 text-[11px] text-muted-foreground leading-snug">
            {{ $t('privateFeedback.privateEmailHint') }}
          </p>
        </div>
        <div>
          <h4 class="font-heading text-[11px] font-bold text-muted-foreground uppercase tracking-wider mb-3">{{ $t('post.detail.author') }}</h4>
          <div class="flex items-center gap-3">
            <UserAvatar :author="post.author" :size="8" />
            <div class="flex-1 min-w-0">
              <p class="text-sm font-bold truncate">{{ authorName(post.author) }}</p>
              <!-- No role check here on purpose: the API only ships email to staff,
                   and never for a guest — their address is a placeholder. -->
              <div v-if="post.author?.email" class="flex items-center gap-1">
                <a
                  :href="`mailto:${post.author.email}`"
                  class="min-w-0 text-[11px] text-muted-foreground hover:text-primary truncate transition-colors"
                  :title="post.author.email"
                >{{ post.author.email }}</a>
                <button
                  class="w-5 h-5 shrink-0 rounded flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-secondary/50 transition-colors"
                  :title="$t('post.detail.copyEmail')"
                  @click="handleCopyEmail"
                >
                  <Icon name="lucide:copy" size="12" />
                </button>
              </div>
            </div>
          </div>
        </div>
        <div v-if="post.sourceConversationId" data-source-conversation>
          <h4 class="font-heading text-[11px] font-bold text-muted-foreground uppercase tracking-wider mb-3">{{ $t('inbox.sourceConversation') }}</h4>
          <NuxtLink
            :to="localePath(`/dashboard/inbox?conversationId=${post.sourceConversationId}`)"
            :title="post.sourceConversationTitle || $t('inbox.sourceConversation')"
            class="flex min-w-0 items-center gap-2.5 rounded-sm text-sm font-semibold text-primary underline underline-offset-4 transition-opacity hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
            @click="emit('sourceConversation', post.sourceConversationId)"
          >
            <Icon name="lucide:message-square" size="16" class="shrink-0" />
            <span class="min-w-0 truncate">{{ post.sourceConversationTitle || $t('inbox.sourceConversation') }}</span>
          </NuxtLink>
        </div>
        <!-- Admins never receive post-thread email, so the card would lie to them. -->
        <PostSubscribeCard v-if="post.id && hasAccount && !isOrgManager && !isMerged" :post-id="post.id" :subscribed="post.subscribed ?? false" @update:subscribed="post.subscribed = $event" />
        <div class="pt-2 flex flex-col gap-2">
          <Button variant="outline" class="text-primary" :disabled="isMerged" :class="isMerged ? 'opacity-50 cursor-not-allowed' : ''" @click="handleShare"><Icon name="lucide:share-2" size="18" /> {{ $t('post.detail.shareRequest') }}</Button>
        </div>
      </div>
      <SimilarPostsPanel v-if="post.id && !isMerged" :post-id="post.id" :source-visibility="post.visibility" :source-author-id="post.author?.id" :is-admin="isOrgManager" @merge="handleSimilarMerge" />
    </aside>

    <!-- Merge dialog -->
    <MergeDialog v-if="post.id" v-model:open="mergeDialogOpen" :post-id="post.id" :post-title="post.title" :source-visibility="post.visibility" :source-author-id="post.author?.id" :direction="mergeDirection" @merged="handleMerged" />

  </template>
</template>

<style scoped>
.upvote-btn {
  cursor: pointer;
  transition: all 0.2s cubic-bezier(0.175, 0.885, 0.32, 1.275);
}
</style>
