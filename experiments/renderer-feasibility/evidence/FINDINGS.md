# Renderer feasibility evidence

Research-only branch based on PR #124. All scenarios and commands are synthetic. No production authority, native client migration, or production dependency changes are included.

## Reproduce

From the repository root, install the existing workspace with `pnpm install --frozen-lockfile`. Then in `experiments/renderer-feasibility`, run `pnpm install --frozen-lockfile`, `pnpm test:browser`, `node --conditions=development --test native/pi-component.test.ts`, `pnpm size`, and `pnpm offline:audit`. To view the selector run `pnpm preview --port 4187 --strictPort` after `pnpm build`. These screenshots are actual Chromium captures, not host screenshots:

- [Portents primitives, roll, light, 768](portents-react-dom.png): `http://127.0.0.1:4187/?renderer=portents-react-dom&scenario=roll&theme=light&viewport=768`
- [OpenAI Apps SDK UI, roll, light, 768](openai-apps-sdk-ui.png): `http://127.0.0.1:4187/?renderer=openai-apps-sdk-ui&scenario=roll&theme=light&viewport=768`
- [Neutral React, roll, light, 768](neutral-react.png): `http://127.0.0.1:4187/?renderer=neutral-react&scenario=roll&theme=light&viewport=768`
- [OpenAI, status, dark, 320](openai-narrow.png): `http://127.0.0.1:4187/?renderer=openai-apps-sdk-ui&scenario=status&theme=dark&viewport=320`

## Build measurement

Vite 6.4.4, React 19.2.0, Windows x64, Node 26.14.0. Each isolated production build uses the same entry, RollPanel, controller and fixture; only provider and stylesheet differ. Bytes are emitted JavaScript plus CSS, gzip separately with Node gzipSync; exclude HTML and browser/runtime storage. These are not startup timings, memory use, or full MCP App bundles.

| Build | JS bytes | CSS bytes | Combined gzip bytes |
|---|---:|---:|---:|
| Portents React DOM | 271,345 | 5,505 | 82,950 |
| OpenAI Apps SDK UI | 278,574 | 117,068 | 101,824 |
| Neutral React | 268,230 | 3,207 | 81,489 |
| Selector containing all | 283,077 | 119,329 | 103,527 |

OpenAI 0.2.2 supplies actual Button and Badge components; the experiment uses locally defined form primitives rather than claiming every field is provided by the SDK. Its stylesheet references 20 external KaTeX fonts; the CSP blocks them. No math glyph fidelity is claimed. The page and CSP test disclose that limitation.

## Complexity and maintenance

- Shared web React composition and provider avoided three copies of roll/status layout, but required provider prop/ref adapters, CSS/theme isolation, a Vite/Tailwind build path, and careful controller ownership outside React remounts. The OpenAI implementation adds package styles and transitive review; the Portents implementation additionally bridges imperative DOM controls and must synchronize refs, focus and cleanup. Neutral DOM-in-React was the smallest isolated output and simplest adapter in this bounded sample. These are qualitative observations, not effort measurements for future components.
- Pi uses a distinct host-owned `Component` implementation and keyboard/focus mapping. OMP uses a separate signal/JSX node composition. Both reuse the controller and model; no custom universal framework or second terminal driver is introduced. Ink and OpenTUI remain possible standalone React renderers; embedding their interactive terminal renderers in Pi was not established.
- The evidence supports evaluating shared React web compositions, but does not establish that React should replace production DOM. Compare future controls, real host accessibility and lifecycle behavior before choosing.

## Verification and limits

The browser suite passed 11 cases, including exact retry across renderer switches and a status validation/focus case. Pi component tests passed 3 cases against actual `@earendil-works/pi-tui` APIs and a synthetic bridge, and 3 controller concurrency tests passed; these are not an actual Pi extension session. OMP and Tern host execution, signed-in MCP hosts, assistive-technology testing, and production authority are unverified.

`pnpm audit --audit-level=high` passed after a spike-local Vite 6.4.4 pin and lodash 4.18.1 override; audit at low reports Vite GHSA-8g5g-mxqh-grgj (moderate; patched 6.4.5) and KaTeX GHSA-238p-pmpm-9mq7 (low). OpenAI Apps SDK UI 0.2.2 itself pins vulnerable lodash 4.17.21 (GHSA-r5fr-rjxr-66jc); the override is experimental, not upstream compatibility or production clearance.

`pnpm license:review` does not pass: `format@0.2.2` uses legacy MIT metadata and ships MIT text in its README/source instead of a root license file; `lightningcss@1.30.2` and its Windows binary are MPL-2.0. MPL requires human distribution review under repository policy. No exception was added and no distribution clearance is implied. Keep installed dependency graph and generated output out of production distribution pending review.
