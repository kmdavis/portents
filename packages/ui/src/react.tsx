import { campaignChoiceLabel, type CampaignOverviewModel, type CampaignPickerState } from "./campaign.ts";
import type { DiceExperimentState } from "./dice-experiment.ts";
import {
	createContext,
	createElement,
	useContext,
	useId,
	type ButtonHTMLAttributes,
	type ComponentType,
	type CSSProperties,
	type HTMLAttributes,
	type InputHTMLAttributes,
	type LabelHTMLAttributes,
	type PropsWithChildren,
	type ReactNode,
} from "react";

export type TypographyProps = {
	readonly title: string;
	readonly body: string;
	readonly label: string;
	readonly code: string;
};
export type CardProps = {
	readonly title: string;
	readonly body?: string;
	readonly state?: "normal" | "empty";
	readonly children?: ReactNode;
};
export type FieldProps = {
	readonly label: string;
	readonly value: string;
	readonly name?: string;
	readonly type?: "text" | "email" | "number";
	readonly error?: string;
	readonly disabled?: boolean;
	readonly onChange?: (value: string) => void;
};
export type ButtonProps = {
	readonly label: string;
	readonly disabled?: boolean;
	readonly busy?: boolean;
	readonly type?: "button" | "submit";
	readonly onPress?: () => void;
};
export type StatusProps = {
	readonly message: string;
	readonly kind?: "info" | "success" | "warning" | "error" | "loading";
	readonly stale?: boolean;
};

/** Semantic token values optionally supplied by a host; omitted tokens inherit from the document. */
export interface UiThemeTokens {
	readonly background?: string;
	readonly foreground?: string;
	readonly mutedForeground?: string;
	readonly border?: string;
	readonly accent?: string;
	readonly success?: string;
	readonly warning?: string;
	readonly error?: string;
	readonly fontFamily?: string;
	readonly spacing?: string;
}

export interface UiPrimitiveSet {
	readonly Root: ComponentType<HTMLAttributes<HTMLDivElement>>;
	readonly Section: ComponentType<HTMLAttributes<HTMLElement>>;
	readonly Heading: ComponentType<HTMLAttributes<HTMLHeadingElement>>;
	readonly Text: ComponentType<HTMLAttributes<HTMLParagraphElement>>;
	readonly Label: ComponentType<LabelHTMLAttributes<HTMLLabelElement>>;
	readonly Input: ComponentType<InputHTMLAttributes<HTMLInputElement>>;
	readonly Button: ComponentType<ButtonHTMLAttributes<HTMLButtonElement>>;
	readonly Status: ComponentType<HTMLAttributes<HTMLDivElement>>;
}

const defaultPrimitives: UiPrimitiveSet = {
	Root: (props) => createElement("div", props),
	Section: (props) => createElement("section", props),
	Heading: (props) => createElement("h2", props),
	Text: (props) => createElement("p", props),
	Label: (props) => createElement("label", props),
	Input: (props) => createElement("input", props),
	Button: (props) => createElement("button", props),
	Status: (props) => createElement("div", props),
};
interface PrimitiveContextValue {
	readonly primitives: UiPrimitiveSet;
	readonly tokens: UiThemeTokens;
}
const PrimitiveContext = createContext<PrimitiveContextValue>({ primitives: defaultPrimitives, tokens: {} });
const tokenCustomProperties: Readonly<Record<keyof UiThemeTokens, `--portents-ui-${string}`>> = {
	background: "--portents-ui-background",
	foreground: "--portents-ui-foreground",
	mutedForeground: "--portents-ui-muted-foreground",
	border: "--portents-ui-border",
	accent: "--portents-ui-accent",
	success: "--portents-ui-success",
	warning: "--portents-ui-warning",
	error: "--portents-ui-error",
	fontFamily: "--portents-ui-font-family",
	spacing: "--portents-ui-spacing",
};

function tokenStyles(tokens: UiThemeTokens): CSSProperties {
	const styles: Record<string, string> = {};
	for (const key of Object.keys(tokenCustomProperties) as (keyof UiThemeTokens)[]) {
		const value = tokens[key];
		if (value !== undefined) styles[tokenCustomProperties[key]] = value;
	}
	return styles as CSSProperties;
}

export interface UiProviderProps extends PropsWithChildren {
	readonly primitives?: Partial<UiPrimitiveSet>;
	readonly tokens?: UiThemeTokens;
	readonly className?: string;
}

/** Provides semantic component slots and optional host-mapped tokens without requiring a host SDK. */
export function UiProvider({ primitives, tokens, className, children }: UiProviderProps) {
	const parent = useContext(PrimitiveContext);
	const value: PrimitiveContextValue = {
		primitives: { ...parent.primitives, ...primitives },
		tokens: { ...parent.tokens, ...tokens },
	};
	const Root = value.primitives.Root;
	const classNames = className ? `portents-ui ${className}` : "portents-ui";
	return (
		<PrimitiveContext.Provider value={value}>
			<Root className={classNames} style={tokenStyles(value.tokens)}>
				{children}
			</Root>
		</PrimitiveContext.Provider>
	);
}

export function Typography({ title, body, label, code }: TypographyProps) {
	const { primitives } = useContext(PrimitiveContext);
	const { Root, Heading, Text } = primitives;
	return (
		<Root className="portents-ui">
			<Heading className="portents-ui__heading">{title}</Heading>
			<Text className="portents-ui__body">{body}</Text>
			<span className="portents-ui__label">{label}</span>
			<code className="portents-ui__code">{code}</code>
		</Root>
	);
}

export function Card({ title, body, state, children }: CardProps) {
	const { primitives } = useContext(PrimitiveContext);
	const { Section, Heading, Text } = primitives;
	const description = body ?? (state === "empty" ? "Nothing to show yet." : undefined);
	return (
		<Section className="portents-ui portents-ui__card" aria-label={title}>
			<Heading className="portents-ui__heading">{title}</Heading>
			{description !== undefined && <Text className="portents-ui__body">{description}</Text>}
			{children}
		</Section>
	);
}

export function Field({ label, value, name, type = "text", error, disabled = false, onChange }: FieldProps) {
	const { primitives } = useContext(PrimitiveContext);
	const { Root, Label, Input, Text } = primitives;
	const generatedId = useId();
	const id = `portents-field-${generatedId.replace(/[^A-Za-z0-9_-]/g, "")}`;
	const errorId = `${id}-error`;
	return (
		<Root className="portents-ui">
			<Label className="portents-ui__label" htmlFor={id}>
				{label}
			</Label>
			<Input
				className="portents-ui__input"
				id={id}
				name={name}
				type={type}
				value={value}
				disabled={disabled}
				aria-invalid={error ? true : undefined}
				aria-describedby={error ? errorId : undefined}
				onChange={(event) => onChange?.(event.currentTarget.value)}
			/>
			{error && (
				<Text className="portents-ui__error" id={errorId} role="alert">
					{error}
				</Text>
			)}
		</Root>
	);
}

export function Button({ label, disabled = false, busy = false, type = "button", onPress }: ButtonProps) {
	const { primitives } = useContext(PrimitiveContext);
	const { Root, Button: ButtonPrimitive } = primitives;
	return (
		<Root className="portents-ui">
			<ButtonPrimitive className="portents-ui__button" type={type} disabled={disabled || busy} aria-busy={busy || undefined} onClick={onPress}>
				{busy ? `${label}…` : label}
			</ButtonPrimitive>
		</Root>
	);
}

export function Status({ message, kind = "info", stale = false }: StatusProps) {
	const { primitives } = useContext(PrimitiveContext);
	const { Root, Status: StatusPrimitive } = primitives;
	return (
		<Root className="portents-ui">
			<StatusPrimitive
				className={`portents-ui__status portents-ui__status--${kind}`}
				role={kind === "error" ? "alert" : "status"}
				aria-live={kind === "error" ? "assertive" : "polite"}
			>
				{message}
				{stale && <span className="portents-ui__stale"> · Snapshot may be out of date</span>}
			</StatusPrimitive>
		</Root>
	);
}

export function CampaignPicker({
	state,
	selectedId,
	onChoose,
	onRetry,
}: {
	readonly state: CampaignPickerState;
	readonly selectedId?: string;
	readonly onChoose: (id: string) => void;
	readonly onRetry: () => void;
}) {
	const message = {
		loading: "Loading campaigns…",
		empty: "No campaigns are available.",
		error: "Campaign list unavailable.",
	} as const;
	return (
		<Card title="Choose a campaign">
			{state.kind === "ready" ? (
				<ul className="portents-ui__campaign-list">
					{state.choices.map((choice) => (
						<li key={choice.id}>
							<Button label={campaignChoiceLabel(choice, state.choices)} disabled={choice.id === selectedId} onPress={() => onChoose(choice.id)} />
						</li>
					))}
				</ul>
			) : (
				<>
					<Status message={message[state.kind]} kind={state.kind === "error" ? "error" : state.kind === "loading" ? "loading" : "info"} />
					{state.kind === "error" && <Button label="Retry campaign list" onPress={onRetry} />}
				</>
			)}
		</Card>
	);
}

export function CampaignOverview({ model }: { readonly model: CampaignOverviewModel }) {
	return (
		<Card title={model.name} body={model.system}>
			<h2>Current scene</h2>
			{model.scene ? (
				<>
					{model.scene.location && <p>{model.scene.location}</p>}
					<p>{model.scene.summary}</p>
				</>
			) : (
				<p>No public scene is available.</p>
			)}
			{model.resources.length > 0 && (
				<>
					<h2>Player-visible resources</h2>
					<ul>
						{model.resources.map((resource) => (
							<li key={resource.id}>
								{resource.name} · {resource.kind}
							</li>
						))}
					</ul>
				</>
			)}
		</Card>
	);
}

export function UnrecordedDice({
	state,
	onExpression,
	onRoll,
}: {
	readonly state: DiceExperimentState;
	readonly onExpression: (expression: string) => void;
	readonly onRoll: () => void;
}) {
	const busy = state.kind === "rolling";
	return (
		<Card title="Unrecorded dice" body="Rolls here are separate from campaign history. Each roll is a new experiment.">
			<form
				onSubmit={(event) => {
					event.preventDefault();
					onRoll();
				}}
			>
				<Field
					label="Dice expression"
					value={state.expression}
					disabled={busy}
					onChange={onExpression}
					{...(state.kind === "invalid" ? { error: "Enter a valid dice expression, such as 1d6." } : {})}
				/>
				<Button label={state.kind === "result" || state.kind === "unknown" ? "Roll again" : busy ? "Rolling" : "Roll"} busy={busy} type="submit" />
			</form>
			{state.kind === "unknown" && <Status message="Result unknown. Roll again starts a new experiment." kind="warning" />}
			{state.kind === "result" && (
				<section aria-label="Unrecorded result" aria-live="polite">
					<h3>Result for {state.rolledExpression}</h3>
					<ul>
						{state.lines.map((line, index) => (
							<li key={`${index + 1}:${line}`}>{line}</li>
						))}
					</ul>
				</section>
			)}
		</Card>
	);
}
