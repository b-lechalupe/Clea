<!--
  Menu: the app's one menu primitive — one menu, two forms (v1 redesign).

  Why custom? Native <select> menus are drawn by the operating system
  and cannot be styled — they would break the app's visual language.
  This primitive owns only *positioning and dismissal*; the panel
  content is a slot, so any component (ModelList today, future options
  tomorrow) can be plugged in.

  Behavior:
  - clicking the trigger slot toggles the panel
  - desktop: a fixed bubble (mockup .pop) teleported to body and placed
    from the trigger's getBoundingClientRect() — below when it fits, above
    when it does not, kept 8px inside the screen; the page never moves.
    A choice field passes `align="right"` + `match-width` so the bubble
    lines up with the field and is never narrower than it (the mockup's
    `openPick`, settings)
  - under 720px the panel becomes the house bottom sheet over its scrim
    (same .modal-scrim as ModalDialog)
  - focus enters the panel on open; Escape closes and gives focus back
    to the trigger; outside tap/click and container scroll close it
  - arrow keys / Home / End move between items, like a native menu
-->
<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { openLayer, closeLayer } from '../lib/backStack'
import { useMediaQuery } from '../lib/useMediaQuery'

const props = withDefaults(
  defineProps<{
    /** v-model: is the panel open? */
    modelValue: boolean
    /** Accessible name of the menu (also the mobile sheet's heading). */
    label?: string
    /** Align the panel's left or right edge with the trigger's. */
    align?: 'left' | 'right'
    /** At least as wide as the trigger (≥ 220px): a field's list is never
     *  narrower than the field it opens from. */
    matchWidth?: boolean
  }>(),
  { align: 'left', matchWidth: false },
)

const emit = defineEmits<{ (e: 'update:modelValue', open: boolean): void }>()

const isMobile = useMediaQuery('(max-width: 720px)')
const root = ref<HTMLElement | null>(null)
const trigger = ref<HTMLElement | null>(null)
const panelRef = ref<HTMLElement | null>(null)
const popStyle = ref<Record<string, string>>({})

function toggle(): void {
  emit('update:modelValue', !props.modelValue)
}

function close(): void {
  if (props.modelValue) emit('update:modelValue', false)
}

function refocusTrigger(): void {
  trigger.value?.querySelector<HTMLElement>('button, [tabindex]')?.focus()
}

/** Close when the pointer lands outside trigger and panel (capture
 *  phase, so we see the tap before anything else reacts to it). */
function onPointerDown(e: PointerEvent): void {
  if (!props.modelValue) return
  const t = e.target as Node
  if (root.value?.contains(t)) return
  if (panelRef.value?.contains(t)) return
  close()
}

function onKeydown(e: KeyboardEvent): void {
  if (e.key === 'Escape') {
    // Only the open menu reacts: every Menu instance listens on
    // document, and a closed one must not steal the refocus.
    if (!props.modelValue) return
    close()
    refocusTrigger()
    return
  }
  // Arrow-key navigation between items (a native-menu contract; the
  // trigger's own keys — Enter/Space — toggle, not rove).
  if (!props.modelValue) return
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return
  if (!panelRef.value) return
  const items = [...panelRef.value.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]
  if (!items.length) return
  const i = items.indexOf(document.activeElement as HTMLButtonElement)
  const next =
    e.key === 'Home' ? 0
    : e.key === 'End' ? items.length - 1
    : (i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length
  e.preventDefault()
  items[next].focus()
}

// The first item (or the checked one) receives focus on open — keyboard
// users land somewhere sensible, and a focus ring shows the menu opened.
// Opening can itself fire one scroll (layout shift), so scroll-close
// ignores the first 200 ms; scrolling INSIDE the panel (long lists)
// never closes it.
// Phone Back: one history entry while open; Back runs the menu's normal
// close path (same as its own Escape / outside tap).
let backToken = -1
watch(
  () => props.modelValue,
  (open) => {
    if (open) backToken = openLayer(() => close())
    else if (backToken >= 0) { closeLayer(backToken); backToken = -1 }
  },
  // sync: a menu item that closes the menu and opens a dialog in the same
  // handler must close FIRST; the default (pre) flush orders watcher jobs
  // by component uid (parents first), which would invert that.
  { flush: 'sync' },
)

/** Where the bubble goes (mockup `openPick`, settings): below when it
 *  fits, above when it does not, the chosen edge on the trigger's edge,
 *  8 px inside the window, never over the trigger. A field's list (`align`
 *  + `matchWidth`) is at least as wide as the field and never taller than
 *  the room left, or it opens off screen. The styles set here only
 *  render on the next tick, so the final width and height are computed
 *  from the natural size, not measured again. */
function place(): void {
  const t = trigger.value
  const p = panelRef.value
  if (!t || !p || isMobile.value) return
  const style: Record<string, string> = {}
  const r = t.getBoundingClientRect()
  // min-width, not width: it wins over the panel's max-width, so the
  // bubble is exactly this wide however long the rows are.
  if (props.matchWidth) style.minWidth = `${Math.max(r.width, 220)}px`
  // The panel is still at its natural size here (popStyle renders on the
  // next tick): its real width is the wider of that and the min-width.
  const w = Math.max(p.offsetWidth, style.minWidth ? Number.parseFloat(style.minWidth) : 0)
  const h0 = p.offsetHeight
  const down = r.bottom + 4 + h0 < innerHeight - 8 || r.top < innerHeight - r.bottom
  const h = Math.min(h0, Math.max(160, (down ? innerHeight - r.bottom : r.top) - 14))
  if (h < h0) style.maxHeight = `${h}px`
  style.top = `${down ? r.bottom + 4 : r.top - h - 4}px`
  style.left = `${Math.max(8, Math.min(props.align === 'right' ? r.right - w : r.left, innerWidth - w - 8))}px`
  popStyle.value = style
}

let openedAt = 0
let triggerObs: ResizeObserver | null = null
function stopTriggerWatch(): void {
  triggerObs?.disconnect()
  triggerObs = null
}
watch(
  () => props.modelValue,
  (open) => {
    if (!open) { stopTriggerWatch(); return }
    openedAt = Date.now()
    nextTick(() => {
      place()
      // The trigger's rect can still settle after opening (fonts, a
      // drawer sliding in): the panel was placed from that rect, so
      // re-place whenever it changes while the panel is open.
      if (trigger.value && !triggerObs) {
        triggerObs = new ResizeObserver(() => { if (props.modelValue) place() })
        triggerObs.observe(trigger.value)
      }
      if (!panelRef.value) return
      const items = [...panelRef.value.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]
      if (!items.length) return
      // preventScroll: focusing the checked row must not scroll the
      // panel to it — the search field at the top would leave the screen.
      ;(items.find((b) => b.getAttribute('aria-checked') === 'true') ?? items[0]).focus({ preventScroll: true })
    })
  },
  { immediate: true },
)
function onScroll(e: Event): void {
  if (!props.modelValue) return
  if (Date.now() - openedAt < 200) return
  const t = e.target as Node | null
  if (t && (root.value?.contains(t) || panelRef.value?.contains(t))) return
  close()
}

onMounted(() => {
  document.addEventListener('pointerdown', onPointerDown, true)
  document.addEventListener('keydown', onKeydown)
  document.addEventListener('scroll', onScroll, true)
})
onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', onPointerDown, true)
  document.removeEventListener('keydown', onKeydown)
  document.removeEventListener('scroll', onScroll, true)
  if (backToken >= 0) closeLayer(backToken) // unmounted while still open
  stopTriggerWatch()
})
</script>

<template>
  <div
    ref="root"
    class="menu"
    :class="{ open: modelValue }"
    :aria-haspopup="'menu'"
    :aria-expanded="modelValue"
  >
    <div ref="trigger" class="menu-trigger" @click="toggle">
      <slot name="trigger" />
    </div>
  </div>
  <!-- Desktop: the fixed bubble over a pointer-events-none placeholder
       (mockup .pop, no scrim). Mobile: the house bottom sheet (same
       .modal-scrim as ModalDialog). -->
  <Teleport to="body">
    <div v-if="modelValue" :class="isMobile ? 'modal-scrim' : 'menu-pop'">
      <div
        ref="panelRef"
        class="menu-panel"
        :class="{ sheet: isMobile }"
        :style="isMobile ? undefined : popStyle"
        role="menu"
        :aria-label="label"
        :aria-modal="isMobile || undefined"
      >
        <h3 v-if="label" class="menu-head" tabindex="-1">{{ label }}</h3>
        <slot />
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.menu-trigger { display: inline-flex; align-items: center; }
/* Mobile: the house bottom sheet (same patterns as ModalDialog). */
.menu-panel.sheet {
  position: static;
  width: 100%;
  max-width: none;
  max-height: min(80dvh, 640px);
  overflow-y: auto;
  overscroll-behavior: contain;
  background: var(--sheet);
  border: 0;
  box-shadow: none;
  border-radius: 20px 20px 0 0;
  padding: 18px 12px calc(14px + env(safe-area-inset-bottom));
  animation: sheetRise .26s cubic-bezier(.3, .8, .3, 1);
}
</style>
