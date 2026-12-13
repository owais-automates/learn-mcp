import { type App, useApp, useHostStyles } from "@modelcontextprotocol/ext-apps/react";
import { useCallback, useState } from "react";

/** A tools/call result, as the host hands it to the widget. */
export type CallToolResult = Awaited<ReturnType<App["callServerTool"]>>;

/** What a widget shows: still waiting, the data, or an error the user can read. */
export type ResultState<T> =
	| { status: "waiting" }
	| { status: "ready"; data: T }
	| { status: "error"; message: string };

/** The text a tool returned, for error messages. */
export function resultText(result: CallToolResult): string {
	return result.content
		.map((block) => (block.type === "text" ? block.text : ""))
		.join(" ")
		.trim();
}

/**
 * Turn a tool result into widget state.
 *
 * A tool error (isError) carries a message written for people and models
 * alike, so the widget shows it as it is. Data that does not match the
 * expected shape is an error too, never a half-drawn screen.
 */
export function toState<T>(result: CallToolResult, isData: (value: unknown) => value is T): ResultState<T> {
	if (result.isError) {
		return { status: "error", message: resultText(result) || "The tool reported an error." };
	}
	if (isData(result.structuredContent)) {
		return { status: "ready", data: result.structuredContent };
	}
	return { status: "error", message: "The tool's result was not in the expected shape." };
}

/**
 * Connect a widget to its host with the standard MCP Apps API only.
 *
 * - The host sends the tool's input and result as notifications; the
 *   handlers are set before connecting so the first result is never missed.
 * - useHostStyles applies the host's theme (light or dark) and its CSS
 *   variables, so the widget matches the chat around it.
 * - Nothing here is Claude- or ChatGPT-specific: no window.openai, no
 *   host sniffing.
 */
export function useToolResult<T>(name: string, isData: (value: unknown) => value is T) {
	const [state, setState] = useState<ResultState<T>>({ status: "waiting" });
	const [input, setInput] = useState<Record<string, unknown>>({});

	const onAppCreated = useCallback(
		(app: App) => {
			app.ontoolinput = (params) => setInput(params.arguments ?? {});
			app.ontoolresult = (result) => setState(toState(result, isData));
			app.ontoolcancelled = () =>
				setState({ status: "error", message: "The tool call was cancelled." });
		},
		[isData],
	);

	const { app, error } = useApp({
		appInfo: { name, version: "1.0.0" },
		capabilities: {},
		onAppCreated,
		// The iframe's height follows the content, so nothing is cut off.
		autoResize: true,
	});
	useHostStyles(app, app?.getHostContext());

	const connectionError: ResultState<T> | undefined = error
		? { status: "error", message: `Could not connect to the chat app: ${error.message}` }
		: undefined;

	return { app, input, state: connectionError ?? state, setState };
}
