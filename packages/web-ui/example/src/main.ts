import "@mariozechner/mini-lit/dist/ThemeToggle.js";
import { Agent, type AgentMessage } from "@mariozechner/pi-agent-core";
import { getModel } from "@mariozechner/pi-ai";
import {
	type AgentState,
	ApiKeyPromptDialog,
	AppStorage,
	ChatPanel,
	CustomProvidersStore,
	createJavaScriptReplTool,
	IndexedDBStorageBackend,
	// PersistentStorageDialog, // TODO: Fix - currently broken
	ProviderKeysStore,
	ProvidersModelsTab,
	ProxyTab,
	SessionListDialog,
	SessionsStore,
	SettingsDialog,
	SettingsStore,
	setAppStorage,
	WebSocketAgent,
} from "@mariozechner/pi-web-ui";
import { html, render } from "lit";
import { Bell, History, Plus, Settings } from "lucide";
import "./app.css";
import { icon } from "@mariozechner/mini-lit";
import { Button } from "@mariozechner/mini-lit/dist/Button.js";
import { Input } from "@mariozechner/mini-lit/dist/Input.js";
import { createSystemNotification, registerCustomMessageRenderers } from "./custom-messages.js";

// =============================================================================
// Configuration
// =============================================================================

const WS_SERVER_URL = import.meta.env.VITE_WS_SERVER_URL || "ws://localhost:3030";
const USE_REMOTE_AGENT = true; // Set to false to use local Agent mode

// =============================================================================
// Custom message renderers
// =============================================================================

registerCustomMessageRenderers();

// =============================================================================
// State
// =============================================================================

let chatPanel: ChatPanel;
let agent: Agent | WebSocketAgent;
let agentUnsubscribe: (() => void) | undefined;
let currentTitle = "";
let isEditingTitle = false;

// =============================================================================
// Agent creation
// =============================================================================

const generateTitle = (messages: AgentMessage[]): string => {
	const firstUserMsg = messages.find((m) => m.role === "user" || m.role === "user-with-attachments");
	if (!firstUserMsg || (firstUserMsg.role !== "user" && firstUserMsg.role !== "user-with-attachments")) return "";

	let text = "";
	const content = firstUserMsg.content;

	if (typeof content === "string") {
		text = content;
	} else {
		const textBlocks = content.filter((c: any) => c.type === "text");
		text = textBlocks.map((c: any) => c.text || "").join(" ");
	}

	text = text.trim();
	if (!text) return "";

	const sentenceEnd = text.search(/[.!?]/);
	if (sentenceEnd > 0 && sentenceEnd <= 50) {
		return text.substring(0, sentenceEnd + 1);
	}
	return text.length <= 50 ? text : `${text.substring(0, 47)}...`;
};

const createLocalAgent = async (initialState?: Partial<AgentState>) => {
	if (agentUnsubscribe) {
		agentUnsubscribe();
	}

	agent = new Agent({
		initialState: initialState || {
			systemPrompt: `You are a helpful AI assistant with access to various tools.

	Available tools:
	- JavaScript REPL: Execute JavaScript code in a sandboxed browser environment (can do calculations, get time, process data, create visualizations, etc.)
	- Artifacts: Create interactive HTML, SVG, Markdown, and text artifacts

	Feel free to use these tools when needed to provide accurate and helpful responses.`,
			model: getModel("anthropic", "claude-sonnet-4-5-20250929"),
			thinkingLevel: "off",
			messages: [],
			tools: [],
		},
	});

	agentUnsubscribe = agent.subscribe((event: any) => {
		if (event.type === "state-update") {
			renderApp();
		}
	});

	await chatPanel.setAgent(agent, {
		onApiKeyRequired: async (provider: string) => {
			return await ApiKeyPromptDialog.prompt(provider);
		},
		toolsFactory: (_agent, _agentInterface, _artifactsPanel, runtimeProvidersFactory) => {
			const replTool = createJavaScriptReplTool();
			replTool.runtimeProvidersFactory = runtimeProvidersFactory;
			return [replTool];
		},
	});
};

const createRemoteAgent = async () => {
	if (agentUnsubscribe) {
		agentUnsubscribe();
	}

	const wsAgent = new WebSocketAgent();
	await wsAgent.connect(WS_SERVER_URL);
	agent = wsAgent;

	agentUnsubscribe = agent.subscribe((event: any, _signal: any) => {
		const messages = event.state?.messages || agent.state.messages;
		if (event.type === "message_end" || event.type === "agent_end") {
			if (!currentTitle && Array.isArray(messages)) {
				currentTitle = generateTitle(messages);
			}
		}
		renderApp();
	});

	await chatPanel.setAgent(wsAgent, {
		// Register browser-only tools that will be forwarded from the server
		browserToolHandlers: [
			{
				name: "javascript_repl",
				handler: async (_toolCallId: string, args: any, signal?: AbortSignal) => {
					// Dynamically import to avoid circular deps
					const { executeJavaScript } = await import("@mariozechner/pi-web-ui");
					// In remote mode, runtime providers (attachments, artifacts) are managed
					// by the server. The JS REPL runs in a sandbox without attachment access.
					const result = await executeJavaScript(args.code, [], signal);
					return {
						content: [{ type: "text" as const, text: result.output }],
						isError: false,
					};
				},
			},
		],
	});

	renderApp();
};

const createAgent = async () => {
	if (USE_REMOTE_AGENT) {
		await createRemoteAgent();
	} else {
		// Set up local storage for local mode
		const settings = new SettingsStore();
		const providerKeys = new ProviderKeysStore();
		const sessions = new SessionsStore();
		const customProviders = new CustomProvidersStore();

		const configs = [
			settings.getConfig(),
			SessionsStore.getMetadataConfig(),
			providerKeys.getConfig(),
			customProviders.getConfig(),
			sessions.getConfig(),
		];

		const backend = new IndexedDBStorageBackend({
			dbName: "pi-web-ui-example",
			version: 2,
			stores: configs,
		});

		settings.setBackend(backend);
		providerKeys.setBackend(backend);
		customProviders.setBackend(backend);
		sessions.setBackend(backend);

		const storage = new AppStorage(settings, providerKeys, sessions, customProviders, backend);
		setAppStorage(storage);

		await createLocalAgent();
	}
};

// =============================================================================
// Render
// =============================================================================

const renderApp = () => {
	const app = document.getElementById("app");
	if (!app) return;

	const appHtml = html`
		<div class="w-full h-screen flex flex-col bg-background text-foreground overflow-hidden">
			<!-- Header -->
			<div class="flex items-center justify-between border-b border-border shrink-0">
				<div class="flex items-center gap-2 px-4 py-">
					${Button({
						variant: "ghost",
						size: "sm",
						children: icon(History, "sm"),
						onClick: () => {
							SessionListDialog.open(
								async (sessionId) => {
									// TODO: load session from server
									console.log("Load session:", sessionId);
								},
								(_deletedSessionId) => {},
							);
						},
						title: "Sessions",
					})}
					${Button({
						variant: "ghost",
						size: "sm",
						children: icon(Plus, "sm"),
						onClick: () => window.location.reload(),
						title: "New Session",
					})}

					${
						currentTitle
							? isEditingTitle
								? html`<div class="flex items-center gap-2">
									${Input({
										type: "text",
										value: currentTitle,
										className: "text-sm w-64",
										onChange: (e: Event) => {
											const newTitle = (e.target as HTMLInputElement).value.trim();
											if (newTitle) currentTitle = newTitle;
											isEditingTitle = false;
											renderApp();
										},
										onKeyDown: (e: KeyboardEvent) => {
											if (e.key === "Enter") {
												const newTitle = (e.target as HTMLInputElement).value.trim();
												if (newTitle) currentTitle = newTitle;
												isEditingTitle = false;
												renderApp();
											} else if (e.key === "Escape") {
												isEditingTitle = false;
												renderApp();
											}
										},
									})}
								</div>`
								: html`<button
									class="px-2 py-1 text-sm text-foreground hover:bg-secondary rounded transition-colors"
									@click=${() => {
										isEditingTitle = true;
										renderApp();
										requestAnimationFrame(() => {
											const input = app?.querySelector('input[type="text"]') as HTMLInputElement;
											if (input) {
												input.focus();
												input.select();
											}
										});
									}}
									title="Click to edit title"
								>
									${currentTitle}
								</button>`
							: html`<span class="text-base font-semibold text-foreground">Pi Web UI Example</span>`
					}
				</div>
				<div class="flex items-center gap-1 px-2">
					${Button({
						variant: "ghost",
						size: "sm",
						children: icon(Bell, "sm"),
						onClick: () => {
							if (agent) {
								agent.steer(
									createSystemNotification(
										"This is a custom message! It appears in the UI but is never sent to the LLM.",
									),
								);
							}
						},
						title: "Demo: Add Custom Notification",
					})}
					<theme-toggle></theme-toggle>
					${Button({
						variant: "ghost",
						size: "sm",
						children: icon(Settings, "sm"),
						onClick: () => SettingsDialog.open([new ProvidersModelsTab(), new ProxyTab()]),
						title: "Settings",
					})}
				</div>
			</div>

			<!-- Chat Panel -->
			${chatPanel}
		</div>
	`;

	render(appHtml, app);
};

// =============================================================================
// Init
// =============================================================================

async function initApp() {
	const app = document.getElementById("app");
	if (!app) throw new Error("App container not found");

	// Show loading
	render(
		html`
			<div class="w-full h-screen flex items-center justify-center bg-background text-foreground">
				<div class="text-muted-foreground">Loading...</div>
			</div>
		`,
		app,
	);

	// Create ChatPanel
	chatPanel = new ChatPanel();

	// Create agent (local or remote)
	try {
		await createAgent();
	} catch (err) {
		console.error("Failed to create agent:", err);
		render(
			html`
				<div class="w-full h-screen flex items-center justify-center bg-background text-foreground">
					<div class="text-red-500">Failed to connect: ${(err as Error).message}</div>
				</div>
			`,
			app,
		);
		return;
	}

	renderApp();
}

initApp();
