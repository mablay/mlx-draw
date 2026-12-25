<!--
  AppIcon.vue — the one way to draw an icon, per @doc docs/frontend/iconography.md#sizes-and-states.

  Resolves a semantic name from the icon vocabulary and draws it with the
  shared stroke width in the surrounding text colour, so hover, active and
  disabled states are plain CSS colour changes on the parent. Decorative by
  default; the button that holds it carries the accessible label.
-->
<template>
  <component
    :is="ICONS[name]"
    :size="size"
    :stroke-width="STROKE_WIDTH"
    :class="['app-icon', { spin }]"
    aria-hidden="true"
  />
</template>

<script setup lang="ts">
import { ICONS, type IconName } from './iconRegistry'

/** One stroke weight for every icon keeps the set visually uniform. */
const STROKE_WIDTH = 2

withDefaults(defineProps<{ name: IconName; size?: number; spin?: boolean }>(), {
  size: 18,
  spin: false,
})
</script>

<style scoped>
.app-icon {
  display: block;
  flex: none;
}
.spin {
  animation: app-icon-spin 1s linear infinite;
}
@keyframes app-icon-spin {
  to {
    transform: rotate(360deg);
  }
}
</style>
