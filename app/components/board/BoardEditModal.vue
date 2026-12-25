<script setup lang="ts">
const open = defineModel<boolean>('open', { default: false })

const props = defineProps<{
  board?: BoardItem
}>()

const boardStore = useBoardStore()
const { t } = useI18n()
const isEdit = computed(() => !!props.board)
const formName = ref('')
const formDesc = ref('')
const formDefaultVisibility = ref<FeedbackVisibility>('public')
const submitting = ref(false)
const error = ref('')

function optionDescription(raw: string): string {
  const parts = raw.split(/\s*—\s*/)
  const desc = (parts.length > 1 ? parts.slice(1).join(' — ') : raw).trim()
  return desc ? desc.charAt(0).toUpperCase() + desc.slice(1) : ''
}

const visibilityOptions = computed(() => [
  {
    value: 'public' as const,
    icon: 'lucide:globe',
    title: t('privateFeedback.public'),
    description: optionDescription(t('privateFeedback.defaultPublicOption')),
  },
  {
    value: 'private' as const,
    icon: 'lucide:lock',
    title: t('privateFeedback.private'),
    description: optionDescription(t('privateFeedback.defaultPrivateOption')),
  },
])

const selectedOption = computed(() =>
  visibilityOptions.value.find(opt => opt.value === formDefaultVisibility.value) ?? visibilityOptions.value[0]!,
)

function syncForm(b?: BoardItem) {
  formName.value = b?.name ?? ''
  formDesc.value = b?.description ?? ''
  formDefaultVisibility.value = b?.defaultVisibility ?? 'public'
  error.value = ''
}

watch(() => props.board, syncForm, { immediate: true })

watch(open, (v) => {
  if (v) {
    syncForm(props.board)
  } else {
    error.value = ''
  }
})

async function handleSave() {
  if (!formName.value.trim()) {
    error.value = t('dashboard.boards.nameRequired')
    return
  }

  submitting.value = true
  error.value = ''

  try {
    if (isEdit.value && props.board) {
      await boardStore.updateBoard(props.board.id, {
        name: formName.value.trim(),
        description: formDesc.value.trim() || null,
        defaultVisibility: formDefaultVisibility.value,
      })
    } else {
      await boardStore.createBoard({
        name: formName.value.trim(),
        description: formDesc.value.trim() || undefined,
        defaultVisibility: formDefaultVisibility.value,
      })
    }
    open.value = false
  } catch (e: unknown) {
    error.value = (e as { data?: { message?: string } })?.data?.message || t('dashboard.boards.saveFailed')
  } finally {
    submitting.value = false
  }
}
</script>

<template>
  <Dialog v-model:open="open">
    <DialogContent
      :show-close-button="false"
      class="!max-w-[500px] !p-0 !gap-0 overflow-hidden border-border bg-card !rounded-xl"
    >
      <!-- Header -->
      <div class="flex items-center justify-between px-8 pt-8 pb-6">
        <DialogTitle class="font-heading text-xl font-bold">
          {{ isEdit ? $t('dashboard.boards.editTitle') : $t('dashboard.boards.create') }}
        </DialogTitle>
        <DialogClose class="w-8 h-8 flex items-center justify-center rounded-full hover:bg-secondary transition-colors text-muted-foreground hover:text-primary">
          <Icon name="lucide:x" size="20" />
        </DialogClose>
      </div>

      <!-- Form -->
      <div class="px-8 pb-6 space-y-5">
        <div>
          <label class="text-[11px] font-bold uppercase tracking-wider text-muted-foreground mb-2 block">
            {{ $t('dashboard.boards.nameLabel') }}
          </label>
          <input
            v-model="formName"
            class="w-full px-4 py-2.5 bg-background/60 border border-border rounded-lg text-sm font-bold focus:ring-primary focus:border-primary"
            @keydown.enter="handleSave"
          >
        </div>
        <div>
          <label class="text-[11px] font-bold uppercase tracking-wider text-muted-foreground mb-2 block">
            {{ $t('dashboard.boards.descLabel') }}
          </label>
          <textarea
            v-model="formDesc"
            class="w-full px-4 py-3 bg-background/60 border border-border rounded-lg text-sm focus:ring-primary focus:border-primary min-h-[110px] resize-y leading-relaxed"
          />
        </div>
        <div>
          <label for="board-default-visibility" class="text-[11px] font-bold uppercase tracking-wider text-muted-foreground mb-2 block">
            {{ $t('privateFeedback.defaultVisibilityLabel') }}
          </label>
          <DropdownMenu>
            <DropdownMenuTrigger as-child :disabled="submitting">
              <button
                id="board-default-visibility"
                type="button"
                :disabled="submitting"
                class="w-full h-10 px-4 bg-background/60 border border-border rounded-lg text-sm flex items-center justify-between gap-2 transition-colors hover:border-primary/40 focus:outline-none focus-visible:ring-1 focus-visible:ring-primary disabled:opacity-50"
              >
                <span class="flex items-center gap-2.5 min-w-0 truncate">
                  <Icon :name="selectedOption.icon" class="size-4 shrink-0 text-muted-foreground" />
                  <span class="font-bold text-foreground">{{ selectedOption.title }}</span>
                  <span class="text-xs font-normal text-muted-foreground truncate">— {{ selectedOption.description }}</span>
                </span>
                <Icon name="lucide:chevron-down" class="size-4 shrink-0 text-muted-foreground" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="start"
              class="w-[var(--reka-dropdown-menu-trigger-width)] max-w-[calc(100vw-2rem)] p-1"
            >
              <DropdownMenuItem
                v-for="opt in visibilityOptions"
                :key="opt.value"
                class="group flex items-center justify-between gap-2 px-3 py-2 rounded-md cursor-pointer"
                @select="formDefaultVisibility = opt.value"
              >
                <span class="flex items-center gap-2.5 min-w-0 truncate">
                  <Icon
                    :name="opt.icon"
                    class="size-4 shrink-0 text-muted-foreground group-focus:text-accent-foreground group-data-[highlighted]:text-accent-foreground"
                  />
                  <span
                    class="text-sm text-foreground group-focus:text-accent-foreground group-data-[highlighted]:text-accent-foreground"
                    :class="formDefaultVisibility === opt.value ? 'font-bold' : 'font-medium'"
                  >
                    {{ opt.title }}
                  </span>
                  <span class="text-xs font-normal text-muted-foreground truncate group-focus:text-accent-foreground/85 group-data-[highlighted]:text-accent-foreground/85">
                    — {{ opt.description }}
                  </span>
                </span>
                <Icon
                  v-if="formDefaultVisibility === opt.value"
                  name="lucide:check"
                  class="size-4 shrink-0 text-primary group-focus:text-accent-foreground group-data-[highlighted]:text-accent-foreground"
                />
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <p class="mt-2 text-xs text-muted-foreground leading-relaxed">
            {{ $t('privateFeedback.defaultVisibilityHint') }}
          </p>
        </div>
        <p v-if="error" class="text-sm text-destructive">{{ error }}</p>
      </div>

      <!-- Footer actions -->
      <div class="flex items-center justify-end gap-4 px-8 py-5 border-t border-border">
        <DialogClose class="px-5 py-2 text-sm font-heading font-semibold text-muted-foreground hover:text-foreground transition-colors">
          {{ $t('common.cancel') }}
        </DialogClose>
        <button
          class="px-6 py-2 rounded-lg bg-primary text-primary-foreground text-sm font-heading font-bold hover:opacity-90 transition-all disabled:opacity-50"
          :disabled="submitting"
          @click="handleSave"
        >
          {{ submitting ? $t('dashboard.boards.saving') : $t('dashboard.boards.saveChanges') }}
        </button>
      </div>

      <DialogDescription class="sr-only">
        {{ isEdit ? $t('dashboard.boards.editTitle') : $t('dashboard.boards.create') }}
      </DialogDescription>
    </DialogContent>
  </Dialog>
</template>
