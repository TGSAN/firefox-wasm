# Firefox in WebAssembly

This project compiles the Gecko engine to WebAssembly so that Firefox can be loaded inside another browser. This port is made possible by [emscripten](https://emscripten.org/) and the [WISP protocol](https://github.com/MercuryWorkshop/wisp-protocol) for networking support.

<img width="1920" height="1080" alt="ss-2026-07-15T16:17:54 137585236-04:00" src="https://github.com/user-attachments/assets/9fd4cc37-d76c-47a7-b31a-a8ddbbb37dc5" />

# BUILD INSTRUCTIONS
Must build on linux. Building on mac is not currently supported.

prequisites
- libpulse-dev
- node + pnpm

```bash
emsdk install 6.0.1
emsdk activate 6.0.1
rustup target add wasm32-unknown-emscripten
make web
```

The ESR 153 build requires the Gecko revision pinned in `Makefile`. If that
revision is available only locally, supply `FIREFOX_URL=file:///path/to/gecko`
when fetching into a fresh checkout (`make firefox`). An existing `firefox/`
checkout must match the pin. When upgrading, move any old or unmarked engine
object directory aside before building; the build does not delete it.

For high-DPI embedding, pass `{ width: cssWidth, height: cssHeight, dpr }` to
`new Gecko(...)` so the first frame uses the host's device pixel ratio. After
`init()`, call `gecko.setViewport(cssWidth, cssHeight, dpr)` when the viewport
or its display scale changes. Use the DPR of the window showing the canvas.
The engine sizes its backing store and maps pointer positions internally; do
not scale the canvas or write `layout.css.devPixelsPerPx` in the host. Omitting
`dpr` preserves the backing-pixel constructor API; `resize(width, height)` is
still a low-level backing-store resize. Deploy the JS and WASM as a pair.

ESR keeps Gecko's default add-on version compatibility checks; the old
Nightly-specific compatibility override is not applied.

# JIT
This project contains an attempt at a JS->WASM JIT. It is currently not usable on many websites. It can be toggled with the environment variable `GECKO_NOWASMJIT=1`
