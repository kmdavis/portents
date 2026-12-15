import { createContext, useContext, type ButtonHTMLAttributes, type HTMLAttributes, type InputHTMLAttributes, type ReactNode, type Ref } from "react";
import type { ThemePreset } from "../shared/model.ts";

export type FieldPrimitiveProps = Omit<InputHTMLAttributes<HTMLInputElement>, "onChange"> & {
	label: string;
	error?: string;
	ref?: Ref<HTMLInputElement>;
	onChange?: (event: { currentTarget: { value: string } }) => void;
};
export interface PrimitiveSet {
	Button: (props: ButtonHTMLAttributes<HTMLButtonElement>) => ReactNode;
	Card: (props: HTMLAttributes<HTMLElement> & { children?: ReactNode }) => ReactNode;
	Field: (props: FieldPrimitiveProps) => ReactNode;
	Status: (props: HTMLAttributes<HTMLDivElement> & { children?: ReactNode }) => ReactNode;
}
const PrimitiveContext = createContext<PrimitiveSet | null>(null);
const ThemeContext = createContext<ThemePreset>("system");
export function PrimitiveProvider({ value, theme, children }: { value: PrimitiveSet; theme: ThemePreset; children: ReactNode }) {
	return <ThemeContext.Provider value={theme}><PrimitiveContext.Provider value={value}>{children}</PrimitiveContext.Provider></ThemeContext.Provider>;
}
export function usePrimitives(): PrimitiveSet {
	const primitives = useContext(PrimitiveContext);
	if (!primitives) throw new Error("Renderer primitives must be mounted inside PrimitiveProvider.");
	return primitives;
}
export function usePrimitiveTheme(): ThemePreset { return useContext(ThemeContext); }
