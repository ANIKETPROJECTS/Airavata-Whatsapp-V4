// API client — all calls go to the API server at /api (routed by Replit's path-based proxy)
import { setApiErrorLogger } from "@workspace/api-client-react";

const BASE = "/api";
let autoGammaDiagnosticsEnabled = false;

function safeText(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  return value
    .replace(/\bBearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/\bEA[A-Za-z0-9]{20,}\b/g, "[token redacted]")
    .replace(/\b(access_token|token|authorization|client_secret|code)=([^&\s]+)/gi, "$1=[redacted]")
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[email redacted]")
    .replace(/\+?\d[\d\s().-]{7,}\d/g, "[phone redacted]")
    .slice(0, 500);
}

function safeScalar(value: unknown): string | number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return safeText(value);
}

function routeForDiagnostics(url: string): string {
  try {
    return new URL(url, window.location.origin).pathname
      .replace(/\/[a-f\d]{24}(?=\/|$)/gi, "/:id")
      .replace(/\/\d{8,}(?=\/|$)/g, "/:id");
  } catch {
    return url.split("?")[0];
  }
}

function safeErrorDetails(body: unknown) {
  if (!body || typeof body !== "object") {
    return { message: safeText(body) };
  }
  const data = body as Record<string, unknown>;
  const nestedError =
    data.error && typeof data.error === "object"
      ? (data.error as Record<string, unknown>)
      : undefined;
  const meta =
    data.meta && typeof data.meta === "object"
      ? (data.meta as Record<string, unknown>)
      : nestedError;
  const metaDetails = meta
    ? {
        ...(typeof meta.code === "number" || typeof meta.code === "string"
          ? { code: meta.code }
          : {}),
        ...(typeof meta.subcode === "number" || typeof meta.subcode === "string"
          ? { subcode: meta.subcode }
          : typeof meta.error_subcode === "number" || typeof meta.error_subcode === "string"
            ? { subcode: meta.error_subcode }
            : {}),
        ...(safeText(meta.type) ? { type: safeText(meta.type) } : {}),
        ...(safeText(meta.message) ? { message: safeText(meta.message) } : {}),
        ...(safeText(meta.fbtrace_id) ? { fbtraceId: safeText(meta.fbtrace_id) } : {}),
      }
    : undefined;

  return {
    ...(safeText(data.error) ? { error: safeText(data.error) } : {}),
    ...(safeText(data.message) ? { message: safeText(data.message) } : {}),
    ...(safeScalar(data.code) !== undefined ? { code: safeScalar(data.code) } : {}),
    ...(safeText(data.details) ? { details: safeText(data.details) } : {}),
    ...(safeText(data.requestId) ? { requestId: safeText(data.requestId) } : {}),
    ...(metaDetails && Object.keys(metaDetails).length > 0 ? { meta: metaDetails } : {}),
  };
}

function logAutoGammaApiFailure(diagnostic: {
  method: string;
  url: string;
  status?: number;
  statusText?: string;
  requestId?: string | null;
  body?: unknown;
  cause?: unknown;
}) {
  if (!autoGammaDiagnosticsEnabled) return;
  const cause = diagnostic.cause as { name?: unknown; message?: unknown } | undefined;
  console.error("[AutoGamma API diagnostic]", {
    timestamp: new Date().toISOString(),
    page: window.location.pathname,
    method: diagnostic.method,
    endpoint: routeForDiagnostics(diagnostic.url),
    ...(diagnostic.status !== undefined ? { status: diagnostic.status } : {}),
    ...(diagnostic.statusText ? { statusText: diagnostic.statusText } : {}),
    ...(diagnostic.requestId ? { requestId: diagnostic.requestId } : {}),
    ...safeErrorDetails(diagnostic.body),
    ...(cause
      ? {
          cause: {
            ...(safeText(cause.name) ? { name: safeText(cause.name) } : {}),
            ...(safeText(cause.message) ? { message: safeText(cause.message) } : {}),
          },
        }
      : {}),
  });
}

export function setApiDiagnosticsTenant(businessName?: string | null): void {
  autoGammaDiagnosticsEnabled = String(businessName ?? "")
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
    .startsWith("autogamma");
}

setApiErrorLogger(logAutoGammaApiFailure);

const TOKEN_KEY = "auth_token";
export const USER_PROFILE_CHANGED_KEY = "airavata:user-profile-changed";

export const tokenStorage = {
  get: (): string | null => localStorage.getItem(TOKEN_KEY),
  set: (token: string): void => localStorage.setItem(TOKEN_KEY, token),
  clear: (): void => localStorage.removeItem(TOKEN_KEY),
};

export const masterTokenStorage = {
  get: (): string | null => localStorage.getItem('master_admin_token'),
  set: (token: string): void => localStorage.setItem('master_admin_token', token),
  clear: (): void => localStorage.removeItem('master_admin_token'),
};

type FetchOptions = RequestInit & { json?: unknown };

async function request<T>(path: string, options: FetchOptions = {}): Promise<T> {
  const { json, ...rest } = options;
  const headers: Record<string, string> = {
    ...(rest.headers as Record<string, string>),
  };
  let body: BodyInit | undefined = rest.body ?? undefined;

  if (json !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(json);
  }

  // Send JWT from localStorage as Bearer token
  const token = tokenStorage.get();
  if (token) {
    headers["Authorization"] = `Bearer ${token}`;
  }

  let res: Response;
  try {
    res = await fetch(`${BASE}${path}`, {
      credentials: "include", // keep for cookie fallback
      ...rest,
      headers,
      body,
    });
  } catch (cause) {
    logAutoGammaApiFailure({ method: options.method ?? "GET", url: `${BASE}${path}`, cause });
    throw cause;
  }

  if (!res.ok) {
    const rawBody = await res.text().catch(() => "");
    let data: {
      error?: string;
      meta?: { code?: number; subcode?: number; type?: string; fbtrace_id?: string };
    } = {};
    try {
      data = rawBody ? JSON.parse(rawBody) as typeof data : {};
    } catch {
      // Keep a short text response for diagnostics, such as a proxy error page.
      data = { error: rawBody.slice(0, 500) };
    }
    logAutoGammaApiFailure({
      method: options.method ?? "GET",
      url: `${BASE}${path}`,
      status: res.status,
      statusText: res.statusText,
      requestId: res.headers.get("x-request-id"),
      body: data,
    });
    if (!autoGammaDiagnosticsEnabled) {
      console.error(
        `[API] ${options.method ?? "GET"} ${routeForDiagnostics(`${BASE}${path}`)} → ${res.status}`,
        safeErrorDetails(data),
      );
    }
    const metaDetail = data.meta
      ? ` [Meta code ${data.meta.code ?? '?'}${data.meta.subcode ? `, subcode ${data.meta.subcode}` : ''}${data.meta.fbtrace_id ? `, trace ${data.meta.fbtrace_id}` : ''}]`
      : '';
    throw new Error((data.error ?? `HTTP ${res.status}`) + metaDetail);
  }

  try {
    return await res.json() as T;
  } catch (cause) {
    logAutoGammaApiFailure({
      method: options.method ?? "GET",
      url: `${BASE}${path}`,
      status: res.status,
      statusText: res.statusText,
      requestId: res.headers.get("x-request-id"),
      cause,
    });
    throw cause;
  }
}

async function downloadFile(path: string): Promise<{ blob: Blob; filename: string | null }> {
  const headers: Record<string, string> = {};
  const token = tokenStorage.get();
  if (token) headers["Authorization"] = `Bearer ${token}`;

  const res = await fetch(`${BASE}${path}`, {
    method: "GET",
    credentials: "include",
    headers,
  });
  if (!res.ok) {
    const rawBody = await res.text().catch(() => "");
    let message = `HTTP ${res.status}`;
    try {
      const data = rawBody ? JSON.parse(rawBody) as { error?: string } : {};
      message = data.error ?? message;
    } catch {
      if (rawBody) message = rawBody.slice(0, 300);
    }
    throw new Error(message);
  }

  const disposition = res.headers.get("content-disposition") ?? "";
  const encodedName = disposition.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
  const plainName = disposition.match(/filename="?([^";]+)"?/i)?.[1];
  const filename = encodedName
    ? decodeURIComponent(encodedName)
    : plainName ?? null;
  return { blob: await res.blob(), filename };
}

async function masterRequest<T>(path: string, options: FetchOptions = {}): Promise<T> {
  const { json, ...rest } = options;
  const headers: Record<string, string> = { ...(rest.headers as Record<string, string>) };
  if (json !== undefined) {
    headers["Content-Type"] = "application/json";
    rest.body = JSON.stringify(json);
  }
  const token = masterTokenStorage.get();
  if (token) headers["Authorization"] = `Bearer ${token}`;
  const res = await fetch(`${BASE}${path}`, { credentials: "include", ...rest, headers });
  if (!res.ok) {
    const data = await res.json().catch(() => ({})) as { error?: string };
    throw new Error(data.error ?? `HTTP ${res.status}`);
  }
  return res.json() as Promise<T>;
}

export const api = {
  get: <T>(path: string, opts?: RequestInit) =>
    request<T>(path, { ...opts, method: "GET" }),
  download: (path: string) => downloadFile(path),

  post: <T>(path: string, body?: unknown, opts?: RequestInit) =>
    request<T>(path, { ...opts, method: "POST", json: body }),

  upload: <T>(path: string, body: FormData, opts?: RequestInit) =>
    request<T>(path, { ...opts, method: "POST", body }),

  put: <T>(path: string, body?: unknown, opts?: RequestInit) =>
    request<T>(path, { ...opts, method: "PUT", json: body }),

  patch: <T>(path: string, body?: unknown, opts?: RequestInit) =>
    request<T>(path, { ...opts, method: "PATCH", json: body }),

  delete: <T>(path: string, opts?: RequestInit) =>
    request<T>(path, { ...opts, method: "DELETE" }),
};

export const masterApi = {
  get: <T>(path: string, opts?: RequestInit) => masterRequest<T>(path, { ...opts, method: "GET" }),
  post: <T>(path: string, body?: unknown, opts?: RequestInit) => masterRequest<T>(path, { ...opts, method: "POST", json: body }),
  put: <T>(path: string, body?: unknown, opts?: RequestInit) => masterRequest<T>(path, { ...opts, method: "PUT", json: body }),
  delete: <T>(path: string, opts?: RequestInit) => masterRequest<T>(path, { ...opts, method: "DELETE" }),
};
