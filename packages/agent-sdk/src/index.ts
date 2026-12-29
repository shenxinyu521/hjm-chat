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

// Stage 1 Track B supplies the transport. Never silently discard a command.
export function createAgentClient(options: AgentClientOptions): AgentClient {
  void options;
  throw new Error("HAP v1 transport is not implemented in Stage 0");
}
