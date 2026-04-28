<p align="center">
  <a href="https://shittycodingagent.ai">
    <img src="https://shittycodingagent.ai/logo.svg" alt="pi logo" width="128">
  </a>
</p>
<p align="center">
  <a href="https://discord.com/invite/3cU7Bz4UPx"><img alt="Discord" src="https://img.shields.io/badge/discord-community-5865F2?style=flat-square&logo=discord&logoColor=white" /></a>
  <a href="https://github.com/badlogic/pi-mono/actions/workflows/ci.yml"><img alt="Build status" src="https://img.shields.io/github/actions/workflow/status/badlogic/pi-mono/ci.yml?style=flat-square&branch=main" /></a>
</p>
<p align="center">
  <a href="https://pi.dev">pi.dev</a> domain graciously donated by
  <br /><br />
  <a href="https://exe.dev"><img src="packages/coding-agent/docs/images/exy.png" alt="Exy mascot" width="48" /><br />exe.dev</a>
</p>

> New issues and PRs from new contributors are auto-closed by default. Maintainers review auto-closed issues daily. See [CONTRIBUTING.md](CONTRIBUTING.md).

---

# Pi Monorepo

> **Looking for the pi coding agent?** See **[packages/coding-agent](packages/coding-agent)** for installation and usage.

Tools for building AI agents and managing LLM deployments.

## Share your OSS coding agent sessions

If you use pi or other coding agents for open source work, please share your sessions.

Public OSS session data helps improve coding agents with real-world tasks, tool use, failures, and fixes instead of toy benchmarks.

For the full explanation, see [this post on X](https://x.com/badlogicgames/status/2037811643774652911).

To publish sessions, use [`badlogic/pi-share-hf`](https://github.com/badlogic/pi-share-hf). Read its README.md for setup instructions. All you need is a Hugging Face account, the Hugging Face CLI, and `pi-share-hf`.

You can also watch [this video](https://x.com/badlogicgames/status/2041151967695634619), where I show how I publish my `pi-mono` sessions.

I regularly publish my own `pi-mono` work sessions here:

- [badlogic/pi-mono on Hugging Face](https://huggingface.co/datasets/badlogic/pi-mono)

## Architecture

The monorepo supports two deployment modes:

### Local Mode (original)

LLM calls and tool execution (bash, edit, write, etc.) all run in the browser via a local `Agent` instance. Simple but exposes API keys and limits tool capabilities to browser-safe operations.

### Client-Server Mode (new)

```
Browser (web-ui/example)                 Node.js Server (packages/server)
┌──────────────────────┐   WebSocket    ┌──────────────────────────────┐
│  ChatPanel           │ ◄────────────► │  WebSocketServer            │
│  AgentInterface      │   JSON 消息    │  ├─ SessionHost (per conn)  │
│  MessageList         │                │  │  ├─ AgentSessionRuntime  │
│  ArtifactsPanel      │                │  │  │  ├─ Tools: bash,read..│
│  WebSocketAgent      │                │  │  │  ├─ LLM API calls     │
│  (Agent 代理层)       │                │  │  │  └─ Session state     │
└──────────────────────┘                └──────────────────────────────┘
```

- **Frontend** (`web-ui/example`): Pure UI, no API keys, no LLM calls. All agent interaction proxied via WebSocket.
- **Backend** (`packages/server`): Full `coding-agent` runtime with server-side tools (bash, edit, write, read, grep, find, ls) and LLM API calls. API keys stay on the server.
- **Browser-only tools**: `artifacts` and `javascript_repl` execute in the browser — the server forwards tool calls via WebSocket and waits for results.

## Packages

| Package | Description |
|---------|-------------|
| **[@mariozechner/pi-ai](packages/ai)** | Unified multi-provider LLM API (OpenAI, Anthropic, Google, DeepSeek, etc.) |
| **[@mariozechner/pi-agent-core](packages/agent)** | Agent runtime with tool calling and state management |
| **[@mariozechner/pi-coding-agent](packages/coding-agent)** | Interactive coding agent CLI & server-side runtime |
| **[@mariozechner/pi-mom](packages/mom)** | Slack bot that delegates messages to the pi coding agent |
| **[@mariozechner/pi-tui](packages/tui)** | Terminal UI library with differential rendering |
| **[@mariozechner/pi-web-ui](packages/web-ui)** | Web components for AI chat interfaces + WebSocketAgent proxy |
| **[@mariozechner/pi-server](packages/server)** | WebSocket server bridging browser to coding-agent runtime |
| **[@mariozechner/pi-pods](packages/pods)** | CLI for managing vLLM deployments on GPU pods |

## Development

### Prerequisites

- Node.js >= 18
- An API key for your LLM provider (Anthropic, OpenAI, DeepSeek, etc.)

### Setup

```bash
npm install                        # Install all dependencies
```

### Build (dependency order)

The packages have a build dependency chain. Build in order:

```bash
cd packages/ai && npm run build        # Build LLM API layer
cd packages/agent && npm run build     # Build agent core
cd packages/tui && npm run build       # Build TUI library
cd packages/coding-agent && npm run build  # Build coding agent
cd packages/web-ui && npm run build    # Build web UI components
cd packages/server && npm run build    # Build WebSocket server (if using client-server mode)
```

Or from root (may fail if parallelism causes dependency issues):

```bash
npm run build
```

### Run: Local Mode (browser-only)

```bash
cd packages/web-ui/example
npm run dev
```

This starts a Vite dev server (default `http://localhost:5173`). The agent runs entirely in the browser.

### Run: Client-Server Mode

**Terminal 1 — Start the server:**

```bash
# With Anthropic
cd packages/server && npx tsx src/cli.ts --provider anthropic

# With DeepSeek (API key via flag — no env var needed)
cd packages/server && npx tsx src/cli.ts --provider deepseek --api-key sk-your-key-here

# With DeepSeek (API key via env var)
DEEPSEEK_API_KEY=sk-your-key-here cd packages/server && npx tsx src/cli.ts --provider deepseek

# Custom port and host
cd packages/server && npx tsx src/cli.ts --port 4040 --host 0.0.0.0 --provider anthropic
```

Server defaults to `ws://127.0.0.1:3030`.

**Terminal 2 — Start the frontend:**

```bash
cd packages/web-ui/example
npm run dev
```

Open `http://localhost:5173` in your browser. The example app connects to the WebSocket server automatically.

### Server CLI Options

| Flag | Default | Description |
|------|---------|-------------|
| `--port` | `3030` | WebSocket server port |
| `--host` | `127.0.0.1` | Server bind address |
| `--provider` | auto | LLM provider (anthropic, openai, deepseek, google, etc.) |
| `--model` | auto | Specific model ID |
| `--cwd` | `process.cwd()` | Working directory for agent tools |
| `--api-key` | — | API key (avoids env var) |

### Changing Mode

In `packages/web-ui/example/src/main.ts`, toggle:

```typescript
const USE_REMOTE_AGENT = true;  // client-server mode (WebSocket)
const USE_REMOTE_AGENT = false; // local mode (browser-only)
```

## Development Tips

- `npm run check` requires `npm run build` first. The web-ui package uses `tsc` which needs compiled `.d.ts` files from dependencies.
- If the server won't start due to `EADDRINUSE`, find and kill the process: `netstat -ano | grep ':3030'` then `taskkill //F //PID <pid>`.
- For Vite dev server CORS, the example `vite.config.ts` proxies `/ws` to the WebSocket server.
- When adding new packages, register them in root `package.json` workspaces.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for contribution guidelines and [AGENTS.md](AGENTS.md) for project-specific rules (for both humans and agents).

## License

MIT
