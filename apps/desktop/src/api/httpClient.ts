import { APIErrorSchema, restOperations, type AuthResponse, type ErrorDetail } from "@hjm/protocol";
import { isTauri } from "../lib/platform";

type Operations = typeof restOperations;
type Operation = keyof Operations;
type Parsed<S> = S extends { parse: (value: unknown) => infer T } ? T : never;
type Input<K extends Operation> = {
  [P in keyof Operations[K] as P extends "body" | "path" | "query" ? P : never]: Parsed<Operations[K][P]>
} & { signal?: AbortSignal };
type Output<K extends Operation> = Parsed<Operations[K]["response"]>;

const publicOperations = new Set<Operation>(["healthz", "login", "register", "logout", "refresh"]);

export class ApiError extends Error {
  constructor(message: string, readonly status = 0, readonly detail?: ErrorDetail) {
    super(message);
    this.name = "ApiError";
  }
}

const descriptions = new Map([
  ["invalid_credentials", "用户名、邮箱或密码不正确"],
  ["invalid_invite", "请填写有效的邀请码"],
  ["suspended", "账号已被封禁，请联系管理员"],
  ["invalid_request", "请检查输入内容和格式"],
  ["invalid_payload", "提交内容格式有误"],
  ["unauthorized", "登录已失效，请重新登录"],
  ["auth_timeout", "登录验证超时，正在重试"],
  ["forbidden", "你没有执行此操作的权限"],
  ["last_owner", "不能封禁最后一位所有者"],
  ["not_found", "未找到所请求的内容或服务"],
  ["conflict", "内容已存在或已更改，请检查后重试"],
  ["internal_error", "服务暂时无法完成操作，请稍后重试"],
  ["not_a_member", "你已不在此会话中"],
  ["handle_taken", "该 Agent 标识已被使用"],
  ["agent_not_found", "未找到该 Agent"],
  ["agent_owner_required", "仅 Agent 的所有者可以执行此操作"],
  ["agent_revoked", "此 Agent 已被吊销"],
  ["approval_not_found", "未找到该审批"],
  ["approval_expired", "审批已过期"],
  ["approval_already_decided", "已有成员处理了此审批"],
  ["not_configured", "审批服务尚未配置"],
  ["timeout", "请求超时，请重试"],
]);

export function detailText({ code, message }: ErrorDetail) {
  return /[\u4e00-\u9fff]/.test(message) ? message : descriptions.get(code) ?? message;
}

export function errorText(error: unknown) {
  if (error instanceof ApiError && error.detail) return detailText(error.detail);
  return error instanceof Error ? error.message : "操作失败，请稍后重试";
}

interface SessionAccess {
  read(): AuthResponse | null;
  rotate(session: AuthResponse | null): void;
}

function prepare(name: Operation, input: { path?: unknown; query?: unknown; body?: unknown }) {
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
  return { url: (isTauri() ? "http://127.0.0.1:8080" : "") + url, body };
}

export class HttpClient {
  private refreshing?: { token: string; promise: Promise<AuthResponse> };

  constructor(private readonly sessions: SessionAccess) {}

  // A late 401 for a token that has already rotated must reuse the new session.
  async renew(previousAccess: string): Promise<AuthResponse> {
    const session = this.sessions.read();
    if (!session) throw new ApiError("登录已失效，请重新登录", 401);
    if (session.access_token !== previousAccess) return session;
    const token = session.refresh_token;
    if (this.refreshing?.token === token) return this.refreshing.promise;
    const current = () => this.sessions.read()?.refresh_token === token;
    const promise = this.request("refresh", { body: { refresh_token: token } })
      .then((next) => {
        if (!current() || next.user.id !== session.user.id) throw new ApiError("登录状态已变更");
        this.sessions.rotate(next);
        return next;
      })
      .catch(() => {
        if (current()) this.sessions.rotate(null);
        throw new ApiError("登录已失效，请重新登录", 401);
      })
      .finally(() => {
        if (this.refreshing?.token === token) this.refreshing = undefined;
      });
    this.refreshing = { token, promise };
    return promise;
  }

  async request<K extends Operation>(
    name: K,
    ...args: Record<never, never> extends Input<K> ? [input?: Input<K>] : [input: Input<K>]
  ): Promise<Output<K>> {
    const input: { path?: unknown; query?: unknown; body?: unknown; signal?: AbortSignal } = args[0] ?? {};
    const op = restOperations[name];
    const { url, body } = prepare(name, input);
    const authenticated = !publicOperations.has(name);
    const session = authenticated ? this.sessions.read() : null;
    if (authenticated && !session) throw new ApiError("请先登录", 401);

    const run = async (token?: string, retry = true): Promise<Output<K>> => {
      const headers = new Headers({ Accept: "application/json" });
      if (body) headers.set("Content-Type", "application/json");
      if (token) headers.set("Authorization", "Bearer " + token);
      const timeout = new AbortController();
      const abort = () => timeout.abort();
      const timer = window.setTimeout(abort, 15_000);
      const signal = input.signal;
      signal?.addEventListener("abort", abort);
      let response: Response;
      let data: unknown;
      try {
        signal?.throwIfAborted();
        response = await fetch(url, {
          method: op.method, headers, body, cache: "no-store", signal: timeout.signal,
        });
        data = await response.json().catch(() => null);
        timeout.signal.throwIfAborted();
      } catch {
        signal?.throwIfAborted();
        throw new ApiError(timeout.signal.aborted ? "连接超时" : "无法连接服务，请确认后端已启动");
      } finally {
        window.clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
      }

      if (session && this.sessions.read()?.user.id !== session.user.id) throw new ApiError("登录状态已变更");
      if (response.status === 401 && token && retry) {
        const renewed = await this.renew(token);
        return run(renewed.access_token, false);
      }
      if (response.status !== op.status) {
        const failure = APIErrorSchema.safeParse(data);
        const detail = failure.success ? failure.data.error : undefined;
        if (response.status === 401 && token && this.sessions.read()?.access_token === token) {
          this.sessions.rotate(null);
        }
        throw new ApiError(detail?.message ?? "服务不可用 · HTTP " + response.status, response.status, detail);
      }
      const result = op.response.safeParse(data);
      if (!result.success) throw new ApiError("服务响应格式异常", response.status);
      // The same operation key selects the runtime parser and the return type.
      return result.data as Output<K>;
    };
    return run(session?.access_token);
  }
}
