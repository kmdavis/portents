import { createElement, type ReactNode } from "react";
import { UiProvider } from "@portents/ui/react";
import type { UiPrimitiveSet } from "@portents/ui/react";
import { galleryThemeTokens } from "./renderer-theme.ts";

export interface GalleryRenderer {
	readonly id: string;
	readonly label: string;
	readonly primitives?: Partial<UiPrimitiveSet>;
}

export const galleryRenderers: readonly GalleryRenderer[] = [{ id: "portents", label: "Portents" }];

export function renderWithRenderer(id: string, theme: string, children: ReactNode): ReactNode {
	const renderer = galleryRenderers.find((candidate) => candidate.id === id) ?? galleryRenderers[0]!;
	return createElement(UiProvider, { primitives: renderer.primitives, tokens: galleryThemeTokens[theme] ?? galleryThemeTokens.light }, children);
}
