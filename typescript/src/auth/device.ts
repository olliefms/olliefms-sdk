import { OllieAuthError, problemCode } from "../errors.js";
import { trimSlashes } from "../util.js";
import { authFetch } from "./http.js";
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
  // A URL resolves dots: the secret would go to another operation.
  if (/^\.{0,2}$/.test(options.deviceId)) throw new TypeError(`"${options.deviceId}" cannot be a device id`);
  const doFetch = authFetch(options.fetch);
  const url = `${trimSlashes(options.baseUrl)}/v1/devices/${encodeURIComponent(options.deviceId)}/unlock`;
  return cachedToken(async () => {
    const res = await doFetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ secret: options.secret }),
    });
    const body = await res.json().catch(() => undefined);
    if (!res.ok) {
      const code = problemCode(res, body);
      const why = code ? `${res.status}: ${code}` : res.status;
      throw new OllieAuthError(`Device unlock failed (${why})`, res.status, body, code);
    }
    const { token, expiresAt } = body as { token: string; expiresAt: string };
    return { token, expiresAt: Date.parse(expiresAt) };
  });
}
