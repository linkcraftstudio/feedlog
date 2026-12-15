<script setup lang="ts">
import { AGENT_INSTRUCTION_MAX_LENGTH } from '#layers/feedlog/shared/constants/agent-settings'

const props = defineProps<{
  initial?: string
  editing?: boolean
}>()
const emit = defineEmits<{ submit: [content: string] }>()
const open = defineModel<boolean>('open', { required: true })

const content = ref('')
const field = ref<HTMLTextAreaElement | null>(null)

watch(open, (isOpen) => {
  if (isOpen) {
    content.value = props.initial ?? ''
    nextTick(() => field.value?.focus())
  }
})

const trimmed = computed(() => content.value.trim())
const tooLong = computed(() => trimmed.value.length > AGENT_INSTRUCTION_MAX_LENGTH)
const canSubmit = computed(() => trimmed.value.length > 0 && !tooLong.value)

function submit() {
  if (!canSubmit.value) return
  emit('submit', trimmed.value)
  open.value = false
}
</script>

<template>
  <Dialog v-model:open="open">
    <DialogContent class="sm:max-w-lg">
      <DialogHeader>
        <DialogTitle class="font-heading">
          {{ editing ? $t('settings.widget.editInstruction') : $t('settings.widget.addInstruction') }}
        </DialogTitle>
        <DialogDescription class="sr-only">
          {{ $t('settings.widget.instructionHint') }}
        </DialogDescription>
      </DialogHeader>

      <div>
        <label for="widget-instruction-input" class="text-[11px] font-bold uppercase tracking-wider text-muted-foreground">
          {{ $t('settings.widget.instructionLabel') }}
        </label>
        <textarea
          id="widget-instruction-input"
          ref="field"
          v-model="content"
          rows="6"
          :placeholder="$t('settings.widget.instructionPlaceholder')"
          class="mt-2 w-full min-h-[148px] px-3.5 py-2.5 rounded-lg border border-border bg-background text-sm leading-relaxed resize-y focus:outline-none focus:border-primary transition-colors"
          @keydown.meta.enter="submit"
        />
        <div class="flex items-start justify-between gap-3 mt-1.5">
          <p class="text-[11px] text-muted-foreground leading-snug">
            {{ $t('settings.widget.instructionHint') }}
          </p>
          <span
            class="text-[11px] tabular-nums shrink-0"
            :class="tooLong ? 'text-red-600 font-semibold' : 'text-muted-foreground'"
          >{{ trimmed.length }}/{{ AGENT_INSTRUCTION_MAX_LENGTH }}</span>
        </div>
      </div>

      <DialogFooter>
        <button
          type="button"
          class="h-9 px-4 rounded-lg border border-border bg-background text-xs font-semibold hover:bg-secondary transition-colors"
          @click="open = false"
        >
          {{ $t('settings.widget.cancel') }}
        </button>
        <button
          type="button"
          :disabled="!canSubmit"
          class="h-9 px-4 rounded-lg bg-primary text-primary-foreground text-xs font-heading font-bold hover:opacity-90 disabled:opacity-40 disabled:cursor-not-allowed transition-all"
          @click="submit"
        >
          {{ $t('settings.widget.done') }}
        </button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
