---
name: render
description: Render a molecule, chart, heatmap, or MSA to an inline terminal image from a `<png>.render.json` sidecar (schema render-live-v1). Use when a renderer has emitted a PNG plus its adjacent render sidecar and you want to view it inline, optionally re-rendered at a chosen resolution.
---

# Render

Turns a renderer output described by a `render-live-v1` sidecar into an inline
image. The `render` tool validates the sidecar adjacent to the PNG
(`<png>.render.json`), resolves the executable from a trusted allowlist keyed by
the sidecar's `kind` (never from the sidecar itself), and re-renders the data at
the requested pixel size.

## When to use

- A renderer wrote `frame.png` and `frame.png.render.json` and you want to see it.
- You need the same structure re-rendered larger/smaller.

## Sidecar contract (`<png>.render.json`)

```json
{
  "schema": "render-live-v1",
  "kind": "molecule",
  "dataPath": "/abs/path/to/model.pdb",
  "source": "1ABC",
  "presentation": { "mode": "cartoon", "color": "chain" },
  "overlays": [{ "chain": "A", "residueNumber": 10, "color": "FF0000" }]
}
```

- `kind`: one of `molecule`, `chart`, `heatmap`, `msa`. Selects the trusted
  binary (`molecule` → `$PROTEINVIEW_BIN` or `proteinview`).
- `dataPath`: absolute path to a regular data file (validated, size-capped).
- `presentation`: kind-scoped, value-whitelisted (molecule `mode`/`color` are
  enum-checked).
- No binary/argv field is honored — the executable is trusted-side only.

## Tool

`render({ path, widthPx?, heightPx? })` — `path` is the PNG (its `.render.json`
sidecar must exist). Returns the inline PNG plus a text digest. Defaults
1024x768, clamped to 64..4096.

## Not yet available

Interactive rotate/zoom/pan (the live `--panel-server` panel) is ported at the
client layer but not yet mounted as a focusable TUI surface.
