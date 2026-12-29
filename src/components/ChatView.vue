<!--
  ChatView: the main column (v1 bars, e2e/mockups/bars.html).

  Topbar: [panel button, only when the sidebar is hidden] then the context
  button — the conversation title over the project name — opening the menu
  with the conversation actions (rename / delete, or save / delete for a
  confidential one) and the project actions (settings, switch project). A
  spacer, then the wiki button (the notes button left the sidebar), the
  theme toggle, and a "+" new conversation when the sidebar is hidden
  (gone under 360px).

  Body: either the empty state (a random greeting) or the message list:
   - user messages: right-aligned bubbles, editable while not streaming
   - assistant messages: Clea's star logo + markdown; while reasoning
     tokens are the only thing arriving, a dots "Thinking…" indicator
     shows; once the answer starts, the reasoning folds into a text
     toggle (HIDDEN by default); per-message actions (copy, regenerate)
     appear on hover of the last finished answer.

  Composer: a card with a borderless auto-growing textarea, the model
  button (it moved here from the topbar on every screen size) and a round
  send/stop.

  Confidential chats are visually unmistakable: the domino mask in
  the title ("Confidential") AND a persistent strip above the composer.
  Leaving one asks (the guard lives in ChatLayout).
-->
<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, onUpdated, ref, watch } from 'vue'
import { t, tf, locale } from '../lib/i18n'
import { modelName, supportsImages } from '../lib/llm'
import { rasterizeSvg } from '../lib/svg-raster'
import { useChatStore, type UiMessage } from '../stores/chat'
import { useProjectsStore } from '../stores/projects'
import { toast } from '../lib/toast'
import { useMediaQuery, useMediaQuerySync } from '../lib/useMediaQuery'
import { theme } from '../lib/theme'
import { brandUrl } from '../lib/brand'
import { createCleaMotion, type CleaMotion } from '../lib/clea-motion'
import CleaQuill from './CleaQuill.vue'
import FoldableLine from './FoldableLine.vue'
import type { ConversationRow } from '../lib/db'
import MarkdownView from './MarkdownView.vue'
import ModalDialog from './ModalDialog.vue'
import Menu from './Menu.vue'
import ModelList from './ModelList.vue'
import ProjectIcon from './ProjectIcon.vue'
import Icon from './Icon.vue'

const props = defineProps<{
  /** Desktop: dark theme active (for the toggle icon). */
  isDark: boolean
  /** The sidebar is hidden: the topbar shows its two extra buttons. */
  sideHidden: boolean
  /** The app settings screen is on top (we are hidden): ignore global keys,
   *  the screen above owns them. */
  inert?: boolean
}>()

const emit = defineEmits<{
  (e: 'toggle-side'): void
  (e: 'toggle-theme'): void
  (e: 'open-settings'): void
  (e: 'open-wiki', id?: string): void
  (e: 'new-conv'): void
  (e: 'save-conv'): void
  (e: 'rename-conv', conv: ConversationRow): void
  (e: 'delete-conv', id: string): void
  (e: 'project-settings'): void
  (e: 'switch-project'): void
}>()

const store = useChatStore()
const projects = useProjectsStore()
const conv = computed(() => store.activeConversation)

// The compaction mark for the current conversation — a chip like the
// reasoning mark, derived from the checkpoint of the SHOWN path or
// the in-flight state (running). It is never stored in message content.
// A branch forked inside a compressed region shows no chip: its path has
// no checkpoint (store.shownCheckpoint), and nothing is deleted for it.
const compactionMark = computed<'running' | 'done' | null>(() => {
  const comp = store.compression
  if (comp && comp.convId === conv.value?.id && comp.status === 'running') return 'running'
  if (store.shownCheckpoint) return 'done'
  return null
})
// Where the DONE chip sits: right after the answer that TRIGGERED the
// compaction (the checkpoint's `atMid`). A branch that forked
// between the anchor and `atMid` still uses that checkpoint — the anchor is
// then the fallback. -1 = fall back to the tail: not found, or still
// RUNNING (the running chip belongs at the tail, where the
// compression was triggered and where the user is looking).
const compactionIndex = computed(() => {
  const cp = store.shownCheckpoint
  if (compactionMark.value !== 'done' || !cp) return -1
  const at = store.messages.findIndex((m) => m.mid === cp.atMid)
  return at === -1 ? store.messages.findIndex((m) => m.mid === cp.anchor) : at
})
const checkpointText = computed(() => store.shownCheckpoint?.text ?? '')
// The active conversation is compressing — sending is refused here
// (the store refuses it too), and the composer says why.
const compressing = computed(() => compactionMark.value === 'running')
const compactionFailed = computed(() => store.compression?.status === 'failed')
// The tools-off notice is dismissible per session; a new demotion
// (another 4xx on `tools`) re-shows it.
const toolsNoticeHidden = ref(false)
watch(
  () => store.toolsOffCount,
  (n, old) => {
    if (n > (old ?? 0)) toolsNoticeHidden.value = false
  },
)
// The chat never said which project it was in.
const projectName = computed(() => projects.active?.name ?? t('app.name'))

// --- composer -------------------------------------------------------------

// One draft per conversation, kept in the store (in memory only):
// this component unmounts while the wiki is open, and the draft must
// survive that. Conversations carry their uid from creation, so the
// active id is the key ('new' covers the instant it is null).
// The ref is the DOM source of truth; the store is the durable lane.
const draft = ref(store.drafts[store.activeId ?? 'new'] ?? '')
const draftKey = () => store.activeId ?? 'new'
watch(draft, (v) => { store.drafts[draftKey()] = v })
watch(
  () => store.activeId,
  (newId, oldId) => {
    if (oldId != null) store.drafts[oldId] = draft.value // keep what was typed there
    const incoming = store.drafts[newId ?? 'new'] ?? ''
    // Into an existing conversation: its own draft, or empty. Into a FRESH
    // one (the one a delete or project switch opens): keep the text being
    // typed, it is addressed to the conversation now on screen.
    const fresh = newId != null && !store.contentIds.has(newId)
    if (incoming !== '') draft.value = incoming
    else if (!fresh) draft.value = ''
  },
)
const ta = ref<HTMLTextAreaElement | null>(null)
const scrollBox = ref<HTMLElement | null>(null)

// --- image attachments -------------------------------------------------------

/** One attachment waiting in the composer. SVGs arrive already rasterized
 *  to PNG, so a name and a data URL are all there is to know. */
type PendingAttach = { name: string; src: string }

/** The files waiting in the composer, in the order they were added. */
const pending = ref<PendingAttach[]>([])
const attachInput = ref<HTMLInputElement | null>(null)
/** True while files are dragged over the composer zone. */
const dragging = ref(false)
let dragDepth = 0

/** The model in use, as the model menu sees it — the same lookup as the label. */
const currentModel = computed(() => store.models.find((x) => x.id === conv.value?.model))
/** The endpoint reports image input. A missing hint is never support. */
const modelCanAttach = computed(() => !!currentModel.value && supportsImages(currentModel.value))
/** The `+` only ever offers what the endpoint can take, never mid-stream. */
const canAttach = computed(() => modelCanAttach.value && !store.isStreaming)

const IMG_EXT = /\.(png|jpe?g|gif|webp|bmp|svg|avif|ico|tiff?)$/i

function isSvgFile(f: File): boolean {
  return f.type === 'image/svg+xml' || /\.svg$/i.test(f.name)
}

/** An image the composer accepts: image/*, an empty type with an image
 *  extension (some file managers paste those), nothing else. */
function isImageFile(f: File): boolean {
  return f.type.startsWith('image/') || (f.type === '' && IMG_EXT.test(f.name))
}

function readAsText(f: File): Promise<string> {
  return new Promise((resolve) => {
    const r = new FileReader()
    r.onload = () => resolve(String(r.result ?? ''))
    r.onerror = () => resolve('')
    r.readAsText(f)
  })
}

function readAsDataURL(f: File): Promise<string> {
  return new Promise((resolve) => {
    const r = new FileReader()
    r.onload = () => resolve(String(r.result ?? ''))
    r.onerror = () => resolve('')
    r.readAsDataURL(f)
  })
}

async function addFile(f: File): Promise<void> {
  if (isSvgFile(f)) {
    // SVG becomes a PNG at intake (rasterizeSvg) and rides the same
    // image_url path from here on. An SVG that will not rasterize is
    // dropped, and the user is told why.
    try {
      const src = await rasterizeSvg(await readAsText(f))
      pending.value.push({ name: f.name, src })
    } catch {
      toast(t('chat.svgUnreadable'))
    }
    return
  }
  pending.value.push({ name: f.name, src: await readAsDataURL(f) })
}

function addFiles(files: File[]): void {
  for (const f of files) if (isImageFile(f)) void addFile(f)
}

function onAttachChange(e: Event): void {
  const input = e.target as HTMLInputElement
  addFiles(Array.from(input.files ?? []))
  input.value = '' // the same file can be picked again
}

/** The files a paste carries: `clipboardData.files` first, then the
 *  `items` (browsers fill one or the other), deduped by name|size|lastModified. */
function clipboardFiles(cd: DataTransfer): File[] {
  const out: File[] = []
  const seen = new Set<string>()
  const push = (f: File | null): void => {
    if (!f) return
    const key = `${f.name}|${f.size}|${f.lastModified}`
    if (seen.has(key)) return
    seen.add(key)
    out.push(f)
  }
  for (let i = 0; i < cd.files.length; i++) push(cd.files[i])
  for (let i = 0; i < cd.items.length; i++) {
    const it = cd.items[i]
    if (it.kind === 'file') push(it.getAsFile())
  }
  return out
}

/** The text/uri-list a paste carries, if any (a file-manager copy gives
 *  locations, never contents). */
function clipboardUris(cd: DataTransfer): string[] {
  if (!cd.types.includes('text/uri-list')) return []
  return cd
    .getData('text/uri-list')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('#'))
}

function onComposerPaste(e: ClipboardEvent): void {
  const cd = e.clipboardData
  if (!cd) return
  const files = clipboardFiles(cd)
  if (files.length && modelCanAttach.value) {
    e.preventDefault()
    addFiles(files)
    return
  }
  const uris = clipboardUris(cd)
  // Only file locations and nothing usable: the contents never came with
  // the copy — say how to actually get them in. Plain text and http(s)
  // URIs paste normally (no preventDefault).
  if (uris.length && uris.every((u) => u.startsWith('file://'))) {
    e.preventDefault()
    toast(t('chat.pasteFileHint'))
  }
}

function dragHasFiles(e: DragEvent): boolean {
  return !!e.dataTransfer?.types.includes('Files')
}

function onDragEnter(e: DragEvent): void {
  if (!dragHasFiles(e)) return
  e.preventDefault()
  dragDepth++
  dragging.value = true
}

function onDragOver(e: DragEvent): void {
  if (!dragHasFiles(e)) return
  e.preventDefault() // required for the drop to fire
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
}

function onDragLeave(): void {
  dragDepth = Math.max(0, dragDepth - 1)
  if (dragDepth === 0) dragging.value = false
}

function onDrop(e: DragEvent): void {
  dragging.value = false
  dragDepth = 0
  if (!e.dataTransfer) return
  const files = Array.from(e.dataTransfer.files)
  if (files.length && modelCanAttach.value) {
    e.preventDefault()
    addFiles(files)
  }
}

/**
 * Auto-grow the textarea (borderless, inside the card) up to 190px.
 * Where the browser supports `field-sizing: content` it does this
 * itself (the CSS caps it); the watcher is only the fallback, so it must not
 * fight the native sizing with an inline height.
 */
const nativeFieldSizing = CSS.supports('field-sizing', 'content')

function autosize() {
  const el = ta.value
  if (!el || nativeFieldSizing) return
  el.style.height = 'auto'
  el.style.height = Math.min(el.scrollHeight, 190) + 'px'
}
// `flush: 'post'` — pre-flush, autosize measured the textarea BEFORE the
// DOM got the new text, so a multi-line draft measured one line late and, once
// sent, the box stayed at its maximum height for the rest of the session.
watch(draft, autosize, { flush: 'post' })
onMounted(autosize)
// --- the quill at work (kit 04) --------------------------------------------
// One motion engine for the whole thread: only one generation streams at
// a time. think while waiting, write while content streams, done (with
// the flight into the paraphe) on the streaming -> finished transition.
// The write indicator stays mounted through the done flight, then goes.
const motionRoot = ref<HTMLElement | null>(null)
let motion: CleaMotion | null = null
const doneMsgId = ref<string | null>(null)
let doneTimer = 0

function lastAssistantMsg(): UiMessage | undefined {
  for (let i = store.messages.length - 1; i >= 0; i--) {
    if (store.messages[i].role === 'assistant') return store.messages[i]
  }
  return undefined
}

watch(
  () => {
    const last = lastAssistantMsg()
    return last ? [last.id, last.streaming, !!last.content, !!last.error] as const : null
  },
  (next, prev) => {
    if (!next) return
    const [id, streaming, hasContent, hasError] = next
    if (prev?.[1] && !streaming) {
      if (hasContent && !hasError) {
        doneMsgId.value = id
        motion?.setState('done')
        window.clearTimeout(doneTimer)
        doneTimer = window.setTimeout(() => { doneMsgId.value = null }, 1400)
      } else {
        motion?.idle()
      }
      return
    }
    const last = lastAssistantMsg()
    if (!last) return
    if (isWaiting(last)) motion?.setState('think')
    else if (last.streaming && last.content) motion?.setState('write')
  },
)
// --- the paraphe (kit 04) --------------------------------------------------
// One per finished turn, on its last line. Ported from the kit's
// installCleaParaph: the mark sits at the logical end of the last
// line, >=10px from the text, one extra line when the line is too
// full. Measurement is post-mount (decorate() works on a detached
// template), so this scans after every render. Reveal: all paraphes
// except the just-finished message's one, which waits for the
// quill's flight (doneMsgId clears after it).
const installedParaphs = new WeakSet<HTMLElement>()
interface ParaphController { el: HTMLElement; destroy: () => void }
const paraphControllers: ParaphController[] = []
let paraphObserver: MutationObserver | null = null
let paraphScanQueued = false

/** Drop the observers of paragraphs that left the document (a
 *  conversation switch, a MarkdownView re-render): they would
 *  otherwise watch answers nobody sees again. */
function pruneParaphs(): void {
  for (let i = paraphControllers.length - 1; i >= 0; i--) {
    if (!paraphControllers[i].el.isConnected) {
      paraphControllers[i].destroy()
      paraphControllers.splice(i, 1)
    }
  }
}

function installParaph(p: HTMLElement): void {
  if (installedParaphs.has(p)) return
  const mark = p.querySelector<HTMLElement>(':scope > .clea-paraph')
  if (!mark) return
  installedParaphs.add(p)
  let pending = 0
  const layout = () => {
    cancelAnimationFrame(pending)
    pending = requestAnimationFrame(() => {
      p.classList.remove('clea-extra-line')
      const kids = Array.from(p.childNodes).filter((n) => !(n instanceof HTMLElement && n.classList.contains('clea-paraph')))
      if (!kids.length) return
      const range = document.createRange()
      range.setStart(p, 0)
      const lastKid = kids[kids.length - 1]
      range.setEnd(lastKid, lastKid.nodeType === Node.TEXT_NODE ? (lastKid.textContent?.length ?? 0) : lastKid.childNodes.length)
      const rects = Array.from(range.getClientRects()).filter((r) => r.width > 0 && r.height > 0)
      if (!rects.length) return
      const last = rects[rects.length - 1]
      const lastLine = rects.filter((r) => Math.abs(r.bottom - last.bottom) < 3)
      const box = p.getBoundingClientRect()
      const style = getComputedStyle(p)
      const rtl = style.direction === 'rtl'
      const usedEnd = rtl ? Math.min(...lastLine.map((r) => r.left)) : Math.max(...lastLine.map((r) => r.right))
      const free = rtl
        ? usedEnd - box.left - parseFloat(style.paddingLeft)
        : box.right - parseFloat(style.paddingRight) - usedEnd
      p.classList.toggle('clea-extra-line', free < mark.getBoundingClientRect().width + 10)
    })
  }
  const resize = new ResizeObserver(layout)
  resize.observe(p)
  const mutation = new MutationObserver(layout)
  mutation.observe(p, { childList: true, subtree: true, characterData: true })
  layout()
  if (document.fonts) document.fonts.ready.then(layout)
  paraphControllers.push({
    el: p,
    destroy: () => {
      cancelAnimationFrame(pending)
      resize.disconnect()
      mutation.disconnect()
    },
  })
}

function scanParaphs(): void {
  pruneParaphs()
  const root = motionRoot.value
  if (!root) return
  // Paragraphs and list items alike: only the one carrying a
  // paraphe (the last line) is installed, installParaph bails
  // without one.
  root.querySelectorAll<HTMLElement>('.clea-prose > p, .clea-prose li').forEach(installParaph)
  root.querySelectorAll<HTMLElement>('.msg').forEach((msgEl) => {
    const marks = Array.from(msgEl.querySelectorAll<HTMLElement>('.clea-paraph'))
    marks.forEach((mark, i) => {
      const isLast = i === marks.length - 1
      const waitForFlight = isLast && doneMsgId.value === msgEl.dataset.msgId
      if (waitForFlight) mark.setAttribute('data-hidden', '')
      else mark.removeAttribute('data-hidden')
    })
  })
}

watch(doneMsgId, () => { void nextTick(scanParaphs) })
onUpdated(() => { void nextTick(scanParaphs) })
const reducedMotion = useMediaQuerySync('(prefers-reduced-motion: reduce)')
onMounted(() => {
  if (motionRoot.value) motion = createCleaMotion(motionRoot.value, reducedMotion)
  // MarkdownView re-renders itself (a code preview opening rebuilds
  // the answer's DOM) without updating this component: watch the
  // thread for new / removed paragraphs, so a rebuilt paraphe is
  // installed and revealed, and a departed one is let go.
  if (motionRoot.value) {
    paraphObserver = new MutationObserver((mutations) => {
      if (!mutations.some((m) => m.type === 'childList')) return
      if (paraphScanQueued) return
      paraphScanQueued = true
      requestAnimationFrame(() => { paraphScanQueued = false; scanParaphs() })
    })
    paraphObserver.observe(motionRoot.value, { childList: true, subtree: true })
  }
  void nextTick(scanParaphs)
})
onUnmounted(() => {
  paraphObserver?.disconnect()
  paraphObserver = null
  paraphControllers.forEach((c) => c.destroy())
  window.clearTimeout(doneTimer)
  motion?.destroy()
  motion = null
  clearInterval(thinkTick)
  window.removeEventListener('keydown', onGlobalKeydown)
  window.removeEventListener('keydown', onScrollKey)
  window.removeEventListener('pointerup', onPointerUp)
  window.removeEventListener('pointercancel', onPointerUp)
})

async function send(text?: string) {
  const body = (text ?? draft.value).trim()
  // A compression in flight — the draft is kept, not sent. Attachments
  // alone are a sendable question: an image needs no text.
  if ((!body && !pending.value.length) || store.isStreaming || compressing.value) return
  if (!text) draft.value = ''
  const images = pending.value.map((p) => p.src)
  pending.value = []
  jumpToBottom() // a new user message re-sticks
  await store.sendMessage(body, images)
}

const coarsePointer = useMediaQuery('(pointer: coarse)')
function onKeydown(e: KeyboardEvent) {
  // Fine pointer: Enter sends, Shift+Enter inserts a newline (the common chat convention).
  // Coarse pointer (touch, virtual keyboard): Enter must make a real newline —
  // submission there is the send button's job.
  if (e.key === 'Enter' && !e.shiftKey && !coarsePointer.value) {
    e.preventDefault()
    void send()
  }
}

// --- keyboard ----------------------------------------------------------
// The mouse-only affordances (new conversation, stop, edit-and-resend) all
// have a keyboard path now.
function onGlobalKeydown(e: KeyboardEvent) {
  if (props.inert) return
  const mod = e.ctrlKey || e.metaKey
  if (mod && e.shiftKey && e.key.toLowerCase() === 'o') {
    e.preventDefault()
    store.createConversation(false)
    ta.value?.focus()
    return
  }
  if (e.key === 'Escape') {
    // Escape belongs to open menus/editors first; only when nothing else
    // is taking it, stop a stream in flight.
    if (editingId.value == null && store.isStreaming) store.stop()
    return
  }
  if (e.key === 'ArrowUp' && document.activeElement === ta.value && !draft.value.trim()) {
    const msgs = store.messages
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (msgs[i].role === 'user' && !store.isStreaming) {
        e.preventDefault()
        startEdit(msgs[i], i)
        return
      }
    }
  }
}

// After switching conversation, land the cursor in the composer: typing is
// the next thing the user wants to do. Skipped on narrow screens: focusing
// there would yank the keyboard up before the user has asked for it.
const isPhone = useMediaQuery('(max-width: 720px)')
watch(() => store.activeId, () => {
  jumpToBottom() // opening a conversation lands at its bottom, sticky
  if (!isPhone.value) nextTick(() => ta.value?.focus())
})

onMounted(() => {
  window.addEventListener('keydown', onGlobalKeydown)
  window.addEventListener('keydown', onScrollKey)
  window.addEventListener('pointerup', onPointerUp)
  window.addEventListener('pointercancel', onPointerUp)
})

// --- auto-scroll -------------------------------------------------------
// The thread sticks to the bottom while the user is at it; every token
// re-snaps it there. The stick breaks ONLY on a signal of user intent —
// never on a scrollTop reading alone. History (seen on phones):
//   - distance rules were a tug-of-war on touch screens (small deltas never
//     crossed the margin before the next token re-snapped);
//   - "scrollTop decreased" rules both MISSED and INVENTED scrolls. Missed:
//     Gecko (Firefox Android) pans on the compositor (APZ) and the main
//     thread's scrollTop only catches up on APZ repaint requests, so a small
//     upward pan may not show in scrollTop — nor fire a scroll event —
//     before the next token's snap, an absolute scroll update that
//     overrides the pan: every token yanked. Invented: layout clamps
//     scrollTop whenever the thread shrinks for a frame (measured: -80px
//     right after sending a long message), which read as "scrolled up" and
//     silently stopped following with zero input.
// So the intent is read from the input events themselves:
//   - touch: the finger's travel since touchstart (touchmove AND touchend,
//     so a throttled touchmove cannot hide it). Finger moved DOWN the screen
//     = the thread scrolls up = break. A finger resting on the thread pauses
//     the snaps (nothing moves under it); on lift, if the bottom ran more
//     than STICK_MARGIN away meanwhile, the stick releases instead of
//     yanking the view down that far;
//   - wheel/trackpad: deltaY < 0;
//   - scrollbar drag and keyboard (no gesture event of their own): a scroll
//     DECREASE counts only while such an input is live (pointer held on the
//     scroll box itself = its scrollbar, or a key pressed in the last
//     second), so a layout clamp never does.
// Re-stick: tap the pill, send a new message, switch conversation, or
// focus the composer.
const STICK_MARGIN = 150
const TOUCH_SLOP = 6
const stuck = ref(true)
// One-shot: the snap taken by jumpToBottom (send, pill, switch) re-sticks
// unconditionally, winning against a break that landed just before it.
let forceNextSnap = false
// A finger is on the thread: no snap may move the view under it.
let touchHolding = false
let touchStartY: number | null = null
// Scrollbar/keyboard intent (see above).
let barHeld = false
let keyIntentUntil = 0
let lastScrollTop = 0

function breakStick() {
  if (!stuck.value) return
  stuck.value = false
}

// Handlers are assigned from script (not inline in the template): vue-tsc
// type-checks a template assignment against the initializer's literal type
// and rejects it.
function touchY(e: TouchEvent): number | null {
  return (e.touches[0] ?? e.changedTouches[0])?.clientY ?? null
}
function fingerScrolledUp(e: TouchEvent): boolean {
  const y = touchY(e)
  return touchStartY != null && y != null && y - touchStartY > TOUCH_SLOP
}
function touchDown(e: TouchEvent) {
  touchHolding = true
  touchStartY = touchY(e)
}
function onTouchMove(e: TouchEvent) {
  if (fingerScrolledUp(e)) breakStick()
}
function touchUp(e: TouchEvent) {
  if (fingerScrolledUp(e)) breakStick()
  const el = scrollBox.value
  if (el && el.scrollHeight - el.scrollTop - el.clientHeight > STICK_MARGIN) {
    breakStick() // the bottom ran away under a resting finger
  }
  touchHolding = false
  touchStartY = null
  if (stuck.value) scrollToBottom() // a tap: catch up with what landed
}
// touchcancel = the browser took the gesture over (a pan or a zoom it
// handles itself): the user is moving the view, so stop following.
function touchCancel() {
  if (touchHolding) breakStick()
  touchHolding = false
  touchStartY = null
}
function onWheel(e: WheelEvent) {
  if (e.deltaY < 0) breakStick()
}
function onPointerDown(e: PointerEvent) {
  // On the scroll box itself (not a message) = its scrollbar.
  if (e.target === scrollBox.value && e.pointerType === 'mouse') barHeld = true
}
function onPointerUp() { barHeld = false }
function onScrollKey(e: KeyboardEvent) {
  if (props.inert) return
  const t = e.target as HTMLElement | null
  if (t && (t.tagName === 'TEXTAREA' || t.tagName === 'INPUT' || t.isContentEditable)) return
  keyIntentUntil = performance.now() + 1000
}

function updateStuck() {
  const el = scrollBox.value
  if (!el) return
  const intent = barHeld || touchHolding || performance.now() < keyIntentUntil
  if (intent && el.scrollTop < lastScrollTop) breakStick()
  lastScrollTop = el.scrollTop
}

function scrollToBottom() {
  nextTick(() => {
    const el = scrollBox.value
    if (!el) return
    if (forceNextSnap) {
      stuck.value = true
      forceNextSnap = false
    }
    // Re-checked at snap time: a gesture may have broken the stick since
    // this snap was queued — never snap a detached view.
    if (!stuck.value || touchHolding) return
    el.scrollTop = el.scrollHeight
    lastScrollTop = el.scrollTop
  })
}

function jumpToBottom() {
  stuck.value = true
  forceNextSnap = true
  scrollToBottom()
}

// Streaming tokens (and new messages: tool rounds, switches) follow only
// while stuck. Reasoning streams too, not just the answer.
watch(() => store.messages.length, () => { if (stuck.value) scrollToBottom() })
watch(
  () => {
    const last = store.messages[store.messages.length - 1]
    return (last?.content || '') + (last?.reasoning || '')
  },
  () => {
    if (stuck.value) scrollToBottom()
  },
)

// --- reasoning ("thinking") disclosure --------------------------------------
// Which reasoning blocks are expanded. UI-only state, keyed by message
// id; collapsed by default (an id absent from the set = hidden). Owned by
// the view (not by FoldableLine) so it survives the switch from the live
// line to the done line of the SAME message.
const reasoningOpen = ref<Set<string>>(new Set())
const thinkSeconds = ref(0)
// How long each answer actually thought, so the toggle can say
// "Thought for 12 s". UI-only state — a reloaded conversation has no timing.
const thinkTime = new Map<string, number>()
const isThinking = (msg: UiMessage) => msg.streaming && !msg.content && !!msg.reasoning

/**
 * An open reasoning line follows the live stream. Mockup rule
 * (thinkLine): it stays glued to the bottom only while the user is within
 * 60px of it — a user who scrolled up inside is never yanked back down.
 */
watch(
  () => store.messages[store.messages.length - 1]?.reasoning,
  () => {
    const msg = store.messages[store.messages.length - 1]
    if (!msg || !reasoningOpen.value.has(msg.id)) return
    // The streaming message is the last one, so its open box is the last
    // reasoning detail in the thread (a plain template ref inside the v-for
    // is an ARRAY in Vue 3). nextTick: the watcher fires before Vue has
    // rendered the new tokens.
    nextTick(() => {
      const boxes = scrollBox.value?.querySelectorAll('[data-testid="reasoning-text"]')
      const el = boxes?.[boxes.length - 1] as HTMLElement | undefined
      if (el && el.scrollHeight - el.scrollTop - el.clientHeight < 60) el.scrollTop = el.scrollHeight
    })
  },
)

// The thinking timer: dots + seconds on the toggle, so a model that loops for
// a long time is visible rather than anonymous dots.
let thinkTick: ReturnType<typeof setInterval> | undefined
watch(
  () => store.messages.some(isThinking),
  (thinking) => {
    clearInterval(thinkTick)
    thinkTick = undefined
    if (thinking) {
      thinkSeconds.value = 0
      thinkTick = setInterval(() => thinkSeconds.value++, 1000)
    } else {
      const last = store.messages[store.messages.length - 1]
      if (last?.reasoning) thinkTime.set(last.id, thinkSeconds.value)
    }
  },
)

function setReasoningOpen(id: string, open: boolean) {
  const next = new Set(reasoningOpen.value)
  if (open) next.add(id)
  else next.delete(id)
  reasoningOpen.value = next
}

// --- Tool marks, inline in the text -------------------------------------
// The tools a turn ran are mentioned at the spot in the text where each call
// ran (the content offset `at`), not in a block pinned under the reasoning.
// What was done, in words, never JSON. Consecutive wiki reads (or
// conversation reads) at the same spot form ONE line; every other tool is
// its own line. A mark without `name` (old rows) is its own line showing
// its stored label alone, no fold. A mark at -1 (derived from the trace
// after a reload) sits at the top.
interface ToolItem {
  text: string
  /** A wiki entry the item links to (opens it in the wiki view). */
  entryId?: string
  /** A web source (an <a>, new tab; http(s) only). */
  url?: string
}
interface ToolLine {
  kind: 'wiki' | 'conv' | 'prompt' | 'web' | 'other'
  at: number
  marks: import('../stores/chat').ToolMark[]
  items: ToolItem[]
  label: string
  /** The line's last mark is still running: dots + its live label. */
  live: boolean
}

/** The read lanes that fold into one line: one mental model
 *  for the wiki and the conversations; chained web searches too. */
const READ_LANE: Record<string, 'wiki' | 'conv' | 'web'> = {
  wiki_search: 'wiki',
  wiki_open: 'wiki',
  conv_search: 'conv',
  conv_read: 'conv',
  web_search: 'web',
}

function markKind(name?: string): ToolLine['kind'] {
  if (!name) return 'other'
  if (name.startsWith('wiki_')) return 'wiki'
  if (name.startsWith('conv_')) return 'conv'
  if (name === 'project_prompt_update') return 'prompt'
  if (name === 'web_search') return 'web'
  return 'other'
}

/** The line's unfoldable items: searched words in quotes, the entries read
 *  or written (linked when the mark carries the entry id), the
 *  conversations reread. */
function lineItems(line: ToolLine): ToolItem[] {
  const items: ToolItem[] = []
  for (const m of line.marks) {
    switch (m.name) {
      case 'wiki_search':
      case 'conv_search':
        if (m.detail) items.push({ text: `« ${m.detail} »` })
        break
      case 'wiki_open':
        items.push({ text: tf('tools.entryRead', { title: m.detail ?? '' }), entryId: m.entryId })
        break
      case 'conv_read':
        if (m.detail) items.push({ text: m.detail })
        break
      case 'wiki_create':
      case 'wiki_update':
        if (m.entryId) items.push({ text: t('tools.openEntry'), entryId: m.entryId })
        break
      case 'web_search':
        // A folded run lists each query first (a lone search stays
        // "Web search: {query}", so no query item then); the sources
        // follow, one item each, in the stored order.
        if (line.marks.length > 1 && m.detail) items.push({ text: `« ${m.detail} »` })
        for (const l of m.links ?? []) items.push({ text: l.title, url: l.url })
        break
    }
  }
  return items
}

/** The done label: what was done, in words (mockup T.search / T.upd /
 *  T.conv). While live, the caller shows the last mark's own label. */
function lineLabel(line: ToolLine): string {
  const first = line.marks[0]
  const count = (n: string) => line.marks.filter((m) => m.name === n).length
  switch (first.name) {
    case 'wiki_search':
    case 'wiki_open': {
      const n = count('wiki_search')
      return n === 0 ? t('tools.wikiRead') : n === 1 ? t('tools.wikiRead1') : tf('tools.wikiReadN', { n })
    }
    case 'wiki_create':
      return tf('tools.entryCreated', { title: first.detail ?? '' })
    case 'wiki_update':
      return tf('tools.entryUpdated', { title: first.detail ?? '' })
    case 'wiki_delete':
      return tf('tools.entryDeleted', { title: first.detail ?? '' })
    case 'conv_search':
    case 'conv_read': {
      if (line.marks.length === 1 && first.name === 'conv_read')
        return tf('tools.convReadOne', { title: first.detail ?? '' })
      const n = count('conv_search')
      return n === 0 ? t('tools.convSearched') : n === 1 ? t('tools.convSearched1') : tf('tools.convSearchedN', { n })
    }
    case 'project_prompt_update':
      return t('tools.promptUpdated')
    case 'web_search': {
      const n = count('web_search')
      return n === 1 ? tf('tools.webSearched', { query: first.detail ?? '' }) : tf('tools.webSearchedN', { n })
    }
    default:
      // Old rows and unknown tools: the stored label, nothing more.
      return first.label
  }
}

function toolGroups(msg: UiMessage): ToolLine[] {
  const lines: ToolLine[] = []
  for (const m of msg.toolActivity ?? []) {
    const at = Math.max(0, m.at)
    const lane = m.name ? READ_LANE[m.name] : undefined
    const last = lines[lines.length - 1]
    // Merge only into a line made entirely of the same read lane, at the
    // same spot (a wiki_create at the same offset stays its own line).
    if (lane && last && last.at === at && last.kind === lane && !last.marks.some((x) => !READ_LANE[x.name ?? ''])) {
      last.marks.push(m)
    } else if (
      !lane && last && last.at === at && !m.detail && !m.entryId &&
      last.marks.every((x) => sameBareCall(x, m))
    ) {
      // The same tool again, with nothing to tell apart (e.g. the
      // instructions updated twice): one line, "label ×n", as before.
      last.marks.push(m)
    } else {
      lines.push({ kind: markKind(m.name), at, marks: [m], items: [], label: m.label, live: false })
    }
  }
  for (const line of lines) {
    const last = line.marks[line.marks.length - 1]
    line.live = !!msg.streaming && !last.done
    line.items = lineItems(line)
    line.label = line.live ? last.label : lineLabel(line)
    if (!READ_LANE[line.marks[0].name ?? ''] && line.marks.length > 1) line.label += ` ×${line.marks.length}`
  }
  return lines
}

/** Only an http(s) address is rendered as a link — describe already
 *  filtered, but a stored row could carry anything, so check again. */
function httpLink(u: string): boolean {
  try {
    const p = new URL(u).protocol
    return p === 'http:' || p === 'https:'
  } catch {
    return false
  }
}

/** Two calls of one non-read tool with no detail and no entry: the same
 *  line twice. Old rows (no name) compare their stored label. */
function sameBareCall(a: import('../stores/chat').ToolMark, b: import('../stores/chat').ToolMark): boolean {
  if (a.detail || a.entryId) return false
  return a.name || b.name ? a.name === b.name : a.label === b.label
}

/** The message body as segments: the content split at the tool-line
 * offsets, so each line sits in the text where its calls ran. */
function messageSegments(msg: UiMessage): Array<{ text?: string; group?: ToolLine }> {
  const groups = toolGroups(msg)
  if (!groups.length) return [{ text: msg.content }]
  const segs: Array<{ text?: string; group?: ToolLine }> = []
  let pos = 0
  for (const g of groups) {
    if (g.at > pos) segs.push({ text: msg.content.slice(pos, g.at) })
    segs.push({ group: g })
    pos = g.at
  }
  if (msg.content.length > pos) segs.push({ text: msg.content.slice(pos) })
  return segs
}

/** Index of the turn's last text segment — the one whose last <p>
 * carries the paraphe. -1 when the turn has no text segment. */
function lastTextSegmentIndex(msg: UiMessage): number {
  const segs = messageSegments(msg)
  for (let i = segs.length - 1; i >= 0; i--) {
    if (segs[i].text !== undefined) return i
  }
  return -1
}

// --- per-message actions ------------------------------------------------------

const lastAssistantId = computed(() => {
  for (let i = store.messages.length - 1; i >= 0; i--) {
    if (store.messages[i].role === 'assistant') return store.messages[i].id
  }
  return null
})

// --- The tail of an assistant message (wait / stopped / error) --------

/** Wait: the stream started but nothing arrived yet — no content,
 *  no reasoning and no tool marks (those two have their own live lines). */
function isWaiting(msg: UiMessage): boolean {
  return !!msg.streaming && !msg.content && !msg.reasoning && !(msg.toolActivity?.length)
}
/** The error block's title by what the failure was (missing = other). */
function errTitle(msg: UiMessage): string {
  return t(
    msg.errorKind === 'unreachable'
      ? 'chat.errUnreachable'
      : msg.errorKind === 'refused'
        ? 'chat.errRefused'
        : 'chat.errOther',
  )
}
/** The error block's hint — what the user can do. */
function errHint(msg: UiMessage): string {
  return t(
    msg.errorKind === 'unreachable'
      ? 'chat.errUnreachableHint'
      : msg.errorKind === 'refused'
        ? 'chat.errRefusedHint'
        : 'chat.errOtherHint',
  )
}

// Inline editing of a user message (edit-and-resend).
const editingId = ref<string | null>(null)
const editIndex = ref<number | null>(null)
const editDraft = ref('')
function startEdit(msg: UiMessage, index: number) {
  editingId.value = msg.id
  editIndex.value = index
  editDraft.value = msg.content
  // Like the mockup's startEdit: focus, caret at the end. A template ref
  // does not bind inside this v-for, so query the (single) box instead.
  nextTick(() => {
    const ta = document.querySelector<HTMLTextAreaElement>('[data-testid="edit-box"]')
    if (ta) {
      ta.focus({ preventScroll: true })
      ta.setSelectionRange(ta.value.length, ta.value.length)
    }
  })
}

// An edit adds a sibling and drops nothing — the box says so
// whenever something follows (chat-branches.html startEdit).
const editWarning = computed(() => {
  if (editIndex.value == null) return ''
  return store.messages.length - editIndex.value - 1 > 0 ? t('chat.editKeeps') : ''
})

// The "‹ k/n ›" navigator. `mid` is optional on a UiMessage;
// versionsOf reads an unknown mid as "alone". `off`: a stream or a
// compression owns the conversation, no version may move under it.
function nav(msg: UiMessage): { index: number; count: number; label: string; off: boolean } {
  const { index, count } = store.versionsOf(msg.mid ?? msg.id)
  return {
    index,
    count,
    label: tf('chat.versionOf', { k: index + 1, n: count }),
    off: store.isStreaming || compressing.value,
  }
}

/** Step to the neighbouring version and show its branch. The reader keeps
 *  their place (no scroll); focus stays on the navigator — the button that
 *  moved is disabled at the ends, so the other one takes it (mockup
 *  switchV). */
async function stepVersion(msg: UiMessage, delta: -1 | 1, from: 'version-prev' | 'version-next'): Promise<void> {
  const mid = msg.mid ?? msg.id
  const mids = store.siblingMids(mid)
  const next = mids[mids.indexOf(mid) + delta]
  if (!next) return
  store.showVersion(next)
  // What the reader sees at that place now is the sibling we stepped TO, not
  // the message clicked — it takes its place in the shown path (the mockup's
  // `c.msgs[g.pos]`). Its id is the DOM hook; no CSS.escape, the value sits
  // in a quoted attribute value.
  const shown = store.messages.find((m) => (m.mid ?? m.id) === next)
  await nextTick()
  const row = shown && document.querySelector<HTMLElement>(`.msg[data-msg-id="${shown.id}"]`)
  const btn =
    row?.querySelector<HTMLButtonElement>(`[data-testid="${from}"]:not(:disabled)`) ??
    row?.querySelector<HTMLButtonElement>('.brn button:not(:disabled)')
  btn?.focus({ preventScroll: true })
}

async function commitEdit() {
  if (editingId.value == null || editIndex.value == null) return
  // Empty edit: the box stays open, nothing is re-sent.
  if (!editDraft.value.trim()) return
  editingId.value = null
  await store.editResend(editIndex.value, editDraft.value)
}

/** Escape cancels; Enter re-sends on a fine pointer, inserts a line on a
    coarse one (touch, same pointer rule as the composer); Shift+Enter always a line. */
function onEditKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape') {
    e.stopPropagation()
    editingId.value = null
    return
  }
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !coarsePointer.value) {
    e.preventDefault()
    void commitEdit()
  }
}

// Every copy (answer, user message, the "…" menus) ends in the same
// two toasts — the old 1.5s label swap is gone.
async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text)
  } catch {
    toast(t('md.copyFailed')) // clipboard API missing or refused
    return
  }
  toast(t('chat.copiedToast'))
}
function copyMessage(msg: UiMessage) {
  void copyText(msg.content)
}
/** The rendered answer's text — what the user sees, markdown stripped.
 *  The "…" menu is teleported to body, so the message row is found by its
 *  data attribute, not from the clicked element. */
function copyAnswerPlain(msg: UiMessage) {
  const root = document.querySelector<HTMLElement>(`.msg[data-msg-id="${CSS.escape(msg.id)}"]`)
  const text = [...(root?.querySelectorAll<HTMLElement>('.markdown') ?? [])]
    .map((x) => x.innerText)
    .join('\n\n')
  void copyText(text)
}

// One "…" menu can be open at a time; the open one's message id
// (null = closed). A shared boolean would open every answer's menu at once.
const answerMoreId = ref<string | null>(null)
const userMoreId = ref<string | null>(null)
function setAnswerMore(id: string, open: boolean) {
  answerMoreId.value = open ? id : null
}
function setUserMore(id: string, open: boolean) {
  userMoreId.value = open ? id : null
}
/** The "…" group title of an answer: "{model}, {HH:MM}" (mockup paint()). */
function answerMeta(msg: UiMessage): string {
  const id = msg.model ?? conv.value?.model ?? ''
  const at = msg.createdAt ?? Date.now()
  return `${id}, ${new Date(at).toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' })}`
}

// A long pasted user message folds, as in the mockup: over 900
// characters OR over 12 lines (a long single-line paragraph folds too).
const isLongMsg = (text: string) => text.length > 900 || text.split('\n').length > 12
const folded = ref<Set<string>>(new Set())
function toggleFold(id: string) {
  const next = new Set(folded.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  folded.value = next
}

// --- context menu (title over project, v1) --------------------------------------
const ctxOpen = ref(false)
/** The conversation group only exists with something to act on: messages
 * or the confidential state itself. */
const hasConvItems = computed(() => !!(store.messages.length || conv.value?.confidential))
const ctxTitle = computed(() =>
  conv.value?.confidential
    ? t('chat.ctxTitle')
    : conv.value?.title || t('chat.untitled'),
)

// --- model picker — in the composer on every screen size (v1) ---------------

const modelOpen = ref(false)

// The picker's rows are the endpoint's list as it comes: ModelList applies
// the one rule (isChatModel) and pins the current model when the server
// does not list it — a hand-typed id must still work. One list, one
// pin, in one place.

/** Friendly label shown on the topbar model button (desktop). */
const currentModelLabel = computed(() => {
  const id = conv.value?.model ?? ''
  if (!id) return t('chat.model')
  const m = store.models.find((x) => x.id === id)
  return m ? modelName(m) : id
})

/** Choose a model from the composer button; closes the menu. */
function pickModel(id: string): void {
  if (!id) return
  modelOpen.value = false
  void store.setModel(id)
  // The new model may not take images: the pending attachments go with it.
  const m = store.models.find((x) => x.id === id)
  if (!m || !supportsImages(m)) pending.value = []
}

// --- empty state --------------------------------------------------------------
// A random greeting each time an empty conversation appears (the example
// cards were a trap on small screens — one stray tap created a conversation).
const HELLO = ['chat.hello.1', 'chat.hello.2', 'chat.hello.3', 'chat.hello.4', 'chat.hello.5', 'chat.hello.6'] as const
const greet = ref(t(HELLO[0]))

function rollGreeting(): void {
  greet.value = t(HELLO[Math.floor(Math.random() * HELLO.length)])
}

onMounted(rollGreeting)
watch(() => conv.value?.id, rollGreeting)
</script>

<template>
  <main class="main" ref="motionRoot">
    <header class="topbar">
      <!-- The sidebar has its own toggle; this one is the way back once
           the sidebar is folded (only one of the two at a time). -->
      <button
        v-if="sideHidden"
        class="icon-btn when-col"
        data-testid="menu-btn"
        :aria-label="t('sidebar.toggle')"
        @click="emit('toggle-side')"
      >
        <Icon name="panel" />
      </button>

      <!-- The context button: conversation title over the project name;
           opens the conversation + project actions (v1). -->
      <Menu v-model="ctxOpen" :label="ctxTitle">
        <template #trigger>
          <button
            class="ctx"
            type="button"
            data-testid="ctx"
            :aria-label="`${ctxTitle}, ${projectName}`"
          >
            <span class="tt">
              <b class="clip" data-testid="conv-title">
                <Icon v-if="conv?.confidential" name="mask" fill="currentColor" stroke="none" fill-rule="evenodd" />{{ ctxTitle }}
              </b>
              <small>
                <!-- root = the star in the shared .wi-ico circle; other
                     projects = a folder. -->
                <ProjectIcon :id="projects.activeId" data-testid="project-chip" />
                <span class="clip" data-testid="project-name">{{ projectName }}</span>
              </small>
            </span>
            <Icon name="chevron-down" stroke-width="2" aria-hidden="true" />
          </button>
        </template>
        <div v-if="hasConvItems" class="mg">
          <div class="mt">{{ t('chat.ctxConversation') }}</div>
          <button
            v-if="conv?.confidential && store.messages.length > 0"
            class="mi"
            type="button"
            data-testid="ctx-save"
            @click="ctxOpen = false; emit('save-conv')"
          >
            <Icon name="save" />
            <span class="tx">{{ t('chat.ctxSave') }}</span>
          </button>
          <button
            v-else-if="conv && !conv.confidential"
            class="mi"
            type="button"
            data-testid="ctx-rename"
            @click="ctxOpen = false; emit('rename-conv', conv)"
          >
            <Icon name="pencil" />
            <span class="tx">{{ t('chat.rename') }}</span>
          </button>
          <button
            v-if="conv"
            class="mi bad"
            type="button"
            data-testid="ctx-delete"
            @click="ctxOpen = false; emit('delete-conv', conv.id)"
          >
            <Icon name="bin" />
            <span class="tx">{{ t('chat.delete') }}</span>
          </button>
        </div>
        <div class="mg">
          <div class="mt">{{ t('chat.ctxProject') }} {{ projectName }}</div>
          <button class="mi" type="button" data-testid="ctx-project-settings" @click="ctxOpen = false; emit('project-settings')">
            <Icon name="sliders" />
            <span class="tx">{{ t('projects.settings') }}</span>
          </button>
          <button class="mi" type="button" data-testid="ctx-switch-project" @click="ctxOpen = false; emit('switch-project')">
            <Icon name="folder" />
            <span class="tx">{{ t('chat.ctxSwitchProject') }}</span>
          </button>
        </div>
      </Menu>

      <span class="sp" aria-hidden="true"></span>

      <!-- The wiki (the notes button left the sidebar): one press, on the
           active project. -->
      <button
        class="wk"
        type="button"
        data-testid="open-wiki"
        :aria-label="t('chat.wiki')"
        @click="emit('open-wiki')"
      >
        <Icon name="book" />
        <span>{{ t('chat.wiki') }}</span>
      </button>
      <button
        class="icon-btn"
        data-testid="theme-btn"
        :aria-label="t('chat.theme')"
        :title="t('chat.theme')"
        @click="emit('toggle-theme')"
      >
        <!-- sun (shown in dark) / moon (shown in light) -->
        <Icon v-if="isDark" name="sun" />
        <Icon v-else name="moon" />
      </button>
      <!-- New conversation when the sidebar is folded (gone under 360px). -->
      <button
        v-if="sideHidden"
        class="icon-btn when-col new-conversation-top"
        data-testid="new-conversation-top"
        :aria-label="t('chat.new')"
        @click="emit('new-conv')"
      >
        <Icon name="plus" stroke-width="2" />
      </button>
    </header>

    <!-- The endpoint 4xx'd on `tools`; chat works, agent features don't. -->
    <div
      v-if="store.toolsOffCount > 0 && !toolsNoticeHidden"
      class="tools-notice"
      data-testid="tools-notice"
    >
      <span>{{ t('chat.toolsOff') }}</span>
      <button class="icon-btn" type="button" data-testid="tools-notice-dismiss" :aria-label="t('chat.toolsOffDismiss')" @click="toolsNoticeHidden = true">
        <Icon name="close" stroke-width="2" />
      </button>
    </div>

    <template v-if="conv">
      <!-- Empty state: a random greeting, that's all. -->
      <div v-if="store.messages.length === 0" class="chat-scroll">
        <section class="empty">
          <div class="empty-hat" aria-hidden="true">
            <img
              :src="brandUrl('hat', theme === 'day')"
              alt=""
              width="120"
              height="120"
            />
          </div>
          <h1 class="greet"><span class="mask"><span class="mask-in">{{ greet }}</span></span></h1>
          <p class="sub">{{ t('chat.greetingSub') }}</p>
        </section>
      </div>

      <!-- Message thread -->
      <div
        v-else
        class="chat-scroll"
        ref="scrollBox"
        @scroll.passive="updateStuck"
        @touchstart.passive="touchDown"
        @touchmove.passive="onTouchMove"
        @touchend.passive="touchUp"
        @touchcancel.passive="touchCancel"
        @wheel.passive="onWheel"
        @pointerdown="onPointerDown"
      >
        <div class="chat-inner" data-testid="messages">
          <!-- The key is the SYNC IDENTITY, not the id: `id` is String(seq),
               which a renumbering sync would change and Vue would rebuild
               the whole thread with it. A mid is stable forever. -->
          <template v-for="(msg, i) in store.messages" :key="msg.mid ?? msg.id">
          <div
            class="msg"
            :data-msg-id="msg.id"
            :data-clea-finished="doneMsgId === msg.id ? '' : undefined"
            :class="[
              msg.role === 'user' ? 'u' : 'a',
              {
                done: msg.role === 'user' ? !store.isStreaming : !msg.streaming,
                last: msg.role === 'assistant' && msg.id === lastAssistantId,
              },
            ]"
            :data-testid="`msg-${msg.role}`"
          >
            <!-- User message, editable while not streaming; an actions
                 row under the bubble (copy + edit on desktop, one "…" on a
                 phone) and a fold for long pasted text. -->
            <template v-if="msg.role === 'user'">
              <!-- The mockup .ed form replaces the bubble while the
                   user edits their message. -->
              <template v-if="editingId === msg.id">
                <form class="ed" @submit.prevent="commitEdit()">
                  <textarea v-model="editDraft" data-testid="edit-box" :aria-label="t('chat.editLabel')" :aria-describedby="`edW-${msg.id}`" @keydown="onEditKeydown" />
                  <div class="f">
                    <p :id="`edW-${msg.id}`">{{ editWarning }}</p>
                    <button type="button" class="btn" @click="editingId = null">{{ t('chat.cancel') }}</button>
                    <button type="submit" class="btn cta" data-testid="edit-save">{{ t('chat.resend') }}</button>
                  </div>
                </form>
              </template>
              <div v-else class="bubble" :class="{ long: isLongMsg(msg.content), all: folded.has(msg.id) }">
                <!-- Attached images, above the text. -->
                <img
                  v-for="(src, si) in msg.images"
                  :key="si"
                  class="msg-img"
                  :src="src"
                  :alt="t('chat.attachedImage')"
                />
                <div class="btx">{{ msg.content }}</div>
                <button v-if="isLongMsg(msg.content)" class="link" type="button" @click="toggleFold(msg.id)">
                  {{ folded.has(msg.id) ? t('chat.showLess') : t('chat.showAll') }}
                </button>
              </div>
              <div v-if="editingId !== msg.id" class="ma">
                <template v-if="!isPhone">
                  <button class="icon-btn" type="button" data-testid="copy-user" :aria-label="t('chat.copyShort')" :title="t('chat.copyShort')" @click="copyText(msg.content)">
                    <Icon name="copy" />
                  </button>
                  <button class="icon-btn" type="button" data-testid="edit-message" :aria-label="t('chat.edit')" :title="t('chat.edit')" :disabled="store.isStreaming || compressing" @click="startEdit(msg, i)">
                    <Icon name="edit" />
                  </button>
                </template>
                <Menu
                  v-else
                  :model-value="userMoreId === msg.id"
                  @update:model-value="(open) => setUserMore(msg.id, open)"
                  align="right"
                  :label="t('chat.yourMessage')"
                >
                  <template #trigger>
                    <button class="icon-btn" type="button" data-testid="user-more" aria-haspopup="menu" :aria-label="t('chat.messageActions')">
                      <Icon name="dots" stroke-width="2.6" />
                    </button>
                  </template>
                  <div class="mg">
                    <button class="mi" type="button" role="menuitem" data-testid="copy-user" @click="setUserMore(msg.id, false); copyText(msg.content)">
                      <Icon name="copy" />
                      <span class="tx">{{ t('chat.copyShort') }}</span>
                    </button>
                    <button v-if="!store.isStreaming" class="mi" type="button" role="menuitem" data-testid="edit-message" @click="setUserMore(msg.id, false); startEdit(msg, i)">
                      <Icon name="edit" />
                      <span class="tx">{{ t('chat.edit') }}</span>
                    </button>
                  </div>
                </Menu>
                <!-- The branch navigator, last on a question
                     (after Copy/Modifier on desktop, after "…" on a phone).
                     Never hidden by the hover rule below. -->
                <span
                  v-if="nav(msg).count > 1"
                  class="brn"
                  role="group"
                  data-testid="versions"
                  :aria-label="nav(msg).label"
                >
                  <button
                    class="icon-btn"
                    type="button"
                    data-testid="version-prev"
                    :aria-label="t('chat.versionPrev')"
                    :title="t('chat.versionPrev')"
                    :disabled="nav(msg).index === 0 || nav(msg).off"
                    @click="stepVersion(msg, -1, 'version-prev')"
                  >
                    <Icon name="chevron-left" aria-hidden="true" />
                  </button>
                  <span class="bn" aria-hidden="true">{{ nav(msg).index + 1 }}/{{ nav(msg).count }}</span>
                  <button
                    class="icon-btn"
                    type="button"
                    data-testid="version-next"
                    :aria-label="t('chat.versionNext')"
                    :title="t('chat.versionNext')"
                    :disabled="nav(msg).index >= nav(msg).count - 1 || nav(msg).off"
                    @click="stepVersion(msg, 1, 'version-next')"
                  >
                    <Icon name="chevron-right" aria-hidden="true" />
                  </button>
                </span>
              </div>
            </template>

            <!-- Assistant message with optional streaming cursor. -->
            <!-- no avatar column — the answer starts at the thread's
                 left edge; the star moved to the last answer's actions. -->
            <template v-else>
              <div class="a-main">
                <!-- The reasoning is openable from the first thinking
                     token, not once the answer starts. While the model is
                     still thinking this toggle IS the live indicator (dots +
                     seconds); it stays collapsed until the user asks. -->
                <!-- C7a: the reasoning is the mockup's foldable line. ONE
                     FoldableLine per message whose props change when thinking
                     ends — the node (and an open focus) survive the switch. -->
                <FoldableLine
                  v-if="msg.reasoning"
                  :label="isThinking(msg)
                    ? tf('chat.thinkingLive', { s: thinkSeconds })
                    : thinkTime.has(msg.id)
                      ? tf('chat.thoughtFor', { s: thinkTime.get(msg.id) ?? 0 })
                      : t('chat.reasoning')"
                  :live="isThinking(msg)"
                  :testid="isThinking(msg) ? 'thinking-indicator' : 'reasoning-toggle'"
                  detail-testid="reasoning-text"
                  :model-value="reasoningOpen.has(msg.id)"
                  controlled
                  @update:model-value="setReasoningOpen(msg.id, $event)"
                  pre
                >
                  <template #icon>
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 18h6M10 21h4M7.500 14.500a6 6 0 1 1 9 0c-.9 1-1.500 1.800-1.500 3.500H9c0-1.700-.6-2.500-1.500-3.500Z"/></svg>
                  </template>
                  {{ msg.reasoning }}
                </FoldableLine>
                <!-- The tools the assistant ran — the mockup's
                     foldable line IN THE TEXT where the call ran, what was
                     done in words, never raw JSON. Reads fold into one
                     line; a line without items is a span, not a button. -->
                <template v-for="(seg, si) in messageSegments(msg)" :key="si">
                  <div v-if="seg.group" class="tool-activity" data-testid="tool-activity">
                    <FoldableLine
                      :label="seg.group.label"
                      :live="seg.group.live"
                      :plain="seg.group.items.length === 0"
                    >
                      <template #icon>
                        <!-- mockup P paths: book = wiki, talk = conversations, pen = instructions -->
                        <Icon v-if="seg.group.kind === 'wiki'" name="book" aria-hidden="true" />
                        <svg v-else-if="seg.group.kind === 'conv'" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 5h16v11H9l-5 4V5Z"/></svg>
                        <Icon v-else-if="seg.group.kind === 'prompt'" name="pencil" aria-hidden="true" />
                        <!-- The mockup icon set's `web` globe -->
                        <Icon v-else-if="seg.group.kind === 'web'" name="web" aria-hidden="true" />
                        <Icon v-else name="fold" aria-hidden="true" />
                      </template>
                      <ul v-if="seg.group.items.length">
                        <li v-for="(it, ii) in seg.group.items" :key="ii">
                          <button v-if="it.entryId" type="button" class="link" @click="emit('open-wiki', it.entryId)">{{ it.text }}</button>
                          <a v-else-if="it.url && httpLink(it.url)" class="link" :href="it.url" target="_blank" rel="noopener noreferrer">{{ it.text }}</a>
                          <span v-else>{{ it.text }}</span>
                        </li>
                      </ul>
                    </FoldableLine>
                  </div>
                  <MarkdownView v-else :text="seg.text ?? ''" :live="!!msg.streaming" :no-remote="!!conv?.confidential" :paraph="si === lastTextSegmentIndex(msg) && !msg.streaming && !!msg.content && !msg.error" />
                </template>
                <div v-if="isWaiting(msg)" class="wt" data-testid="msg-wait">
                  <CleaQuill :size="20" />{{ tf('chat.loadingModel', { model: msg.model ?? conv?.model }) }}
                </div>
                <!-- The user stopped the answer — what happened, and
                     the action on the LAST answer only. -->
                <div v-else-if="msg.stopped && !msg.streaming" class="stp" data-testid="msg-stopped">
                  <span>{{ msg.content ? t('chat.stoppedAnswer') : t('chat.stoppedBefore') }}</span>
                  <button v-if="msg.id === lastAssistantId" type="button" class="link" @click="store.regenerate(i)">
                    {{ msg.content ? t('chat.regenerate') : t('chat.retry') }}
                  </button>
                </div>
                <!-- A failed request is its own block — what
                     happened, what to do, and the raw message folded. A
                     stop never lands here. -->
                <div v-else-if="msg.error" class="errb" role="alert" data-testid="msg-error">
                  <b>{{ errTitle(msg) }}</b>
                  <p>{{ errHint(msg) }}</p>
                  <div class="br">
                    <button type="button" class="btn" data-testid="retry" @click="store.regenerate(i)">
                      {{ t('chat.retry') }}
                    </button>
                    <button type="button" class="btn flat" data-testid="error-settings" @click="emit('open-settings')">
                      {{ t('sidebar.settings') }}
                    </button>
                  </div>
                  <FoldableLine :label="t('chat.techDetail')">
                    <template #icon>
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4 3 19.500h18L12 4ZM12 10v4.500M12 17v.01"/></svg>
                    </template>
                    <code>{{ msg.error }}</code>
                  </FoldableLine>
                </div>
                <!-- The quill writes below the text being generated
                     (kit 04: write state). It stays mounted through the
                     done flight into the paraphe, then unmounts. -->
                <div
                  v-if="(msg.streaming && msg.content) || doneMsgId === msg.id"
                  class="clea-indicator"
                  data-testid="msg-writing"
                >
                  <CleaQuill :size="20" />
                  <em>{{ t('chat.writing') }}</em>
                </div>
                <!-- Actions under every finished answer with text; no
                     row while the answer is being written.
                     Regenerate on EVERY answer (a sibling, never a delete),
                     and the row stays for the navigator when a version of an
                     answer said nothing. -->
                <div v-if="!msg.streaming && (msg.content || nav(msg).count > 1)" class="ma">
                  <!-- The branch navigator, before Copy
                       (mockup chat-branches).
                       Never hidden by the hover rule below. Nothing written,
                       a version behind: the row carries the navigator alone
                       (Sync V2). -->
                  <span
                    v-if="nav(msg).count > 1"
                    class="brn"
                    role="group"
                    data-testid="versions"
                    :aria-label="nav(msg).label"
                  >
                    <button
                      class="icon-btn"
                      type="button"
                      data-testid="version-prev"
                      :aria-label="t('chat.versionPrev')"
                      :title="t('chat.versionPrev')"
                      :disabled="nav(msg).index === 0 || nav(msg).off"
                      @click="stepVersion(msg, -1, 'version-prev')"
                    >
                      <Icon name="chevron-left" aria-hidden="true" />
                    </button>
                    <span class="bn" aria-hidden="true">{{ nav(msg).index + 1 }}/{{ nav(msg).count }}</span>
                    <button
                      class="icon-btn"
                      type="button"
                      data-testid="version-next"
                      :aria-label="t('chat.versionNext')"
                      :title="t('chat.versionNext')"
                      :disabled="nav(msg).index >= nav(msg).count - 1 || nav(msg).off"
                      @click="stepVersion(msg, 1, 'version-next')"
                    >
                      <Icon name="chevron-right" aria-hidden="true" />
                    </button>
                  </span>
                  <!-- Copy, Regenerate and the menu act on the text. -->
                  <template v-if="msg.content">
                    <button class="icon-btn" type="button" data-testid="copy-message" :aria-label="t('chat.copyAnswer')" :title="t('chat.copyShort')" @click="copyMessage(msg)">
                      <Icon name="copy" />
                    </button>
                    <button class="icon-btn" type="button" data-testid="regenerate" :aria-label="t('chat.regenerate')" :title="t('chat.regenerate')" :disabled="store.isStreaming || compressing" @click="store.regenerate(i)">
                      <Icon name="again" />
                    </button>
                    <Menu
                      :model-value="answerMoreId === msg.id"
                      @update:model-value="(open) => setAnswerMore(msg.id, open)"
                      align="right"
                      :label="t('chat.answerMenu')"
                    >
                      <template #trigger>
                        <button class="icon-btn" type="button" data-testid="answer-more" aria-haspopup="menu" :aria-label="t('chat.moreActions')" :title="t('chat.moreActions')">
                          <Icon name="dots" stroke-width="2.6" />
                        </button>
                      </template>
                      <div class="mg">
                        <div class="mt">{{ answerMeta(msg) }}</div>
                        <button class="mi" type="button" role="menuitem" data-testid="copy-markdown" @click="setAnswerMore(msg.id, false); copyMessage(msg)">
                          <Icon name="copy" />
                          <span class="tx">{{ t('chat.copyMarkdown') }}</span>
                        </button>
                        <button class="mi" type="button" role="menuitem" @click="setAnswerMore(msg.id, false); copyAnswerPlain(msg)">
                          <Icon name="copy" />
                          <span class="tx">{{ t('chat.copyPlain') }}</span>
                        </button>
                        <button v-if="!store.isStreaming && !compressing" class="mi" type="button" role="menuitem" @click="setAnswerMore(msg.id, false); store.regenerate(i)">
                          <Icon name="again" />
                          <span class="tx">{{ t('chat.regenerate') }}</span>
                        </button>
                      </div>
                    </Menu>
                  </template>
                </div>
              </div>
            </template>
          </div>
          <!-- Compaction mark (see compactionMark above) — at the
               anchor, not the tail. C10: the mockup's .cmp line (the two
               rules), done = a foldable summary of what the model now
               receives; running = a plain line with the dots. -->
          <FoldableLine
            v-if="compactionMark && i === compactionIndex"
            row-class="cmp"
            :plain="compactionMark === 'running'"
            :live="compactionMark === 'running'"
            :label="compactionMark === 'running' ? t('compaction.ongoing') : t('compaction.done')"
            :testid="`compaction-${compactionMark}`"
            detail-testid="compaction-summary"
          >
            <p v-if="compactionMark === 'done'" class="cmp-intro">{{ t('compaction.summaryIntro') }}</p>
            <MarkdownView v-if="compactionMark === 'done' && checkpointText" :text="checkpointText" :no-remote="!!conv.confidential" />
          </FoldableLine>
          </template>
          <!-- Checkpoint off the shown path (index -1), or the compression is
               still running (CMP-UX): the chip sits at the tail. -->
          <FoldableLine
            v-if="compactionMark && compactionIndex === -1"
            row-class="cmp"
            :plain="compactionMark === 'running'"
            :live="compactionMark === 'running'"
            :label="compactionMark === 'running' ? t('compaction.ongoing') : t('compaction.done')"
            :testid="`compaction-${compactionMark}`"
            detail-testid="compaction-summary"
          >
            <p v-if="compactionMark === 'done'" class="cmp-intro">{{ t('compaction.summaryIntro') }}</p>
            <MarkdownView v-if="compactionMark === 'done' && checkpointText" :text="checkpointText" :no-remote="!!conv.confidential" />
          </FoldableLine>
        </div>
      </div>

      <footer
        class="composer-zone"
        @paste="onComposerPaste"
        @dragenter="onDragEnter"
        @dragover="onDragOver"
        @dragleave="onDragLeave"
        @drop="onDrop"
      >
        <!-- Floats over the composer while the user reads up mid-stream. -->
        <button
          v-if="store.messages.length > 0 && !stuck"
          class="jump-pill"
          type="button"
          data-testid="jump-to-bottom"
          :aria-label="t('chat.jumpBottom')"
          @click="jumpToBottom()"
        >
          <Icon name="chevron-right" stroke-width="2" aria-hidden="true" />
        </button>
        <!-- Confidential strip: always visible in that mode, inside
             the zone (mockup .strip) so it keeps its 12px side padding
             on a phone. The mask replaces the lock everywhere. -->
        <div v-if="conv.confidential" class="confidential-strip" data-testid="confidential-strip">
          <Icon name="mask" fill="currentColor" stroke="none" fill-rule="evenodd" />
          <span>{{ t('chat.confidentialHint') }}</span>
        </div>
        <div class="composer" :class="{ dragging }">
          <!-- Pending attachments: thumbnails above the field, in the
               order they were added. -->
          <div v-if="pending.length" class="pending-strip" data-testid="pending-strip">
            <div v-for="(p, i) in pending" :key="i" class="pending-attach" data-testid="pending-attach">
              <img :src="p.src" :alt="p.name" />
              <button
                type="button"
                class="pa-remove"
                data-testid="pending-remove"
                :aria-label="t('chat.removeImage')"
                @click="pending.splice(i, 1)"
              >
                <Icon name="close" />
              </button>
            </div>
          </div>
          <!-- Focusing the composer jumps the conversation to the
               bottom, so it is visible above the keyboard. -->
          <textarea
            ref="ta"
            v-model="draft"
            class="composer-ta"
            data-testid="composer-input"
            :placeholder="t('chat.placeholder')"
            rows="1"
            @focus="jumpToBottom()"
            @keydown="onKeydown"
          />
          <div class="comp-row">
            <div class="cr-left">
              <!-- The + offers attachments only when the selected model
                   reports image input (a missing hint is never support). -->
              <input
                ref="attachInput"
                type="file"
                accept="image/*"
                multiple
                class="attach-input"
                data-testid="attach-input"
                @change="onAttachChange"
              />
              <button
                v-if="canAttach"
                class="icon-btn"
                type="button"
                data-testid="attach-btn"
                :aria-label="t('chat.attach')"
                :title="t('chat.attach')"
                @click="attachInput?.click()"
              >
                <Icon name="plus" />
              </button>
              <!-- The model picker lives in the composer on every screen
                   size (v1; it was the topbar button on desktop). -->
              <Menu v-model="modelOpen" align="left" :label="t('chat.model')">
                <template #trigger>
                  <button
                    class="mdl"
                    type="button"
                    data-testid="model-trigger"
                    :disabled="store.isStreaming"
                    :aria-label="t('chat.model') + ' : ' + currentModelLabel"
                  >
                    <span class="clip">{{ currentModelLabel }}</span>
                    <Icon name="chevron-down" stroke-width="2" aria-hidden="true" />
                  </button>
                </template>
                <ModelList :models="store.models" :value="conv.model" @select="pickModel" />
              </Menu>
            </div>
            <div class="cr-right">
              <button
                v-if="store.isStreaming"
                class="send-btn stop"
                type="button"
                data-testid="stop-btn"
                :aria-label="t('chat.stop')"
                :title="t('chat.stop')"
                @click="store.stop()"
              >
                <svg viewBox="0 0 24 24"><rect x="7" y="7" width="10" height="10" rx="2" fill="currentColor" stroke="none"/></svg>
              </button>
              <button
                v-else
                class="send-btn"
                type="button"
                data-testid="send-btn"
                :disabled="(!draft.trim() && !pending.length) || compressing"
                :aria-label="t('chat.send')"
                :title="t('chat.send')"
                @click="send()"
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5M5.5 11.5 12 5l6.5 6.5"/></svg>
              </button>
            </div>
          </div>
        </div>
      </footer>
    </template>

    <!-- Compaction failed after 3 attempts — a modal, never a native
         dialog. "Later" closes (the trigger re-offers at the next turn
         end); "Retry" starts a fresh cycle of 3. -->
    <ModalDialog
      v-if="compactionFailed"
      :title="t('compaction.failedTitle')"
      :text="t('compaction.failedText')"
      :confirm-label="t('compaction.retry')"
      :cancel-label="t('compaction.later')"
      @confirm="store.retryCompaction()"
      @cancel="store.skipCompaction()"
    >
      <p class="modal-text">{{ t('compaction.failedCost') }}</p>
    </ModalDialog>
  </main>
</template>

<style>
/* The web line's source links — the mockup's .lnd .link (the
   global .lnd .link in style.css carries the rest). There it is a
   <button>, here an <a>: an <a> is display:inline (the button is
   inline-block) and gets no radius (the button inherits the global
   button 10px). Not scoped: the <a> sits in the FoldableLine slot,
   and a scoped block would data-v-tag every icon in this template.
   `.tool-activity` keeps it on this component's tool lines only. */
.tool-activity .lnd a.link { display: inline-block; border-radius: var(--radius); }

</style>
