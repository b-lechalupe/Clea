/**
 * Phone Back: every open layer (mobile sidebar, menus, dialogs,
 * project settings, wiki, app settings) owns exactly one session-history
 * entry; Back closes the TOP layer only, by running its normal cancel
 * path (the `close` callback), so focus return and side effects are the
 * same as for its own button.
 *
 * The trap: `history.back()` is asynchronous, so a menu item that closes
 * its menu AND opens a dialog in the same handler would let the late
 * popstate close the new dialog, or leave a stale entry. So a self-close
 * does NOT call `back()` synchronously — it is deferred to a macrotask (after the render flush).
 * If another layer opens before it settles (the same tick), it
 * ADOPTS the just-closed layer's entry, which is still the browser's
 * current one: `replaceState` instead of `back()` + `pushState`. One
 * entry per open layer, and no self-caused pop to worry about.
 *
 * A layer opened after an await while one of our own back()s is still in
 * flight cannot push yet — the push would race the pop and lose an entry
 * (Firefox Android). It registers in the stack at once and its
 * pushState is done in the popstate when the last in-flight pop arrives,
 * in open order. A queued layer closed before its push owns no entry and
 * moves no history at all.
 *
 * A layer closed while a higher one is still open (e.g. the leave dialog
 * closes and the sidebar closes in the same handler) cannot drop its
 * entry yet — `back()` would eat the top one's. It is deferred: when the
 * layers above it close, its entry (now on top) is dropped too.
 *
 * Pops the module itself caused are counted and ignored — they can never
 * close a layer. With no layers open, Back navigates away as before.
 *
 * Tokens are stable ids, NOT stack positions: a consumed layer is spliced
 * out as soon as it closes, and if another layer still sits above it
 * (The guard is popped by Back, its close opens the leave dialog,
 * then the guard is removed below that dialog) a positional index of the
 * upper layer would silently point past the end of the stack.
 */

type Layer = {
  id: number
  close: () => void
  /** its entry was just popped by a user Back: its close() must not back() again */
  consumed?: boolean
  /** closed while a higher layer is open: its entry is dropped when it reaches the top */
  deferred?: boolean
  /** opened while our own back() was in flight: its pushState waits for that popstate */
  queued?: boolean
}

const stack: Layer[] = []
let nextId = 0
/** back()s we caused whose popstate has not arrived yet. */
let selfPops = 0
/** self-closes in this tick whose back() has not been issued yet. */
let pending = 0

const marker = () => ({ backStack: true })

window.addEventListener('popstate', () => {
  if (selfPops > 0) {
    selfPops--
    if (selfPops === 0) flushQueued()
    return // our own pop: never closes anything
  }
  const top = stack[stack.length - 1]
  if (!top) return
  // The pop already consumed the layer's entry: the close callback that
  // runs in reaction must not schedule a second back().
  top.consumed = true
  if (top.deferred) { stack.pop(); drain(); return } // closed already: no close path to run
  top.close()
})

/** Register an open layer. Returns a stable token for closeLayer. */
export function openLayer(close: () => void): number {
  let queued = false
  if (pending > 0) {
    // A layer closed this tick and its entry is still the browser's
    // current one (back() is deferred): adopt it, don't push a second.
    pending--
    history.replaceState(marker(), '', location.href)
  } else if (selfPops > 0) {
    // One of our own back()s is in flight: pushState now would race the
    // pop and lose an entry. Register at once — the token is valid and
    // closeLayer works on it — and push in flushQueued.
    queued = true
  } else {
    history.pushState(marker(), '', location.href)
  }
  const id = nextId++
  stack.push({ id, close, queued })
  return id
}

/** Remove the layer's entry (it closed by its own button / scrim / Escape). */
export function closeLayer(token: number): void {
  const idx = stack.findIndex((l) => l.id === token)
  if (idx === -1) return // unknown or already closed
  const layer = stack[idx]
  if (layer.queued) {
    // Its push never happened: it owns no entry, so a back() would eat a
    // stranger's. Splice with no history move (safe at any position — the
    // browser's order already skips it), and drop any deferred entry that
    // can reach the top because of it.
    stack.splice(idx, 1)
    drain()
    return
  }
  if (layer.consumed) {
    // Its entry was just popped by a user Back — but layers may have
    // opened above it since (its close opened one). Splice by id, never
    // by position, so the upper layers' tokens stay valid.
    stack.splice(idx, 1)
    drain()
    return
  }
  if (idx !== stack.length - 1) {
    // A higher layer is still open: `back()` would eat its entry. Drop
    // this one's when the higher layers close (drain, below).
    layer.deferred = true
    return
  }
  stack.pop()
  drain()
  if (layer.deferred) return
  pending++
  // Settle in a macrotask: a sync close watcher queues this before Vue's
  // render flush (a microtask), and a dialog opened in the same handler
  // mounts DURING that render — it must still see the pending close and
  // adopt the entry, not push a second one that the late back eats.
  setTimeout(settle, 0)
}

/** Layers opened while our own back() was in flight push their entries
 *  now, in open order. A user Back that lands while our pop is in flight
 *  is counted as one of our pops (as before this queue existed), so this
 *  flush runs before any popstate is treated as a user Back. Not proven
 *  on every browser: if Back ever skips a screen again, look here. */
function flushQueued(): void {
  for (const l of stack) {
    if (l.queued) {
      l.queued = false
      history.pushState(marker(), '', location.href)
    }
  }
}

/** Layers deferred below a layer that just closed: their entries are on
 *  top now and can be dropped, top-down. */
function settle(): void {
  const n = pending
  pending = 0
  for (let i = 0; i < n; i++) { history.back(); selfPops++ }
}

// Test hook (dev server only, never in a build): true when no history
// move the module caused is still in flight. The e2e `settle()` helper
// waits on it instead of a fixed delay. Read-only: changes nothing.
if (import.meta.env.DEV) {
  ;(window as unknown as { __cleaBackIdle?: () => boolean }).__cleaBackIdle =
    () => pending === 0 && selfPops === 0 && !stack.some((l) => l.queued)
}

function drain(): void {
  while (stack.length && stack[stack.length - 1].deferred) {
    stack.pop()
    history.back()
    selfPops++
  }
}
