// Application bootstrap: creates the Vue app, installs Pinia (app state)
// and mounts it on #app. All feature code lives in src/ modules.
import { createApp } from 'vue'
import { createPinia } from 'pinia'

import App from './App.vue'
import { registerAppTools } from './lib/app-tools'
import { registerConvTools } from './lib/conv-tools'
import { registerWikiTools } from './lib/wiki-tools'
import { registerWebTools } from './lib/web-tools'
import { toSearchConfig } from './lib/web/search'
import { registerSearxng } from './lib/web/searxng'
import { useSettingsStore } from './stores/settings'
import './styles/typography.css'
import './style.css'

const app = createApp(App)
app.use(createPinia())
// Must come AFTER Pinia is installed — the executors read the
// projects store. Confidential chats still receive tools:
// the chat store sends them the local read-only subset (see
// confidentialToolDefinitions) — the registry is always consulted.
registerAppTools()
// The wiki tools read the projects store (display names), so they
// need the same Pinia-first rule as registerAppTools. Scope comes from the
// per-turn ToolContext, not from the active project.
registerWikiTools()
// Conversation exploration, same Pinia-first rule.
registerConvTools()
// web search — same Pinia-first rule; the tool is on the wire
// only while a known provider is configured (def.available).
registerSearxng() // The self-hosted SearXNG adapter, behind the same tool
// The Perplexity adapter stays in the repo and returns with Tauri (the web runtime fails its CORS preflight).
registerWebTools(() => toSearchConfig(useSettingsStore().settings.webSearch))
app.mount('#app')
