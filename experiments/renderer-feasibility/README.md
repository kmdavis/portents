# Renderer feasibility experiment

This isolated React experiment compares the same `RollPanel`, shared presentation model/controller, synthetic bridge, status-edit form, and scenarios through three primitive providers: Portents React DOM, OpenAI Apps SDK UI, and neutral React. It has no production command authority, live server, model credentials, or native host runtime. The renderer selector, theme, viewport, and scenario are URL-backed. Renderer-only builds use the same `web/index.html` entry but alias exactly one primitive provider and its stylesheet; the selector build is reported separately.

Run these commands from this directory after installing its isolated lockfile:

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm size
pnpm offline:audit
pnpm test:browser
pnpm license:review
```

`pnpm build` writes the selectable app to `dist/` and isolated provider apps to `dist/<renderer-id>/`. `pnpm size` emits `dist/size-report.json` and prints raw and gzip JS/CSS bytes separately for the combined selector and each isolated renderer. These are emitted asset sizes, not runtime memory or a claim about visual quality.

`pnpm test:browser` runs the Playwright checks against the built static output, including each isolated route, shareable URL state, renderer switching without reset, delayed reset recovery, form validation/focus, theme propagation, and CSP behavior. `pnpm offline:audit` checks each generated route and stylesheet for output-path containment, the restrictive CSP, and external CSS asset references.

The isolated install pins Vite `6.4.4` to address the reported Vite advisory and overrides lodash to `4.18.1` for GHSA-r5fr-rjxr-66jc. `@openai/apps-sdk-ui@0.2.2` itself pins lodash `4.17.21`; the override is local to this package, and that upstream vulnerable pin still needs production-owner escalation/fix before adopting the SDK in production. The tested `@openai/apps-sdk-ui@0.2.2` stylesheet contains remote KaTeX font URLs at `cdn.openai.com`. This page's CSP allows only same-origin fonts and `data:`; the browser test confirms the CDN request is blocked. The page visibly discloses the limitation and uses system-font fallback. It does not render KaTeX content, and the missing KaTeX font fidelity is not treated as a successful offline asset load. No renderer bundle is allowed a network connection. The SDK package license and transitive manifest licenses are reviewed by the isolated `license:review` script.

`@earendil-works/pi-tui@1.8.0` is an exact isolated dev dependency for NativeSpike's focused Pi component tests; no OMP runtime dependency or host support is assumed.
