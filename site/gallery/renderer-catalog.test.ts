import { createElement, type ReactNode } from "react";
import { UiProvider } from "@portents/ui/react";
import type { HTMLAttributes, LabelHTMLAttributes } from "react";
import type { UiPrimitiveSet } from "@portents/ui/react";
import { galleryThemeTokens } from "./renderer-theme.ts";
interface GalleryRenderer {
	readonly id: string;
	readonly label: string;
	readonly primitives?: Partial<UiPrimitiveSet>;
}

const mark = <T extends HTMLElement>(tag: string, props: HTMLAttributes<T>) =>
	createElement(tag, { ...props, className: `${props.className ?? ""} gallery-test-renderer`, "data-renderer": "alternate" });

const primitives: Partial<UiPrimitiveSet> = {
	Heading: (props) => mark("h2", props),
	Text: (props) => mark("p", props),
	Label: (props: LabelHTMLAttributes<HTMLLabelElement>) => mark("label", props),
	Button: (props) => createElement("button", { ...props, className: `${props.className ?? ""} gallery-test-renderer`, "data-renderer": "alternate" }),
	Status: (props) => mark("div", props),
};

export const galleryRenderers: readonly GalleryRenderer[] = [
	{ id: "portents", label: "Portents" },
	{ id: "alternate-test", label: "Alternate (test only)", primitives },
];

export function renderWithRenderer(id: string, theme: string, children: ReactNode): ReactNode {
	const renderer = galleryRenderers.find((candidate) => candidate.id === id) ?? galleryRenderers[0]!;
	return createElement(UiProvider, { primitives: renderer.primitives, tokens: galleryThemeTokens[theme] ?? galleryThemeTokens.light }, children);
}
