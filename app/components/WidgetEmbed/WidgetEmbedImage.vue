<script setup lang="ts">
import { resolveAttachmentUrl } from '#layers/feedlog/app/utils/attachment'

const props = defineProps<{ storageKey: string }>()
const src = computed(() => resolveAttachmentUrl(props.storageKey))
// Preview in place: in app webviews target=_blank navigates the frame itself.
const viewing = ref(false)
</script>

<template>
  <button v-if="src" type="button" class="block" @click="viewing = true">
    <img :src="src" :alt="$t('widget.attachedImage')" class="max-h-48 max-w-full rounded-lg object-contain" >
  </button>
  <span v-else class="text-xs text-muted-foreground">{{ $t('widget.attachedImage') }}</span>
  <Teleport v-if="viewing" to="body">
    <div class="fixed inset-0 z-50 grid place-items-center bg-black/85 p-4" role="dialog" @click="viewing = false">
      <img :src="src" :alt="$t('widget.attachedImage')" class="max-h-full max-w-full object-contain" >
    </div>
  </Teleport>
</template>
