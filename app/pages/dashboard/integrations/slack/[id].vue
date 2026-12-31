<script setup lang="ts">
import { toast } from 'vue-sonner'

definePageMeta({
  layout: 'dashboard',
  middleware: 'admin',
})

interface InboxChannelItem {
  id: string
  channelId: string
  channelName: string
  channelType: 'public' | 'private' | 'shared_external'
  isReady: boolean
  triggerMode: 'all' | 'mention'
  enabled: boolean
}

interface AvailableSlackChannel {
  id: string
  name: string
  isPrivate: boolean
  isMember: boolean
  isExtShared: boolean
  channelType: 'public' | 'private' | 'shared_external'
}

interface SlackNotifyChannelMeta {
  name: string
  isPrivate: boolean
  isExtShared: boolean
}

interface SlackWorkspaceDetailResponse {
  canManage: boolean
  workspace: {
    id: string
    teamId: string
    teamName: string
    botUserId: string | null
    status: 'active' | 'error' | 'revoked'
    statusReason: string | null
    connectedAt: string
    settings: {
      aiReplyEnabled: boolean
      fbShortcutEnabled: boolean
      fbDefaultBoardId: string | null
      fbDoneLoopEnabled: boolean
      feedbackNotifyChannelIds: string[]
      changelogNotifyChannelIds: string[]
      unreadyNotifyChannelIds: string[]
      notifyChannelMeta: Record<string, SlackNotifyChannelMeta>
      notifyEvents: {
        feedbackNewPost: boolean
        changelogPublished: boolean
      }
    }
  }
  inboxChannels: InboxChannelItem[]
  availableChannels: AvailableSlackChannel[]
  boards: Array<{ id: string; name: string }>
}

const MAX_PICKER_ITEMS = 250

const { t, locale } = useI18n()
const localePath = useLocalePath()
const route = useRoute()
const { confirm } = useConfirmDialog()

const connectionId = computed(() => String(route.params.id || ''))
const { data, pending } = await useFetch<SlackWorkspaceDetailResponse>(
  () => `/api/admin/integrations/slack/${connectionId.value}`,
  { key: () => `slack-workspace-${connectionId.value}` },
)

const canManage = computed(() => data.value?.canManage ?? false)
const workspace = computed(() => data.value?.workspace ?? null)
const inboxChannels = computed(() => data.value?.inboxChannels ?? [])
const availableChannels = computed(() => data.value?.availableChannels ?? [])
const boards = computed(() => data.value?.boards ?? [])

const availableById = computed(() => new Map(availableChannels.value.map(c => [c.id, c])))

const oauthStartUrl = computed(() => {
  const prefix = locale.value && locale.value !== 'en' ? `/${locale.value}` : ''
  const qs = prefix ? `?localePrefix=${encodeURIComponent(prefix)}` : ''
  return `/api/admin/integrations/slack/oauth/start${qs}`
})

const hasAuthWarning = computed(() => workspace.value?.status === 'error')
const hasChannelWarning = computed(() => {
  const settings = workspace.value?.settings
  if (!settings) return false
  if (inboxChannels.value.some(c => c.enabled && !c.isReady)) return true
  const activeNotifyIds = new Set([
    ...(settings.notifyEvents.feedbackNewPost ? settings.feedbackNotifyChannelIds : []),
    ...(settings.notifyEvents.changelogPublished ? settings.changelogNotifyChannelIds : []),
  ])
  return settings.unreadyNotifyChannelIds.some(id => activeNotifyIds.has(id))
})

const inboxChSearch = ref('')
const feedbackChSearch = ref('')
const changelogChSearch = ref('')
const busyChannels = ref<Set<string>>(new Set())
const disconnecting = ref(false)

function setChannelBusy(channelId: string, busy: boolean) {
  const next = new Set(busyChannels.value)
  if (busy) next.add(channelId)
  else next.delete(channelId)
  busyChannels.value = next
}

function formatDate(iso: string) {
  try {
    return new Intl.DateTimeFormat(locale.value, { year: 'numeric', month: 'short', day: 'numeric' }).format(new Date(iso))
  } catch {
    return iso.slice(0, 10)
  }
}

function matchChannelQuery(ch: AvailableSlackChannel, rawQuery: string) {
  const q = rawQuery.trim().toLowerCase()
  if (!q) return true
  if (ch.name.toLowerCase().includes(q)) return true
  if (ch.isExtShared && 'slack connect'.includes(q)) return true
  if (ch.isPrivate && ('private'.includes(q) || '私有'.includes(q))) return true
  return false
}

const filteredInboxPickerChannels = computed(() =>
  availableChannels.value.filter(ch => matchChannelQuery(ch, inboxChSearch.value)).slice(0, MAX_PICKER_ITEMS),
)

const filteredFeedbackChannels = computed(() =>
  availableChannels.value.filter(ch => matchChannelQuery(ch, feedbackChSearch.value)).slice(0, MAX_PICKER_ITEMS),
)

const filteredChangelogChannels = computed(() =>
  availableChannels.value.filter(ch => matchChannelQuery(ch, changelogChSearch.value)).slice(0, MAX_PICKER_ITEMS),
)

function onPickerOpenChange(open: boolean, clearFn: () => void, inputId: string) {
  if (open) {
    void nextTick(() => {
      document.getElementById(inputId)?.focus()
    })
  } else {
    clearFn()
  }
}

function getNotifyChannelMeta(chId: string): SlackNotifyChannelMeta & { isReady: boolean } {
  const live = availableById.value.get(chId)
  const cached = workspace.value?.settings.notifyChannelMeta?.[chId]
  const unready = workspace.value?.settings.unreadyNotifyChannelIds.includes(chId) ?? false
  return {
    name: live?.name ?? cached?.name ?? chId,
    isPrivate: live?.isPrivate ?? cached?.isPrivate ?? false,
    isExtShared: live?.isExtShared ?? cached?.isExtShared ?? false,
    isReady: !unready,
  }
}

function unreadyPrivateChannels(ids: string[]) {
  return ids
    .map(id => ({ id, ...getNotifyChannelMeta(id) }))
    .filter(ch => !ch.isReady)
}

function showActionError(err: unknown) {
  const e = err as { statusCode?: number; status?: number; data?: { message?: string }; statusMessage?: string } | null
  if ((e?.statusCode ?? e?.status) === 403) return
  toast.error(e?.data?.message || e?.statusMessage || t('common.error'))
}

async function patchSettings(patch: Record<string, unknown>) {
  if (!canManage.value || !workspace.value || !data.value) return
  const prevSettings = data.value.workspace.settings
  const nextNotifyEvents = patch.notifyEvents && typeof patch.notifyEvents === 'object'
    ? { ...prevSettings.notifyEvents, ...(patch.notifyEvents as Partial<typeof prevSettings.notifyEvents>) }
    : prevSettings.notifyEvents
  data.value = {
    ...data.value,
    workspace: {
      ...data.value.workspace,
      settings: {
        ...prevSettings,
        ...patch,
        notifyEvents: nextNotifyEvents,
      },
    },
  }
  try {
    const res = await useApiFetch<{ ok: boolean; settings: SlackWorkspaceDetailResponse['workspace']['settings'] }>(
      `/api/admin/integrations/slack/${connectionId.value}`,
      { method: 'PATCH', body: patch },
    )
    if (data.value && res.settings) {
      data.value = {
        ...data.value,
        workspace: { ...data.value.workspace, settings: res.settings },
      }
    }
  } catch (err) {
    if (data.value) {
      data.value = {
        ...data.value,
        workspace: { ...data.value.workspace, settings: prevSettings },
      }
    }
    showActionError(err)
  }
}

async function toggleInboxChannel(ch: AvailableSlackChannel) {
  if (!canManage.value || !data.value || busyChannels.value.has(ch.id)) return
  const existing = inboxChannels.value.find(ic => ic.channelId === ch.id)
  setChannelBusy(ch.id, true)

  if (existing) {
    data.value = {
      ...data.value,
      inboxChannels: data.value.inboxChannels.filter(ic => ic.channelId !== ch.id),
    }
  } else {
    const optimistic: InboxChannelItem = {
      id: `pending-${ch.id}`,
      channelId: ch.id,
      channelName: ch.name,
      channelType: ch.channelType,
      isReady: !ch.isPrivate || ch.isMember,
      triggerMode: 'all',
      enabled: true,
    }
    data.value = {
      ...data.value,
      inboxChannels: [...data.value.inboxChannels, optimistic],
    }
  }

  try {
    if (existing) {
      await useApiFetch(`/api/admin/integrations/slack/${connectionId.value}/channels`, {
        method: 'POST',
        body: { action: 'remove', channelId: ch.id },
      })
    } else {
      const res = await useApiFetch<{ ok: boolean; channel?: InboxChannelItem }>(
        `/api/admin/integrations/slack/${connectionId.value}/channels`,
        {
          method: 'POST',
          body: {
            action: 'add',
            channelId: ch.id,
            channelName: ch.name,
            channelType: ch.channelType,
            triggerMode: 'all',
          },
        },
      )
      if (data.value && res.channel) {
        data.value = {
          ...data.value,
          inboxChannels: data.value.inboxChannels.map(ic => ic.channelId === ch.id ? res.channel! : ic),
        }
      }
    }
  } catch (err) {
    if (data.value) {
      if (existing) {
        if (!data.value.inboxChannels.some(ic => ic.channelId === ch.id)) {
          data.value = {
            ...data.value,
            inboxChannels: [...data.value.inboxChannels, existing],
          }
        }
      } else {
        data.value = {
          ...data.value,
          inboxChannels: data.value.inboxChannels.filter(ic => ic.channelId !== ch.id),
        }
      }
    }
    showActionError(err)
  } finally {
    setChannelBusy(ch.id, false)
  }
}

async function updateChannel(channelId: string, patch: { triggerMode?: 'all' | 'mention' }) {
  if (!canManage.value || !data.value || busyChannels.value.has(channelId)) return
  const existing = inboxChannels.value.find(ic => ic.channelId === channelId)
  if (!existing) return
  if (patch.triggerMode !== undefined && existing.triggerMode === patch.triggerMode) return

  setChannelBusy(channelId, true)
  data.value = {
    ...data.value,
    inboxChannels: data.value.inboxChannels.map(ic =>
      ic.channelId === channelId ? { ...ic, ...patch } : ic,
    ),
  }
  try {
    const res = await useApiFetch<{ ok: boolean; channel?: InboxChannelItem }>(
      `/api/admin/integrations/slack/${connectionId.value}/channels`,
      {
        method: 'POST',
        body: { action: 'update', channelId, ...patch },
      },
    )
    if (data.value && res.channel) {
      data.value = {
        ...data.value,
        inboxChannels: data.value.inboxChannels.map(ic => ic.channelId === channelId ? res.channel! : ic),
      }
    }
  } catch (err) {
    if (data.value) {
      data.value = {
        ...data.value,
        inboxChannels: data.value.inboxChannels.map(ic => ic.channelId === channelId ? existing : ic),
      }
    }
    showActionError(err)
  } finally {
    setChannelBusy(channelId, false)
  }
}

async function removeChannel(channelId: string) {
  if (!canManage.value || !data.value || busyChannels.value.has(channelId)) return
  const existing = inboxChannels.value.find(ic => ic.channelId === channelId)
  if (!existing) return

  setChannelBusy(channelId, true)
  data.value = {
    ...data.value,
    inboxChannels: data.value.inboxChannels.filter(ic => ic.channelId !== channelId),
  }
  try {
    await useApiFetch(`/api/admin/integrations/slack/${connectionId.value}/channels`, {
      method: 'POST',
      body: { action: 'remove', channelId },
    })
  } catch (err) {
    if (data.value && !data.value.inboxChannels.some(ic => ic.channelId === channelId)) {
      data.value = {
        ...data.value,
        inboxChannels: [...data.value.inboxChannels, existing],
      }
    }
    showActionError(err)
  } finally {
    setChannelBusy(channelId, false)
  }
}

async function toggleNotifyChannel(field: 'feedbackNotifyChannelIds' | 'changelogNotifyChannelIds', channelId: string) {
  if (!canManage.value || !workspace.value) return
  const current = workspace.value.settings[field]
  const next = current.includes(channelId)
    ? current.filter(id => id !== channelId)
    : [...current, channelId]
  await patchSettings({ [field]: next })
}

async function recheckChannel(channelId: string) {
  if (!canManage.value || !data.value || busyChannels.value.has(channelId)) return
  setChannelBusy(channelId, true)
  try {
    const res = await useApiFetch<{ ok: boolean; isReady: boolean }>(
      `/api/admin/integrations/slack/${connectionId.value}/channels`,
      { method: 'POST', body: { action: 'recheck', channelId } },
    )
    if (res.isReady) toast.success(t('integrations.slack.inboxPanel.recheckReady'))
    else toast.warning(t('integrations.slack.inboxPanel.recheckPending'))
    if (data.value) {
      const settings = data.value.workspace.settings
      const nextUnready = res.isReady
        ? settings.unreadyNotifyChannelIds.filter(id => id !== channelId)
        : (settings.feedbackNotifyChannelIds.includes(channelId) || settings.changelogNotifyChannelIds.includes(channelId))
            ? [...new Set([...settings.unreadyNotifyChannelIds, channelId])]
            : settings.unreadyNotifyChannelIds
      data.value = {
        ...data.value,
        workspace: {
          ...data.value.workspace,
          settings: { ...settings, unreadyNotifyChannelIds: nextUnready },
        },
        inboxChannels: data.value.inboxChannels.map(ic =>
          ic.channelId === channelId ? { ...ic, isReady: res.isReady } : ic,
        ),
      }
    }
  } catch (err) {
    showActionError(err)
  } finally {
    setChannelBusy(channelId, false)
  }
}

async function copyInviteCommand() {
  try {
    await navigator.clipboard.writeText('/invite @FeedLog')
    toast.success(t('integrations.slack.inboxPanel.copiedInvite'))
  } catch {
    // Ignore clipboard failure
  }
}

async function handleDisconnect() {
  if (!canManage.value || !workspace.value || disconnecting.value) return
  const ok = await confirm({
    title: t('integrations.slack.disconnectTitle', { name: workspace.value.teamName }),
    description: t('integrations.slack.disconnectDesc'),
    confirmText: t('integrations.slack.disconnect'),
    cancelText: t('common.cancel'),
    variant: 'destructive',
  })
  if (!ok) return
  disconnecting.value = true
  try {
    await useApiFetch(`/api/admin/integrations/slack/${connectionId.value}`, { method: 'DELETE' })
    toast.success(t('integrations.slack.disconnectedToast'))
    await navigateTo(localePath('/dashboard/integrations'))
  } catch {
    toast.error(t('common.error'))
  } finally {
    disconnecting.value = false
  }
}

const selectedDefaultBoardValue = computed({
  get: () => workspace.value?.settings.fbDefaultBoardId ?? '__none__',
  set: (val: string) => {
    void patchSettings({ fbDefaultBoardId: val === '__none__' ? null : val })
  },
})

onMounted(() => {
  if (route.query.connected === '1') {
    toast.success(t('integrations.slack.connectedToast'))
    void navigateTo({ path: route.path, query: {} }, { replace: true })
  }
})
</script>

<template>
  <div class="flex h-full min-h-0 flex-col bg-background">
    <header class="dashboard-panel-page-header justify-between">
      <div class="flex min-w-0 items-center gap-3">
        <Button as-child variant="outline" size="icon-sm">
          <NuxtLink :to="localePath('/dashboard/integrations')" :aria-label="t('integrations.title')">
            <Icon name="lucide:arrow-left" size="16" />
          </NuxtLink>
        </Button>
        <div class="grid size-8 shrink-0 place-items-center rounded-md bg-secondary">
          <SlackLogo class="size-[17px]" />
        </div>
        <div class="min-w-0">
          <h1 class="truncate font-heading text-base font-bold leading-tight text-foreground">
            {{ t('integrations.title') }} / {{ workspace?.teamName || t('integrations.slack.name') }}
          </h1>
          <p v-if="workspace" class="truncate text-xs text-muted-foreground">
            {{ t('integrations.slack.connectedOn', { date: formatDate(workspace.connectedAt) }) }}
          </p>
        </div>
      </div>

      <Button
        v-if="canManage && workspace"
        variant="outline"
        size="sm"
        class="shrink-0 border-destructive/30 text-destructive hover:bg-destructive/10 hover:text-destructive"
        :disabled="disconnecting"
        @click="handleDisconnect"
      >
        {{ t('integrations.slack.disconnect') }}
      </Button>
    </header>

    <div class="min-h-0 flex-1 overflow-y-auto bg-background/30">
      <div v-if="pending && !workspace" class="flex items-center justify-center py-20">
        <Icon name="lucide:loader-2" size="24" class="animate-spin text-muted-foreground" />
      </div>

      <div v-else-if="workspace" class="dashboard-panel-container dashboard-panel-stack">
        <!-- Read-only Contributor banner -->
        <div
          v-if="!canManage"
          class="dashboard-panel dashboard-panel-row flex items-start gap-3 border-amber-300/70 bg-amber-50/70 text-amber-950 dark:border-amber-800/70 dark:bg-amber-950/40 dark:text-amber-100"
        >
          <Icon name="lucide:eye" size="16" class="mt-0.5 shrink-0" />
          <div>
            <p class="text-xs font-semibold">{{ t('integrations.readOnlyTitle') }}</p>
            <p class="mt-0.5 text-xs opacity-85">{{ t('integrations.readOnlyDesc') }}</p>
          </div>
        </div>

        <!-- Auth / Scope error banner (destructive — matches native FeedLog error alerts) -->
        <div
          v-if="hasAuthWarning"
          role="alert"
          class="dashboard-panel dashboard-panel-row flex flex-wrap items-center justify-between gap-3 border-destructive/30 bg-destructive/5 text-destructive"
        >
          <div class="flex min-w-0 flex-1 items-start gap-2.5">
            <Icon name="lucide:alert-triangle" size="16" class="mt-0.5 shrink-0 text-destructive" />
            <p class="text-xs leading-relaxed">
              {{ t('integrations.slack.warningAuth', { reason: workspace.statusReason || 'auth_error' }) }}
            </p>
          </div>
          <Button
            v-if="canManage"
            as="a"
            :href="oauthStartUrl"
            size="sm"
            variant="destructive"
            class="shrink-0"
          >
            {{ t('integrations.slack.reauthorize') }}
          </Button>
        </div>

        <!-- Private channel invite warning banner (amber — matches LocaleMismatchBanner / members.vue) -->
        <div
          v-else-if="hasChannelWarning"
          role="status"
          class="dashboard-panel dashboard-panel-row flex flex-wrap items-center justify-between gap-3 border-amber-300/70 bg-amber-50/70 text-amber-950 dark:border-amber-700/50 dark:bg-amber-950/30 dark:text-amber-200"
        >
          <div class="flex min-w-0 flex-1 items-start gap-2.5">
            <Icon name="lucide:alert-triangle" size="16" class="mt-0.5 shrink-0 text-amber-600 dark:text-amber-400" />
            <p class="text-xs leading-relaxed">
              {{ t('integrations.slack.warningChannel') }}
            </p>
          </div>
        </div>

        <!-- Panel 1: Inbox channels -->
        <section class="dashboard-panel overflow-hidden">
          <div class="dashboard-panel-header flex flex-wrap items-start justify-between gap-3 border-b border-border">
            <div class="min-w-0 flex-1">
              <h2 class="font-heading text-sm font-bold">{{ t('integrations.slack.inboxPanel.title') }}</h2>
              <p class="mt-0.5 text-xs text-muted-foreground">{{ t('integrations.slack.inboxPanel.desc') }}</p>
            </div>
            <DropdownMenu
              v-if="canManage"
              @update:open="onPickerOpenChange($event, () => { inboxChSearch = '' }, 'slack-inbox-ch-search')"
            >
              <DropdownMenuTrigger as-child>
                <Button variant="outline" size="sm" class="shrink-0 gap-1">
                  {{ t('integrations.slack.inboxPanel.addChannel') }}
                  <Icon name="lucide:plus" size="14" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" class="w-68 overflow-hidden p-0">
                <div class="flex items-center gap-2 border-b border-border px-2.5 py-2">
                  <Icon name="lucide:search" size="14" class="shrink-0 text-muted-foreground" />
                  <input
                    id="slack-inbox-ch-search"
                    v-model="inboxChSearch"
                    type="text"
                    :placeholder="t('integrations.slack.notifyPanel.searchChannels')"
                    class="min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground"
                    @keydown.stop
                    @click.stop
                  >
                </div>
                <div class="scrollbar-subtle max-h-60 overflow-y-auto p-1">
                  <DropdownMenuItem
                    v-for="ch in filteredInboxPickerChannels"
                    :key="ch.id"
                    class="cursor-pointer gap-2 rounded-md px-2 py-1.5 text-xs"
                    @select.prevent="toggleInboxChannel(ch)"
                  >
                    <span
                      class="flex size-3.5 shrink-0 items-center justify-center rounded border"
                      :class="inboxChannels.some(ic => ic.channelId === ch.id)
                        ? 'border-primary bg-primary text-primary-foreground'
                        : 'border-border bg-card'"
                    >
                      <Icon v-if="inboxChannels.some(ic => ic.channelId === ch.id)" name="lucide:check" size="10" />
                    </span>
                    <Icon v-if="ch.isPrivate" name="lucide:lock" size="12" class="shrink-0 text-muted-foreground" />
                    <span v-else class="text-muted-foreground">#</span>
                    <span class="min-w-0 flex-1 truncate font-medium">{{ ch.name }}</span>
                    <span
                      v-if="ch.isExtShared"
                      class="shrink-0 rounded bg-[#EBF5FB] px-1.5 py-0.5 text-[9.5px] font-semibold text-[#1264A3] dark:bg-sky-950/70 dark:text-sky-300"
                    >
                      {{ t('integrations.slack.inboxPanel.typeSlackConnect') }}
                    </span>
                  </DropdownMenuItem>
                  <p v-if="!filteredInboxPickerChannels.length" class="px-2 py-3 text-center text-[11px] text-muted-foreground">
                    {{ t('integrations.slack.notifyPanel.noChannelMatch') }}
                  </p>
                </div>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>

          <div v-if="!inboxChannels.length" class="px-6 py-8 text-center text-xs text-muted-foreground">
            {{ t('integrations.slack.inboxPanel.empty') }}
          </div>

          <div v-else class="divide-y divide-border">
            <div v-for="ch in inboxChannels" :key="ch.channelId" class="space-y-2.5 px-6 py-3.5">
              <div class="flex flex-wrap items-center justify-between gap-3">
                <div class="flex min-w-0 flex-wrap items-center gap-2">
                  <span class="truncate text-sm font-semibold">
                    {{ ch.channelType === 'private' ? '🔒 ' : '#' }}{{ ch.channelName }}
                  </span>
                  <Badge
                    v-if="ch.channelType === 'shared_external'"
                    variant="outline"
                    class="border-[#1264A3]/30 bg-[#EBF5FB] px-1.5 py-0 text-[10px] text-[#1264A3] dark:border-sky-700/60 dark:bg-sky-950/60 dark:text-sky-300"
                  >
                    {{ t('integrations.slack.inboxPanel.typeSlackConnect') }}
                  </Badge>
                  <Badge
                    v-else-if="ch.channelType === 'private'"
                    variant="outline"
                    class="px-1.5 py-0 text-[10px] text-muted-foreground"
                  >
                    {{ t('integrations.slack.inboxPanel.typePrivate') }}
                  </Badge>
                </div>

                <div class="flex flex-wrap items-center gap-2">
                  <div class="inline-flex rounded-lg border border-border bg-background p-0.5 text-[11px]">
                    <button
                      type="button"
                      class="rounded-md px-2 py-0.5 font-semibold transition-colors"
                      :class="ch.triggerMode === 'all' ? 'bg-card text-foreground shadow-2xs' : 'text-muted-foreground'"
                      :disabled="!canManage || busyChannels.has(ch.channelId)"
                      @click="updateChannel(ch.channelId, { triggerMode: 'all' })"
                    >
                      {{ t('integrations.slack.inboxPanel.triggerAll') }}
                    </button>
                    <button
                      type="button"
                      class="rounded-md px-2 py-0.5 font-semibold transition-colors"
                      :class="ch.triggerMode === 'mention' ? 'bg-card text-foreground shadow-2xs' : 'text-muted-foreground'"
                      :disabled="!canManage || busyChannels.has(ch.channelId)"
                      @click="updateChannel(ch.channelId, { triggerMode: 'mention' })"
                    >
                      {{ t('integrations.slack.inboxPanel.triggerMention') }}
                    </button>
                  </div>

                  <Button
                    v-if="canManage"
                    variant="ghost"
                    size="icon-sm"
                    class="size-7 text-muted-foreground hover:text-destructive"
                    :title="t('integrations.slack.inboxPanel.removeTitle')"
                    :disabled="busyChannels.has(ch.channelId)"
                    @click="removeChannel(ch.channelId)"
                  >
                    <Icon name="lucide:trash-2" size="14" />
                  </Button>
                </div>
              </div>

              <div
                v-if="!ch.isReady"
                class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-300/75 bg-amber-50 px-3 py-2 text-xs text-amber-950 dark:border-amber-800/70 dark:bg-amber-950/70 dark:text-amber-100"
              >
                <span class="flex items-center gap-1.5">
                  <Icon name="lucide:lock" size="14" class="shrink-0" />
                  {{ t('integrations.slack.inboxPanel.inviteHint') }}
                </span>
                <div class="flex items-center gap-1.5">
                  <Button variant="outline" size="sm" class="h-6 px-2 text-[11px]" @click="copyInviteCommand">
                    {{ t('integrations.slack.inboxPanel.copyInvite') }}
                  </Button>
                  <Button
                    v-if="canManage"
                    size="sm"
                    class="h-6 px-2 text-[11px]"
                    :disabled="busyChannels.has(ch.channelId)"
                    @click="recheckChannel(ch.channelId)"
                  >
                    {{ t('integrations.slack.inboxPanel.recheck') }}
                  </Button>
                </div>
              </div>
            </div>
          </div>
        </section>

        <!-- Panel 2: AI Agent (@FeedLog) -->
        <section class="dashboard-panel overflow-hidden">
          <div class="dashboard-panel-header flex items-center justify-between gap-4">
            <div class="min-w-0 flex-1">
              <h2 class="font-heading text-sm font-bold">{{ t('integrations.slack.aiPanel.title') }}</h2>
              <p class="mt-0.5 text-xs text-muted-foreground">{{ t('integrations.slack.aiPanel.desc') }}</p>
            </div>
            <Switch
              :model-value="workspace.settings.aiReplyEnabled"
              :disabled="!canManage"
              @update:model-value="patchSettings({ aiReplyEnabled: Boolean($event) })"
            />
          </div>
        </section>

        <!-- Panel 3: Slack Feedback capture -->
        <section class="dashboard-panel overflow-hidden">
          <div class="dashboard-panel-header flex items-center justify-between gap-4 border-b border-border">
            <div class="min-w-0 flex-1">
              <h2 class="font-heading text-sm font-bold">{{ t('integrations.slack.feedbackPanel.title') }}</h2>
              <p class="mt-0.5 text-xs text-muted-foreground">{{ t('integrations.slack.feedbackPanel.desc') }}</p>
            </div>
            <Switch
              :model-value="workspace.settings.fbShortcutEnabled"
              :disabled="!canManage"
              @update:model-value="patchSettings({ fbShortcutEnabled: Boolean($event) })"
            />
          </div>

          <div class="divide-y divide-border">
            <div class="flex flex-wrap items-center justify-between gap-4 px-6 py-3.5">
              <div>
                <p class="text-xs font-semibold">{{ t('integrations.slack.feedbackPanel.defaultBoardLabel') }}</p>
                <p class="mt-0.5 text-[11.5px] text-muted-foreground">
                  {{ t('integrations.slack.feedbackPanel.defaultBoardDesc') }}
                </p>
              </div>
              <Select
                v-model="selectedDefaultBoardValue"
                :disabled="!canManage || !workspace.settings.fbShortcutEnabled"
              >
                <SelectTrigger class="h-8 w-48 bg-card text-xs">
                  <SelectValue :placeholder="t('integrations.slack.feedbackPanel.defaultBoardPlaceholder')" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem v-for="b in boards" :key="b.id" :value="b.id">{{ b.name }}</SelectItem>
                  <SelectItem value="__none__">{{ t('integrations.slack.feedbackPanel.askEveryTime') }}</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <div class="flex items-center justify-between gap-4 px-6 py-3.5">
              <div class="min-w-0 flex-1">
                <p class="text-xs font-semibold">{{ t('integrations.slack.feedbackPanel.doneLoopTitle') }}</p>
                <p class="mt-0.5 text-[11.5px] text-muted-foreground">
                  {{ t('integrations.slack.feedbackPanel.doneLoopDesc') }}
                </p>
              </div>
              <Switch
                :model-value="workspace.settings.fbDoneLoopEnabled"
                :disabled="!canManage"
                @update:model-value="patchSettings({ fbDoneLoopEnabled: Boolean($event) })"
              />
            </div>
          </div>
        </section>

        <!-- Panel 4: Feedback & Changelog notifications -->
        <section class="dashboard-panel overflow-hidden">
          <div class="dashboard-panel-header border-b border-border">
            <h2 class="font-heading text-sm font-bold">{{ t('integrations.slack.notifyPanel.title') }}</h2>
            <p class="mt-0.5 text-xs text-muted-foreground">{{ t('integrations.slack.notifyPanel.desc') }}</p>
          </div>

          <div class="divide-y divide-border">
            <!-- Event 1: New feedback submitted -->
            <div class="space-y-3 px-6 py-4">
              <div class="flex items-start justify-between gap-4">
                <div class="min-w-0 flex-1">
                  <p class="text-xs font-semibold text-foreground">{{ t('integrations.slack.notifyPanel.eventNewPost') }}</p>
                  <p class="mt-0.5 text-[11.5px] text-muted-foreground">
                    {{ t('integrations.slack.notifyPanel.eventNewPostDesc') }}
                  </p>
                </div>
                <div class="flex shrink-0 items-center gap-3">
                  <DropdownMenu
                    v-if="workspace.settings.notifyEvents.feedbackNewPost && canManage"
                    @update:open="onPickerOpenChange($event, () => { feedbackChSearch = '' }, 'slack-fb-ch-search')"
                  >
                    <DropdownMenuTrigger as-child>
                      <Button variant="outline" size="sm" class="shrink-0 gap-1">
                        {{ t('integrations.slack.notifyPanel.addChannel') }}
                        <Icon name="lucide:plus" size="14" />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" class="w-68 overflow-hidden p-0">
                      <div class="flex items-center gap-2 border-b border-border px-2.5 py-2">
                        <Icon name="lucide:search" size="14" class="shrink-0 text-muted-foreground" />
                        <input
                          id="slack-fb-ch-search"
                          v-model="feedbackChSearch"
                          type="text"
                          :placeholder="t('integrations.slack.notifyPanel.searchChannels')"
                          class="min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground"
                          @keydown.stop
                          @click.stop
                        >
                      </div>
                      <div class="scrollbar-subtle max-h-60 overflow-y-auto p-1">
                        <DropdownMenuItem
                          v-for="ch in filteredFeedbackChannels"
                          :key="ch.id"
                          class="cursor-pointer gap-2 rounded-md px-2 py-1.5 text-xs"
                          @select.prevent="toggleNotifyChannel('feedbackNotifyChannelIds', ch.id)"
                        >
                          <span
                            class="flex size-3.5 shrink-0 items-center justify-center rounded border"
                            :class="workspace.settings.feedbackNotifyChannelIds.includes(ch.id)
                              ? 'border-primary bg-primary text-primary-foreground'
                              : 'border-border bg-card'"
                          >
                            <Icon v-if="workspace.settings.feedbackNotifyChannelIds.includes(ch.id)" name="lucide:check" size="10" />
                          </span>
                          <Icon v-if="ch.isPrivate" name="lucide:lock" size="12" class="shrink-0 text-muted-foreground" />
                          <span v-else class="text-muted-foreground">#</span>
                          <span class="min-w-0 flex-1 truncate font-medium">{{ ch.name }}</span>
                          <span
                            v-if="ch.isExtShared"
                            class="shrink-0 rounded bg-[#EBF5FB] px-1.5 py-0.5 text-[9.5px] font-semibold text-[#1264A3] dark:bg-sky-950/70 dark:text-sky-300"
                          >
                            {{ t('integrations.slack.inboxPanel.typeSlackConnect') }}
                          </span>
                        </DropdownMenuItem>
                        <p v-if="!filteredFeedbackChannels.length" class="px-2 py-3 text-center text-[11px] text-muted-foreground">
                          {{ t('integrations.slack.notifyPanel.noChannelMatch') }}
                        </p>
                      </div>
                    </DropdownMenuContent>
                  </DropdownMenu>

                  <Switch
                    :model-value="workspace.settings.notifyEvents.feedbackNewPost"
                    :disabled="!canManage"
                    @update:model-value="patchSettings({ notifyEvents: { feedbackNewPost: Boolean($event) } })"
                  />
                </div>
              </div>

              <template v-if="workspace.settings.notifyEvents.feedbackNewPost">
                <div class="flex flex-wrap items-center gap-1.5">
                  <span
                    v-for="chId in workspace.settings.feedbackNotifyChannelIds"
                    :key="chId"
                    class="inline-flex h-7 items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium"
                    :class="!getNotifyChannelMeta(chId).isReady
                      ? 'border-amber-300/80 bg-amber-50 text-amber-950 dark:border-amber-800/70 dark:bg-amber-950/60 dark:text-amber-100'
                      : 'border-border bg-background text-foreground'"
                  >
                    <Icon v-if="getNotifyChannelMeta(chId).isPrivate" name="lucide:lock" size="12" class="shrink-0 text-muted-foreground" />
                    <span v-else class="text-muted-foreground">#</span>
                    <span>{{ getNotifyChannelMeta(chId).name }}</span>
                    <span
                      v-if="getNotifyChannelMeta(chId).isExtShared"
                      class="rounded bg-[#EBF5FB] px-1 text-[9.5px] font-semibold text-[#1264A3] dark:bg-sky-950/70 dark:text-sky-300"
                    >
                      Connect
                    </span>
                    <button
                      v-if="canManage"
                      type="button"
                      class="ml-0.5 rounded p-0.5 text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
                      @click="toggleNotifyChannel('feedbackNotifyChannelIds', chId)"
                    >
                      <Icon name="lucide:x" size="12" />
                    </button>
                  </span>
                  <span v-if="!workspace.settings.feedbackNotifyChannelIds.length" class="text-xs text-muted-foreground">
                    {{ t('integrations.slack.notifyPanel.noChannelSelected') }}
                  </span>
                </div>

                <div
                  v-for="priv in unreadyPrivateChannels(workspace.settings.feedbackNotifyChannelIds)"
                  :key="priv.id"
                  class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-300/75 bg-amber-50 px-3 py-2 text-xs text-amber-950 dark:border-amber-800/70 dark:bg-amber-950/70 dark:text-amber-100"
                >
                  <span class="flex items-center gap-1.5">
                    <Icon name="lucide:lock" size="14" class="shrink-0" />
                    <span class="font-semibold">{{ priv.name }}</span>
                    <span>·</span>
                    <span>{{ t('integrations.slack.inboxPanel.inviteHint') }}</span>
                  </span>
                  <div class="flex items-center gap-1.5">
                    <Button variant="outline" size="sm" class="h-6 px-2 text-[11px]" @click="copyInviteCommand">
                      {{ t('integrations.slack.inboxPanel.copyInvite') }}
                    </Button>
                    <Button
                      v-if="canManage"
                      size="sm"
                      class="h-6 px-2 text-[11px]"
                      :disabled="busyChannels.has(priv.id)"
                      @click="recheckChannel(priv.id)"
                    >
                      {{ t('integrations.slack.inboxPanel.recheck') }}
                    </Button>
                  </div>
                </div>
              </template>
            </div>

            <!-- Event 2: Changelog published (first publish only) -->
            <div class="space-y-3 px-6 py-4">
              <div class="flex items-start justify-between gap-4">
                <div class="min-w-0 flex-1">
                  <p class="text-xs font-semibold text-foreground">{{ t('integrations.slack.notifyPanel.eventChangelog') }}</p>
                  <p class="mt-0.5 text-[11.5px] text-muted-foreground">
                    {{ t('integrations.slack.notifyPanel.eventChangelogDesc') }}
                  </p>
                </div>
                <div class="flex shrink-0 items-center gap-3">
                  <DropdownMenu
                    v-if="workspace.settings.notifyEvents.changelogPublished && canManage"
                    @update:open="onPickerOpenChange($event, () => { changelogChSearch = '' }, 'slack-cl-ch-search')"
                  >
                    <DropdownMenuTrigger as-child>
                      <Button variant="outline" size="sm" class="shrink-0 gap-1">
                        {{ t('integrations.slack.notifyPanel.addChannel') }}
                        <Icon name="lucide:plus" size="14" />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" class="w-68 overflow-hidden p-0">
                      <div class="flex items-center gap-2 border-b border-border px-2.5 py-2">
                        <Icon name="lucide:search" size="14" class="shrink-0 text-muted-foreground" />
                        <input
                          id="slack-cl-ch-search"
                          v-model="changelogChSearch"
                          type="text"
                          :placeholder="t('integrations.slack.notifyPanel.searchChannels')"
                          class="min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground"
                          @keydown.stop
                          @click.stop
                        >
                      </div>
                      <div class="scrollbar-subtle max-h-60 overflow-y-auto p-1">
                        <DropdownMenuItem
                          v-for="ch in filteredChangelogChannels"
                          :key="ch.id"
                          class="cursor-pointer gap-2 rounded-md px-2 py-1.5 text-xs"
                          @select.prevent="toggleNotifyChannel('changelogNotifyChannelIds', ch.id)"
                        >
                          <span
                            class="flex size-3.5 shrink-0 items-center justify-center rounded border"
                            :class="workspace.settings.changelogNotifyChannelIds.includes(ch.id)
                              ? 'border-primary bg-primary text-primary-foreground'
                              : 'border-border bg-card'"
                          >
                            <Icon v-if="workspace.settings.changelogNotifyChannelIds.includes(ch.id)" name="lucide:check" size="10" />
                          </span>
                          <Icon v-if="ch.isPrivate" name="lucide:lock" size="12" class="shrink-0 text-muted-foreground" />
                          <span v-else class="text-muted-foreground">#</span>
                          <span class="min-w-0 flex-1 truncate font-medium">{{ ch.name }}</span>
                          <span
                            v-if="ch.isExtShared"
                            class="shrink-0 rounded bg-[#EBF5FB] px-1.5 py-0.5 text-[9.5px] font-semibold text-[#1264A3] dark:bg-sky-950/70 dark:text-sky-300"
                          >
                            {{ t('integrations.slack.inboxPanel.typeSlackConnect') }}
                          </span>
                        </DropdownMenuItem>
                        <p v-if="!filteredChangelogChannels.length" class="px-2 py-3 text-center text-[11px] text-muted-foreground">
                          {{ t('integrations.slack.notifyPanel.noChannelMatch') }}
                        </p>
                      </div>
                    </DropdownMenuContent>
                  </DropdownMenu>

                  <Switch
                    :model-value="workspace.settings.notifyEvents.changelogPublished"
                    :disabled="!canManage"
                    @update:model-value="patchSettings({ notifyEvents: { changelogPublished: Boolean($event) } })"
                  />
                </div>
              </div>

              <template v-if="workspace.settings.notifyEvents.changelogPublished">
                <div class="flex flex-wrap items-center gap-1.5">
                  <span
                    v-for="chId in workspace.settings.changelogNotifyChannelIds"
                    :key="chId"
                    class="inline-flex h-7 items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium"
                    :class="!getNotifyChannelMeta(chId).isReady
                      ? 'border-amber-300/80 bg-amber-50 text-amber-950 dark:border-amber-800/70 dark:bg-amber-950/60 dark:text-amber-100'
                      : 'border-border bg-background text-foreground'"
                  >
                    <Icon v-if="getNotifyChannelMeta(chId).isPrivate" name="lucide:lock" size="12" class="shrink-0 text-muted-foreground" />
                    <span v-else class="text-muted-foreground">#</span>
                    <span>{{ getNotifyChannelMeta(chId).name }}</span>
                    <span
                      v-if="getNotifyChannelMeta(chId).isExtShared"
                      class="rounded bg-[#EBF5FB] px-1 text-[9.5px] font-semibold text-[#1264A3] dark:bg-sky-950/70 dark:text-sky-300"
                    >
                      Connect
                    </span>
                    <button
                      v-if="canManage"
                      type="button"
                      class="ml-0.5 rounded p-0.5 text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
                      @click="toggleNotifyChannel('changelogNotifyChannelIds', chId)"
                    >
                      <Icon name="lucide:x" size="12" />
                    </button>
                  </span>
                  <span v-if="!workspace.settings.changelogNotifyChannelIds.length" class="text-xs text-muted-foreground">
                    {{ t('integrations.slack.notifyPanel.noChannelSelected') }}
                  </span>
                </div>

                <div
                  v-for="priv in unreadyPrivateChannels(workspace.settings.changelogNotifyChannelIds)"
                  :key="priv.id"
                  class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-300/75 bg-amber-50 px-3 py-2 text-xs text-amber-950 dark:border-amber-800/70 dark:bg-amber-950/70 dark:text-amber-100"
                >
                  <span class="flex items-center gap-1.5">
                    <Icon name="lucide:lock" size="14" class="shrink-0" />
                    <span class="font-semibold">{{ priv.name }}</span>
                    <span>·</span>
                    <span>{{ t('integrations.slack.inboxPanel.inviteHint') }}</span>
                  </span>
                  <div class="flex items-center gap-1.5">
                    <Button variant="outline" size="sm" class="h-6 px-2 text-[11px]" @click="copyInviteCommand">
                      {{ t('integrations.slack.inboxPanel.copyInvite') }}
                    </Button>
                    <Button
                      v-if="canManage"
                      size="sm"
                      class="h-6 px-2 text-[11px]"
                      :disabled="busyChannels.has(priv.id)"
                      @click="recheckChannel(priv.id)"
                    >
                      {{ t('integrations.slack.inboxPanel.recheck') }}
                    </Button>
                  </div>
                </div>
              </template>
            </div>
          </div>
        </section>
      </div>
    </div>
  </div>
</template>
