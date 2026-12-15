import { useEffect, useRef } from "react";
import type { RollPanelModel } from "../shared/model.ts";
import { usePrimitives } from "@renderer/primitives";

export function RollPanel({ model, scenario, onResolve, onDecline, onAcknowledge, onRecover, onStatusChange, onStatusSave }: {
	model: RollPanelModel;
	scenario: "roll" | "status";
	onResolve: () => void;
	onDecline: () => void;
	onAcknowledge: () => void;
	onRecover: () => void;
	onStatusChange: (field: string, value: string) => void;
	onStatusSave: () => void;
}) {
	const { Button, Card, Field, Status } = usePrimitives();
	const firstInvalid = useRef<HTMLInputElement>(null);
	const invalidFields = Object.keys(model.statusErrors);
	useEffect(() => {
		if (invalidFields.length) firstInvalid.current?.focus();
	}, [invalidFields.length]);
	const isBusy = model.rollState.kind === "sending" || model.rollState.kind === "recovering" || model.rollState.kind === "abandoning";
	const canRecover = model.rollState.kind === "unconfirmed";
	const showStatus = model.statusDraft;
	const rollStatusMessage = model.rollState.kind === "unconfirmed" ? "Delivery is unconfirmed. Recover resends the exact same request."
		: model.rollState.kind === "sending" ? "Sending the saved request…"
		: model.rollState.kind === "recovering" ? "Recovering the exact saved request…"
		: model.rollState.kind === "unresolved" ? "Action needs reconciliation before another change."
		: model.rollState.kind === "reconciliation-required" || model.rollState.kind === "unavailable" || model.rollState.kind === "invalid-attempt" || model.rollState.kind === "abandoned" ? model.rollState.message
		: model.rollOutcome === "declined" ? "Request declined."
		: model.rollOutcome === "acknowledged" ? "Result acknowledged."
		: model.rollOutcome === "resolved" ? "Result recorded; acknowledge it explicitly."
		: "Ready";
	return <main className="rf-roll-panel" data-scenario={scenario}>
		<header><p className="rf-eyebrow">Synthetic fixture · simulated bridge; no real campaign authority</p><h1>Roll panel</h1><p>Requested roll {model.roll.requestId} · revision {model.revision}</p></header>
		<Card aria-label="Requested roll" className={`rf-roll-card ${scenario === "roll" ? "is-active" : ""}`}>
			<h2>Resolve requested roll</h2><p><strong>{model.roll.expression}</strong> — {model.roll.reason}</p>
			{model.roll.dc !== undefined && <p>Difficulty class: {model.roll.dc}</p>}
			<div className="rf-actions">
				{model.rollOutcome === "pending" && <><Button type="button" disabled={isBusy || canRecover || model.rollState.kind === "unresolved"} onClick={onResolve}>Roll and record</Button><Button type="button" disabled={isBusy || canRecover || model.rollState.kind === "unresolved"} onClick={onDecline}>Decline request</Button></>}
				{model.rollOutcome === "resolved" && <Button type="button" disabled={isBusy || canRecover} onClick={onAcknowledge}>Acknowledge result</Button>}
				{canRecover && <Button type="button" onClick={onRecover}>Recover exact attempt</Button>}
			</div>
			<Status role="status" aria-live="polite" data-state={model.rollState.kind}>
				{rollStatusMessage}
			</Status>
			{model.checkpointSupported === false && <p className="rf-warning">Checkpoint storage unavailable; the attempt is retained only in this page.</p>}
			{model.history.map((item, index) => <p key={`${index}-${item.expression}`} className="rf-result">Recorded synthetic result: {item.expression} = {item.total}</p>)}
		</Card>
		<Card aria-label="Synthetic status editor" className={`rf-status-card ${scenario === "status" ? "is-active" : ""}`}>
			<form onSubmit={(event) => { event.preventDefault(); onStatusSave(); }}>
				<h2>Edit synthetic status</h2><p>Fixture-only edit; no server action or production authority.</p>
				{Object.entries(model.status).map(([key, value]) => {
					const draftValue = showStatus[key] ?? value;
					const error = model.statusErrors[key];
					return <Field key={key} ref={invalidFields[0] === key ? firstInvalid : undefined} label={key} value={draftValue} error={error} onChange={(event) => onStatusChange(key, event.currentTarget.value)} />;
				})}
				<Button type="submit">Save synthetic status</Button>
			</form>
		</Card>
		{model.notice && <Status role="status" aria-live="polite" className="rf-notice">{model.notice}</Status>}
	</main>;
}
