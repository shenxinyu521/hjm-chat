import {
  APIErrorSchema, restOperations, type AuthResponse, type ErrorDetail,
} from "@hjm/protocol";

type Operations = typeof restOperations;
type AdminOperation = {
  [K in keyof Operations]: Operations[K]["url"] extends `/api/v1/admin/${string}` ? K : never
}[keyof Operations];
type Operation = AdminOperation | "login" | "refresh" | "logout" | "getMe";
type Parsed<S> = S extends { parse(value: unknown): infer T } ? T : never;
type Input<K extends Operation> = {
  [P in keyof Operations[K] as P extends "body" | "path" | "query" ? P : never]: Parsed<Operations[K][P]>
} & { signal?: AbortSignal };
type Output<K extends Operation> = Parsed<Operations[K]["response"]>;

const messages = new Map([
  ["rate_limited", "请求过于频繁，请稍后重试"],
  ["invalid_credentials", "账号或密码不正确"],
  ["invalid_invite", "请填写有效的邀请码"],
  ["invalid_request", "请检查输入内容和格式"],
  ["invalid_payload", "提交内容格式有误"],
  ["suspended", "账号已被封禁，请联系管理员"],
  ["unauthorized", "登录已失效，请重新登录"],
  ["forbidden", "你没有执行此操作的权限"],
  ["last_owner", "不能封禁最后一位所有者"],
  ["not_found", "未找到所请求的内容或服务"],
  ["agent_not_found", "未找到该 Agent"],
  ["agent_revoked", "此 Agent 已被吊销"],
  ["conflict", "内容已存在或已更改，请检查后重试"],
  ["db_unavailable", "数据库暂时不可用，请稍后重试"],
  ["internal_error", "服务暂时无法完成操作，请稍后重试"],
  ["timeout", "请求超时，请重试"],
]);

export class ApiError extends Error {
  constructor(message: string, readonly status = 0, readonly detail?: ErrorDetail) {
    super(message);
    this.name = "ApiError";
  }
}

export function errorText(error: unknown): string {
  if (error instanceof ApiError && error.detail) {
    const { code, message } = error.detail;
    if (/[\u4e00-\u9fff]/.test(message)) return message;
    return messages.get(code) ?? "操作失败，请稍后重试";
  }
  return error instanceof Error ? error.message : "操作失败，请稍后重试";
}

interface SessionAccess {
  read(operation: Operation): AuthResponse | null;
  rotate(session: AuthResponse | null): void;
  // Token rotation stays within one login, even when the same user signs in again.
  revision(): number;
}

interface RequestParts {
  path?: unknown;
  query?: unknown;
  body?: unknown;
  signal?: AbortSignal;
}

function prepare(name: Operation, input: RequestParts) {
  const op = restOperations[name];
  let url: string = op.url;
  let body: string | undefined;
  if ("path" in op) {
    const path = op.path.safeParse(input.path);
    if (!path.success) throw new ApiError("请求路径参数无效");
    for (const [key, value] of Object.entries(path.data)) {
      url = url.replace(`{${key}}`, encodeURIComponent(value));
    }
  }
  if ("query" in op) {
    const params = op.query.safeParse(input.query);
    if (!params.success) throw new ApiError("查询条件无效");
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params.data)) {
      if (value !== undefined) query.set(key, String(value));
    }
    if (query.size) url += "?" + query;
  }
  if ("body" in op) {
    const payload = op.body.safeParse(input.body);
    if (!payload.success) throw new ApiError("请检查输入内容和格式");
    body = JSON.stringify(payload.data);
  }
  const base = import.meta.env.VITE_API_BASE_URL?.trim().replace(/\/+$/, "") ?? "";
  return { url: base + url, method: op.method, body };
}

async function send(request: ReturnType<typeof prepare>, token?: string, signal?: AbortSignal) {
  const { url, method, body } = request;
  const headers = new Headers({ Accept: "application/json" });
  if (token) headers.set("Authorization", "Bearer " + token);
  if (body !== undefined) headers.set("Content-Type", "application/json");
  const controller = new AbortController();
  const abort = () => controller.abort();
  const timer = window.setTimeout(abort, 15_000);
  signal?.addEventListener("abort", abort);
  try {
    signal?.throwIfAborted();
    const response = await fetch(url, {
      method, headers, body, cache: "no-store", signal: controller.signal,
    });
    const data: unknown = await response.json().catch(() => null);
    controller.signal.throwIfAborted();
    return { status: response.status, data };
  } catch {
    signal?.throwIfAborted();
    throw new ApiError(controller.signal.aborted ? "连接超时" : "无法连接服务，请确认后端已启动");
  } finally {
    window.clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

// Cancel just this waiter. Other requests still need the shared rotated token.
function waitForRefresh(promise: Promise<AuthResponse>, signal?: AbortSignal) {
  if (!signal) return promise;
  return new Promise<AuthResponse>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort);
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    if (signal.aborted) abort();
  });
}

export class AdminClient {
  private refreshing?: { token: string; promise: Promise<AuthResponse> };

  constructor(private readonly sessions: SessionAccess) {}

  private renew(session: AuthResponse, revision: number): Promise<AuthResponse> {
    const token = session.refresh_token;
    if (this.refreshing?.token === token) return this.refreshing.promise;
    const current = () => this.sessions.revision() === revision
      && this.sessions.read("getMe")?.refresh_token === token;
    const promise = this.request("refresh", { body: { refresh_token: token } })
      .then((next) => {
        if (!current() || next.user.id !== session.user.id) {
          // A logout may have raced with server-side token rotation.
          void this.request("logout", { body: { refresh_token: next.refresh_token } }).catch(() => {});
          throw new ApiError("登录状态已变更", 401);
        }
        this.sessions.rotate(next);
        return next;
      })
      .catch(() => {
        if (current()) this.sessions.rotate(null);
        throw new ApiError("登录已失效，请重新登录", 401);
      })
      .finally(() => {
        if (this.refreshing?.promise === promise) this.refreshing = undefined;
      });
    this.refreshing = { token, promise };
    return promise;
  }

  async request<K extends Operation>(
    name: K,
    ...args: Record<never, never> extends Input<K> ? [input?: Input<K>] : [input: Input<K>]
  ): Promise<Output<K>> {
    const input: RequestParts = args[0] ?? {};
    const { signal } = input;
    signal?.throwIfAborted();
    const request = prepare(name, input);
    const op = restOperations[name];
    const authenticated = name !== "login" && name !== "refresh" && name !== "logout";
    const session = authenticated ? this.sessions.read(name) : null;
    if (authenticated && !session) throw new ApiError("请先登录", 401);
    const revision = this.sessions.revision();
    const current = () => {
      const active = this.sessions.read(name);
      if (!active || active.user.id !== session?.user.id || this.sessions.revision() !== revision) {
        throw new ApiError("登录状态已变更", 401);
      }
      return active;
    };

    let token = session?.access_token;
    for (let attempt = 0; ; attempt++) {
      const { status, data } = await send(request, token, signal);
      const active = session && current();
      if (status === op.status) {
        const parsed = op.response.safeParse(data);
        if (!parsed.success) throw new ApiError("服务响应格式异常", status);
        // The operation key selects both the Zod parser and the return type.
        return parsed.data as Output<K>;
      }
      if (status === 401 && active) {
        if (attempt === 0) {
          // A late 401 may arrive after another caller already rotated our token.
          if (active.access_token === token) await waitForRefresh(this.renew(active, revision), signal);
          signal?.throwIfAborted();
          token = current().access_token;
          continue;
        }
        if (active.access_token === token) this.sessions.rotate(null);
      }
      const failure = APIErrorSchema.safeParse(data);
      const detail = failure.success ? failure.data.error : undefined;
      const fallback = status === 429 ? "请求过于频繁，请稍后重试" : "服务不可用 · HTTP " + status;
      throw new ApiError(detail?.message ?? fallback, status, detail);
    }
  }
}
