<script setup>
import { formatCompactCount, formatTokens } from '../lib/projectUtils.js';

defineProps({
  value: [Number, String],
  compact: { type: Boolean, default: true },
});
</script>

<template>
  <span v-if="compact && value >= 1000" :title="formatTokens(value)">{{ formatCompactCount(value) }}</span>
  <template v-else>{{ formatTokens(value) }}</template>
</template>
