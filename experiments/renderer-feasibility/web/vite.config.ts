import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import tailwindcss from "@tailwindcss/vite";

const root = fileURLToPath(new URL(".", import.meta.url));
const repo = fileURLToPath(new URL("../../../", import.meta.url));
const output = fileURLToPath(new URL("../dist/", import.meta.url));
const runtimeNames = {
	"portents-react-dom": "portents",
	"openai-apps-sdk-ui": "openai",
	"neutral-react": "neutral",
} as const;
const styleNames = {
	"portents-react-dom": "portents",
	"openai-apps-sdk-ui": "openai",
	"neutral-react": "neutral",
} as const;
export default defineConfig(({ mode }) => {
	const renderer = Object.hasOwn(runtimeNames, mode) ? mode as keyof typeof runtimeNames : "selector";
	const runtime = renderer === "selector" ? "primitives.tsx" : `primitives-${runtimeNames[renderer]}.tsx`;
	const stylesheet = renderer === "selector" ? "styles.css" : `styles-${styleNames[renderer]}.css`;
	return {
		root,
		plugins: renderer === "neutral-react" || renderer === "portents-react-dom" ? [] : [tailwindcss()],
		define: { __RF_RENDERER_BUILD__: JSON.stringify(renderer) },
		esbuild: { jsx: "automatic" },
		resolve: {
			alias: [
				{ find: "@renderer/primitives", replacement: `${root}${runtime}` },
				{ find: "@renderer/styles", replacement: `${root}${stylesheet}` },
				{ find: "@portents/client", replacement: `${repo}packages/client/src/index.ts` },
				{ find: "@portents/core", replacement: `${repo}packages/core/src/index.ts` },
			],
		},
		base: "./",
		build: { outDir: output, emptyOutDir: true, sourcemap: false, rollupOptions: { input: `${root}index.html` } },
		server: {
			host: "127.0.0.1",
			port: 4173,
			strictPort: true,
			headers: { "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self' data:; connect-src 'none'; object-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'self'" },
		},
		preview: { host: "127.0.0.1", port: 4174, strictPort: true },
	};
});
