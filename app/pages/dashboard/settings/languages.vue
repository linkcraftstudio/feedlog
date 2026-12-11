<script setup lang="ts">
import { authClient } from '~/lib/auth-client'
import { mergeMultilingualMetadata, type ResolvedMultilingualConfig } from '#layers/feedlog/shared/utils/multilingual'
import type { OrgMetadataInput } from '#layers/feedlog/shared/utils/branding'

definePageMeta({ layout: 'dashboard', middleware: ['admin'] })

const { t } = useI18n()
const ctx = useOrgContext()
const orgId = computed(() => ctx.value.orgId)
const isOwner = computed(() => ctx.value.role === 'owner')

interface OrgRow {
  id: string
  name: string
  slug: string
  logo: string | null
  metadata: OrgMetadataInput
}

const org = ref<OrgRow | null>(null)
const loading = ref(true)

async function loadOrg() {
  if (!ctx.value.role) return
  loading.value = true
  try {
    const res = await authClient.organization.getFullOrganization({ query: { organizationId: orgId.value } })
    org.value = (res as { data?: OrgRow }).data ?? null
  } finally {
    loading.value = false
  }
}

function applySaved(config: ResolvedMultilingualConfig) {
  if (org.value) org.value = { ...org.value, metadata: mergeMultilingualMetadata(org.value.metadata, config) }
}

watch([orgId, () => ctx.value.role], ([, role]) => {
  if (role && import.meta.client) void loadOrg()
}, { immediate: true })

useHead({ title: () => t('settings.languages.title') })
</script>

<template>
  <div class="flex flex-col h-full">
    <header class="h-16 px-6 border-b border-border flex items-center shrink-0 bg-card">
      <div>
        <h2 class="font-heading text-lg font-bold">{{ $t('settings.languages.title') }}</h2>
        <p class="text-xs text-muted-foreground">{{ $t('settings.languages.subtitle') }}</p>
      </div>
    </header>

    <div class="flex-1 overflow-y-auto">
      <div class="max-w-4xl mx-auto px-4 sm:px-6 py-8 space-y-8">
        <template v-if="loading">
          <p class="text-sm text-muted-foreground">{{ $t('settings.loading') }}</p>
        </template>
        <template v-else-if="org">
          <OrgLanguagesSection :org="org" :is-owner="isOwner" @saved="applySaved" />
        </template>
      </div>
    </div>
  </div>
</template>
