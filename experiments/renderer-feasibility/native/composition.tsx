import type { RendererExperimentController } from "../shared/controller.ts";
import type { RollPanelModel } from "../shared/model.ts";
import { jsx } from "@oh-my-pi/pi-tui/jsx-runtime";

/** Pi/OMP semantic JSX tree: host owns rendering, focus, keyboard and IO. */
export function NativeRollStatus(props: {
  readonly model: RollPanelModel;
  readonly onResolve: () => Promise<void>;
  readonly onDecline: () => Promise<void>;
  readonly onAcknowledge: () => Promise<void>;
  readonly onEdit: (field: string, value: string) => void;
  readonly onSave: () => Promise<void>;
  readonly onRecover: () => Promise<void>;
  readonly done: (value: "refresh" | "close") => void;
}) {
  const { model } = props;
  const fields = Object.entries(model.status);
  let actionPending = false;
  let viewFinished = false;
  const finish = (result: "refresh" | "close") => {
    if (viewFinished || actionPending) return;
    viewFinished = true;
    props.done(result);
  };
  const runAndRefresh = async (action: () => Promise<unknown>) => {
    if (actionPending || viewFinished) return;
    actionPending = true;
    try { await action(); }
    finally {
      actionPending = false;
      finish("refresh");
    }
  };
  return jsx("col", {
    children: [
      jsx("text", { text: "Portents · synthetic native renderer" }),
      jsx("text", { text: `Roll request: ${model.roll.expression} — ${model.roll.reason}${model.roll.dc === undefined ? "" : ` (DC ${model.roll.dc})`}` }),
      jsx("text", { text: `Roll outcome: ${model.rollOutcome} · interaction ${model.rollState.kind}` }),
      ...(model.rollOutcome === "pending" ? [
        jsx("button", { label: "Resolve roll", onAction: () => void runAndRefresh(props.onResolve) }),
        jsx("button", { label: "Decline roll", onAction: () => void runAndRefresh(props.onDecline) }),
      ] : []),
      ...(model.rollOutcome === "resolved"
        ? [jsx("button", { label: "Acknowledge resolved roll", onAction: () => void runAndRefresh(props.onAcknowledge) })]
        : []),
      jsx("text", { text: `Status · revision ${model.revision}` }),
      ...fields.flatMap(([field, value]) => [
        jsx("text", { text: `${field}: ${model.statusDraft[field] ?? value}${model.statusErrors[field] ? ` — ${model.statusErrors[field]}` : ""}` }),
        jsx("button", { label: `Decrease ${field}`, onAction: () => { if (actionPending || viewFinished) return; props.onEdit(field, String(Number(model.statusDraft[field] ?? value) - 1)); finish("refresh"); } }),
        jsx("button", { label: `Increase ${field}`, onAction: () => { if (actionPending || viewFinished) return; props.onEdit(field, String(Number(model.statusDraft[field] ?? value) + 1)); finish("refresh"); } }),
      ]),
      jsx("button", { label: "Save status edit", onAction: () => void runAndRefresh(props.onSave) }),
      ...(model.rollState.kind === "unconfirmed" || model.rollState.kind === "unresolved"
        ? [jsx("button", { label: "Recover exact attempt", onAction: () => void runAndRefresh(props.onRecover) })]
        : []),
      ...(model.notice ? [jsx("text", { text: model.notice })] : []),
      ...model.history.map((roll) => jsx("text", { text: `Recorded ${roll.expression}: ${roll.total}` })),
      jsx("button", { label: "Close", onAction: () => finish("close") }),
    ],
  });
}

/**
 * Drive successive semantic snapshots through Pi's custom-view API. Returning
 * "refresh" closes the current host-owned view and mounts an updated snapshot;
 * it never attempts to mutate a retained tree or own terminal input.
 */
export async function openNativeRollStatus(
  controller: RendererExperimentController,
  ui: { custom<T>(factory: (ui: unknown, theme: unknown, keys: unknown, done: (value: T) => void) => unknown): Promise<T> },
): Promise<void> {
  for (;;) {
    const result = await ui.custom<"refresh" | "close">((_ui, _theme, _keys, done) => NativeRollStatus({
      model: controller.model,
      onResolve: async () => { await controller.resolveRoll(); },
      onDecline: async () => { await controller.declineRoll(); },
      onAcknowledge: async () => { await controller.acknowledgeRoll(); },
      onEdit: (field, value) => controller.setStatusDraft(field, value),
      onSave: () => controller.submitStatusEdit(),
      onRecover: () => controller.recover(),
      done,
    }));
    if (result !== "refresh") return;
  }
}
