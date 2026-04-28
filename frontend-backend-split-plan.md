# 前后端分离架构计划

## Context

当前 `packages/web-ui/example` 将 Agent 运行在浏览器中：Agent 直接调用 LLM API（API key 暴露在前端），只能使用轻量工具（JS REPL、artifacts），无法使用 coding-agent 的 server-side 工具（bash、edit、write、read、grep、find、ls）。

目标是：`web-ui/example` 只做纯前端 UI，后端（coding-agent + agent + ai）提供 LLM 能力和工具执行能力，通过 WebSocket 桥接前后端。

## 整体架构

```
浏览器 (web-ui/example)                    Node.js Server (packages/server)
┌──────────────────────┐     WebSocket     ┌──────────────────────────────┐
│  ChatPanel           │ ◄──────────────►  │  WebSocketServer            │
│  AgentInterface      │  JSON 消息/事件    │  ├─ SessionHost (per conn)  │
│  MessageList         │                   │  │  ├─ AgentSession         │
│  ArtifactsPanel      │                   │  │  │  ├─ Tools: bash,read..│
│  WebSocketAgent      │                   │  │  │  ├─ LLM API calls     │
│  (Agent 接口代理层)    │                   │  │  │  └─ Session persist   │
└──────────────────────┘                   └──────────────────────────────┘
```

## 1. 新建 `packages/server` (`@mariozechner/pi-server`)

### 文件结构
```
packages/server/
  package.json
  tsconfig.json
  tsconfig.build.json
  src/
    index.ts           # 导出 createServer 等公共 API
    cli.ts             # CLI 入口
    ws-server.ts       # WebSocket 服务器
    session-host.ts    # 连接 WebSocket ↔ AgentSessionRuntime
    forwarded-tools.ts # 浏览器工具的 stub 定义
    ws-types.ts        # WebSocket 消息协议类型
```

### 依赖
- `@mariozechner/pi-coding-agent` — `createAgentSessionRuntime`, `AgentSessionRuntime`, `AgentSession`
- `@mariozechner/pi-agent-core` — `AgentTool`, `AgentEvent`, `AgentMessage`, `ThinkingLevel`
- `@mariozechner/pi-ai` — `Model`, `ImageContent`, 等类型
- `ws` — WebSocket 服务器

### 核心实现

**ws-server.ts**: 创建 `ws.WebSocketServer`，每个连接创建 `SessionHost`，处理消息路由。

**session-host.ts**: 
- 使用 `createAgentSessionRuntime()` 创建 `AgentSessionRuntime`，配置 provider/model/tools
- subscribe 到 AgentSession 的 AgentEvent，转发给 WebSocket 客户端
- 收到客户端的命令消息，dispatch 到 AgentSession 的对应方法（prompt, abort, setModel, 等）
- 管理 browser-only tool 的转发：当 LLM 调用 artifacts/javascript_repl 时，通过 WebSocket 请求浏览器执行，等待结果返回后继续

### WebSocket 协议

**Client → Server:**
```typescript
{ type: "prompt";       id: string; text: string; images?: ImageContent[] }
{ type: "abort";        id: string }
{ type: "steer";        id: string; text: string }
{ type: "follow_up";    id: string; text: string }
{ type: "get_state";    id: string }
{ type: "set_model";    id: string; provider: string; modelId: string }
{ type: "set_thinking"; id: string; level: ThinkingLevel }
{ type: "get_models";   id: string }
{ type: "get_messages"; id: string }
{ type: "new_session";  id: string }
// 浏览器工具执行结果
{ type: "tool_result";  id: string; toolCallId: string; content: TextContent[]; isError: boolean }
```

**Server → Client:**
```typescript
// 初始同步
{ type: "hello";  state: RpcSessionState; tools: ToolInfo[] }
// 命令响应
{ type: "response"; id: string; success: true; data?: any }
{ type: "response"; id: string; success: false; error: string }
// Agent 事件透传
{ type: "event";   event: AgentEvent }
// 请求浏览器执行工具
{ type: "tool_exec"; toolCallId: string; toolName: string; args: any }
// 状态变化通知
{ type: "state_changed"; state: Partial<RpcSessionState> }
```

**Prompt 执行流程：**
1. Client → `{ type: "prompt", id: "p1", text: "..." }`
2. Server → session.prompt(text)，preflight 成功后返回 `{ type: "response", id: "p1", success: true }`
3. Server → 持续发送 `{ type: "event", event: { type: "message_start"|"message_update"|"tool_execution_*" } }`
4. 如 LLM 调用 browser-only tool → Server → `{ type: "tool_exec", toolCallId, toolName, args }`，等待
5. Client 执行完后 → `{ type: "tool_result", toolCallId, content, isError }`
6. Server 继续 agent loop
7. Server → `{ type: "event", event: { type: "agent_end" } }`
8. Client 的 prompt() Promise resolve

## 2. WebSocketAgent 代理类

位置: `packages/web-ui/src/web-socket-agent.ts`

实现 `Agent` 类（来自 `@mariozechner/pi-agent-core`）的**相同 public surface area**，但所有操作通过 WebSocket 代理到后端。

### 关键设计

- **state 镜像**: 在本地维护一份 `AgentState` 副本，从 server 的 event 驱动更新
- **subscribe**: 本地 listener Set，收到 server 的 event 后广播给所有 listener
- **prompt**: 发送 WebSocket 消息，返回 Promise，在 `agent_end` 事件后 resolve
- **streamFn / getApiKey**: stub (no-op)，因为 LLM 调用在 server 端
- **browser tool 注册**: `registerBrowserTool(name, handler)` 让前端注册 browser-only tool 的执行函数

```typescript
export class WebSocketAgent {
  private ws: WebSocket;
  private _state: AgentState;
  private listeners = new Set<(event: AgentEvent, signal: AbortSignal) => void>();
  private pendingRequests = new Map<string, { resolve, reject }>();
  private browserToolHandlers = new Map<string, (toolCallId, args, signal) => Promise<any>>();
  
  get state(): AgentState { return this._state; }
  subscribe(fn): () => void;
  
  async prompt(input: string | AgentMessage | AgentMessage[], images?): Promise<void>;
  abort(): void;
  steer(message): void;
  followUp(message): void;
  
  registerBrowserTool(name: string, handler: BrowserToolHandler): void;
  unregisterBrowserTool(name: string): void;
  
  async connect(url: string): Promise<void>;
  disconnect(): void;
}
```

## 3. 修改现有文件

### `packages/web-ui/src/ChatPanel.ts`

`setAgent()` 方法需要同时支持本地 Agent 和 WebSocketAgent：
- 检测 agent 类型（通过 duck typing 或 instanceof）
- 对 WebSocketAgent：注册 browser tool handlers，不设置 `agent.state.tools`（由 server 管理）
- 对本地 Agent：保持现有行为

```typescript
async setAgent(agent, config?) {
  const isRemote = 'registerBrowserTool' in agent;
  
  if (isRemote) {
    // 注册 artifacts tool handler
    agent.registerBrowserTool('artifacts', async (toolCallId, args, signal) => {
      const output = await this.artifactsPanel.executeCommand(args);
      return { content: [{ type: 'text', text: output }], isError: false };
    });
    // 注册 config 中的其他 browser tool handlers
  } else {
    // 现有逻辑: this.agent.state.tools = [...]
  }
}
```

### `packages/web-ui/src/components/AgentInterface.ts`

`setupSessionSubscription()` 中设置 `streamFn` 和 `getApiKey` 的逻辑需要对 WebSocketAgent 做 guard：

```typescript
private setupSessionSubscription() {
  // 只在本地 Agent 时设置 streamFn 和 getApiKey
  if (!('registerBrowserTool' in this.session)) {
    if (this.session.streamFn === streamSimple) {
      this.session.streamFn = createStreamFn(...);
    }
    if (!this.session.getApiKey) {
      this.session.getApiKey = async (provider) => { ... };
    }
  }
  // subscribe 逻辑对两种 agent 通用
  this._unsubscribeSession = this.session.subscribe(...);
}
```

`sengMessage()` 中的 API key 检查（第 221-237 行）也需加 guard，WebSocketAgent 不检查本地 key。

### `packages/web-ui/example/src/main.ts`

**大幅简化：**
1. 移除 `@mariozechner/pi-ai` 的 `getModel` 导入
2. 移除 `IndexedDBStorageBackend`、`AppStorage`、`SessionsStore`、`ProviderKeysStore`、`SettingsStore`（server 管理）
3. 移除 API key 提示逻辑
4. 用 `WebSocketAgent` 替代 `new Agent()`
5. 连接 server WebSocket，注册 browser tool handlers

```typescript
import { WebSocketAgent } from "@mariozechner/pi-web-ui";

const wsAgent = new WebSocketAgent();
await wsAgent.connect('ws://localhost:3030');

// 不需要 API key - server 管理
chatPanel.setAgent(wsAgent, {
  browserToolHandlers: [
    { name: 'javascript_repl', handler: async (_, args, signal) => {
      const result = await executeJavaScript(args.code, runtimeProvidersFactory(), signal);
      return { content: [{ type: 'text', text: result.output }], isError: false };
    }}
  ],
});
```

### `packages/web-ui/example/vite.config.ts`

添加 WebSocket proxy 避免 CORS 问题（开发环境）：
```typescript
export default defineConfig({
  plugins: [tailwindcss()],
  server: {
    proxy: {
      '/ws': {
        target: 'ws://localhost:3030',
        ws: true,
      },
    },
  },
});
```

## 4. Browser-Only Tools 处理方案

### 方案：Forwarded Tool 模式

**Server 端** (`packages/server/src/forwarded-tools.ts`):
- 为 artifacts 和 javascript_repl 定义 `AgentTool`，参数 schema 与前端一致
- `execute()` 不实际执行，而是通过 `sessionHost` 向 WebSocket client 发送 `tool_exec` 请求，等待结果
- 这些 tool 通过 AgentSession 的 `customTools` 选项注入

**Frontend 端** (WebSocketAgent):
- 收到 `tool_exec` 消息后查 `browserToolHandlers` Map
- 调用 handler 执行（ArtifactsPanel.executeCommand 或 executeJavaScript）
- 返回结果给 server

**关键限制**：`javascript_repl` tool 的 runtimeProviders（attachment 和 artifacts 访问）需要前端维护。当前 `createJavaScriptReplTool()` 的 `runtimeProvidersFactory` 从 `agent.state.messages` 读取 attachments。在 server 模式下，attachments 由 server 管理，需要额外的同步机制。MVP 阶段可以简化 JS REPL 为无 runtime provider（纯 sandbox 执行）。

## 5. 实现步骤

### Step 1: 创建 `packages/server` 骨架
- `package.json`, `tsconfig.json`
- `ws-types.ts` — 协议类型定义
- `ws-server.ts` — WebSocket server（port 3030）
- `session-host.ts` — 创建 AgentSessionRuntime，转发消息
- `forwarded-tools.ts` — artifacts + javascript_repl stub

### Step 2: 实现 WebSocketAgent
- `packages/web-ui/src/web-socket-agent.ts`
- 实现 Agent 接口的 surface area
- 状态同步、事件广播、browser tool 转发

### Step 3: 修改 ChatPanel 和 AgentInterface
- ChatPanel.setAgent() 支持 WebSocketAgent
- AgentInterface.setupSessionSubscription() 对 remote agent 跳过 streamFn/getApiKey
- sendMessage() 中跳过 API key 检查

### Step 4: 修改 web-ui example
- 使用 WebSocketAgent 替代 Agent
- 移除 browser-side 存储和 API key 管理
- 添加 browser tool handlers

### Step 5: monorepo 集成
- 将 `packages/server` 加入 root `package.json` workspaces
- 添加 build/dev scripts
- 验证端到端流程

## 6. 验证方式

1. **Terminal 1**: `cd packages/ai && npm run dev` — 编译 ai 依赖
2. **Terminal 2**: `cd packages/agent && npm run dev` — 编译 agent 依赖
3. **Terminal 3**: `cd packages/coding-agent && npm run dev` — 编译 coding-agent
4. **Terminal 4**: `cd packages/server && npx tsx src/cli.ts --provider anthropic` — 启动 server
5. **Terminal 5**: `cd packages/web-ui/example && npm run dev` — 启动 Vite dev server
6. 浏览器打开 `http://localhost:5173`，验证：
   - 连接成功 → UI 显示 model selector 和 input
   - 发送消息 → server 调用 LLM → 事件流回前端 → 消息显示
   - Server 工具 (bash) 执行 → 结果渲染在 tool message 中
   - 浏览器工具 (artifacts) → LLM 调用 → server 转发 → 前端执行 → artifacts panel 显示
   - Abort 功能正常
