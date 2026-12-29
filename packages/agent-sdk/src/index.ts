import {
  AgentAuthPayloadSchema, AgentCapabilitiesSchema, AgentToServerFrameSchema,
  ServerToAgentFrameSchema, parseAgentWsFrame, type ServerToAgentFrame,
} from "@hjm/protocol";
import type {
  AgentCapabilities, AgentKickedPayload, AgentToServerFrame, AgentWelcomePayload,
  ApprovalRequestPayload, ErrorDetail, EventApprovalDecidedPayload, EventMessagePayload,
  MessageSendPayload, StreamDeltaPayload, StreamEndPayload, StreamStartPayload,
} from "@hjm/protocol";

export const HAP_VERSION = 1 as const;
export const AGENT_WS_PATH = "/ws/agent" as const;

export interface AgentClientOptions {
  url: string;
  token: string;
  capabilities?: AgentCapabilities;
  handlers?: AgentEventHandlers;
}

type Handler<T> = (event: T, context: AgentContext) => void | Promise<void>;

export interface AgentEventHandlers {
  onWelcome?: Handler<AgentWelcomePayload>;
  onMessage?: Handler<EventMessagePayload>;
  onApprovalDecided?: Handler<EventApprovalDecidedPayload>;
  onKicked?: Handler<AgentKickedPayload>;
  onError?: (error: ErrorDetail) => void;
}

export interface AgentContext {
  readonly agentId: string;
  sendMessage(payload: MessageSendPayload): Promise<void>;
  startStream(payload: StreamStartPayload): Promise<void>;
  sendDelta(payload: StreamDeltaPayload): Promise<void>;
  endStream(payload: StreamEndPayload): Promise<void>;
  requestApproval(payload: ApprovalRequestPayload): Promise<void>;
}

export interface AgentClient {
  connect(): Promise<void>;
  send(frame: AgentToServerFrame): Promise<void>;
  close(): Promise<void>;
}

function endpoint(url: string): string {
  const target = new URL(url);
  if (target.protocol === "https:") target.protocol = "wss:";
  if (target.protocol === "http:") target.protocol = "ws:";
  if (!["ws:", "wss:"].includes(target.protocol) || target.username || target.password || target.hash) {
    throw new Error("Expected a WebSocket URL without credentials or a fragment");
  }
  const path = target.pathname.replace(/\/+$/, "");
  target.pathname = path.endsWith(AGENT_WS_PATH) ? path : path + AGENT_WS_PATH;
  return target.href;
}

const timestamp = () => new Date().toISOString();

// connect() resolves only after welcome and the optional hello. Commands
// belong to one authenticated socket and are never queued across reconnects.
export function createAgentClient(options: AgentClientOptions): AgentClient {
  const url = endpoint(options.url);
  const auth = AgentAuthPayloadSchema.safeParse({ token: options.token });
  if (!auth.success) throw new Error("Invalid HAP Agent token");
  const credentials = auth.data;
  const capabilities = options.capabilities && AgentCapabilitiesSchema.parse(options.capabilities);
  const handlers = options.handlers ?? {};

  let socket: WebSocket | undefined;
  let current: AgentContext | undefined;
  let lastAgentId = "";
  let stopped = false;
  let delay = 1_000;
  let reconnect: ReturnType<typeof setTimeout> | undefined;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  const pending = new Set<{ resolve: () => void; reject: (error: Error) => void }>();

  function settle(error?: Error) {
    for (const waiter of pending) {
      if (error) waiter.reject(error);
      else waiter.resolve();
    }
    pending.clear();
  }

  async function report(error: ErrorDetail) {
    // A faulty observer must not break the socket's lifecycle or expose
    // exception text containing application secrets to another handler.
    try {
      await handlers.onError?.(error);
    } catch {
      console.error("HAP onError handler failed");
    }
  }

  async function notify<T>(fn: Handler<T> | undefined, event: T, ctx: AgentContext) {
    try {
      await fn?.(event, ctx);
    } catch {
      await report({ code: "handler_error", message: "Agent event handler failed" });
    }
  }

  function write(ws: WebSocket, frame: AgentToServerFrame) {
    if (socket !== ws || ws.readyState !== WebSocket.OPEN) throw new Error("HAP socket is not open");
    const parsed = AgentToServerFrameSchema.parse(parseAgentWsFrame(frame));
    ws.send(JSON.stringify(parsed));
  }

  function makeContext(agentId: string, ws: WebSocket | undefined): AgentContext {
    async function send(frame: AgentToServerFrame) {
      if (!ws || ws !== socket || !current) throw new Error("HAP session is no longer active");
      write(ws, frame);
    }
    return {
      agentId,
      sendMessage: (payload) => send({ type: "message.send", ts: timestamp(), payload }),
      startStream: (payload) => send({ type: "stream.start", ts: timestamp(), payload }),
      sendDelta: (payload) => send({ type: "stream.delta", ts: timestamp(), payload }),
      endStream: (payload) => send({ type: "stream.end", ts: timestamp(), payload }),
      requestApproval: (payload) => send({ type: "approval.request", ts: timestamp(), payload }),
    };
  }

  function detach() {
    clearTimeout(watchdog);
    clearInterval(heartbeat);
    clearTimeout(reconnect);
    reconnect = undefined;
    const ws = socket;
    socket = undefined;
    current = undefined;
    if (ws && ws.readyState < WebSocket.CLOSING) ws.close();
  }

  async function stop(reason: string, kicked: boolean) {
    if (stopped) return;
    stopped = true;
    const ctx = current ?? makeContext(lastAgentId, undefined);
    detach();
    settle(new Error("HAP connection stopped: " + reason));
    if (kicked) await notify(handlers.onKicked, { reason }, ctx);
  }

  function retry(ws: WebSocket, message: string) {
    if (stopped || ws !== socket) return;
    detach();
    reconnect = setTimeout(open, delay);
    delay = Math.min(delay * 2, 30_000);
    void report({ code: "connection_lost", message });
  }

  function watch(ws: WebSocket, timeout: number) {
    clearTimeout(watchdog);
    watchdog = setTimeout(() => retry(ws, "HAP response timed out"), timeout);
  }

  function receive(ws: WebSocket, data: unknown) {
    if (ws !== socket) return;
    let frame: ServerToAgentFrame;
    try {
      if (typeof data !== "string") throw new Error("Expected text");
      frame = ServerToAgentFrameSchema.parse(parseAgentWsFrame(JSON.parse(data)));
    } catch {
      void report({ code: "invalid_frame", message: "Invalid server-to-Agent frame" });
      return;
    }
    if (frame.type === "agent.kicked") {
      void stop(frame.payload.reason, true);
      return;
    }
    if (frame.type === "error") {
      if (!current && frame.payload.code === "invalid_agent_token") void stop(frame.payload.code, false);
      void report(frame.payload);
      return;
    }
    if (frame.type === "agent.welcome" && !current) {
      try {
        if (capabilities) write(ws, { type: "agent.hello", ts: timestamp(), payload: { capabilities } });
      } catch {
        retry(ws, "Could not send Agent capabilities");
        return;
      }
      delay = 1_000;
      lastAgentId = frame.payload.agent_id;
      current = makeContext(lastAgentId, ws);
      watch(ws, 60_000);
      heartbeat = setInterval(() => {
        try {
          write(ws, { type: "ping", ts: timestamp(), payload: {} });
        } catch {
          retry(ws, "HAP heartbeat failed");
        }
      }, 25_000);
      settle();
      void notify(handlers.onWelcome, frame.payload, current);
      return;
    }
    if (!current || frame.type === "agent.welcome") {
      void report({ code: "unexpected_frame", message: "Unexpected frame during HAP session" });
      return;
    }
    watch(ws, 60_000);
    if (frame.type === "event.message") void notify(handlers.onMessage, frame.payload, current);
    if (frame.type === "event.approval.decided") void notify(handlers.onApprovalDecided, frame.payload, current);
  }

  function open() {
    reconnect = undefined;
    if (stopped || socket) return;
    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch {
      void stop("WebSocket initialization failed", false);
      void report({ code: "connection_error", message: "Could not initialize WebSocket" });
      return;
    }
    socket = ws;
    watch(ws, 10_000);
    ws.onopen = () => {
      if (socket !== ws) return;
      try {
        write(ws, { type: "agent.auth", ts: timestamp(), payload: credentials });
      } catch {
        retry(ws, "Could not send Agent authentication");
      }
    };
    ws.onmessage = (event) => receive(ws, event.data);
    ws.onerror = () => retry(ws, "WebSocket error");
    ws.onclose = (event) => {
      if (socket !== ws) return;
      if (event.code === 1008) {
        void stop("policy_violation", true);
        return;
      }
      retry(ws, "WebSocket closed");
    };
  }

  return {
    connect() {
      if (current) return Promise.resolve();
      if (stopped) {
        stopped = false;
        delay = 1_000;
      }
      return new Promise<void>((resolve, reject) => {
        pending.add({ resolve, reject });
        if (!socket && !reconnect) open();
      });
    },
    async send(frame) {
      if (!current || !socket) throw new Error("HAP session is not ready");
      if (frame.type === "agent.auth") throw new Error("HAP session is already authenticated");
      write(socket, frame);
    },
    close: () => stop("client_closed", true),
  };
}
