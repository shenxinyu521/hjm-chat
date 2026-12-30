import {
  ClientToServerFrameSchema, ServerToClientFrameSchema,
  type ClientToServerFrame, type ServerToClientFrame,
} from "@hjm/protocol";
import { getServerEndpoints, isTauri } from "../lib/platform";

export type ConnectionStatus = "connected" | "connecting" | "reconnecting" | "offline";
type Outgoing = { [F in ClientToServerFrame as F["type"]]: Omit<F, "ts"> }[ClientToServerFrame["type"]];

interface Handlers {
  token(): string | undefined;
  renew(access: string): Promise<unknown>;
  onStatus(status: ConnectionStatus): void;
  onFrame(frame: ServerToClientFrame): void;
  onResume(): void;
}

function webEndpoint() {
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  return protocol + "//" + location.host + "/ws/client";
}

export class WsClient {
  private active = false;
  private authenticated = false;
  private socket?: WebSocket;
  private attempts = 0;
  private retryTimer?: number;
  private watchdog?: number;
  private heartbeat?: number;
  private generation = 0;

  constructor(private readonly handlers: Handlers) {}

  connect() {
    if (this.active) return;
    this.active = true;
    window.addEventListener("online", this.reconnect);
    window.addEventListener("offline", this.offline);
    this.open();
  }

  disconnect() {
    this.active = false;
    window.removeEventListener("online", this.reconnect);
    window.removeEventListener("offline", this.offline);
    this.dispose();
    this.attempts = 0;
    this.handlers.onStatus("offline");
  }

  reconnect = () => {
    if (!this.active || this.authenticated) return;
    this.dispose();
    this.open();
  };

  send(frame: Outgoing) {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN || (!this.authenticated && frame.type !== "auth")) return false;
    const parsed = ClientToServerFrameSchema.safeParse({ ...frame, ts: new Date().toISOString() });
    if (!parsed.success) return false;
    try {
      this.socket.send(JSON.stringify(parsed.data));
      return true;
    } catch {
      this.retry();
      return false;
    }
  }

  private dispose() {
    this.generation++;
    this.authenticated = false;
    window.clearTimeout(this.retryTimer);
    window.clearTimeout(this.watchdog);
    window.clearInterval(this.heartbeat);
    const old = this.socket;
    this.socket = undefined;
    old?.close();
  }

  private offline = () => {
    this.dispose();
    this.handlers.onStatus("offline");
  };

  private retry = () => {
    if (!this.active) return;
    if (!navigator.onLine) return this.offline();
    this.dispose();
    this.handlers.onStatus("reconnecting");
    const delay = Math.min(15_000, 1000 * 2 ** this.attempts++);
    this.retryTimer = window.setTimeout(() => this.open(), delay);
  };

  private watch(delay: number) {
    window.clearTimeout(this.watchdog);
    this.watchdog = window.setTimeout(this.retry, delay);
  }

  private open() {
    if (!this.active || !this.handlers.token() || !navigator.onLine) return this.offline();
    this.handlers.onStatus(this.attempts ? "reconnecting" : "connecting");
    if (isTauri()) {
      const generation = this.generation;
      void getServerEndpoints().then(({ wsBaseUrl }) => {
        if (!this.active || generation !== this.generation || !this.handlers.token() || !navigator.onLine) return;
        this.connectUrl(wsBaseUrl + "/ws/client");
      }).catch(() => {
        if (this.active && generation === this.generation) this.retry();
      });
      return;
    }
    this.connectUrl(webEndpoint());
  }

  private connectUrl(url: string) {
    let socket: WebSocket;
    try {
      socket = new WebSocket(url);
    } catch {
      return this.retry();
    }
    this.socket = socket;
    this.watch(10_000);
    let access = "";
    socket.onopen = () => {
      if (socket !== this.socket) return;
      access = this.handlers.token() ?? "";
      this.watch(5000);
      if (!this.send({ type: "auth", payload: { access_token: access } }) && socket === this.socket) this.retry();
    };
    socket.onclose = (event) => {
      if (socket !== this.socket) return;
      if (event.code === 1008 && access) this.refresh(access);
      else this.retry();
    };
    socket.onerror = () => {
      if (socket === this.socket) this.retry();
    };
    socket.onmessage = (event) => {
      if (socket !== this.socket || typeof event.data !== "string") return;
      let decoded: unknown;
      try {
        decoded = JSON.parse(event.data);
      } catch {
        return;
      }
      const parsed = ServerToClientFrameSchema.safeParse(decoded);
      if (!parsed.success) return;
      const frame = parsed.data;
      if (!this.authenticated) {
        if (frame.type === "error") {
          this.handlers.onFrame(frame);
          if (frame.payload.code === "unauthorized") this.refresh(access);
          else this.retry();
          return;
        }
        if (frame.type !== "auth.ok") return;
        this.authenticated = true;
        this.attempts = 0;
        this.handlers.onStatus("connected");
        this.watch(60_000);
        this.heartbeat = window.setInterval(() => {
          this.send({ type: "ping", payload: {} });
        }, 25_000);
        this.handlers.onFrame(frame);
        // Also closes the first-load race between HTTP history and socket auth.
        if (socket === this.socket && this.handlers.token()) this.handlers.onResume();
        return;
      }
      if (frame.type === "pong") this.watch(60_000);
      this.handlers.onFrame(frame);
    };
  }

  private refresh(access: string) {
    this.dispose();
    this.handlers.onStatus("reconnecting");
    const generation = this.generation;
    void this.handlers.renew(access).then(() => {
      if (generation === this.generation) this.retry();
    }).catch(() => {
      if (generation === this.generation) this.offline();
    });
  }
}
