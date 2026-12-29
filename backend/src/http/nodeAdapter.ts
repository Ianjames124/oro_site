/**
 * Serves the Hono app from a plain Node HTTP server. Shared by the development server (scripts/serve.ts)
 * and the production server (scripts/serve-production.ts).
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";

/** Tells a handler that the visitor left before the answer, so that long work can stop. */
export function whenLeft(res: ServerResponse): AbortSignal {
  const controller = new AbortController();
  res.once("close", () => { if (!res.writableFinished) controller.abort(); });
  return controller.signal;
}

/** Node request -> Fetch Request, streaming the body rather than buffering it. */
export function toRequest(req: IncomingMessage, fallbackHost: string, body: Readable = req, signal?: AbortSignal): Request {
  const host = req.headers.host ?? fallbackHost;
  const url = new URL(req.url ?? "/", `http://${host}`);

  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) for (const v of value) headers.append(name, v);
    else headers.set(name, value);
  }

  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  return new Request(url, {
    method: req.method,
    headers,
    // An upload (a selfie, an ID photo, a complaint image) can be megabytes;
    // streaming keeps it out of memory until the handler reads it.
    body: hasBody ? (Readable.toWeb(body) as ReadableStream) : undefined,
    ...(hasBody ? { duplex: "half" } : {}),
    ...(signal ? { signal } : {}),
  } as RequestInit);
}

export async function writeResponse(response: Response, res: ServerResponse): Promise<void> {
  const headers: Record<string, string | string[]> = {};
  for (const [name, value] of response.headers) {
    headers[name] = name.toLowerCase() === "set-cookie" ? response.headers.getSetCookie() : value;
  }
  res.writeHead(response.status, headers);

  if (!response.body) {
    res.end();
    return;
  }
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    res.write(chunk);
  }
  res.end();
}

export function writeFailure(res: ServerResponse, status: number, message: string): void {
  if (!res.headersSent) res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify({ success: false, message, data: {} }));
}
