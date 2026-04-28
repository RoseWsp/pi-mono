/**
 * WebSocket server that hosts agent sessions for web frontend connections.
 */

import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { type WebSocket, WebSocketServer } from "ws";
import { SessionHost, type SessionHostOptions } from "./session-host.js";

export interface ServerOptions extends SessionHostOptions {
	/** Port to listen on (default: 3030) */
	port?: number;
	/** Host to bind to (default: "127.0.0.1") */
	host?: string;
}

export interface PiServer {
	/** The underlying HTTP server */
	httpServer: HttpServer;
	/** The WebSocket server */
	wss: WebSocketServer;
	/** Stop the server */
	close(): Promise<void>;
}

/**
 * Create and start the pi-server.
 */
export async function startServer(options: ServerOptions = {}): Promise<PiServer> {
	const port = options.port ?? 3030;
	const host = options.host ?? "127.0.0.1";

	const httpServer = createHttpServer();
	const wss = new WebSocketServer({ server: httpServer });

	wss.on("connection", (ws: WebSocket) => {
		const sessionHost = new SessionHost(ws, {
			cwd: options.cwd,
			provider: options.provider,
			model: options.model,
			agentDir: options.agentDir,
			apiKey: options.apiKey,
		});

		// Initialize asynchronously
		sessionHost.init().catch((err) => {
			console.error("Failed to initialize session:", err);
			ws.close(1011, "Session initialization failed");
		});

		ws.on("message", (data: Buffer) => {
			sessionHost.handleMessage(data.toString()).catch((err) => {
				console.error("Error handling message:", err);
			});
		});

		ws.on("close", () => {
			sessionHost.dispose();
		});

		ws.on("error", (err) => {
			console.error("WebSocket error:", err);
			sessionHost.dispose();
		});
	});

	return new Promise((resolve) => {
		httpServer.listen(port, host, () => {
			console.error(`pi-server listening on ws://${host}:${port}`);
			resolve({ httpServer, wss, close: () => closeServer(httpServer, wss) });
		});
	});
}

async function closeServer(httpServer: HttpServer, wss: WebSocketServer): Promise<void> {
	// Close all WebSocket connections
	for (const client of wss.clients) {
		client.close(1001, "Server shutting down");
	}

	return new Promise((resolve) => {
		wss.close(() => {
			httpServer.close(() => {
				resolve();
			});
		});
	});
}
