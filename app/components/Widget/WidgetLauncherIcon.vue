<script setup lang="ts">
withDefaults(defineProps<{
  open?: boolean
  size?: number
}>(), {
  open: false,
  size: 26,
})
</script>

<template>
  <span
    class="relative inline-grid place-items-center shrink-0 pointer-events-none"
    :style="{ width: `${size}px`, height: `${size}px` }"
    aria-hidden="true"
  >
    <svg
      viewBox="0 0 24 24"
      fill="currentColor"
      class="col-start-1 row-start-1 size-full transition-[opacity,transform] duration-200 ease-out motion-reduce:transition-none"
      :class="open ? 'opacity-0 scale-[0.65]' : 'opacity-100 scale-100'"
    >
      <path
        fill-rule="evenodd"
        d="M 7.2,2.6 H 16.8 C 19.78,2.6 22.2,5.02 22.2,8.0 V 13.2 C 22.2,16.18 19.78,18.6 16.8,18.6 H 9.5 L 5.05,21.58 C 4.4,22.02 3.55,21.56 3.55,20.78 V 17.18 A 5.4,5.4 0 0 1 1.8,13.2 V 8.0 C 1.8,5.02 4.22,2.6 7.2,2.6 Z M 17.60,12.57 A 9.10,9.10 0 0 1 6.40,12.57 A 0.90,0.90 0 0 1 7.51,11.15 A 7.30,7.30 0 0 0 16.49,11.15 A 0.90,0.90 0 0 1 17.60,12.57 Z"
      />
    </svg>
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2.4"
      stroke-linecap="round"
      stroke-linejoin="round"
      class="col-start-1 row-start-1 size-full transition-[opacity,transform] duration-200 ease-out motion-reduce:transition-none"
      :class="open ? 'opacity-100 scale-100' : 'opacity-0 scale-[0.65]'"
    >
      <path d="m6 9 6 6 6-6" />
    </svg>
  </span>
</template>
