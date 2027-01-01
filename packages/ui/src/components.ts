import type { MountedComponent } from "./contracts.ts";

type DocumentRoot = HTMLElement;
let generatedFieldId = 0;
const element = <K extends keyof HTMLElementTagNameMap>(root: DocumentRoot, tag: K, className: string, text?: string): HTMLElementTagNameMap[K] => {
	const node = root.ownerDocument.createElement(tag);
	node.className = className;
	if (text !== undefined) node.textContent = text;
	return node;
};
function replace<T>(root: HTMLElement, render: (model: T) => void, initial: T): MountedComponent<T> {
	const ownsScopeClass = !root.classList.contains("portents-ui");
	root.classList.add("portents-ui");
	let alive = true;
	const update = (model: T): void => {
		if (alive) render(model);
	};
	update(initial);
	return {
		update,
		destroy() {
			alive = false;
			root.replaceChildren();
			if (ownsScopeClass) root.classList.remove("portents-ui");
		},
	};
}

export interface TypographyProps {
	readonly title: string;
	readonly body: string;
	readonly label: string;
	readonly code: string;
}
export function mountTypography(root: HTMLElement, props: TypographyProps): MountedComponent<TypographyProps> {
	return replace(
		root,
		(model) => {
			const fragment = root.ownerDocument.createDocumentFragment();
			fragment.append(element(root, "h2", "portents-ui__heading", model.title));
			fragment.append(element(root, "p", "portents-ui__body", model.body));
			fragment.append(element(root, "span", "portents-ui__label", model.label));
			fragment.append(element(root, "code", "portents-ui__code", model.code));
			root.replaceChildren(fragment);
		},
		props,
	);
}
export interface CardProps {
	readonly title: string;
	readonly body?: string;
	readonly state?: "normal" | "empty";
}
export function mountCard(root: HTMLElement, props: CardProps): MountedComponent<CardProps> {
	return replace(
		root,
		(model) => {
			const card = element(root, "section", "portents-ui__card");
			card.setAttribute("aria-label", model.title);
			card.append(element(root, "h2", "portents-ui__heading", model.title));
			card.append(element(root, "p", "portents-ui__body", model.body ?? (model.state === "empty" ? "Nothing to show yet." : "")));
			root.replaceChildren(card);
		},
		props,
	);
}
export interface FieldProps {
	readonly label: string;
	readonly value: string;
	readonly name?: string;
	readonly type?: "text" | "email" | "number";
	readonly error?: string;
	readonly disabled?: boolean;
	readonly onChange?: (value: string) => void;
}
export function mountField(root: HTMLElement, props: FieldProps): MountedComponent<FieldProps> {
	const ownsScopeClass = !root.classList.contains("portents-ui");
	root.classList.add("portents-ui");
	const id = props.name ?? `portents-field-${++generatedFieldId}`;
	const label = element(root, "label", "portents-ui__label", props.label);
	label.htmlFor = id;
	const input = element(root, "input", "portents-ui__input");
	input.id = id;
	input.name = props.name ?? "";
	const error = element(root, "p", "portents-ui__error");
	error.id = `${id}-error`;
	error.setAttribute("role", "alert");
	let current = props;
	const handler = (): void => current.onChange?.(input.value);
	input.addEventListener("input", handler);
	root.replaceChildren(label, input);
	function update(model: FieldProps): void {
		current = model;
		label.textContent = model.label;
		input.name = model.name ?? "";
		input.type = model.type ?? "text";
		input.disabled = model.disabled ?? false;
		if (input.value !== model.value) {
			const active = root.ownerDocument.activeElement === input;
			const start = active ? input.selectionStart : null;
			const end = active ? input.selectionEnd : null;
			const direction = active ? input.selectionDirection : null;
			input.value = model.value;
			if (active && start !== null && end !== null && typeof input.setSelectionRange === "function") {
				try {
					input.setSelectionRange(Math.min(start, input.value.length), Math.min(end, input.value.length), direction ?? "none");
				} catch {
					/* Input types without selection ranges keep focus. */
				}
			}
		}
		if (model.error) {
			error.textContent = model.error;
			input.setAttribute("aria-invalid", "true");
			input.setAttribute("aria-describedby", error.id);
			if (error.parentElement !== root) root.append(error);
		} else {
			error.remove();
			input.removeAttribute("aria-invalid");
			input.removeAttribute("aria-describedby");
		}
	}
	update(props);
	let alive = true;
	return {
		update(model) {
			if (alive) update(model);
		},
		destroy() {
			if (!alive) return;
			alive = false;
			input.removeEventListener("input", handler);
			root.replaceChildren();
			if (ownsScopeClass) root.classList.remove("portents-ui");
		},
	};
}
export interface ButtonProps {
	readonly label: string;
	readonly disabled?: boolean;
	readonly busy?: boolean;
	readonly type?: "button" | "submit";
	readonly onPress?: () => void;
}
export function mountButton(root: HTMLElement, props: ButtonProps): MountedComponent<ButtonProps> {
	let cleanup: (() => void) | undefined;
	const result = replace(
		root,
		(model) => {
			cleanup?.();
			const button = element(root, "button", "portents-ui__button", model.busy ? `${model.label}…` : model.label);
			button.type = model.type ?? "button";
			button.disabled = !!model.disabled || !!model.busy;
			if (model.busy) button.setAttribute("aria-busy", "true");
			const handler = (): void => model.onPress?.();
			button.addEventListener("click", handler);
			cleanup = () => button.removeEventListener("click", handler);
			root.replaceChildren(button);
		},
		props,
	);
	return {
		update: result.update,
		destroy() {
			cleanup?.();
			result.destroy();
		},
	};
}
export interface StatusProps {
	readonly message: string;
	readonly kind?: "info" | "success" | "warning" | "error" | "loading";
	readonly stale?: boolean;
}
export function mountStatus(root: HTMLElement, props: StatusProps): MountedComponent<StatusProps> {
	return replace(
		root,
		(model) => {
			const status = element(root, "div", `portents-ui__status portents-ui__status--${model.kind ?? "info"}`, model.message);
			status.setAttribute("role", model.kind === "error" ? "alert" : "status");
			status.setAttribute("aria-live", model.kind === "error" ? "assertive" : "polite");
			if (model.stale) status.append(element(root, "span", "portents-ui__stale", " · Snapshot may be out of date"));
			root.replaceChildren(status);
		},
		props,
	);
}
