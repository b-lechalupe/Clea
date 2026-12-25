# Self-hosting SearXNG for Clea's web search

Clea calls SearXNG **from the browser**, so the instance must (a) answer
`format=json` and (b) send a CORS header for Clea's address.

## (a) Enable the JSON format

SearXNG answers `html` only by default; a `format=json` request gets a
**403** until enabled. In `settings.yml`, then restart:
`search.formats: [html, json]`

## (b) Send a CORS header

In the reverse proxy (nginx) location that forwards to SearXNG:

```nginx
location / {
    add_header Access-Control-Allow-Origin "https://your-clea.example" always;
    proxy_pass http://127.0.0.1:8080;
}
```

`always` matters: without it nginx drops the header on error replies
(403, 429), the browser hides them, and Clea can only say the engine is
unreachable instead of why. Not `*` when the instance is public. A plain
`GET …&format=json` sends no custom headers, so there is no preflight —
one header is enough.

## (c) Protect it with a key (optional)

An instance reachable from the internet answers anyone who finds it. To
keep it for yourself, nginx can require a pre-shared key that Clea sends as
`Authorization: Bearer <key>` (paste the same key in Clea's settings,
"Access key"). Use a long random one: `openssl rand -hex 32`.

The `Authorization` header makes the browser send a **preflight** (OPTIONS)
first, and a preflight carries no custom headers — the OPTIONS reply must
therefore be answered **without** the key. Replace the (b) block's location
with this one when a key is used:

```nginx
location / {
    add_header Access-Control-Allow-Origin "https://your-clea.example" always;
    if ($request_method = OPTIONS) {
        add_header Access-Control-Allow-Origin "https://your-clea.example" always;
        add_header Access-Control-Allow-Headers "Authorization" always;
        add_header Access-Control-Max-Age 86400 always;
        return 204;
    }
    if ($http_authorization != "Bearer CHANGE-ME") {
        return 401;
    }
    proxy_pass http://127.0.0.1:8080;
}
```

- `Allow-Origin` is repeated inside the OPTIONS `if`: an `if` block with its
  own `add_header` does not inherit the location's.
- `Allow-Headers "Authorization"` tells the browser the preflight may send
  the key; `Max-Age 86400` caches the preflight for a day.
- The 401 `if` has no `add_header` of its own, so it **inherits** the
  location's `Allow-Origin` — the browser can then read the 401 and Clea
  says the key was rejected.
- `return 204` answers the preflight with no body; the 401 check runs only
  for real requests, never for the preflight.

Check (with the key):

```sh
curl -i -H 'Origin: https://your-clea.example' -H 'Authorization: Bearer CHANGE-ME' 'https://your-searxng.example/search?q=test&format=json'
```

Expect a JSON body and `Access-Control-Allow-Origin`; the same without the
`Authorization` header gives a 401 (with the header, still readable).

## The limiter

A public instance usually runs `server.limiter: true` and may answer **429**;
on a private instance it can stay off.

## Check

```sh
curl -i -H 'Origin: https://your-clea.example' 'https://your-searxng.example/search?q=test&format=json'
```

Expect a JSON body and the header; a 403 means step (a) is missing.
