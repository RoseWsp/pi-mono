/**
 * WebSocket message protocol types for frontend-backend communication.
 */

import type { AgentEvent, ThinkingLevel } from "@mariozechner/pi-agent-core";
import type { ImageContent, Model } from "@mariozechner/pi-ai";

// ============================================================================
// Client → Server messages
// ============================================================================

export type ClientMessage =
	// Prompting & control
	| { type: "prompt"; id: string; text: string; images?: ImageContent[] }
	| { type: "abort"; id: string }
	| { type: "steer"; id: string; text: string; images?: ImageContent[] }
	| { type: "follow_up"; id: string; text: string; images?: ImageContent[] }
	// State queries
	| { type: "get_state"; id: string }
	| { type: "get_messages"; id: string }
	| { type: "get_models"; id: string }
	| { type: "get_tools"; id: string }
	// Mutations
	| { type: "set_model"; id: string; provider: string; modelId: string }
	| { type: "set_thinking"; id: string; level: ThinkingLevel }
	// Session management
	| { type: "new_session"; id: string }
	// Browser tool execution result (response to server's tool_exec request)
	| {
			type: "tool_result";
			id: string;
			toolCallId: string;
			content: Array<{ type: "text"; text: string }>;
			isError: boolean;
	  };

// ============================================================================
// Server → Client messages
// ============================================================================

export interface SessionState {
	model?: Model<any>;
	thinkingLevel: ThinkingLevel;
	isStreaming: boolean;
	messageCount: number;
}

export type ServerMessage =
	// Initial state sync on connection
	| { type: "hello"; state: SessionState; tools: Array<{ name: string; label?: string; description?: string }> }
	// Command response
	| { type: "response"; id: string; success: true; data?: unknown }
	| { type: "response"; id: string; success: false; error: string }
	// Agent event forwarded from AgentSession.subscribe()
	| { type: "event"; event: AgentEvent }
	// Request browser-side tool execution
	| { type: "tool_exec"; toolCallId: string; toolName: string; args: unknown }
	// State change notification
	| { type: "state_changed"; state: Partial<SessionState> };
