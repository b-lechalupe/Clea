<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="public/brand/clea-signature-nuit.svg">
    <img alt="Clea — chapeau et plume" src="public/brand/clea-signature-jour.svg" width="360">
  </picture>
</p>

# Clea

Clea is an AI chat client, inspired by earlier versions of Claude's UI.

It features a simple project system: each project holds its own prompt,
conversations and wiki. The assistant uses that wiki as its memory: it
writes down what is worth keeping, and you can read and edit every note.

All it needs is an OpenAI-compatible endpoint; there is no other backend
for the chat itself.
Conversations, projects, prompts, settings and the wiki are stored in your
browser.

Need your conversations on another device? Sync them peer to peer over
WebRTC, end-to-end encrypted.

Every optional feature that weakens your privacy is opt-in and states
clearly what is sent, and to whom.

> **Status:** early release. Expect rough edges.

## Quickstart

### Host it

This is the easiest way to get started: download the v0.1.0 release,
uncompress it, and serve it with any HTTP server:

```bash
wget https://github.com/b-lechalupe/clea/releases/download/v0.1.0/clea-v0.1.0-web-build.tar.xz
tar -xvf clea-v0.1.0-web-build.tar.xz
python3 -m http.server -b 127.0.0.1 8080
```

### From our instance

The author hosts an instance for convenience:
https://clea.space-pancake.net

HTTPS is enabled, so your OpenAI endpoint also needs to be served
behind HTTPS — except for a model on the same machine
(`localhost` / `127.0.0.1`), which Chrome and Firefox treat as
trustworthy (see below).

Open it, enter your model server's address, pick a model, and start
chatting.

### What your model server needs

Clea runs in your browser and calls your server **directly** from there.
So the server must:

- **speak the OpenAI API** (`/v1/chat/completions`, `/v1/models`):
  llama.cpp, llama-swap, Ollama, vLLM, LM Studio and hosted relays all do;
- **accept requests from Clea's address (CORS)**: llama.cpp does by
  default; vLLM needs `--allowed-origins` including Clea's address
  (older releases allowed any origin by default); Ollama needs
  `OLLAMA_ORIGINS` set to Clea's address, LM Studio its CORS option;
- **be reachable over HTTPS** when Clea is served over HTTPS (the browser
  blocks plain HTTP calls from an HTTPS page). `localhost` and `127.0.0.1`
  are the exception in Chrome and Firefox, so a model running on the same
  machine works as is;
- **support tool calling**, ideally. The wiki and web search are tools;
  if the server rejects the `tools` field itself (a 400/422 naming it),
  Clea retries the turn without tools and the chat still works.

An embedding model is optional: it only improves wiki search.

### Your data

Everything lives in your browser's storage (IndexedDB), on that device
only, unless you sync it. **Clearing the site's data deletes it**: use
*Settings → Data → Export all* now and then.

Supported browsers: recent Chrome, Firefox, Edge and Safari (desktop
and mobile).

## Host the sync relay yourself

Devices find each other through a small, stateless WebSocket relay. It
only passes connection setup messages between paired devices; your data
never goes through it, and it stores nothing.

In **Self-hosted** mode the app connects to the relay address you set
in Settings → Sync (a full `ws://` or `wss://` URL), so run it next to the app
and proxy that path:

```bash
SIGNAL_TRUST_PROXY=1 node tools/signal/index.mjs 8790
```

```nginx
location /signal {
    proxy_pass http://127.0.0.1:8790;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
}
```

| Variable | Meaning |
|---|---|
| `SIGNAL_ALLOWED_ORIGINS` | Comma-separated origins allowed to connect. Only needed when the app is served from another host than the relay. |
| `SIGNAL_TRUST_PROXY` | `1` to read the client IP from `X-Real-IP` / `X-Forwarded-For`. Set it only behind your own reverse proxy, which must set those headers. |
| `SIGNAL_PRESENCE_TTL` | Milliseconds before a silent device is considered gone (default 30000). |
| `TURN_AUTH_SECRET` | Lets the relay hand out short-lived TURN credentials (see below). Without it, devices connect with STUN only. |

Sync only runs while Clea is open: mobile browsers cut the connection as
soon as the page is hidden or the phone is locked.

### STUN and TURN

Two devices behind different networks often need a TURN server to reach
each other. Clea works with [coturn](https://github.com/coturn/coturn) in
its shared-secret mode: set `use-auth-secret` and
`static-auth-secret=<secret>` in coturn, and the same secret as
`TURN_AUTH_SECRET` for the relay. The relay mints short-lived TURN
credentials — there is no password to type in the app.

The servers are chosen in Settings → Sync, per device:

- **Off** — no sync.
- **Managed** — Clea's own VPS, `clea.space-pancake.net`, for the relay
  and for STUN/TURN.
- **Self-hosted** — your relay address, plus an optional STUN and an
  optional TURN address. A pairing code carries these servers to the device
  that scans it.

### Web search

Clea queries SearXNG from the browser. The instance needs JSON output and
a CORS header: see [docs/SEARXNG.md](docs/SEARXNG.md).

## Development

```bash
npm install
npm run dev          # http://127.0.0.1:5173 (also reachable on your LAN)
npm run test:unit    # Node's own test runner, no browser
npm run test:e2e     # Playwright + Chromium against a stub OpenAI server
```

The e2e suite starts the dev server if none is running. It uses the
system Chromium; set `CHROMIUM=/path/to/browser` to use another one.
CI runs the license check, the type check, the unit tests and the e2e
suite on every push and pull request.

Agent conventions and invariants are in [AGENTS.md](AGENTS.md).

## Where it's going

- **Desktop and mobile apps, built with [Tauri](https://tauri.app/)**,
  alongside the web version. A web page may only call servers that allow
  it (CORS), and that is what holds several features back today. A native
  app calls any server directly: model servers without CORS headers,
  reading web pages for the assistant, other web search providers such as
  Perplexity, and MCP tools.

## Questions

> Is it yet another vibe-coded chat application?

It is.

> Why?

I found the existing open-source applications unpleasant to use, or too
focused on tech enthusiasts. I wanted an application for people who
self-host their models and want a bit of privacy, but who just want to use
a simple app for everyday use.

> I want feature X

Open an issue, or upvote an existing one that covers your need. I may
decline a feature that strays too far from the project's philosophy.

> I want to contribute

Please open an issue to discuss it first. Pull requests that were not
discussed beforehand will be closed.

> This sucks

Feel free to fork it! It's MIT. Enjoy!

> Who actually developed this thing?

Various versions of Claude and a self-hosted Qwen: Claude as the planner
and tester, Qwen as the developer.

> So you did nothing yourself?

Mostly testing, and deciding what the project should and shouldn't be.

> I don't trust you

The whole source is here: read it, or ask any LLM to audit it, then build
it and host it yourself. Clea is 100% static files; the sync relay is a
single small Node script ([tools/signal/index.mjs](tools/signal/index.mjs)).

## License

[MIT](LICENSE)

Third-party components shipped in the static build: Vite generates
`dist/licenses.md` (bundled JavaScript dependencies, with their license
texts), and [public/THIRD-PARTY-NOTICES.txt](public/THIRD-PARTY-NOTICES.txt)
covers what that does not — fonts, the Dexie NOTICE, and non-distributed
components. (The notices file itself is copied into `dist/` by the build.)
