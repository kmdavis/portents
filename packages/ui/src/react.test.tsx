import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement, type ButtonHTMLAttributes } from "react";
import { JSDOM } from "jsdom";
import { Button, Card, Field, Status, Typography, UiProvider, type UiPrimitiveSet } from "./react.tsx";

const jsdom = new JSDOM("<!doctype html><html><body><main id='root'></main></body></html>", { url: "https://ui.test/" });
Object.defineProperty(globalThis, "window", { configurable: true, value: jsdom.window });
Object.defineProperty(globalThis, "document", { configurable: true, value: jsdom.window.document });
Object.defineProperty(globalThis, "navigator", { configurable: true, value: jsdom.window.navigator });
Object.defineProperty(globalThis, "HTMLElement", { configurable: true, value: jsdom.window.HTMLElement });
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// React DOM must load after jsdom globals so its event system binds to this isolated document.
const { createRoot } = await import("react-dom/client");

function rootContainer(): HTMLElement {
	const container = document.querySelector("#root");
	assert.ok(container instanceof HTMLElement);
	return container;
}

test("typography and empty cards render semantic production content", async () => {
	const container = rootContainer();
	const root = createRoot(container);
	await act(async () =>
		root.render(
			createElement(
				"div",
				null,
				createElement(Typography, { title: "Heading", body: "Readable body", label: "Form label", code: "1d20" }),
				createElement(Card, { title: "History", state: "empty" }),
			),
		),
	);
	assert.equal(container.querySelector("h2")?.textContent, "Heading");
	assert.equal(container.querySelector("code")?.textContent, "1d20");
	assert.equal(container.querySelector("section[aria-label='History'] p")?.textContent, "Nothing to show yet.");
	await act(async () => root.unmount());
});

test("React button keeps accessible busy/disabled behavior and invokes explicit intent", async () => {
	const container = rootContainer();
	const root = createRoot(container);
	let pressed = 0;
	await act(async () => {
		root.render(createElement(Button, { label: "Save", busy: true, onPress: () => pressed++ }));
	});
	const button = container.querySelector("button");
	assert.ok(button);
	assert.equal(button.disabled, true);
	assert.equal(button.getAttribute("aria-busy"), "true");
	await act(async () => button.click());
	assert.equal(pressed, 0);
	await act(async () => root.render(createElement(Button, { label: "Save", onPress: () => pressed++ })));
	await act(async () => container.querySelector("button")?.click());
	assert.equal(pressed, 1);
	await act(async () => root.unmount());
});

test("React field associates errors, emits controlled edits, and retains focus through rerender", async () => {
	const container = rootContainer();
	const root = createRoot(container);
	let value = "Ada";
	const renderField = (error?: string) =>
		createElement(Field, {
			label: "Character name",
			name: "character",
			value,
			error,
			onChange(next) {
				value = next;
			},
		});
	await act(async () => root.render(renderField("Required")));
	const input = container.querySelector("input");
	const label = container.querySelector("label");
	assert.ok(input && label);
	assert.equal(label.htmlFor, input.id);
	assert.equal(input.getAttribute("aria-invalid"), "true");
	assert.equal(input.getAttribute("aria-describedby"), `${input.id}-error`);
	input.focus();
	const setter = Object.getOwnPropertyDescriptor(jsdom.window.HTMLInputElement.prototype, "value")?.set;
	assert.ok(setter);
	setter.call(input, "Ada Byron");
	await act(async () => input.dispatchEvent(new jsdom.window.Event("input", { bubbles: true })));
	assert.equal(value, "Ada Byron");
	await act(async () => root.render(renderField()));
	assert.equal(document.activeElement, input);
	assert.equal(input.getAttribute("aria-invalid"), null);
	await act(async () => root.unmount());
});

test("React fields with the same name keep distinct label and error associations", async () => {
	const container = rootContainer();
	const root = createRoot(container);
	const renderFields = () =>
		createElement(
			"div",
			null,
			createElement(Field, { label: "First character", name: "character", value: "", error: "First error" }),
			createElement(Field, { label: "Second character", name: "character", value: "", error: "Second error" }),
		);
	await act(async () => root.render(renderFields()));
	const labels = [...container.querySelectorAll("label")];
	const inputs = [...container.querySelectorAll("input")];
	const errors = [...container.querySelectorAll("[id$='-error']")];
	assert.equal(labels.length, 2);
	assert.equal(inputs.length, 2);
	assert.equal(errors.length, 2);
	assert.notEqual(inputs[0].id, inputs[1].id);
	for (const id of [inputs[0].id, inputs[1].id]) assert.match(id, /^[A-Za-z][A-Za-z0-9_-]*$/);
	assert.equal(labels[0].htmlFor, inputs[0].id);
	assert.equal(labels[1].htmlFor, inputs[1].id);
	assert.equal(inputs[0].getAttribute("aria-describedby"), errors[0].id);
	assert.equal(inputs[1].getAttribute("aria-describedby"), errors[1].id);
	assert.equal(errors[0].textContent, "First error");
	assert.equal(errors[1].textContent, "Second error");
	await act(async () => root.unmount());
});

test("status announces errors assertively and stale snapshots politely", async () => {
	const container = rootContainer();
	const root = createRoot(container);
	await act(async () => root.render(createElement(Status, { message: "Snapshot may be stale", kind: "error", stale: true })));
	const status = container.querySelector("[role=alert]");
	assert.ok(status);
	assert.equal(status.getAttribute("aria-live"), "assertive");
	assert.match(status.textContent ?? "", /Snapshot may be out of date/);
	await act(async () => root.render(createElement(Status, { message: "Refreshing", kind: "loading" })));
	assert.equal(container.querySelector("[role=status]")?.getAttribute("aria-live"), "polite");
	await act(async () => root.unmount());
});

test("provider injects semantic primitives and only writes explicitly supplied theme tokens", async () => {
	const container = rootContainer();
	const root = createRoot(container);
	function InjectedButton(props: ButtonHTMLAttributes<HTMLButtonElement>) {
		return createElement("button", { ...props, "data-design-provider": "injected" });
	}
	const primitives: Partial<UiPrimitiveSet> = { Button: InjectedButton };
	await act(async () => root.render(createElement(UiProvider, { primitives, tokens: { accent: "rgb(12 34 56)" } }, createElement(Button, { label: "Next" }))));
	const provider = container.firstElementChild as HTMLElement;
	const button = container.querySelector("button");
	assert.equal(button?.getAttribute("data-design-provider"), "injected");
	assert.equal(provider.style.getPropertyValue("--portents-ui-accent"), "rgb(12 34 56)");
	assert.equal(provider.style.getPropertyValue("--portents-ui-background"), "");
	await act(async () => root.unmount());
});
