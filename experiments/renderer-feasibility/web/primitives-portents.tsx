import { useEffect, useRef, type ButtonHTMLAttributes, type HTMLAttributes, type ReactNode } from "react";
import { mountField, mountStatus } from "../../../packages/ui/src/components.ts";
import type { FieldProps as PortentsFieldProps, StatusProps } from "../../../packages/ui/src/components.ts";
import type { MountedComponent } from "../../../packages/ui/src/contracts.ts";
import type { RendererId } from "../shared/model.ts";
import { PrimitiveProvider, usePrimitiveTheme, usePrimitives, type FieldPrimitiveProps, type PrimitiveSet } from "./primitives-context.tsx";

const Card = (props: HTMLAttributes<HTMLElement> & { children?: ReactNode }) => <section {...props} className={`rf-card ${props.className ?? ""}`} />;
function Field({ label, error, id, ref: fieldRef, onChange, ...props }: FieldPrimitiveProps) {
	const root = useRef<HTMLDivElement>(null);
	const mounted = useRef<MountedComponent<PortentsFieldProps> | null>(null);
	const theme = usePrimitiveTheme();
	const onChangeHandler = useRef(onChange);
	onChangeHandler.current = onChange;
	useEffect(() => {
		if (!root.current) return;
		const field: PortentsFieldProps = {
			label, name: id, value: String(props.value ?? ""), error, disabled: props.disabled,
			type: props.type === "number" || props.type === "email" ? props.type : "text",
			onChange: (value) => onChangeHandler.current?.({ currentTarget: { value } }),
		};
		mounted.current = mountField(root.current, field);
		return () => { mounted.current?.destroy(); mounted.current = null; };
	}, []);
	useEffect(() => {
		const input = root.current?.querySelector("input") ?? null;
		if (typeof fieldRef === "function") fieldRef(input);
		else if (fieldRef) fieldRef.current = input;
		return () => {
			if (typeof fieldRef === "function") fieldRef(null);
			else if (fieldRef) fieldRef.current = null;
		};
	}, [fieldRef]);
	useEffect(() => {
		const field: PortentsFieldProps = {
			label, name: id, value: String(props.value ?? ""), error, disabled: props.disabled,
			type: props.type === "number" || props.type === "email" ? props.type : "text",
			onChange: (value) => onChangeHandler.current?.({ currentTarget: { value } }),
		};
		mounted.current?.update(field);
	}, [label, id, props.value, props.disabled, props.type, error]);
	return <div ref={root} className="portents-ui" data-theme={theme} />;
}
function Status({ children, className }: HTMLAttributes<HTMLDivElement> & { children?: ReactNode }) {
	const root = useRef<HTMLDivElement>(null);
	const mounted = useRef<MountedComponent<StatusProps> | null>(null);
	const theme = usePrimitiveTheme();
	const message = String(children ?? "");
	useEffect(() => {
		if (!root.current) return;
		mounted.current = mountStatus(root.current, { message });
		return () => { mounted.current?.destroy(); mounted.current = null; };
	}, []);
	useEffect(() => { mounted.current?.update({ message }); }, [message]);
	return <div ref={root} className={`portents-ui ${className ?? ""}`} data-theme={theme} />;
}
function Button(props: ButtonHTMLAttributes<HTMLButtonElement>) {
	const theme = usePrimitiveTheme();
	return <span className="portents-ui" data-theme={theme}><button {...props} className={`portents-ui__button ${props.className ?? ""}`} /></span>;
}
const portents: PrimitiveSet = { Button, Card, Field, Status };
export { PrimitiveProvider, usePrimitives };
export function getRendererPrimitives(_renderer: RendererId): PrimitiveSet { return portents; }
