<!--
  ToastHost: renders the shared toast stack (src/lib/toast.ts) at the
  bottom center of the app. pointer-events: none — toasts are
  confirmations, never controls. role=status announces them politely.
-->
<script setup lang="ts">
import { toasts } from '../lib/toast'
</script>

<template>
  <div v-if="toasts.length" class="toasts" role="status" aria-live="polite">
    <div v-for="t in toasts" :key="t.id" class="toast" :class="t.state" data-testid="toast">
      {{ t.msg }}
    </div>
  </div>
</template>

<style scoped>
.toasts {
  position: fixed;
  bottom: calc(22px + env(safe-area-inset-bottom));
  left: 50%;
  transform: translateX(-50%);
  z-index: 80;
  display: flex;
  flex-direction: column;
  gap: 8px;
  align-items: center;
  pointer-events: none;
}
.toast {
  background: var(--ink);
  color: var(--bg);
  padding: 9px 16px;
  border-radius: 10px;
  font-size: 13px;
  font-weight: 500;
  box-shadow: 0 8px 24px rgba(0, 0, 0, .22);
  white-space: nowrap;
  max-width: 92vw;
  overflow: hidden;
  text-overflow: ellipsis;
  animation: toastIn .28s cubic-bezier(.3, .8, .3, 1);
}
.toast.out { animation: toastOut .32s forwards; }
@keyframes toastIn { from { opacity: 0; transform: translateY(10px); } }
@keyframes toastOut { to { opacity: 0; transform: translateY(6px); } }
@media (max-width: 720px) {
  .toasts { width: calc(100% - 32px); }
  .toast { white-space: normal; text-align: center; }
}
</style>
