import { VERSION } from "./version.js";

export class ApiError extends Error {
  constructor(public status: number, public code: string | null, message: string) {
    super(message);
    this.name = "ApiError";
  }
}

interface RequestOptions {
  body?: unknown;
  auth?: boolean;
  headers?: Record<string, string>;
}

export interface ClientOptions {
  apiBase: string;
  apiKey: string | null;
  // Where the key comes from differs by transport (an env var locally, the sign-in window when
  // hosted), so the advice for a missing or rejected key is supplied by the caller.
  missingKeyHint: string;
  rejectedKeyHint: string;
  // Identifies the caller to the API ("local" or "hosted") without revealing anything about the user.
  channel: string;
}

// Thin typed client over the published /api/v1 contract. Auth is `Authorization: Bearer <key>`,
// exactly as the contract documents. An upstream error becomes a short, neutral message - we never
// spill a raw upstream body into the agent's context.
export class IpvrentClient {
  constructor(private readonly opts: ClientOptions) {}

  get hasKey(): boolean {
    return this.opts.apiKey !== null;
  }

  private requireKey(): string {
    if (!this.opts.apiKey) {
      throw new ApiError(401, "no_api_key", this.opts.missingKeyHint);
    }
    return this.opts.apiKey;
  }

  async request<T>(method: string, path: string, opts: RequestOptions = {}): Promise<T> {
    const { body, auth = true, headers = {} } = opts;
    const h: Record<string, string> = {
      Accept: "application/json",
      "User-Agent": `ipvrent-mcp/${VERSION} (${this.opts.channel})`,
      ...headers,
    };
    if (auth) h.Authorization = `Bearer ${this.requireKey()}`;
    if (body !== undefined) h["Content-Type"] = "application/json";

    let res: Response;
    try {
      res = await fetch(`${this.opts.apiBase}${path}`, {
        method,
        headers: h,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      // The underlying error can carry socket details; the agent only needs to know we were unreachable.
      throw new ApiError(0, "network", "Could not reach ipv.rent. Try again in a moment.");
    }

    const raw = await res.text();
    const data: unknown = raw ? safeJson(raw) : null;
    if (!res.ok) {
      const obj = data && typeof data === "object" ? (data as Record<string, unknown>) : {};
      const code = typeof obj.code === "string" ? obj.code : null;
      if (res.status === 401) {
        throw new ApiError(401, code ?? "invalid_api_key", this.opts.rejectedKeyHint);
      }
      const msg =
        typeof obj.error === "string"
          ? obj.error
          : typeof obj.message === "string"
            ? obj.message
            : `Request failed (${res.status})`;
      if (res.status === 403 && code === "insufficient_scope") {
        throw new ApiError(
          403,
          code,
          `${msg} API key permissions cannot be changed after the key is created: create a new key with the needed permission and connect with it.`,
        );
      }
      throw new ApiError(res.status, code, msg);
    }
    return data as T;
  }

  get<T>(path: string, auth = true): Promise<T> {
    return this.request<T>("GET", path, { auth });
  }

  post<T>(path: string, body?: unknown, headers?: Record<string, string>): Promise<T> {
    return this.request<T>("POST", path, { body, headers });
  }
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}
