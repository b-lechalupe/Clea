// Reactive CSS media query.
//
// lets a template render the *right* variant of a UI (mobile vs desktop)
// instead of mounting both and hiding one with CSS. The returned ref
// updates live when the query stops/matches (rotation, resize).
//
// Usage:
//   const isMobile = useMediaQuery('(max-width: 720px)')
//   <div v-if="isMobile">…</div><div v-else>…</div>

import { onBeforeUnmount, onMounted, ref, type Ref } from 'vue'

export function useMediaQuery(query: string): Ref<boolean> {
  const matches = ref(false)
  let mql: MediaQueryList | null = null
  let onChange: ((e: MediaQueryListEvent) => void) | null = null

  onMounted(() => {
    mql = window.matchMedia(query)
    matches.value = mql.matches
    onChange = (e) => {
      matches.value = e.matches
    }
    mql.addEventListener('change', onChange)
  })

  onBeforeUnmount(() => {
    if (mql && onChange) mql.removeEventListener('change', onChange)
  })

  return matches
}

/**
 * Same reactive query, but initialized synchronously at call time
 * (and listening immediately) — for preferences that must be applied
 * before first paint, e.g. the OS theme at boot. Call it from setup.
 */
export function useMediaQuerySync(query: string): Ref<boolean> {
  const mql = window.matchMedia(query)
  const matches = ref(mql.matches)
  const onChange = (e: MediaQueryListEvent) => {
    matches.value = e.matches
  }
  mql.addEventListener('change', onChange)
  onBeforeUnmount(() => mql.removeEventListener('change', onChange))
  return matches
}
