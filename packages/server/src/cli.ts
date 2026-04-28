#!/usr/bin/env node

/**
 * CLI entry point for the pi-server.
 *
 * Usage:
 *   pi-server [--port <port>] [--host <host>] [--provider <provider>] [--model <model>] [--api-key <key>]
 */

import { startServer } from "./ws-server.js";

async function main() {
	const args = process.argv.slice(2);
	const port = parseArg(args, "--port") ? Number(parseArg(args, "--port")) : 3030;
	const host = parseArg(args, "--host") ?? "127.0.0.1";
	const provider = parseArg(args, "--provider") ?? undefined;
	const model = parseArg(args, "--model") ?? undefined;
	const cwd = parseArg(args, "--cwd") ?? process.cwd();
	const apiKey = parseArg(args, "--api-key") ?? undefined;

	await startServer({ port, host, provider, model, cwd, apiKey });

	// Handle shutdown
	const shutdown = async () => {
		process.exit(0);
	};
	process.on("SIGINT", shutdown);
	process.on("SIGTERM", shutdown);
}

function parseArg(args: string[], name: string): string | undefined {
	const index = args.indexOf(name);
	if (index !== -1 && index + 1 < args.length) {
		return args[index + 1];
	}
	return undefined;
}

main().catch((err) => {
	console.error("Failed to start pi-server:", err);
	process.exit(1);
});
