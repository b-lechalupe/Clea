// The Save-bound part of the settings, shared by the two screens that
// write them: the first-run gate (SettingsGate.vue) and the settings
// panel (SettingsPanel.vue, settings shell). Same form, same
// connection test, same save — only the buttons around them differ.
//
// The form is a local reactive copy; save() copies it into the store
// (which persists it). Nothing is written before the user saves, so a
// closed tab or a discarded panel never clobbers saved settings.
import { computed, onMounted, onUnmounted, reactive, ref, watch } from 'vue'
import { lang } from '../lib/i18n'
import { buildBaseUrl, isChatModel, isEmbeddingModel, listModels, type ModelInfo } from '../lib/llm'
import { embedTexts } from '../lib/rag/embed'
import { reconfigureRag } from '../lib/rag/rag'
import { useSettingsStore } from '../stores/settings'

type TestStatus = 'idle' | 'testing' | 'ok' | 'error'
type EmbedStatus = 'idle' | 'testing' | 'ok' | 'fail'

export function useSettingsForm(opts: { autoProbe?: boolean } = {}) {
  const store = useSettingsStore()
  // false = this screen sends no request of its own: no list on open, no
  // embeddings probe. The settings panel needs that (nothing goes to a
  // typed address before Save) and loads the SAVED server's list
  // itself; the first-run gate keeps the old behaviour.
  const autoProbe = opts.autoProbe ?? true

  const form = reactive({
    endpointUrl: store.settings.endpointUrl,
    apiKey: store.settings.apiKey,
    embeddingsUrl: store.settings.embeddingsUrl,
    chatModel: store.settings.chatModel,
    embeddingsModel: store.settings.embeddingsModel,
  })

  // --- connection test ------------------------------------------------------
  // Kept as simple refs (not one union object) so the templates and
  // TypeScript stay straightforward.
  const testStatus = ref<TestStatus>('idle')
  const foundModels = ref<ModelInfo[]>([])
  // An image generator in the chat list, an embedding model in the
  // chat list — both are dead ends. The hints are optional, so a model
  // with no metadata stays in the chat list.
  const chatModels = computed(() => foundModels.value.filter(isChatModel))
  const embeddingModels = computed(() => {
    const embeds = foundModels.value.filter(isEmbeddingModel)
    return embeds.length ? embeds : foundModels.value // nothing advertised: let the user pick
  })
  const testMessage = ref('')
  let testedUrl = ''
  let testedKey = ''

  // A connection test that only checks /models hides the lexical-only
  // degradation — probe the embeddings endpoint too when a model is set.
  const embedStatus = ref<EmbedStatus>('idle')
  const embedMessage = ref('')

  /** Ask the endpoint for its model list and show the result (or the error). */
  async function runTest() {
    // Snapshot the request. A test started with an older URL/key must
    // not overwrite the result of a newer one.
    const url = form.endpointUrl.trim()
    const key = form.apiKey
    testStatus.value = 'testing'
    embedStatus.value = 'idle'
    embedMessage.value = ''
    try {
      const models = await listModels(buildBaseUrl(url), key)
      if (form.endpointUrl.trim() !== url || form.apiKey !== key) return // superseded
      // A successful call with an empty list still counts as "connected".
      foundModels.value = models
      testStatus.value = 'ok'
      testedUrl = url
      testedKey = key
    } catch (err) {
      if (form.endpointUrl.trim() !== url || form.apiKey !== key) return
      testMessage.value = err instanceof Error ? err.message : String(err)
      testStatus.value = 'error'
      return
    }
    // With an embeddings model set, prove it works — one tiny embedding.
    // shortcut: probes only after a successful main test; a separate
    // embeddingsUrl reachable while the main endpoint is down is not worth
    // a branch (the user sees the main failure anyway).
    if (!form.embeddingsModel.trim()) return
    void runEmbedProbe()
  }

  /** probe the embeddings endpoint with one tiny embedding. No
   *  model set => "idle", i.e. the lexical-only line. */
  async function runEmbedProbe() {
    if (!autoProbe) return
    // Snapshot the parameters. A probe started with an older model /
    // embeddings URL / endpoint / key must not overwrite a newer result.
    const url = form.endpointUrl.trim()
    const key = form.apiKey
    const model = form.embeddingsModel.trim()
    const embedUrl = form.embeddingsUrl.trim()
    const superseded = () =>
      form.endpointUrl.trim() !== url || form.apiKey !== key ||
      form.embeddingsModel.trim() !== model || form.embeddingsUrl.trim() !== embedUrl
    if (!model) {
      embedStatus.value = 'idle'
      embedMessage.value = ''
      return
    }
    embedStatus.value = 'testing'
    try {
      const base = buildBaseUrl(embedUrl || url)
      await embedTexts(base, key, model, ['clea'])
      if (superseded()) return
      embedStatus.value = 'ok'
    } catch (err) {
      if (superseded()) return
      embedMessage.value = err instanceof Error ? err.message : String(err)
      embedStatus.value = 'fail'
    }
  }

  // The probe result must follow the form, not just the Test button —
  // picking (or clearing) an embeddings model re-probes at once when the
  // main test succeeded; otherwise there is nothing to probe against yet,
  // so just reset to "idle" (lexical-only once a test succeeds).
  watch([() => form.embeddingsModel, () => form.embeddingsUrl], () => {
    if (testStatus.value === 'ok') void runEmbedProbe()
    else {
      embedStatus.value = 'idle'
      embedMessage.value = ''
    }
  })

  /** The list is fetched when the screen opens and whenever the URL
   *  or the key changes — no need to hunt for "Test connection".
   *  Debounced: a click that blurs the field (Close, Save…) must not have
   *  the screen re-render under the cursor mid-click — the "testing/error"
   *  line shifts the buttons 30px and swallows the mouseup. */
  let autoTimer: number | undefined
  function autoTest() {
    window.clearTimeout(autoTimer)
    autoTimer = window.setTimeout(() => {
      if (form.endpointUrl.trim() && (form.endpointUrl !== testedUrl || form.apiKey !== testedKey)) {
        void runTest()
      }
    }, 300)
  }

  onMounted(() => {
    if (autoProbe) autoTest()
  })
  onUnmounted(() => window.clearTimeout(autoTimer))

  /** True when the form is complete enough to save. */
  const canSave = computed(() => form.endpointUrl.trim() !== '' && form.chatModel.trim() !== '')

  /** Write the form to the store (and re-point the RAG worker). The
   *  caller adds its own patch — the gate's `onboardingDone`. */
  async function save(extra: Record<string, unknown> = {}) {
    await store.update({
      endpointUrl: form.endpointUrl.trim(),
      apiKey: form.apiKey.trim(),
      embeddingsUrl: form.embeddingsUrl.trim(),
      chatModel: form.chatModel.trim(),
      embeddingsModel: form.embeddingsModel.trim(),
      ...extra,
    })
    // the RAG worker was told its embeddings endpoint once, at
    // init — re-send it so a changed URL/key/model takes effect now, and
    // re-derive the vector backlog with the new model.
    void reconfigureRag()
  }

  function switchLanguage() {
    // Only two languages for now: toggle. (A menu appears if a third is added.)
    void store.update({ language: lang.value === 'en' ? 'fr' : 'en' })
  }

  return {
    store, form, canSave, save, switchLanguage,
    testStatus, testMessage, foundModels, chatModels, embeddingModels,
    embedStatus, embedMessage, runTest, autoTest,
  }
}