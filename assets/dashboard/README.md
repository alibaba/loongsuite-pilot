# LoongSuite Pilot Dashboard

The local dashboard starts and stops with the collector. Open:

```text
http://127.0.0.1:8765/
```

The HTTP server exposes only:

- `GET /` - this static page.
- `GET /metrics-summary.json` - the collector's usage summary with display data.

The collector produces up to 30 days of usage totals and trends with or
without JSONL output. The page shows Agent, model, provider, and repository
sections when the summary includes those breakdowns.

On the first visit, the page selects Simplified Chinese when the browser's
preferred language starts with `zh`; otherwise it uses English. The language
selector in the header applies immediately to labels, states, errors,
accessibility text, numbers, dates, and times. The choice is saved in
`localStorage` when available; the dashboard continues to work when browser
storage is blocked.

The server binds to `127.0.0.1` on `dashboard.port` (default `8765`) and does not open the system browser.
