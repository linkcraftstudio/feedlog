<script setup lang="ts">
import { toast } from 'vue-sonner'

definePageMeta({
  layout: 'dashboard',
  middleware: 'admin',
})

interface SlackWorkspaceSummary {
  id: string
  teamId: string
  teamName: string
  status: 'active' | 'error' | 'revoked'
  statusReason: string | null
  hasWarning: boolean
  activeInboxChannelsCount: number
  connectedAt: string
}

interface IntegrationsResponse {
  canManage: boolean
  slackConfigured: boolean
  slackWorkspaces: SlackWorkspaceSummary[]
}

const { t, locale } = useI18n()
const localePath = useLocalePath()
const route = useRoute()

const { data, pending } = await useFetch<IntegrationsResponse>('/api/admin/integrations', {
  key: 'dashboard-integrations',
})

const canManage = computed(() => data.value?.canManage ?? false)
const slackConfigured = computed(() => data.value?.slackConfigured ?? true)
const workspaces = computed(() => data.value?.slackWorkspaces ?? [])
const expanded = ref(true)

const oauthStartUrl = computed(() => {
  const prefix = locale.value && locale.value !== 'en' ? `/${locale.value}` : ''
  const qs = prefix ? `?localePrefix=${encodeURIComponent(prefix)}` : ''
  return `/api/admin/integrations/slack/oauth/start${qs}`
})

function formatDate(iso: string) {
  try {
    return new Intl.DateTimeFormat(locale.value, { year: 'numeric', month: 'short', day: 'numeric' }).format(new Date(iso))
  } catch {
    return iso.slice(0, 10)
  }
}

onMounted(async () => {
  const err = typeof route.query.slack_error === 'string' ? route.query.slack_error : ''
  if (err) {
    await nextTick()
    await new Promise(resolve => setTimeout(resolve, 50))
    if (err === 'forbidden') {
      toast.error(t('dashboard.accessDenied'), {
        id: 'dashboard-access-denied',
        description: t('dashboard.requestAccess'),
        duration: 5000,
      })
    } else {
      const key = ['invalid_state', 'workspace_in_use', 'access_denied'].includes(err)
        ? `integrations.slack.oauthErrors.${err}`
        : 'integrations.slack.oauthErrors.default'
      toast.error(t(key, { code: err }), { duration: 5000 })
    }
    void navigateTo({ path: route.path, query: {} }, { replace: true })
  }
})
</script>

<template>
  <div class="flex h-full min-h-0 flex-col bg-background">
    <header class="dashboard-panel-page-header">
      <div class="min-w-0 flex-1">
        <h1 class="font-heading text-base font-bold">{{ t('integrations.title') }}</h1>
        <p class="text-xs text-muted-foreground">{{ t('integrations.subtitle') }}</p>
      </div>
    </header>

    <div class="min-h-0 flex-1 overflow-y-auto">
      <div class="dashboard-panel-container dashboard-panel-stack">
        <div
          v-if="!pending && !canManage"
          class="dashboard-panel dashboard-panel-row flex items-start gap-3 border-amber-300/70 bg-amber-50/70 text-amber-950 dark:border-amber-800/70 dark:bg-amber-950/40 dark:text-amber-100"
        >
          <Icon name="lucide:eye" size="16" class="mt-0.5 shrink-0" />
          <div class="min-w-0">
            <p class="text-xs font-semibold">{{ t('integrations.readOnlyTitle') }}</p>
            <p class="mt-0.5 text-xs opacity-85">{{ t('integrations.readOnlyDesc') }}</p>
          </div>
        </div>

        <section class="dashboard-panel overflow-hidden" data-testid="integrations-slack-panel">
          <div class="dashboard-panel-header flex flex-wrap items-center justify-between gap-3">
            <button
              type="button"
              class="flex min-w-0 flex-1 items-center gap-3 text-left outline-none"
              :disabled="!workspaces.length"
              @click="workspaces.length && (expanded = !expanded)"
            >
              <div class="grid size-10 shrink-0 place-items-center rounded-xl border border-border bg-background">
                <SlackLogo class="size-5" />
              </div>
              <div class="min-w-0 flex-1">
                <div class="flex flex-wrap items-center gap-2">
                  <h2 class="font-heading text-sm font-bold text-foreground">{{ t('integrations.slack.name') }}</h2>
                  <Badge v-if="workspaces.length" variant="secondary" class="text-[11px] font-medium">
                    {{ t('integrations.slack.workspacesCount', { count: workspaces.length }, workspaces.length) }}
                  </Badge>
                </div>
                <p class="mt-0.5 text-xs text-muted-foreground">{{ t('integrations.slack.subtitle') }}</p>
              </div>
              <Icon
                v-if="workspaces.length"
                name="lucide:chevron-down"
                size="16"
                class="shrink-0 text-muted-foreground transition-transform"
                :class="expanded ? 'rotate-180' : ''"
              />
            </button>

            <div class="flex shrink-0 items-center gap-2">
              <Button
                v-if="canManage && slackConfigured"
                as="a"
                :href="oauthStartUrl"
                :variant="workspaces.length ? 'outline' : 'default'"
                size="sm"
                class="gap-1.5"
                data-testid="slack-connect-btn"
              >
                <Icon :name="workspaces.length ? 'lucide:plus' : 'lucide:plug'" size="14" />
                {{ workspaces.length ? t('integrations.slack.add') : t('integrations.slack.connect') }}
              </Button>
              <span v-else-if="canManage && !slackConfigured" class="text-xs text-muted-foreground">
                {{ t('integrations.slack.notConfigured') }}
              </span>
            </div>
          </div>

          <div v-if="pending" class="dashboard-panel-body flex items-center justify-center border-t border-border">
            <Icon name="lucide:loader-2" size="20" class="animate-spin text-muted-foreground" />
          </div>

          <div v-else-if="workspaces.length && expanded" class="divide-y divide-border border-t border-border">
            <div
              v-for="ws in workspaces"
              :key="ws.id"
              class="dashboard-panel-row flex flex-wrap items-center justify-between gap-3 transition-colors hover:bg-secondary/30"
              :data-testid="`slack-workspace-row-${ws.teamId}`"
            >
              <div class="min-w-0 flex-1">
                <div class="flex flex-wrap items-center gap-2">
                  <span class="truncate text-sm font-semibold text-foreground">{{ ws.teamName }}</span>
                  <span
                    class="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium"
                    :class="ws.status === 'error'
                      ? 'bg-destructive/10 text-destructive'
                      : ws.hasWarning
                        ? 'bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-200'
                        : 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200'"
                  >
                    <span
                      class="size-1.5 rounded-full"
                      :class="ws.status === 'error'
                        ? 'bg-destructive'
                        : ws.hasWarning
                          ? 'bg-amber-500'
                          : 'bg-emerald-500'"
                    />
                    {{ ws.status === 'error' || ws.hasWarning ? t('integrations.slack.statusWarning') : t('integrations.slack.statusConnected') }}
                  </span>
                </div>
                <p class="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
                  <span>{{ t('integrations.slack.connectedOn', { date: formatDate(ws.connectedAt) }) }}</span>
                  <span aria-hidden="true">·</span>
                  <span>{{ t('integrations.slack.channelsMounted', { count: ws.activeInboxChannelsCount }, ws.activeInboxChannelsCount) }}</span>
                </p>
              </div>
              <Button
                as-child
                variant="outline"
                size="sm"
                class="shrink-0"
              >
                <NuxtLink :to="localePath(`/dashboard/integrations/slack/${ws.id}`)">
                  {{ t('integrations.slack.manage') }}
                </NuxtLink>
              </Button>
            </div>
          </div>
        </section>
      </div>
    </div>
  </div>
</template>
