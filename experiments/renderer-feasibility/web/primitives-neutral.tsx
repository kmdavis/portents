import type { ButtonHTMLAttributes, HTMLAttributes, ReactNode } from "react";
import type { RendererId } from "../shared/model.ts";
import { PrimitiveProvider, usePrimitives, type FieldPrimitiveProps, type PrimitiveSet } from "./primitives-context.tsx";

const Button = (props: ButtonHTMLAttributes<HTMLButtonElement>) => <button {...props} className={`rf-button ${props.className ?? ""}`} />;
const Card = (props: HTMLAttributes<HTMLElement> & { children?: ReactNode }) => <section {...props} className={`rf-card ${props.className ?? ""}`} />;
const Field = ({ label, error, id, ref, onChange, ...props }: FieldPrimitiveProps) => {
	const inputId = id ?? `field-${label.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
	const errorId = `${inputId}-error`;
	return <label className="rf-field" htmlFor={inputId}><span>{label}</span><input {...props} ref={ref} id={inputId} aria-invalid={Boolean(error)} aria-describedby={error ? errorId : undefined} onChange={(event) => onChange?.({ currentTarget: { value: event.currentTarget.value } })} />{error && <span id={errorId} role="alert" className="rf-error">{error}</span>}</label>;
};
const Status = (props: HTMLAttributes<HTMLDivElement> & { children?: ReactNode }) => <div {...props} className={`rf-status ${props.className ?? ""}`} />;
const neutral: PrimitiveSet = { Button, Card, Field, Status };
export { PrimitiveProvider, usePrimitives };
export function getRendererPrimitives(_renderer: RendererId): PrimitiveSet { return neutral; }
