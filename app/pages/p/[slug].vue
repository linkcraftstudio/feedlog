<script setup lang="ts">
const route = useRoute()
const slug = route.params.slug as string
const localePath = useLocalePath()
const { locale } = useI18n()
const { signOut } = useAuth()
const { hasAccount } = useGuestSession()
const { open: openLoginModal } = useLoginModal()

const store = usePostDetailStore()
const boardStore = useBoardStore()

await callOnce(() => boardStore.fetchBoards())

// SSR: fetch via useFetch (payload auto-transferred), then hydrate store on both sides
const { data: postData, error: postError } = await useFetch<PostDetail>(`/api/posts/${slug}`, {
  query: computed(() => ({ locale: locale.value })),
})

const isNotFound = computed(() => postError.value?.statusCode === 404 || (!postError.value && !postData.value))

// Keep the sign-in recovery prompt while still answering real HTTP 404
// (identical for missing posts and unauthorized private posts so existence never leaks).
if (import.meta.server && isNotFound.value) {
  setResponseStatus(useRequestEvent()!, 404)
} else if (postError.value && postError.value.statusCode !== 404) {
  throw createError({
    statusCode: postError.value.statusCode ?? 500,
    statusMessage: postError.value.statusMessage || 'Server Error',
    fatal: true,
  })
}

if (postData.value) {
  store.setPost(slug, postData.value)
}

const postId = computed(() => postData.value?.id)
const { data: commentsData } = await useFetch<{ data: CommentItem[]; pagination: { nextCursor: string | null } }>(
  computed(() => `/api/posts/${postId.value}/comments`),
  { query: computed(() => ({ sort: 'newest', withChildren: 'true', limit: 10, locale: locale.value })), immediate: !!postId.value },
)
if (commentsData.value) {
  store.setComments(slug, commentsData.value.data, commentsData.value.pagination.nextCursor)
}

// Bind share-card meta directly to the SSR-fetched post (not the store) so the
// first SSR paint crawlers see has the real title/description, not "Loading…".
usePageOg({
  kind: 'post',
  title: () => postData.value?.title,
  content: () => postData.value?.content,
})

if (import.meta.server) {
  useResponseHeader('Cache-Control').value = 'private, no-store'
}

useSeoMeta({
  robots: () => (isNotFound.value || (store.getPost(slug)?.visibility ?? postData.value?.visibility) === 'private') ? 'noindex, nofollow' : undefined,
})

const switchingAccount = ref(false)
async function handleSwitchAccount() {
  if (switchingAccount.value) return
  switchingAccount.value = true
  try {
    await signOut()
    openLoginModal()
  } finally {
    switchingAccount.value = false
  }
}
</script>

<template>
  <div v-if="isNotFound" class="fixed inset-0 z-[45] flex flex-col items-center justify-center bg-background px-4 text-center">
    <p class="font-heading text-8xl sm:text-9xl font-extrabold tracking-tight leading-none text-primary tabular-nums select-none">
      404
    </p>
    <h1 class="mt-4 font-heading text-xl sm:text-2xl font-bold text-primary/85">
      {{ $t('privateFeedback.notFoundTitle') }}
    </h1>
    <p class="mt-2.5 text-sm text-muted-foreground max-w-md leading-relaxed">
      {{ hasAccount ? $t('privateFeedback.notFoundAuthedHint') : $t('privateFeedback.notFoundGuestHint') }}
    </p>
    <div class="mt-7 flex flex-wrap items-center justify-center gap-5">
      <button
        v-if="!hasAccount"
        type="button"
        class="inline-flex items-center justify-center h-9 px-5 rounded-md bg-primary text-primary-foreground text-sm font-heading font-semibold hover:opacity-90 transition-opacity cursor-pointer"
        @click="openLoginModal()"
      >
        {{ $t('common.signIn') }}
      </button>
      <button
        v-else
        type="button"
        :disabled="switchingAccount"
        class="inline-flex items-center justify-center h-9 px-4 rounded-md border border-primary/25 bg-secondary text-primary text-sm font-heading font-semibold hover:bg-primary/15 transition-colors disabled:opacity-50 cursor-pointer"
        @click="handleSwitchAccount"
      >
        {{ $t('privateFeedback.switchAccount') }}
      </button>
      <NuxtLink
        :to="localePath('/')"
        class="text-sm font-heading font-semibold text-primary underline underline-offset-4 hover:opacity-80 transition-opacity"
      >
        {{ $t('privateFeedback.backToFeedback') }}
      </NuxtLink>
    </div>
  </div>

  <div v-else class="flex-1 flex flex-col md:flex-row gap-8 min-w-0">
    <PostDetail :slug="slug" @deleted="navigateTo(localePath('/'))" />
  </div>
</template>
