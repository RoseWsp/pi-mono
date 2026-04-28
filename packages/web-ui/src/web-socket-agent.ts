/**
 * WebSocketAgent - A proxy Agent implementation that delegates all operations
 * to a backend pi-server via WebSocket.
 *
 * Implements the same public surface area as Agent from @mariozechner/pi-agent-core,
 * so it can be used with ChatPanel, AgentInterface, and other UI components
 * without modification.
 */

import type {
	AgentEvent,
	AgentMessage,
	AgentState,
	AgentTool,
	StreamFn,
	ThinkingLevel,
} from "@mariozechner/pi-agent-core";
import type { ImageContent, Model, TextContent } from "@mariozechner/pi-ai";

// ============================================================================
// Protocol types (mirrors packages/server/src/ws-types.ts)
// ============================================================================

interface SessionState {
	model?: Model<any>;
	thinkingLevel: ThinkingLevel;
	isStreaming: boolean;
	messageCount: number;
}

interface ClientMessage {
	type: string;
	id: string;
	[key: string]: unknown;
}

interface ServerHello {
	type: "hello";
	state: SessionState;
	tools: Array<{ name: string; label?: string; description?: string }>;
}

interface ServerResponse {
	type: "response";
	id: string;
	success: boolean;
	data?: unknown;
	error?: string;
}

interface ServerEvent {
	type: "event";
	event: AgentEvent;
}

interface ServerToolExec {
	type: "tool_exec";
	toolCallId: string;
	toolName: string;
	args: unknown;
}

interface ServerStateChanged {
	type: "state_changed";
	state: Partial<SessionState>;
}

type ServerMessage = ServerHello | ServerResponse | ServerEvent | ServerToolExec | ServerStateChanged;

// ============================================================================
// Browser tool handler type
// ============================================================================

export type BrowserToolHandler = (
	toolCallId: string,
	args: unknown,
	signal?: AbortSignal,
) => Promise<{ content: TextContent[]; isError?: boolean }>;

// ============================================================================
// Usage tracking (needed for AgentState compatibility)
// ============================================================================

const EMPTY_USAGE = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

// ============================================================================
// WebSocketAgent
// ============================================================================

export class WebSocketAgent {
	private ws: WebSocket | null = null;
	private connectResolve: (() => void) | null = null;
	// State mirror
	private _state: MutableAgentState = createMutableAgentState();
	private _signal = new AbortController();

	// Event listeners
	private listeners = new Set<(event: AgentEvent, signal: AbortSignal) => Promise<void> | void>();

	// Pending command request-response
	private pendingRequests = new Map<string, { resolve: (msg: ServerMessage) => void; reject: (err: Error) => void }>();
	private requestId = 0;

	// Pending prompt (resolves when agent_end received)
	private pendingPromptResolve: (() => void) | null = null;

	// Browser tool handlers
	private browserToolHandlers = new Map<string, BrowserToolHandler>();

	// ====================================================================
	// Agent-compatible public API
	// ====================================================================

	/** Current agent state (live object, read by UI). */
	get state(): AgentState {
		return this._state;
	}

	/** Active abort signal for the current run. */
	get signal(): AbortSignal | undefined {
		return this._signal.signal;
	}

	/**
	 * Stream function - not used by WebSocketAgent (LLM calls happen on server).
	 * Present for compatibility with Agent interface.
	 */
	streamFn: StreamFn = async () => {
		throw new Error("streamFn is not available in remote mode");
	};

	/**
	 * API key resolver - not used by WebSocketAgent (API keys managed by server).
	 * Present for compatibility with Agent interface.
	 */
	getApiKey?: (provider: string) => Promise<string | undefined> | string | undefined;

	// ====================================================================
	// Connection management
	// ====================================================================

	/**
	 * Connect to a pi-server WebSocket endpoint.
	 * Returns a promise that resolves when the initial handshake is complete.
	 */
	connect(url: string): Promise<void> {
		return new Promise((resolve, reject) => {
			this.connectResolve = resolve;

			try {
				this.ws = new WebSocket(url);
			} catch (err) {
				reject(err);
				return;
			}

			this.ws.onopen = () => {
				// Connection opened, waiting for hello
			};

			this.ws.onmessage = (event: MessageEvent) => {
				try {
					const msg = JSON.parse(event.data) as ServerMessage;
					this.handleServerMessage(msg);
				} catch (err) {
					console.error("WebSocketAgent: failed to parse message", err);
				}
			};

			this.ws.onclose = (event: CloseEvent) => {
				this.connectResolve = null;
				this.pendingPromptResolve = null;

				// Reject all pending requests
				for (const [, pending] of this.pendingRequests) {
					pending.reject(new Error(`Connection closed (code: ${event.code})`));
				}
				this.pendingRequests.clear();

				// Notify listeners of error if unexpected
				if (event.code !== 1000 && event.code !== 1001) {
					const errorMsg: AgentMessage = {
						role: "assistant",
						content: [{ type: "text", text: "" }],
						api: "",
						provider: "",
						model: "",
						usage: EMPTY_USAGE,
						stopReason: "error",
						errorMessage: `Connection lost (code: ${event.code})`,
						timestamp: Date.now(),
					};
					this._state.messages.push(errorMsg);
					this._state.isStreaming = false;
					this.broadcastEvent({ type: "agent_end", messages: [errorMsg] });
				}
			};

			this.ws.onerror = () => {
				reject(new Error("WebSocket connection failed"));
				this.connectResolve = null;
			};
		});
	}

	/**
	 * Disconnect from the server.
	 */
	disconnect(): void {
		if (this.ws) {
			this.ws.close(1000, "Client disconnecting");
			this.ws = null;
		}
	}

	// ====================================================================
	// Agent-compatible methods
	// ====================================================================

	/**
	 * Subscribe to agent lifecycle events.
	 * Returns an unsubscribe function.
	 */
	subscribe(listener: (event: AgentEvent, signal: AbortSignal) => Promise<void> | void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	/**
	 * Send a prompt to the server.
	 * Returns a promise that resolves when the agent finishes processing.
	 */
	async prompt(input: string | AgentMessage | AgentMessage[], images?: ImageContent[]): Promise<void> {
		if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
			throw new Error("WebSocketAgent: not connected");
		}

		let text: string;
		if (typeof input === "string") {
			text = input;
		} else if (Array.isArray(input)) {
			text = input.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n");
		} else if (typeof input.content === "string") {
			text = input.content;
		} else {
			text = JSON.stringify(input.content);
		}

		const id = `prompt_${++this.requestId}`;

		// Send the prompt
		this.send({ type: "prompt", id, text, images } as ClientMessage);

		// Wait for the prompt response (preflight)
		const response = await this.waitForResponse(id, 10_000);
		if (!response.success) {
			throw new Error((response as any).error || "Prompt failed");
		}

		// Wait for agent_end event
		await new Promise<void>((resolve, reject) => {
			this.pendingPromptResolve = resolve;

			// Safety timeout
			const timeout = setTimeout(() => {
				this.pendingPromptResolve = null;
				reject(new Error("Prompt timed out"));
			}, 300_000);

			// Store cleanup reference
			const originalResolve = resolve;
			this.pendingPromptResolve = () => {
				clearTimeout(timeout);
				originalResolve();
			};
		});
	}

	/**
	 * Abort the current agent run.
	 */
	abort(): void {
		if (this.ws && this.ws.readyState === WebSocket.OPEN) {
			this.send({ type: "abort", id: `abort_${++this.requestId}` });
		}
		this._signal.abort();
		this._signal = new AbortController();
		this._state.isStreaming = false;
		this._state.pendingToolCalls = new Set<string>();
	}

	/**
	 * Queue a steering message (delivered after current tool calls).
	 */
	steer(message: AgentMessage): void {
		const text = typeof message.content === "string" ? message.content : "";
		if (this.ws && this.ws.readyState === WebSocket.OPEN) {
			this.send({ type: "steer", id: `steer_${++this.requestId}`, text } as ClientMessage);
		}
	}

	/**
	 * Queue a follow-up message (delivered after agent would otherwise stop).
	 */
	followUp(message: AgentMessage): void {
		const text = typeof message.content === "string" ? message.content : "";
		if (this.ws && this.ws.readyState === WebSocket.OPEN) {
			this.send({ type: "follow_up", id: `follow_${++this.requestId}`, text } as ClientMessage);
		}
	}

	/**
	 * Wait until the agent becomes idle.
	 */
	async waitForIdle(): Promise<void> {
		if (!this._state.isStreaming) return;
		return new Promise((resolve) => {
			const unsub = this.subscribe((event) => {
				if (event.type === "agent_end") {
					unsub();
					resolve();
				}
			});
		});
	}

	// ====================================================================
	// Browser tool registration
	// ====================================================================

	/**
	 * Register a handler for a browser-only tool (e.g., artifacts, javascript_repl).
	 * When the server forwards a tool execution request for this tool name,
	 * the handler will be called.
	 */
	registerBrowserTool(name: string, handler: BrowserToolHandler): void {
		this.browserToolHandlers.set(name, handler);
	}

	/**
	 * Unregister a previously registered browser tool handler.
	 */
	unregisterBrowserTool(name: string): void {
		this.browserToolHandlers.delete(name);
	}

	// ====================================================================
	// Server message handling
	// ====================================================================

	private handleServerMessage(msg: ServerMessage): void {
		switch (msg.type) {
			case "hello":
				this.handleHello(msg);
				break;

			case "response":
				this.handleResponse(msg);
				break;

			case "event":
				this.handleEvent(msg.event);
				break;

			case "tool_exec":
				this.handleToolExec(msg);
				break;

			case "state_changed":
				this.handleStateChanged(msg.state);
				break;
		}
	}

	private handleHello(msg: ServerHello): void {
		// Initialize state from server
		if (msg.state.model) {
			this._state.model = msg.state.model;
		}
		this._state.thinkingLevel = msg.state.thinkingLevel;
		this._state.isStreaming = false;

		// Build tool list from server tools
		this._state.tools = (msg.tools || []).map(
			(t: { name: string; label?: string; description?: string; parameters?: unknown }) => {
				const label = (t as any).label || t.name;
				return {
					name: t.name,
					label,
					description: t.description || "",
					parameters: t.parameters || {},
					execute: async () => ({ content: [{ type: "text" as const, text: "" }], details: undefined }),
				} as AgentTool<any>;
			},
		);

		// Resolve the connect promise
		if (this.connectResolve) {
			this.connectResolve();
			this.connectResolve = null;
		}
	}

	private handleResponse(msg: ServerResponse): void {
		const pending = this.pendingRequests.get(msg.id);
		if (pending) {
			this.pendingRequests.delete(msg.id);
			pending.resolve(msg);
		}
	}

	private handleEvent(event: AgentEvent): void {
		switch (event.type) {
			case "agent_start":
				this._state.isStreaming = true;
				this._state.errorMessage = undefined;
				break;

			case "agent_end":
				this._state.isStreaming = false;
				this._state.streamingMessage = undefined;
				this._state.pendingToolCalls = new Set<string>();
				// Resolve pending prompt
				if (this.pendingPromptResolve) {
					this.pendingPromptResolve();
					this.pendingPromptResolve = null;
				}
				break;

			case "message_start":
				this._state.streamingMessage = event.message;
				break;

			case "message_update":
				this._state.streamingMessage = event.message;
				break;

			case "message_end":
				this._state.streamingMessage = undefined;
				this._state.messages.push(event.message);
				break;

			case "tool_execution_start":
				{
					const pending = new Set(this._state.pendingToolCalls);
					pending.add(event.toolCallId);
					this._state.pendingToolCalls = pending;
				}
				break;

			case "tool_execution_end":
				{
					const pending = new Set(this._state.pendingToolCalls);
					pending.delete(event.toolCallId);
					this._state.pendingToolCalls = pending;
				}
				break;

			case "turn_end":
				if (event.message.role === "assistant" && event.message.errorMessage) {
					this._state.errorMessage = event.message.errorMessage;
				}
				break;
		}

		// Broadcast to all listeners
		this.broadcastEvent(event);
	}

	private async handleToolExec(msg: ServerToolExec): Promise<void> {
		const handler = this.browserToolHandlers.get(msg.toolName);
		if (!handler) {
			// No handler registered - send error result
			this.send({
				type: "tool_result",
				id: `tr_${msg.toolCallId}`,
				toolCallId: msg.toolCallId,
				content: [{ type: "text" as const, text: `No handler registered for browser tool: ${msg.toolName}` }],
				isError: true,
			} as ClientMessage);
			return;
		}

		try {
			const result = await handler(msg.toolCallId, msg.args, this._signal.signal);
			this.send({
				type: "tool_result",
				id: `tr_${msg.toolCallId}`,
				toolCallId: msg.toolCallId,
				content: result.content,
				isError: result.isError ?? false,
			} as ClientMessage);
		} catch (err: unknown) {
			const errorText = err instanceof Error ? err.message : String(err);
			this.send({
				type: "tool_result",
				id: `tr_${msg.toolCallId}`,
				toolCallId: msg.toolCallId,
				content: [{ type: "text" as const, text: errorText }],
				isError: true,
			} as ClientMessage);
		}
	}

	private handleStateChanged(state: Partial<SessionState>): void {
		if (state.model) {
			this._state.model = state.model;
		}
		if (state.thinkingLevel) {
			this._state.thinkingLevel = state.thinkingLevel;
		}
		if (state.isStreaming !== undefined) {
			this._state.isStreaming = state.isStreaming;
		}
	}

	// ====================================================================
	// Internal helpers
	// ====================================================================

	private send(msg: ClientMessage): void {
		if (this.ws && this.ws.readyState === WebSocket.OPEN) {
			this.ws.send(JSON.stringify(msg));
		}
	}

	private waitForResponse(id: string, timeoutMs: number): Promise<ServerResponse> {
		return new Promise((resolve, reject) => {
			const timeout = setTimeout(() => {
				this.pendingRequests.delete(id);
				reject(new Error(`Request timed out: ${id}`));
			}, timeoutMs);

			this.pendingRequests.set(id, {
				resolve: (msg) => {
					clearTimeout(timeout);
					resolve(msg as ServerResponse);
				},
				reject: (err) => {
					clearTimeout(timeout);
					reject(err);
				},
			});
		});
	}

	private broadcastEvent(event: AgentEvent): void {
		const signal = this._signal.signal;
		for (const listener of this.listeners) {
			try {
				const result = listener(event, signal);
				if (result instanceof Promise) {
					result.catch((err) => console.error("WebSocketAgent listener error:", err));
				}
			} catch (err) {
				console.error("WebSocketAgent listener error:", err);
			}
		}
	}
}

// ============================================================================
// Mutable AgentState implementation (mirrors agent.ts's MutableAgentState)
// ============================================================================

interface MutableAgentState extends AgentState {
	isStreaming: boolean;
	streamingMessage?: AgentMessage;
	pendingToolCalls: Set<string>;
	errorMessage?: string;
}

function createMutableAgentState(): MutableAgentState {
	let tools: AgentTool<any>[] = [];
	let messages: AgentMessage[] = [];

	return {
		systemPrompt: "",
		model: undefined as unknown as Model<any>,
		thinkingLevel: "off" as ThinkingLevel,
		get tools() {
			return tools;
		},
		set tools(nextTools: AgentTool<any>[]) {
			tools = nextTools.slice();
		},
		get messages() {
			return messages;
		},
		set messages(nextMessages: AgentMessage[]) {
			messages = nextMessages.slice();
		},
		isStreaming: false,
		streamingMessage: undefined,
		pendingToolCalls: new Set<string>(),
		errorMessage: undefined,
	};
}
