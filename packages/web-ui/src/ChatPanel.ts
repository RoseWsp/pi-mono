import { Badge } from "@mariozechner/mini-lit/dist/Badge.js";
import { html, LitElement } from "lit";
import { customElement, state } from "lit/decorators.js";
import "./components/AgentInterface.js";
import type { Agent, AgentTool } from "@mariozechner/pi-agent-core";
import type { AgentInterface } from "./components/AgentInterface.js";
import { ArtifactsRuntimeProvider } from "./components/sandbox/ArtifactsRuntimeProvider.js";
import { AttachmentsRuntimeProvider } from "./components/sandbox/AttachmentsRuntimeProvider.js";
import type { SandboxRuntimeProvider } from "./components/sandbox/SandboxRuntimeProvider.js";
import { ArtifactsPanel, ArtifactsToolRenderer } from "./tools/artifacts/index.js";
import { registerToolRenderer } from "./tools/renderer-registry.js";
import type { Attachment } from "./utils/attachment-utils.js";
import { i18n } from "./utils/i18n.js";
import type { BrowserToolHandler, WebSocketAgent } from "./web-socket-agent.js";

const BREAKPOINT = 800; // px - switch between overlay and side-by-side

@customElement("pi-chat-panel")
export class ChatPanel extends LitElement {
	@state() public agent?: Agent | WebSocketAgent;
	@state() public agentInterface?: AgentInterface;
	@state() public artifactsPanel?: ArtifactsPanel;
	@state() private hasArtifacts = false;
	@state() private artifactCount = 0;
	@state() private showArtifactsPanel = false;
	@state() private windowWidth = 0;

	private resizeHandler = () => {
		this.windowWidth = window.innerWidth;
		this.requestUpdate();
	};

	createRenderRoot() {
		return this;
	}

	override connectedCallback() {
		super.connectedCallback();
		this.windowWidth = window.innerWidth; // Set initial width after connection
		window.addEventListener("resize", this.resizeHandler);
		this.style.display = "flex";
		this.style.flexDirection = "column";
		this.style.height = "100%";
		this.style.minHeight = "0";
		// Update width after initial render
		requestAnimationFrame(() => {
			this.windowWidth = window.innerWidth;
			this.requestUpdate();
		});
	}

	override disconnectedCallback() {
		super.disconnectedCallback();
		window.removeEventListener("resize", this.resizeHandler);
	}

	async setAgent(
		agent: Agent | WebSocketAgent,
		config?: {
			onApiKeyRequired?: (provider: string) => Promise<boolean>;
			onBeforeSend?: () => void | Promise<void>;
			onCostClick?: () => void;
			onModelSelect?: () => void;
			sandboxUrlProvider?: () => string;
			toolsFactory?: (
				agent: Agent,
				agentInterface: AgentInterface,
				artifactsPanel: ArtifactsPanel,
				runtimeProvidersFactory: () => SandboxRuntimeProvider[],
			) => AgentTool<any>[];
			/** Browser tool handlers for remote agent mode (WebSocketAgent only) */
			browserToolHandlers?: Array<{
				name: string;
				handler: BrowserToolHandler;
			}>;
		},
	) {
		this.agent = agent;

		// Create AgentInterface
		this.agentInterface = document.createElement("agent-interface") as AgentInterface;
		this.agentInterface.session = agent;
		this.agentInterface.enableAttachments = true;
		this.agentInterface.enableModelSelector = true;
		this.agentInterface.enableThinkingSelector = true;
		this.agentInterface.showThemeToggle = false;
		this.agentInterface.onApiKeyRequired = config?.onApiKeyRequired;
		this.agentInterface.onModelSelect = config?.onModelSelect;
		this.agentInterface.onBeforeSend = config?.onBeforeSend;
		this.agentInterface.onCostClick = config?.onCostClick;

		// Set up artifacts panel
		this.artifactsPanel = new ArtifactsPanel();
		this.artifactsPanel.agent = agent;
		if (config?.sandboxUrlProvider) {
			this.artifactsPanel.sandboxUrlProvider = config.sandboxUrlProvider;
		}
		registerToolRenderer("artifacts", new ArtifactsToolRenderer(this.artifactsPanel));

		// Check if this is a WebSocketAgent (remote mode)
		const isRemote = "registerBrowserTool" in agent;

		if (isRemote) {
			const wsAgent = agent as WebSocketAgent;

			// Register artifacts tool handler to forward from server
			wsAgent.registerBrowserTool("artifacts", async (_toolCallId: string, args: unknown) => {
				const output = await this.artifactsPanel!.executeCommand(args as any);
				return { content: [{ type: "text" as const, text: output }], isError: false };
			});

			// Register additional browser tool handlers from config
			if (config?.browserToolHandlers) {
				for (const { name, handler } of config.browserToolHandlers) {
					wsAgent.registerBrowserTool(name, handler);
				}
			}

			// Artifacts panel callbacks
			this.artifactsPanel.onArtifactsChange = () => {
				const count = this.artifactsPanel?.artifacts?.size ?? 0;
				const created = count > this.artifactCount;
				this.hasArtifacts = count > 0;
				this.artifactCount = count;
				if (this.hasArtifacts && created) {
					this.showArtifactsPanel = true;
				}
				this.requestUpdate();
			};
			this.artifactsPanel.onClose = () => {
				this.showArtifactsPanel = false;
				this.requestUpdate();
			};
			this.artifactsPanel.onOpen = () => {
				this.showArtifactsPanel = true;
				this.requestUpdate();
			};

			// Reconstruct artifacts from existing messages (if any from loaded session)
			const originalCallback = this.artifactsPanel.onArtifactsChange;
			this.artifactsPanel.onArtifactsChange = undefined;
			await this.artifactsPanel.reconstructFromMessages(agent.state.messages);
			this.artifactsPanel.onArtifactsChange = originalCallback;

			this.hasArtifacts = this.artifactsPanel.artifacts.size > 0;
			this.artifactCount = this.artifactsPanel.artifacts.size;

			this.requestUpdate();
		} else {
			const localAgent = agent as Agent;

			// Runtime providers factory for REPL tools (local mode only)
			const runtimeProvidersFactory = () => {
				const attachments: Attachment[] = [];
				for (const message of localAgent.state.messages) {
					if (message.role === "user-with-attachments") {
						message.attachments?.forEach((a) => {
							attachments.push(a);
						});
					}
				}
				const providers: SandboxRuntimeProvider[] = [];
				if (attachments.length > 0) {
					providers.push(new AttachmentsRuntimeProvider(attachments));
				}
				providers.push(new ArtifactsRuntimeProvider(this.artifactsPanel!, localAgent, true));
				return providers;
			};

			this.artifactsPanel.onArtifactsChange = () => {
				const count = this.artifactsPanel?.artifacts?.size ?? 0;
				const created = count > this.artifactCount;
				this.hasArtifacts = count > 0;
				this.artifactCount = count;
				if (this.hasArtifacts && created) {
					this.showArtifactsPanel = true;
				}
				this.requestUpdate();
			};
			this.artifactsPanel.onClose = () => {
				this.showArtifactsPanel = false;
				this.requestUpdate();
			};
			this.artifactsPanel.onOpen = () => {
				this.showArtifactsPanel = true;
				this.requestUpdate();
			};

			// Set tools on the local agent
			const additionalTools =
				config?.toolsFactory?.(localAgent, this.agentInterface, this.artifactsPanel, runtimeProvidersFactory) || [];
			const tools = [this.artifactsPanel.tool, ...additionalTools];
			localAgent.state.tools = tools;

			// Reconstruct artifacts from existing messages
			const originalCallback = this.artifactsPanel.onArtifactsChange;
			this.artifactsPanel.onArtifactsChange = undefined;
			await this.artifactsPanel.reconstructFromMessages(localAgent.state.messages);
			this.artifactsPanel.onArtifactsChange = originalCallback;

			this.hasArtifacts = this.artifactsPanel.artifacts.size > 0;
			this.artifactCount = this.artifactsPanel.artifacts.size;

			this.requestUpdate();
		}
	}

	render() {
		if (!this.agent || !this.agentInterface) {
			return html`<div class="flex items-center justify-center h-full">
				<div class="text-muted-foreground">No agent set</div>
			</div>`;
		}

		const isMobile = this.windowWidth < BREAKPOINT;

		// Set panel props
		if (this.artifactsPanel) {
			this.artifactsPanel.collapsed = !this.showArtifactsPanel;
			this.artifactsPanel.overlay = isMobile;
		}

		return html`
			<div class="relative w-full h-full overflow-hidden flex">
				<div class="h-full" style="${!isMobile && this.showArtifactsPanel && this.hasArtifacts ? "width: 50%;" : "width: 100%;"}">
						${this.agentInterface}
					</div>

					<!-- Floating pill when artifacts exist and panel is collapsed -->
					${
						this.hasArtifacts && !this.showArtifactsPanel
							? html`
								<button
									class="absolute z-30 top-4 left-1/2 -translate-x-1/2 pointer-events-auto"
									@click=${() => {
										this.showArtifactsPanel = true;
										this.requestUpdate();
									}}
									title=${i18n("Show artifacts")}
								>
									${Badge(html`
										<span class="inline-flex items-center gap-1">
											<span>${i18n("Artifacts")}</span>
											<span class="text-[10px] leading-none bg-primary-foreground/20 text-primary-foreground rounded px-1 font-mono tabular-nums">${this.artifactCount}</span>
										</span>
									`)}
								</button>
							`
							: ""
					}

				<div class="h-full ${isMobile ? "absolute inset-0 pointer-events-none" : ""}" style="${!isMobile ? (!this.hasArtifacts || !this.showArtifactsPanel ? "display: none;" : "width: 50%;") : ""}">
					${this.artifactsPanel}
				</div>
			</div>
		`;
	}
}
