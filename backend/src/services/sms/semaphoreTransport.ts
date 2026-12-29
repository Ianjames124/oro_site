/**
 * Semaphore SMS transport (https://semaphore.co/docs).
 *
 * Config and `fetch` are parameters, like in brevoTransport.ts, so this can be tested without a network.
 *
 * Semaphore answers HTTP 200 for refusals too: a wrong key gives 200 with {"apikey":["The selected apikey is
 * invalid."]} (checked 2026-12-30). So the HTTP status alone never counts as an acceptance. Only a message with a
 * `message_id` does.
 */
export type SemaphoreConfig = { apiKey: string; senderName: string; apiUrl: string; timeoutMs: number };

/**
 * accepted  Semaphore has the message. Not a claim that it reached the phone.
 * rejected  Semaphore certainly does not have it. `retryable`: a passing problem.
 * unknown   It may or may not have it, so it must never be sent again without a person deciding.
 */
export type SmsOutcome =
  | { state: "accepted"; messageId: string }
  | { state: "rejected"; error: string; retryable: boolean }
  | { state: "unknown"; error: string };

type Json = unknown;
type Failure = { failure: string; /** The request never left this computer. */ notSent: boolean };

const MAX_DETAIL = 200;
/** The connection was never made, so nothing can have been accepted. */
const NEVER_CONNECTED = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_CONNECT_TIMEOUT"]);

/** Provider text is stored and shown to administrators: without the key and without phone numbers. */
function clean(text: string, apiKey: string): string {
  const safe = (apiKey ? text.replaceAll(apiKey, "[key]") : text).replace(/(?:\+?63|0)9\d{9}/g, "[number]").replace(/\s+/g, " ").trim();
  return safe.length > MAX_DETAIL ? `${safe.slice(0, MAX_DETAIL - 1)}…` : safe;
}

async function request(url: string, init: RequestInit, timeoutMs: number, fetchImpl: typeof fetch): Promise<{ status: number; body: Json } | Failure> {
  try {
    const response = await fetchImpl(url, { ...init, redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
    const text = await response.text();
    try {
      return { status: response.status, body: JSON.parse(text) };
    } catch {
      return { status: response.status, body: null };
    }
  } catch (err) {
    // Only names and codes: the address of a request holds the key.
    const error = err as { name?: string; cause?: { code?: string } };
    const code = error.cause?.code ?? error.name ?? "error";
    return { failure: code === "AbortError" ? "TimeoutError" : code, notSent: NEVER_CONNECTED.has(code) };
  }
}

type ProviderMessage = { message_id: string | number; status?: unknown };
function messageIn(body: Json): ProviderMessage | null {
  const one = Array.isArray(body) ? body[0] : body;
  const id = (one as ProviderMessage | null)?.message_id;
  return (typeof id === "number" && id > 0) || (typeof id === "string" && id !== "") ? (one as ProviderMessage) : null;
}

/** Every piece of text in an answer, with the field names, because the shape of an error is not documented. */
function wordsIn(body: Json): string {
  if (typeof body === "string") return body;
  if (Array.isArray(body)) return body.map(wordsIn).filter(Boolean).join(" ");
  if (body && typeof body === "object") return Object.entries(body).map(([key, value]) => `${key}: ${wordsIn(value)}`).join(" ");
  return "";
}

/** Names the problem, or null when the text does not clearly describe a refusal. */
function refusalIn(words: string): string | null {
  if (/credit|balance|insufficient/i.test(words)) return "insufficient_credits";
  if (/api ?key/i.test(words)) return "invalid_api_key";
  if (/sender ?_?name/i.test(words)) return "invalid_sender_name";
  if (/number|recipient/i.test(words)) return "invalid_number";
  if (/invalid|required|not allowed|suspended|inactive/i.test(words)) return "refused";
  return null;
}

const failedStatus = (status: unknown) => /^(failed|refunded)$/i.test(String(status ?? ""));

/** Sends one message to one number. Never throws. */
export async function sendViaSemaphore(message: { to: string; text: string }, config: SemaphoreConfig, fetchImpl: typeof fetch = globalThis.fetch): Promise<SmsOutcome> {
  const answer = await request(`${config.apiUrl}/messages`, {
    method: "POST",
    headers: { accept: "application/json" },
    body: new URLSearchParams({ apikey: config.apiKey, number: message.to, message: message.text, sendername: config.senderName }),
  }, config.timeoutMs, fetchImpl);

  if ("failure" in answer) {
    return answer.notSent
      ? { state: "rejected", error: `provider_unreachable: ${answer.failure}`, retryable: true }
      : { state: "unknown", error: `${answer.failure === "TimeoutError" ? "timeout" : "connection_lost"}: ${answer.failure}` };
  }

  const { status, body } = answer;
  const accepted = messageIn(body);
  if (accepted) {
    return failedStatus(accepted.status)
      ? { state: "rejected", error: "network_failed: the network rejected the message", retryable: false }
      : { state: "accepted", messageId: String(accepted.message_id) };
  }

  const words = clean(wordsIn(body), config.apiKey);
  const detail = `HTTP ${status}${words ? ` ${words}` : ""}`;
  if (status === 429) return { state: "rejected", error: `rate_limited: ${detail}`, retryable: true };
  const refusal = refusalIn(words);
  // A server error proves nothing by itself, except when it says that there is no credit left.
  if (status >= 500) return refusal === "insufficient_credits" ? { state: "rejected", error: `${refusal}: ${detail}`, retryable: false } : { state: "unknown", error: `provider_error: ${detail}` };
  if (refusal || status >= 400) return { state: "rejected", error: `${refusal ?? "refused"}: ${detail}`, retryable: false };
  return { state: "unknown", error: `unclear_answer: ${detail}` };
}

const get = (path: string, config: SemaphoreConfig, fetchImpl: typeof fetch) =>
  request(`${config.apiUrl}${path}?${new URLSearchParams({ apikey: config.apiKey })}`, { headers: { accept: "application/json" } }, config.timeoutMs, fetchImpl);

/**
 * What became of an accepted message, or null when there is no clear answer. Semaphore's "Sent" means "successfully
 * delivered to the network": the furthest it reports. It has no receipt from the phone itself.
 */
export async function fetchDelivery(messageId: string, config: SemaphoreConfig, fetchImpl: typeof fetch = globalThis.fetch): Promise<"waiting" | "delivered" | "failed" | null> {
  const answer = await get(`/messages/${encodeURIComponent(messageId)}`, config, fetchImpl);
  const message = "failure" in answer ? null : messageIn(answer.body);
  if (!message || String(message.message_id) !== messageId) return null;
  if (failedStatus(message.status)) return "failed";
  return /^(sent|success|delivered)$/i.test(String(message.status)) ? "delivered" : "waiting";
}

export type SmsAccount = {
  status: string | null;
  /** One credit is one message of up to 160 characters. */
  credits: number | null;
  sender_name: string;
  /** What Semaphore says about the sender name: its own word, "not found", or null when it did not answer. */
  sender_status: string | null;
  sender_approved: boolean | null;
  error: string | null;
};

/** Reads the credits and checks the sender name. Sends nothing. Semaphore allows each of the two calls twice a minute. */
export async function fetchAccount(config: SemaphoreConfig, fetchImpl: typeof fetch = globalThis.fetch): Promise<SmsAccount> {
  const [account, senders] = await Promise.all([get("/account", config, fetchImpl), get("/account/sendernames", config, fetchImpl)]);
  const result: SmsAccount = { status: null, credits: null, sender_name: config.senderName, sender_status: null, sender_approved: null, error: null };

  const problem = (answer: Awaited<ReturnType<typeof get>>) => "failure" in answer ? `provider_unreachable: ${answer.failure}`
    : `${refusalIn(wordsIn(answer.body)) ?? "unclear_answer"}: HTTP ${answer.status} ${clean(wordsIn(answer.body), config.apiKey)}`.trim();

  const one = "failure" in account ? null : ((Array.isArray(account.body) ? account.body[0] : account.body) as Record<string, unknown> | null);
  const credits = one?.credit_balance;
  if (credits !== undefined && credits !== null && Number.isFinite(Number(credits))) {
    result.credits = Number(credits);
    result.status = typeof one?.status === "string" ? one.status : null;
  } else result.error = problem(account);

  const names = "failure" in senders || !Array.isArray(senders.body) ? null : (senders.body as { name?: unknown; status?: unknown }[]);
  if (names && names.every((entry) => typeof entry?.name === "string")) {
    const mine = names.find((entry) => String(entry.name).toLowerCase() === config.senderName.toLowerCase());
    result.sender_status = mine ? String(mine.status ?? "") : "not found";
    result.sender_approved = /^(active|approved)$/i.test(result.sender_status);
  } else result.error ??= problem(senders);
  return result;
}
