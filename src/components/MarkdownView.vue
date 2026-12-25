<!--
  Markdown renderer: marked (parse) + DOMPurify (sanitize), so model
  output is rendered as rich text but can never inject scripts.

  Unit C1 (e2e/mockups/chat.html "MARKDOWN READER" +
  renderMd): formulas with Temml, closed code blocks colored with
  highlight.js and a copy button, tables in a scrolling region, task
  boxes. Unit C3: data: images render at once (caption optional); a
  remote image is an inert marker the model text can never turn into a
  request — it becomes a card, and only a confirmed click loads an
  <img> (no-referrer). The sanitizer allowlist never widens: marked
  emits inert markers (a class + the source as escaped text), DOMPurify
  cleans, and only then are formulas, colors and the copy button put on
  the cleaned DOM. No style, no foreign src, no MathML ever comes from
  the model.
-->
<script setup lang="ts">
import { computed, ref } from 'vue'
import { marked } from 'marked'
import DOMPurify from 'dompurify'
import temml from 'temml'
import hljs from 'highlight.js/lib/common'
import { t, tf } from '../lib/i18n'
import { toast } from '../lib/toast'
import { partial } from '../lib/mdPartial'
import { parseCsv } from '../lib/csv'
import { ICONS } from '../lib/icons'
import { theme } from '../lib/theme'
import { brandUrl } from '../lib/brand'
import ModalDialog from './ModalDialog.vue'

// Live: the answer is still being written — render
// partial(text) and hold back the last, not-yet-closed code block.
// noRemote: confidential conversation — remote images are
// blocked outright, no confirm card.
// paraph: finished assistant answer — its last line gets the kit 04
// paraphe (17px quill, hidden until ChatView's layout pass reveals
// it; the just-finished message's one waits for the quill's flight):
// the last paragraph, or the last item when the answer ends with a
// list. Ending with a code block or a table gets none. ChatView
// passes it only on the turn's last text segment, so there is
// exactly one paraphe per turn, on its last line.
const props = defineProps<{ text: string; live?: boolean; noRemote?: boolean; paraph?: boolean }>()

// URLs the user confirmed (loaded) / that failed to load (error
// text). Reactive, so a change re-runs the computed and re-decorates.
const allowed = ref(new Set<string>())
const failed = ref(new Set<string>())
const pending = ref<{ url: string; host: string } | null>(null)

// Indexes of the code blocks whose preview is shown (reactive, so a
// change re-runs the computed — same shape as the image Sets; a re-render
// must not close an opened preview). `seen` keeps the built box around,
// hidden, once it has been opened (the mockup's addPreview behavior).
const open = ref(new Set<number>())
const seen = ref(new Set<number>())
const fullPv = ref<{ kind: PvKind; code: string } | null>(null)

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
// The copy icon is the registry's (Icon.vue draws the same one); the three
// below are drawn once, here.
const COPY_SVG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' + ICONS.copy + '</svg>'
const CHECK_SVG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m4.5 12.5 5 5L20 6.5"/></svg>'
const IMG_SVG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14" rx="2.5"/><circle cx="8.5" cy="10" r="1.5"/><path d="m4 17 5-4.5 3.5 3 3-2.5L20 17"/></svg>'
const FULL_SVG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/></svg>'

// The closed-block kinds that get a preview (mockup kindOf).
export type PvKind = 'svg' | 'html' | 'md' | 'csv'
const PV_KINDS: Record<string, PvKind> = { html: 'html', htm: 'html', markdown: 'md', md: 'md', csv: 'csv' }
function kindOf(lang: string | undefined, code: string): PvKind | undefined {
  const l = (lang ?? '').toLowerCase()
  if (l === 'svg' || ((l === 'xml' || l === 'html') && /^\s*(<\?xml[^>]*>\s*)?<svg[\s>]/i.test(code))) return 'svg'
  return PV_KINDS[l]
}

// Configure marked once for the app's needs: GitHub-flavored tables +
// single newlines become <br> (chat feel).
marked.setOptions({ gfm: true, breaks: true })

// Model output is untrusted: it is rendered through an
// ALLOWLIST, not a blocklist. The list only shrinks as features move
// after the sanitizer (copy button, icons): button/svg/path/rect left,
// target/rel is now set in the hook below.
const SANITIZE = {
  ALLOWED_TAGS: [
    // prose (marked, GFM + breaks)
    'p', 'br', 'hr', 'strong', 'em', 'del', 'code', 'pre', 'blockquote',
    'a', 'img', 'ul', 'ol', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
    'table', 'thead', 'tbody', 'tr', 'th', 'td',
    // the codeblock card and inert markers below (this component's own output)
    'div', 'span',
  ],
  ALLOWED_ATTR: ['href', 'src', 'title', 'alt', 'class'],
}
// Remote <img> is the one src on the allowlist: only inline
// data:image/ URLs survive (they make no request — a data: text/html
// or script URL would). The check runs on ANY element carrying a src,
// so a future allowlist addition can not silently re-open the exfil
// path. Links open in a new tab, safely.
DOMPurify.addHook('afterSanitizeAttributes', (node) => {
  if (node.hasAttribute('src') && !/^data:image\//i.test(node.getAttribute('src') ?? '')) node.remove()
  if (node.tagName === 'A') {
    node.setAttribute('target', '_blank')
    node.setAttribute('rel', 'noopener noreferrer')
  }
})

// Math extensions (mockup's exact regexes): the renderer emits an inert
// marker — a class and the source as escaped text — and Temml is applied
// only after sanitizing (decorate()). Inline: no space right after the
// opening $ nor before the closing one, no digit after the closing one,
// so "5 $ and 10 $" stays text.
marked.use({
  extensions: [
    {
      name: 'mathBlock',
      level: 'block',
      start: (s: string) => s.search(/\$\$|\\\[/),
      tokenizer(s: string) {
        const m = /^\$\$([\s\S]+?)\$\$[ \t]*(?:\n|$)/.exec(s) || /^\\\[([\s\S]+?)\\\][ \t]*(?:\n|$)/.exec(s)
        if (m) return { type: 'mathBlock', raw: m[0], tex: m[1] }
      },
      renderer: (tok: { tex: string }) => `<span class="mth block">${esc(tok.tex)}</span>`,
    },
    {
      name: 'mathInline',
      level: 'inline',
      start: (s: string) => s.search(/\$|\\\(/),
      tokenizer(s: string) {
        const m =
          /^\$(?![\s$])((?:\\.|[^$\\\n])*?[^\s$\\])\$(?![\d$])/.exec(s) || /^\\\(([^\n]+?)\\\)/.exec(s)
        if (m) return { type: 'mathInline', raw: m[0], tex: m[1] }
      },
      renderer: (tok: { tex: string }) => `<span class="mth">${esc(tok.tex)}</span>`,
    },
  ] as never,
  renderer: {
    // Fenced code => the codeblock card. No button here: it is built after
    // sanitizing (decorate), handled by click delegation below.
    code({ text, lang }) {
      const l = (lang || '').split(/\s/)[0]
      return (
        `<div class="codeblock"><div class="cb-head"><span>${esc(l || t('md.plainText'))}</span></div>` +
        `<pre><code${l ? ` class="language-${esc(l)}"` : ''}>${esc(text.replace(/\n$/, ''))}</code></pre></div>`
      )
    },
    checkbox({ checked }) {
      return `<span class="tbox${checked ? ' on' : ''}"></span>`
    },
    // Data:image/ renders at once; https:// Is an inert marker (the
    // URL and alt as escaped TEXT, no attribute — decorate turns it
    // into a card, and nothing may load before the user confirms);
    // anything else is its alt text only.
    image({ href, title, text }) {
      const alt = text ?? ''
      if (/^data:image\//i.test(href))
        return `<img src="${esc(href)}" alt="${esc(alt)}">` + (title ? `<span class="imgcap">${esc(title)}</span>` : '')
      if (/^https:\/\//i.test(href))
        return `<span class="rimg"><span class="rimg-u">${esc(href)}</span><span class="rimg-a">${esc(alt)}</span></span>`
      return esc(alt)
    },
  },
})

// (mockup htmlDoc + CSP): the HTML preview gets its OWN sanitize
// pass — no script, no link, no form — then it is isolated (empty
// sandbox, caller) and cut from the network (CSP). A page with a script
// can redirect and leak even inside a sandbox, so scripts stay out.
const CSP = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:; form-action 'none'; base-uri 'none'"
function htmlDoc(code: string): string {
  const safe = DOMPurify.sanitize(code, {
    FORCE_BODY: true,
    ADD_TAGS: ['style'],
    FORBID_TAGS: ['script', 'iframe', 'object', 'embed', 'form', 'input', 'button', 'textarea', 'select', 'link', 'meta', 'base', 'video', 'audio', 'picture', 'source'],
    FORBID_ATTR: ['href', 'xlink:href', 'srcset', 'action', 'formaction', 'ping', 'poster', 'background'],
    ALLOW_DATA_ATTR: false,
  })
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${CSP}"><meta name="viewport" content="width=device-width"><style>body{margin:16px;font:15px/1.6 system-ui,sans-serif;color:#262624;background:#fff}img{max-width:100%}</style></head><body>${safe}</body></html>`
}

// (mockup preview): every node built with DOM APIs; model text only
// through textContent, attribute values, or the sanitized srcdoc.
function previewEl(kind: PvKind, code: string): HTMLDivElement {
  const d = document.createElement('div')
  d.className = `pv pv-${kind}`
  if (kind === 'svg') {
    const i = document.createElement('img')
    i.alt = t('md.svgAlt')
    i.src =
      'data:image/svg+xml;charset=utf-8,' +
      encodeURIComponent(/xmlns=/.test(code) ? code : code.replace(/<svg/i, '<svg xmlns="http://www.w3.org/2000/svg"'))
    d.append(i)
    return d
  }
  if (kind === 'md') {
    // The same reader, without previews inside (mockup opt.nested).
    const x = document.createElement('div')
    x.className = 'markdown'
    x.innerHTML = DOMPurify.sanitize(marked.parse(code, { async: false }) as string, SANITIZE)
    decorate(x, { nested: true })
    d.append(x)
    return d
  }
  if (kind === 'csv') {
    const r = parseCsv(code)
    const n = 200
    const m = document.createElement('div')
    m.className = 'markdown'
    const tw = document.createElement('div')
    tw.className = 'tw'
    tw.tabIndex = 0
    tw.setAttribute('role', 'region')
    tw.setAttribute('aria-label', t('md.table'))
    const table = document.createElement('table')
    const hr = document.createElement('tr')
    for (const h of r[0] ?? []) {
      const th = document.createElement('th')
      th.textContent = h
      hr.append(th)
    }
    const thead = document.createElement('thead')
    thead.append(hr)
    table.append(thead)
    const tbody = document.createElement('tbody')
    for (const row of r.slice(1, n + 1)) {
      const tr = document.createElement('tr')
      for (const c of row) {
        const td = document.createElement('td')
        td.textContent = c
        tr.append(td)
      }
      tbody.append(tr)
    }
    table.append(tbody)
    tw.append(table)
    m.append(tw)
    d.append(m)
    if (r.length > n + 1) {
      const p = document.createElement('p')
      p.className = 'pvn'
      p.textContent = tf('md.csvMore', { n, total: r.length - 1 })
      d.append(p)
    }
    return d
  }
  const f = document.createElement('iframe')
  f.setAttribute('sandbox', '') // present and EMPTY: no script, no same origin
  f.setAttribute('referrerpolicy', 'no-referrer')
  f.title = t('md.htmlTitle')
  f.srcdoc = htmlDoc(code)
  const p = document.createElement('p')
  p.className = 'pvn'
  p.textContent = t('md.htmlNote')
  d.append(f, p)
  return d
}

// Post-processing on the CLEANED DOM only: Temml formulas,
// highlight.js colors + copy button, scrolling tables, task boxes.
// opt.openLast: the still-open last block. opt.nested: a preview's
// own Markdown — no preview toggles inside it. opt.live: the answer
// is still being written — no previews at all (mockup !opt.live).
function decorate(root: ParentNode, opt: { openLast?: boolean; nested?: boolean; live?: boolean; paraph?: boolean } = {}) {
  if (opt.paraph) {
    const last = root.lastElementChild
    let host: Element | null = null
    if (last?.tagName === 'P') {
      host = last
    } else if (last && (last.tagName === 'UL' || last.tagName === 'OL')) {
      // The last item, nested ones included: the deepest last <li>
      // in document order is the answer's last line.
      const items = last.querySelectorAll('li')
      host = items[items.length - 1] ?? null
    }
    if (host) {
      const mark = document.createElement('span')
      mark.className = 'clea-paraph'
      mark.setAttribute('aria-hidden', 'true')
      mark.setAttribute('data-hidden', '')
      const img = document.createElement('img')
      img.src = brandUrl('quill-paraphe', theme.value === 'day')
      img.alt = ''
      mark.append(img)
      host.append(mark)
    }
  }
  root.querySelectorAll('.mth').forEach((el) => {
    const m = el as HTMLElement
    const tex = m.textContent ?? ''
    try {
      temml.render(tex, m, {
        displayMode: m.classList.contains('block'),
        throwOnError: true,
        trust: false,
        maxExpand: 500,
        maxSize: [20, 20],
      })
    } catch {
      m.textContent = tex
      m.classList.add('bad')
      m.title = t('md.badFormula')
    }
  })
  root.querySelectorAll('.codeblock').forEach((el, i, all) => {
    // The still-open last block shows as a block, but no colors and
    // no copy button yet — both come back once it closes.
    if (opt.openLast && i === all.length - 1) return
    const block = el as HTMLElement
    const code = block.querySelector('code') as HTMLElement | null
    if (!code) return
    const l = /language-([\w+#-]+)/.exec(code.className)?.[1]
    if (l && hljs.getLanguage(l)) {
      code.innerHTML = hljs.highlight(code.textContent ?? '', { language: l, ignoreIllegals: true }).value
    }
    const head = block.querySelector('.cb-head')
    if (!head) return
    const copy = copyButton()
    const kind = !opt.live && !opt.nested ? kindOf(l, code.textContent ?? '') : undefined
    if (!kind) {
      head.append(copy)
      return
    }
    // (mockup addPreview): the Code/Preview group + full-screen button
    // land in the card head, nothing of the preview exists before
    // "Preview" is pressed. Order: label, group, full, copy.
    const group = document.createElement('div')
    group.className = 'pvt'
    group.setAttribute('role', 'group')
    group.setAttribute('aria-label', t('md.view'))
    const bCode = document.createElement('button')
    bCode.type = 'button'
    bCode.textContent = t('md.code')
    bCode.dataset.pv = 'code'
    bCode.dataset.i = String(i)
    const bPrev = document.createElement('button')
    bPrev.type = 'button'
    bPrev.textContent = t('md.preview')
    bPrev.dataset.pv = 'preview'
    bPrev.dataset.i = String(i)
    group.append(bCode, bPrev)
    const full = document.createElement('button')
    full.type = 'button'
    full.className = 'cb-copy'
    full.dataset.pvFull = String(i)
    block.dataset.pvKind = kind
    full.hidden = true
    full.setAttribute('aria-label', t('md.fullPreview'))
    full.title = t('md.fullPreview')
    full.innerHTML = FULL_SVG
    head.append(copy)
    copy.before(group, full)
    const on = open.value.has(i)
    bCode.setAttribute('aria-pressed', String(!on))
    bPrev.setAttribute('aria-pressed', String(on))
    const pre = block.querySelector('pre') as HTMLElement | null
    if (pre) pre.hidden = on
    full.hidden = !on
    block.classList.toggle('pvon', on)
    // Once opened, the box stays in the card (hidden) — the mockup's
    // addPreview never destroys it.
    if (seen.value.has(i)) {
      const box = previewEl(kind, code.textContent ?? '')
      box.hidden = !on
      block.append(box)
    }
  })
  root.querySelectorAll('table').forEach((tb) => {
    // A preview's own tables are already wrapped by that preview's
    // render — a second wrap would leave two .tw regions in .pv-csv.
    if (tb.closest('.pv')) return
    const w = document.createElement('div')
    w.className = 'tw'
    w.tabIndex = 0
    w.setAttribute('role', 'region')
    w.setAttribute('aria-label', t('md.table'))
    tb.replaceWith(w)
    w.append(tb)
  })
  root.querySelectorAll('.tbox').forEach((b) => {
    b.setAttribute('role', 'img')
    b.setAttribute('aria-label', b.classList.contains('on') ? t('md.done') : t('md.todo'))
  })
  // The inert remote-image markers become real nodes here, on the
  // cleaned DOM, built with DOM APIs only (textContent / attributes —
  // never model text into an HTML string).
  root.querySelectorAll('.rimg').forEach((el) => {
    const span = el as HTMLElement
    const url = span.querySelector('.rimg-u')?.textContent ?? ''
    const alt = span.querySelector('.rimg-a')?.textContent ?? ''
    let host: string
    try {
      host = new URL(url).host
    } catch {
      span.replaceWith(document.createTextNode(alt))
      return
    }
    if (props.noRemote) {
      const s = document.createElement('small')
      s.textContent = tf('md.remoteBlocked', { host })
      span.replaceChildren(s)
      return
    }
    if (failed.value.has(url)) {
      const s = document.createElement('small')
      s.textContent = t('md.remoteError')
      span.replaceChildren(s)
      return
    }
    if (allowed.value.has(url)) {
      const i = document.createElement('img')
      i.src = url
      i.alt = alt
      i.referrerPolicy = 'no-referrer'
      i.className = 'rimg-img'
      span.replaceChildren(i)
      return
    }
    const b = document.createElement('button')
    b.type = 'button'
    b.dataset.testid = 'remote-image'
    b.dataset.url = url
    b.innerHTML = IMG_SVG
    const wrap = document.createElement('span')
    const tt = document.createElement('b')
    tt.textContent = alt || t('md.image')
    const sub = document.createElement('small')
    sub.textContent = tf('md.remoteCard', { host })
    wrap.append(tt, sub)
    b.append(wrap)
    // Inside the .rimg wrapper, as in the mockup: its CSS styles the
    // card (.rimg button, b, small, svg).
    span.replaceChildren(b)
  })
}

// Built in code, never from the model: the copy button of a code card.
function copyButton(): HTMLButtonElement {
  const b = document.createElement('button')
  b.type = 'button'
  b.className = 'cb-copy'
  b.dataset.testid = 'copy-code'
  b.setAttribute('aria-label', t('md.copyCode'))
  b.title = t('chat.copy')
  b.innerHTML = COPY_SVG
  return b
}

const html = computed(() => {
  const p = props.live ? partial(props.text ?? '') : { text: props.text ?? '' }
  const clean = DOMPurify.sanitize(marked.parse(p.text, { async: false }) as string, SANITIZE)
  const tpl = document.createElement('template')
  tpl.innerHTML = clean
  decorate(tpl.content, { openLast: props.live && !!p.open, live: props.live, paraph: !!props.paraph && !props.live })
  return tpl.innerHTML
})

// The full-screen sheet's content — a fresh preview of that block.
const fullHtml = computed(() => {
  const f = fullPv.value
  if (!f) return ''
  const host = document.createElement('div')
  host.append(previewEl(f.kind, f.code))
  return host.innerHTML
})

// The confirm card's dialog — the full address is shown because it
// can carry data a poisoned text slipped in (mockup).
function onConfirmImage() {
  if (pending.value) allowed.value.add(pending.value.url)
  pending.value = null
}
// error events do not bubble: capture on the root, and only our own
// confirmed images are marked failed.
function onImgError(e: Event) {
  const img = e.target as HTMLImageElement | null
  if (!img) return
  if (img.classList.contains('rimg-img')) {
    failed.value.add(img.getAttribute('src') ?? '')
    return
  }
  // A broken data: SVG (v-html keeps no onerror listeners) says so,
  // like the mockup. The mutation survives until the next re-render,
  // which re-fires this handler.
  const pv = img.closest('.pv-svg')
  if (pv) pv.textContent = t('md.svgBad')
}

function onCodeCopy(e: MouseEvent) {
  const el = e.target as Element | null
  const remote = el?.closest('[data-testid="remote-image"]') as HTMLElement | null
  if (remote) {
    const url = remote.dataset.url ?? ''
    try {
      pending.value = { url, host: new URL(url).host }
    } catch {
      /* unparseable URL: no dialog — the card already never loads */
    }
    return
  }
  // The Code/Preview toggle — the opened blocks live in a reactive
  // Set read in the computed, so the state survives re-renders.
  const pv = el?.closest('[data-pv]') as HTMLElement | null
  if (pv) {
    const i = Number(pv.dataset.i)
    if (pv.dataset.pv === 'preview') {
      open.value.add(i)
      seen.value.add(i)
    } else open.value.delete(i)
    return
  }
  // The full-screen button (it wears the .cb-copy look, so this
  // check comes before the copy branch).
  const full = el?.closest('[data-pv-full]') as HTMLElement | null
  if (full) {
    const block = full.closest('.codeblock') as HTMLElement | null
    const kind = block?.dataset.pvKind as PvKind | undefined
    if (kind) fullPv.value = { kind, code: block?.querySelector('code')?.textContent ?? '' }
    return
  }
  const btn = el?.closest('.cb-copy') as HTMLButtonElement | null
  if (!btn) return
  const text = btn.closest('.codeblock')?.querySelector('code')?.textContent ?? ''
  // No clipboard API at all on a plain-http origin (not a secure
  // context): say so too, not only when writeText rejects.
  if (!navigator.clipboard) toast(t('md.copyFailed'))
  else navigator.clipboard.writeText(text).then(() => toast(t('md.codeCopied')), () => toast(t('md.copyFailed')))
  btn.innerHTML = CHECK_SVG
  btn.title = t('chat.copied') // The icon alone said nothing
  setTimeout(() => {
    btn.innerHTML = COPY_SVG
    btn.title = t('chat.copy')
  }, 1400)
}
</script>

<template>
  <div class="markdown clea-prose" v-html="html" @click="onCodeCopy" @error.capture="onImgError"></div>
  <!-- Teleported: inside the thread, an ancestor that creates a
       containing block would clip the scrim to the message column. -->
  <Teleport to="body">
  <ModalDialog
    v-if="pending"
    :title="t('md.remoteTitle')"
    :text="tf('md.remoteText', { host: pending.host })"
    :confirm-label="t('md.remoteShow')"
    :cancel-label="t('chat.cancel')"
    @confirm="onConfirmImage"
    @cancel="pending = null"
  >
    <span class="url">{{ pending.url }}</span>
  </ModalDialog>
  </Teleport>
  <Teleport to="body">
  <ModalDialog
    v-if="fullPv"
    :title="t('md.fullTitle')"
    full
    :confirm-label="t('chat.cancel')"
    @cancel="fullPv = null"
  >
    <div class="fbody" v-html="fullHtml" @error.capture="onImgError"></div>
  </ModalDialog>
  </Teleport>
</template>
