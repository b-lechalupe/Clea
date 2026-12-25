// Toast (v1 redesign e2e/mockups): short confirmations, one
// shared stack for the whole app. Module singleton so any store or
// component can fire a toast; <ToastHost/> renders it once in App.vue.
//
// Lifecycle (mockup): fade in, 2600 ms, fade out (320 ms), removed.
import { ref, type Ref } from 'vue'

export interface Toast {
  id: number
  msg: string
  state: 'in' | 'out'
}

export const toasts: Ref<Toast[]> = ref([])

const SHOW_MS = 2600
const OUT_MS = 320

let n = 0

export function toast(msg: string): void {
  toasts.value.push({ id: ++n, msg, state: 'in' })
  setTimeout(() => dismissToast(n), SHOW_MS)
}

function dismissToast(id: number): void {
  const t = toasts.value.find((x) => x.id === id)
  if (!t || t.state === 'out') return
  t.state = 'out'
  setTimeout(() => {
    toasts.value = toasts.value.filter((x) => x.id !== id)
  }, OUT_MS)
}
