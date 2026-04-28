/**
 * Forwarded tool definitions for browser-only tools (artifacts, javascript_repl).
 *
 * These tools are registered on the server's AgentSession so the LLM knows about them,
 * but execution is forwarded to the browser via WebSocket.
 */

import type { ToolDefinition } from "@mariozechner/pi-coding-agent";
import { Type } from "@sinclair/typebox";

/**
 * Parameters schema for the artifacts tool (mirrors web-ui's artifactsParamsSchema).
 */
export const artifactsParamsSchema = Type.Object({
	command: Type.Union(
		[
			Type.Literal("create"),
			Type.Literal("update"),
			Type.Literal("rewrite"),
			Type.Literal("get"),
			Type.Literal("delete"),
			Type.Literal("logs"),
		],
		{ description: "The operation to perform" },
	),
	filename: Type.String({
		description: "Filename including extension (e.g., 'index.html', 'script.js')",
	}),
	content: Type.Optional(Type.String({ description: "File content" })),
	old_str: Type.Optional(Type.String({ description: "String to replace (for update command)" })),
	new_str: Type.Optional(Type.String({ description: "Replacement string (for update command)" })),
});

/**
 * Parameters schema for the JavaScript REPL tool (mirrors web-ui's javascriptReplSchema).
 */
export const javascriptReplSchema = Type.Object({
	title: Type.String({
		description:
			"Brief title describing what the code snippet tries to achieve in active form, e.g. 'Calculating sum'",
	}),
	code: Type.String({ description: "JavaScript code to execute in the browser" }),
});

/**
 * Create a forwarded artifacts tool definition.
 * The `execute` function is set by SessionHost after construction.
 */
export function createForwardedArtifactsTool(): ToolDefinition {
	return {
		name: "artifacts",
		label: "Artifacts",
		description:
			"Create, read, update, and delete files (artifacts) that persist in the browser. " +
			"Supported file types: HTML, SVG, Markdown, text, images, PDF, Excel, and more. " +
			"Use this for interactive visualizations, UI mockups, diagrams, formatted documents, and rich content.",
		parameters: artifactsParamsSchema,
		execute: async () => {
			throw new Error("Artifacts tool execute must be set by SessionHost");
		},
	};
}

/**
 * Create a forwarded JavaScript REPL tool definition.
 * The `execute` function is set by SessionHost after construction.
 */
export function createForwardedJavaScriptReplTool(): ToolDefinition {
	return {
		name: "javascript_repl",
		label: "JavaScript REPL",
		description:
			"Execute JavaScript code in a sandboxed browser environment. " +
			"Can do calculations, get current time/date, process data, create visualizations, etc. " +
			"The code runs in the browser with access to standard JavaScript APIs.",
		parameters: javascriptReplSchema,
		execute: async () => {
			throw new Error("JavaScript REPL tool execute must be set by SessionHost");
		},
	};
}
