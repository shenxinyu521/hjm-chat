import { useCallback, useEffect, useRef, useState } from "react";
import { Activity, CircleCheck, CircleAlert, LoaderCircle, RefreshCw } from "lucide-react";
import { APIErrorSchema, restOperations } from "@hjm/protocol";
import { isTauri } from "./lib/platform";

const endpoint = restOperations.healthz;
type Health =
  | { state: "idle" | "loading" }
  | { state: "healthy"; elapsed: number }
  | { state: "error"; message: string };

async function probe(signal: AbortSignal): Promise<Health> {
  const url = isTauri() ? "http://127.0.0.1:8080" + endpoint.url : endpoint.url;
  const start = performance.now();
  const response = await fetch(url, { signal, cache: "no-store" });
  const body: unknown = await response.json().catch(() => null);
  if (response.status === endpoint.status) {
    if (!endpoint.response.safeParse(body).success) {
      return { state: "error", message: "服务响应格式异常" };
    }
    return { state: "healthy", elapsed: Math.round(performance.now() - start) };
  }
  const failure = APIErrorSchema.safeParse(body);
  if (response.status === 503 && failure.success && failure.data.error.code === "db_unavailable") {
    return { state: "error", message: "数据库暂不可用" };
  }
  return { state: "error", message: "服务不可用 · HTTP " + response.status };
}

export function HealthBar() {
  const [health, setHealth] = useState<Health>({ state: "idle" });
  const active = useRef<AbortController | null>(null);

  const check = useCallback(async () => {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    const timeout = window.setTimeout(() => controller.abort(), 5000);
    setHealth({ state: "loading" });
    try {
      const result = await probe(controller.signal);
      if (active.current === controller && !controller.signal.aborted) setHealth(result);
    } catch {
      if (active.current === controller) {
        setHealth({ state: "error", message: "无法连接服务，请确认后端已启动" });
      }
    } finally {
      window.clearTimeout(timeout);
      if (active.current === controller) {
        active.current = null;
        if (controller.signal.aborted) setHealth({ state: "error", message: "连接超时" });
      }
    }
  }, []);

  useEffect(() => () => {
    active.current?.abort();
    active.current = null;
  }, []);
  useEffect(() => {
    if (health.state !== "error") return;
    window.addEventListener("online", check);
    return () => window.removeEventListener("online", check);
  }, [health.state, check]);

  const loading = health.state === "loading";
  const StatusIcon = health.state === "healthy" ? CircleCheck : health.state === "error" ? CircleAlert : Activity;
  return (
    <section aria-labelledby="service-title" className="service">
      <h2 id="service-title">服务连接</h2>
      <button
        type="button"
        className="health-bar flex items-center text-left"
        data-state={health.state}
        onClick={check}
        disabled={loading}
        aria-busy={loading}
      >
        <span className="health-icon grid shrink-0 place-items-center">
          <StatusIcon size={20} strokeWidth={1.75} aria-hidden="true" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="health-title flex flex-wrap items-center" role="status" aria-live="polite">
            {health.state === "idle" && "尚未检测"}
            {loading && "正在检测…"}
            {health.state === "healthy" && <>服务与数据库正常 <span className="latency">{health.elapsed} ms</span></>}
            {health.state === "error" && health.message}
          </span>
          <code>{endpoint.method} {endpoint.url}</code>
        </span>
        <span className="check-action inline-flex shrink-0 items-center">
          {loading
            ? <LoaderCircle className="spin" size={15} strokeWidth={1.75} aria-hidden="true" />
            : <RefreshCw size={15} strokeWidth={1.75} aria-hidden="true" />}
          {loading ? "检测中" : health.state === "idle" ? "检测连接" : "重新检测"}
        </span>
      </button>
    </section>
  );
}
