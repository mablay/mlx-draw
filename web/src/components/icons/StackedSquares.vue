<!--
  StackedSquares.vue — the app icon's three squares as an outline icon: its
  proportions and overlap, on the icon set's 24-unit grid. The squares behind
  show only what the ones in front leave uncovered. Stroke width and class
  fall through to the svg.
-->
<template>
  <svg
    :width="size"
    :height="size"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-linecap="round"
    stroke-linejoin="round"
  >
    <rect x="10" y="2" width="12" height="12" rx="2" />
    <path d="M10 6H8a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2v-2" />
    <path d="M6 10H4a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2v-2" />
  </svg>
</template>

<script setup lang="ts">
defineProps<{ size: number }>()
</script>
