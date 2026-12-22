import { OllieWebhookError } from "./errors.js";
import type { components } from "./generated/schema.js";

/** A notification webhook's body (POST /v1/webhooks registers one). */
export interface NotificationWebhook {
  /** The delivery's id, the same on every retry: skip one you have handled. */
  id: string;
  /** The notification type, or `webhook.ping` for a test. */
  type: string;
  timestamp: string;
  /** The notification; empty for `webhook.ping`. */
  data: components["schemas"]["Notification"] | Record<string, never>;
}

export interface VerifyWebhookOptions {
  /** The webhook's secret (`whsec_…`), or several while you are rotating it. */
  secret: string | readonly string[];
  /** The request's headers. */
  headers: Headers | Record<string, string | string[] | undefined>;
  /** The request's body exactly as received, before any JSON parsing. */
  body: string | Uint8Array;
  /** How far the call's timestamp may be from now, in seconds. Default 300. */
  toleranceSeconds?: number;
  /** The time now, in epoch milliseconds. For tests. */
  now?: number;
}

function header(headers: VerifyWebhookOptions["headers"], name: string): string {
  let value: string | string[] | null | undefined;
  if (typeof (headers as Headers).get === "function") value = (headers as Headers).get(name);
  else
    value = Object.entries(headers as Record<string, string | string[] | undefined>).find(
      ([k]) => k.toLowerCase() === name,
    )?.[1];
  if (Array.isArray(value)) value = value[0];
  if (!value) throw new OllieWebhookError(`The ${name} header is missing`);
  return value;
}

const fromBase64 = (s: string): Uint8Array<ArrayBuffer> | undefined => {
  try {
    return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  } catch {
    return undefined;
  }
};

/**
 * Checks a webhook call's signature (Standard Webhooks, HMAC-SHA256) and its
 * age, and returns its parsed body. Throws OllieWebhookError for a call you
 * must not trust: answer it 401. Tracking webhooks are signed the same way:
 * name their body's type with `verifyWebhook<MyType>`.
 */
export async function verifyWebhook<T = NotificationWebhook>(options: VerifyWebhookOptions): Promise<T> {
  const id = header(options.headers, "webhook-id");
  const timestamp = header(options.headers, "webhook-timestamp");
  const signatures = header(options.headers, "webhook-signature");
  const at = /^\d{1,12}$/.test(timestamp) ? Number(timestamp) : Number.NaN;
  const age = Math.abs((options.now ?? Date.now()) / 1000 - at);
  if (!(age <= (options.toleranceSeconds ?? 300)))
    throw new OllieWebhookError("The webhook's timestamp is too far from now");

  const body = typeof options.body === "string" ? new TextEncoder().encode(options.body) : options.body;
  const head = new TextEncoder().encode(`${id}.${timestamp}.`);
  const signed = new Uint8Array(head.length + body.length);
  signed.set(head);
  signed.set(body, head.length);

  const given = signatures
    .split(" ")
    .filter((s) => s.startsWith("v1,"))
    .map((s) => fromBase64(s.slice(3)))
    .filter((s) => s !== undefined);
  const secrets = typeof options.secret === "string" ? [options.secret] : options.secret;
  for (const secret of secrets) {
    const bytes = fromBase64(secret.replace(/^whsec_/, ""));
    if (!bytes?.length) throw new TypeError("A webhook secret is whsec_ followed by base64");
    const key = await crypto.subtle.importKey("raw", bytes, { name: "HMAC", hash: "SHA-256" }, false, [
      "verify",
    ]);
    for (const signature of given) {
      // WebCrypto's verify compares in constant time.
      if (await crypto.subtle.verify("HMAC", key, signature, signed)) {
        try {
          return JSON.parse(new TextDecoder().decode(body)) as T;
        } catch {
          throw new OllieWebhookError("The webhook's body is not JSON");
        }
      }
    }
  }
  throw new OllieWebhookError("No signature matches this webhook's secret");
}
