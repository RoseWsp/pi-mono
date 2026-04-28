/**
 * SessionHost bridges a WebSocket connection to an AgentSessionRuntime.
 *
 * It manages the lifecycle of one agent session per connection, forwarding
 * events to the WebSocket client and dispatching client commands to the session.
 */

import { createAgentSessionRuntime, type ToolDefinition } from "@mariozechner/pi-coding-agent";
import type { WebSocket } from "ws";
import { createForwardedArtifactsTool, createForwardedJavaScriptReplTool } from "./forwarded-tools.js";
import type { ClientMessage, ServerMessage, SessionState } from "./ws-types.js";

export interface SessionHostOptions {
	cwd?: string;
	provider?: string;
	model?: string;
	agentDir?: string;
	apiKey?: string;
}

/**
 * Manages one agent session and its WebSocket communication.
 */
export class SessionHost {
	private ws: WebSocket;
	private runtime: Awaited<ReturnType<typeof createAgentSessionRuntime>> | null = null;
	private unsubscribe: (() => void) | null = null;
	private pendingToolExecs = new Map<
		string,
		{
			resolve: (result: { content: Array<{ type: "text"; text: string }>; isError: boolean }) => void;
			reject: (error: Error) => void;
		}
	>();
	private disposed = false;

	constructor(
		ws: WebSocket,
		private options: SessionHostOptions = {},
	) {
		this.ws = ws;
	}

	/**
	 * Initialize the session: create AgentSessionRuntime and set up event forwarding.
	 */
	async init(): Promise<void> {
		// Create forwarded browser tools with execute functions wired to this session host
		const forwardedArtifacts = createForwardedArtifactsTool();
		const forwardedJsRepl = createForwardedJavaScriptReplTool();

		forwardedArtifacts.execute = (async (toolCallId: string, args: unknown) => {
			const result = await this.forwardToolExecution(toolCallId, "artifacts", args);
			return { content: result.content, details: undefined };
		}) as any;
		forwardedJsRepl.execute = (async (toolCallId: string, args: unknown) => {
			const result = await this.forwardToolExecution(toolCallId, "javascript_repl", args);
			return { content: result.content, details: undefined };
		}) as any;

		const customTools: ToolDefinition[] = [forwardedArtifacts, forwardedJsRepl];

		// Build runtime factory that includes forwarded tools
		const runtimeFactory: (opts: { cwd: string; agentDir: string; sessionManager: any }) => Promise<any> = async ({
			cwd,
			agentDir,
			sessionManager,
		}) => {
			const { createAgentSessionFromServices } = await import("@mariozechner/pi-coding-agent");
			const { createAgentSessionServices } = await import("@mariozechner/pi-coding-agent");

			const services = await createAgentSessionServices({
				cwd,
				agentDir,
			});

			// Register DeepSeek provider at runtime if apiKey is provided
			if (this.options.apiKey) {
				services.authStorage.setRuntimeApiKey("deepseek", this.options.apiKey);
				services.modelRegistry.registerProvider("deepseek", {
					baseUrl: "https://api.deepseek.com",
					apiKey: this.options.apiKey,
					api: "openai-completions" as any,
					models: [
						{
							id: "deepseek-chat",
							name: "DeepSeek V3",
							reasoning: false,
							input: ["text"],
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							contextWindow: 128000,
							maxTokens: 16384,
						},
					],
				});
			}

			const models = await services.modelRegistry.getAvailable();
			const model = this.options.provider
				? models.find(
						(m: any) =>
							m.provider === this.options.provider && (!this.options.model || m.id === this.options.model),
					)
				: models[0];

			const result = await createAgentSessionFromServices({
				services,
				model,
				customTools,
				// Enable all built-in coding tools + forwarded browser tools
				tools: ["read", "bash", "edit", "write", "grep", "find", "ls", "artifacts", "javascript_repl"],
				sessionManager,
			});

			return {
				session: result.session,
				services,
			};
		};

		const { SessionManager } = await import("@mariozechner/pi-coding-agent");
		this.runtime = await createAgentSessionRuntime(runtimeFactory as any, {
			cwd: this.options.cwd || process.cwd(),
			agentDir: this.options.agentDir || "",
			sessionManager: SessionManager.inMemory(this.options.cwd || process.cwd()),
		});

		const session = this.runtime.session;

		// Forward session events to WebSocket client
		this.unsubscribe = session.subscribe((event: any) => {
			if (this.ws.readyState === this.ws.OPEN) {
				const msg: ServerMessage = { type: "event", event };
				this.ws.send(JSON.stringify(msg));
			}
		});

		// Send initial state
		this.sendState();
	}

	/**
	 * Handle an incoming message from the WebSocket client.
	 */
	async handleMessage(data: string): Promise<void> {
		if (this.disposed) return;

		let msg: ClientMessage;
		try {
			msg = JSON.parse(data) as ClientMessage;
		} catch {
			this.sendError("", "parse", "Invalid JSON");
			return;
		}

		try {
			await this.dispatch(msg);
		} catch (err: unknown) {
			const errorMessage = err instanceof Error ? err.message : String(err);
			this.sendError(msg.id, msg.type, errorMessage);
		}
	}

	/**
	 * Clean up resources.
	 */
	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;

		if (this.unsubscribe) {
			this.unsubscribe();
			this.unsubscribe = null;
		}

		// Reject any pending tool executions
		for (const [, pending] of this.pendingToolExecs) {
			pending.reject(new Error("Connection closed"));
		}
		this.pendingToolExecs.clear();

		if (this.runtime) {
			this.runtime.dispose().catch(() => {});
			this.runtime = null;
		}
	}

	// =========================================================================
	// Command dispatch
	// =========================================================================

	private async dispatch(msg: ClientMessage): Promise<void> {
		const session = this.runtime?.session;
		if (!session) {
			this.sendError(msg.id, msg.type, "Session not initialized");
			return;
		}

		switch (msg.type) {
			case "prompt": {
				await session.prompt(msg.text, {
					images: msg.images,
					source: "rpc",
					preflightResult: (success: boolean) => {
						if (success) {
							this.sendOk(msg.id, msg.type);
						} else {
							this.sendError(msg.id, msg.type, "Prompt preflight failed");
						}
					},
				});
				break;
			}

			case "abort": {
				await session.abort();
				this.sendOk(msg.id, msg.type);
				break;
			}

			case "steer": {
				await session.steer(msg.text, msg.images);
				this.sendOk(msg.id, msg.type);
				break;
			}

			case "follow_up": {
				await session.followUp(msg.text, msg.images);
				this.sendOk(msg.id, msg.type);
				break;
			}

			case "get_state": {
				const state: SessionState = {
					model: session.model,
					thinkingLevel: session.thinkingLevel,
					isStreaming: session.isStreaming,
					messageCount: session.messages.length,
				};
				this.sendOk(msg.id, msg.type, state);
				break;
			}

			case "get_messages": {
				this.sendOk(msg.id, msg.type, { messages: session.messages });
				break;
			}

			case "get_models": {
				const models = await session.modelRegistry.getAvailable();
				this.sendOk(msg.id, msg.type, { models });
				break;
			}

			case "get_tools": {
				const allTools = session.getAllTools();
				const tools = (allTools || []).map((t: any) => ({
					name: t.name,
					label: t.label || t.name,
					description: t.description || "",
				}));
				this.sendOk(msg.id, msg.type, { tools });
				break;
			}

			case "set_model": {
				const models = await session.modelRegistry.getAvailable();
				const model = models.find((m: any) => m.provider === msg.provider && m.id === msg.modelId);
				if (!model) {
					this.sendError(msg.id, msg.type, `Model not found: ${msg.provider}/${msg.modelId}`);
					return;
				}
				await session.setModel(model);
				this.sendOk(msg.id, msg.type, { model });
				this.sendStateChanged({ model });
				break;
			}

			case "set_thinking": {
				session.setThinkingLevel(msg.level);
				this.sendOk(msg.id, msg.type);
				this.sendStateChanged({ thinkingLevel: msg.level });
				break;
			}

			case "new_session": {
				if (this.runtime) {
					await this.runtime.newSession();
				}
				this.sendOk(msg.id, msg.type);
				this.sendState();
				break;
			}

			case "tool_result": {
				const pending = this.pendingToolExecs.get(msg.toolCallId);
				if (pending) {
					this.pendingToolExecs.delete(msg.toolCallId);
					if (msg.isError) {
						const errorText = msg.content.map((c: { type: "text"; text: string }) => c.text).join("\n");
						pending.reject(new Error(errorText || "Tool execution failed"));
					} else {
						pending.resolve({
							content: msg.content,
							isError: false,
						});
					}
				}
				break;
			}

			default:
				this.sendError((msg as any).id, (msg as any).type, `Unknown command: ${(msg as any).type}`);
		}
	}

	// =========================================================================
	// Browser tool forwarding
	// =========================================================================

	/**
	 * Forward a tool execution request to the browser and wait for the result.
	 */
	private async forwardToolExecution(
		toolCallId: string,
		toolName: string,
		args: unknown,
	): Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }> {
		if (this.ws.readyState !== this.ws.OPEN) {
			throw new Error("Cannot forward tool execution: WebSocket is closed");
		}

		return new Promise((resolve, reject) => {
			this.pendingToolExecs.set(toolCallId, { resolve, reject });

			const msg: ServerMessage = {
				type: "tool_exec",
				toolCallId,
				toolName,
				args,
			};
			this.ws.send(JSON.stringify(msg));

			// Timeout after 60 seconds
			setTimeout(() => {
				if (this.pendingToolExecs.has(toolCallId)) {
					this.pendingToolExecs.delete(toolCallId);
					reject(new Error(`Tool execution timed out: ${toolName}`));
				}
			}, 60_000);
		});
	}

	// =========================================================================
	// Helpers
	// =========================================================================

	private send(msg: ServerMessage): void {
		if (this.ws.readyState === this.ws.OPEN) {
			this.ws.send(JSON.stringify(msg));
		}
	}

	private sendOk(id: string, _command: string, data?: unknown): void {
		this.send({ type: "response", id, success: true, data });
	}

	private sendError(id: string, _command: string, error: string): void {
		this.send({ type: "response", id, success: false, error });
	}

	private sendState(): void {
		const session = this.runtime?.session;
		if (!session) return;

		const state: SessionState = {
			model: session.model,
			thinkingLevel: session.thinkingLevel,
			isStreaming: session.isStreaming,
			messageCount: session.messages.length,
		};
		const allTools = session.getAllTools();
		const tools = (allTools || []).map((t: any) => ({
			name: t.name,
			label: t.label || t.name,
			description: t.description || "",
		}));

		this.send({ type: "hello", state, tools });
	}

	private sendStateChanged(state: Partial<SessionState>): void {
		this.send({ type: "state_changed", state });
	}
}
