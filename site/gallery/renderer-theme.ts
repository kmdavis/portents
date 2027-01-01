import type { UiThemeTokens } from "@portents/ui/react";

export const galleryThemeTokens: Readonly<Record<string, UiThemeTokens>> = {
	light: {
		background: "#ffffff",
		foreground: "#18202b",
		mutedForeground: "#4b5868",
		border: "#758194",
		accent: "#1756a9",
		success: "#176b42",
		warning: "#805000",
		error: "#a12622",
	},
	dark: {
		background: "#171b22",
		foreground: "#f2f4f8",
		mutedForeground: "#c5ced9",
		border: "#596575",
		accent: "#a8c7fa",
		success: "#62d49b",
		warning: "#f0c36d",
		error: "#ff938e",
	},
	contrast: {
		background: "#ffffff",
		foreground: "#000000",
		mutedForeground: "#222222",
		border: "#000000",
		accent: "#000000",
		success: "#005c00",
		warning: "#7a3f00",
		error: "#900000",
	},
};
