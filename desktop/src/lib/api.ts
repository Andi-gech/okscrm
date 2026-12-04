export class ApiError extends Error {
  constructor(message: string, public readonly status: number) {
    super(message);
    this.name = "ApiError";
  }
}

export class Api {
  constructor(
    private baseUrl: string,
    private token: string,
    private timeoutMs = 20_000
  ) {}

  async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.token}`,
      ...(init.headers as Record<string, string> | undefined)
    };
    if (init.body !== undefined && init.body !== null) {
      headers["Content-Type"] = headers["Content-Type"] ?? "application/json";
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await fetch(`${this.baseUrl.replace(/\/$/, "")}${path}`, {
        ...init,
        headers,
        signal: controller.signal
      });
      const text = await response.text();
      let data: any = {};
      if (text) {
        try {
          data = JSON.parse(text);
        } catch {
          data = { error: text.slice(0, 500) };
        }
      }
      if (!response.ok) {
        throw new ApiError(data?.error ?? `Request failed (${response.status})`, response.status);
      }
      return data as T;
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") {
        throw new ApiError("The server took too long to respond.", 0);
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
}