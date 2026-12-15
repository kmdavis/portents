# Native renderer feasibility

This prototype consumes `../shared`'s `RendererExperimentController` and `RollPanelModel`; it does not fork the model/controller. Construct native controllers through `controller.ts` with a bridge whose `resourceId` begins `synthetic://renderer-feasibility/` (for example `synthetic://renderer-feasibility/native`). Pi registration takes that bridge and creates one controller for its lifetime. This runtime guard prevents accidentally attaching the experiment to a canonical production endpoint; it is not a production authorization boundary. It contains two intentionally distinct host paths:

- `pi-component.ts` implements the actual `@earendil-works/pi-tui` `Component` API (`render(width)`, `handleInput(data)`, `invalidate()`). `pi-extension.ts` mounts it through Pi's `ctx.ui.custom()` lifecycle and unregisters its controller subscription when the host view completes.
- `omp-composition.tsx` retains OMP's `@oh-my-pi/pi-tui/jsx-runtime` semantic JSX composition using the host custom-view callback. It is separate from Pi's line-oriented custom-component renderer; no universal renderer abstraction is introduced.

## Host ownership and controls

Both paths leave terminal IO, focus/input dispatch and view lifecycle to their host. The Pi component handles keyboard navigation and status +/- draft editing, status save through shared controller validation, and explicit roll resolve, decline, acknowledge, and exact recovery controls. Decline is offered only for a pending outcome; acknowledge only for a resolved outcome, with the shared controller enforcing lifecycle rules. Status writes are synthetic fixture changes, not authorized server mutations. Pi requests a host repaint after controller publications and decodes navigation/cancel keys through injected keybindings (with Pi's key parser for local shortcuts). Teardown unsubscribes and prevents late actions from repainting; it never cancels an already-dispatched attempt or disposes the host-owned controller. The OMP JSX composition uses a per-view action guard: while an asynchronous action is outstanding, other actions and view completion are ignored. Only after that action settles does the host callback close the view and mount an updated snapshot, preventing stale-snapshot remount races. Host/controller lifetime is kept outside renderer switching; do not recreate the controller to switch renderers.

## Focused Pi tests

After the isolated experiment install includes the locked `@earendil-works/pi-tui@1.8.0` dependency and the workspace packages are installed, run from the repository root:

```sh
node --conditions=development --test experiments/renderer-feasibility/native/pi-component.test.ts
```

These tests instantiate the real Pi TUI `Component` implementation and key parser, exercise width-bounded rendering, input dispatch, host repaint requests, teardown, and the shared controller against a synthetic `UiBridge`. This is not a Pi host session or evidence of real terminal rendering.

## Demonstration status

The repository's `packages/pi/OMP-TERN.md` and `manual/omp-tern-spike.ts` document a previous actual OMP 19.2.1 / Tern 0.9.35 probe of OMP `ctx.ui.custom()` with Pi TUI JSX, including keyboard completion. That establishes an OMP host path, not that this new roll/status composition was run. This experiment was not executed here; no simulated render or unobserved host result is reported. The new Pi component has focused unit coverage against the installed Pi TUI API, but has not been run in Pi. To exercise, load an embedding extension that creates the shared controller with the explicitly synthetic bridge and calls `registerNativeRollStatus`; invoke `/renderer-native`.

The OMP JSX runtime is provided by the OMP host environment; no exact host package is available in this experiment's dependency set. Therefore there is no OMP runtime test for this composition. Validate it with OMP's host-specific extension loader and inspect the surface rather than treating a locally fabricated JSX host as evidence.

## Limits

Synthetic roll/status only; no production campaign, authenticated server, callback persistence, restart recovery, mobile, accessibility, or non-Tern graphics proof. This is not a production Pi feature. No builds/tests were run while prototype edits were in progress; parent verification is required after integration.
