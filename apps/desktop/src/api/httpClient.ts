import {
  APIErrorSchema, restOperations, type Attachment, type AttachmentKind, type AuthResponse, type ErrorDetail,
} from "@hjm/protocol";
import { getCachedNativeApiBaseUrl, getServerEndpoints, isTauri } from "../lib/platform";

type Operations = typeof restOperations;
type Operation = {
  [K in keyof Operations]: Operations[K] extends { response: unknown; contentType?: never } ? K : never
}[keyof Operations];
type Parsed<S> = S extends { parse: (value: unknown) => infer T } ? T : never;
type Input<K extends Operation> = {
  [P in keyof Operations[K] as P extends "body" | "path" | "query" ? P : never]: Parsed<Operations[K][P]>
} & { signal?: AbortSignal };
type ResponseOperation = Operation | "uploadAttachment";
type Output<K extends ResponseOperation> = Parsed<Operations[K]["response"]>;

const publicOperations = new Set<ResponseOperation>(["healthz", "login", "register", "logout", "refresh"]);

export function resolveMediaUrl(url: string): string {
  // Keep the original path and query intact for signed attachment URLs.
  if (!url || url !== url.trim() || /[\\\t\r\n]/.test(url) || url.startsWith("//")) return "";
  if (url.startsWith("/")) return isTauri() ? getCachedNativeApiBaseUrl() + url : url;
  if (/^[^/?#]*:/.test(url) && !/^https?:\/\//i.test(url)) return "";
  return url;
}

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
  ["file_too_large", "文件大小超出限制"],
  ["unsupported_media_type", "不支持的文件格式"],
  ["invalid_media", "图片文件损坏或格式无效"],
  ["recall_window_expired", "已超过 2 分钟撤回时限"],
  ["conversation_disbanded", "该群聊已解散"],
  ["blocked", "对方已被拉黑或无法接收消息"],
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
  return { url, body };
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
    const { url, body } = prepare(name, input);
    return this.execute(name, url, body, input.signal);
  }

  async uploadAttachment(input: {
    file: File | Blob;
    filename?: string;
    kind: AttachmentKind;
    conversationId?: string;
    signal?: AbortSignal;
  }): Promise<Attachment> {
    const form = new FormData();
    if (input.filename !== undefined) form.append("file", input.file, input.filename);
    else form.append("file", input.file);
    form.append("kind", input.kind);
    if (input.conversationId !== undefined) form.append("conversation_id", input.conversationId);
    const result = await this.execute("uploadAttachment", restOperations.uploadAttachment.url, form, input.signal);
    return result.attachment;
  }

  private async execute<K extends ResponseOperation>(
    name: K, path: string, body?: string | FormData, signal?: AbortSignal,
  ): Promise<Output<K>> {
    const op = restOperations[name];
    const authenticated = !publicOperations.has(name);
    const session = authenticated ? this.sessions.read() : null;
    if (authenticated && !session) throw new ApiError("请先登录", 401);
    const url = isTauri() ? (await getServerEndpoints()).apiBaseUrl + path : path;

    const run = async (token?: string, retry = true): Promise<Output<K>> => {
      const headers = new Headers({ Accept: "application/json" });
      if (typeof body === "string") headers.set("Content-Type", "application/json");
      if (token) headers.set("Authorization", "Bearer " + token);
      const timeout = new AbortController();
      const abort = () => timeout.abort();
      const timer = window.setTimeout(abort, name === "uploadAttachment" ? 60_000 : 15_000);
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
      if (response.status !== op.status) {
        const failure = APIErrorSchema.safeParse(data);
        const detail = failure.success ? failure.data.error : undefined;
        // The password endpoint also uses 401 for an incorrect current password.
        const wrongPassword = name === "changePassword" && detail?.code === "invalid_credentials";
        if (response.status === 401 && token && !wrongPassword) {
          if (retry) {
            const renewed = await this.renew(token);
            return run(renewed.access_token, false);
          }
          if (this.sessions.read()?.access_token === token) this.sessions.rotate(null);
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
