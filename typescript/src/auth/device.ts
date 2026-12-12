import { OllieAuthError } from "../errors.js";
import { cachedToken, type TokenProvider } from "./provider.js";

export interface DeviceCredentialOptions {
  /** The server's base URL, such as https://fleet.example.com. */
  baseUrl: string;
  /** The device id given at enrolment. */
  deviceId: string;
  /** The device secret given at enrolment. Keep it in the platform's secure storage. */
  secret: string;
  fetch?: typeof fetch;
}

/**
 * A truck device's credential: unlocks with the device secret
 * (POST /v1/devices/{id}/unlock) and unlocks again shortly before the
 * `olldv_` bearer expires.
 */
export function deviceCredential(options: DeviceCredentialOptions): TokenProvider {
  const doFetch = options.fetch ?? globalThis.fetch;
  const url = `${options.baseUrl.replace(/\/+$/, "")}/v1/devices/${encodeURIComponent(options.deviceId)}/unlock`;
  return cachedToken(async (signal) => {
    const res = await doFetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ secret: options.secret }),
      ...(signal ? { signal } : {}),
    });
    const body = await res.json().catch(() => undefined);
    if (!res.ok) throw new OllieAuthError(`Device unlock failed (${res.status})`, res.status, body);
    const { token, expiresAt } = body as { token: string; expiresAt: string };
    return { token, expiresAt: Date.parse(expiresAt) };
  });
}
