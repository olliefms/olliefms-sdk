import { OllieAuthError } from "../errors.js";
import { cachedToken, type TokenProvider } from "./provider.js";

/** The parts of an OpenID Provider's discovery document the SDK uses. */
export interface Discovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  revocation_endpoint?: string;
  end_session_endpoint?: string;
}

/** The built-in authorization server's issuer for a server URL: `<baseUrl>/idp`. */
export const builtinIssuer = (baseUrl: string) => `${baseUrl.replace(/\/+$/, "")}/idp`;

const discoveryCache = new Map<string, Promise<Discovery>>();

/** Reads `<issuer>/.well-known/openid-configuration`, once per issuer. */
export function discover(issuer: string, doFetch: typeof fetch = globalThis.fetch): Promise<Discovery> {
  const iss = issuer.replace(/\/+$/, "");
  let found = discoveryCache.get(iss);
  if (!found) {
    found = (async () => {
      const res = await doFetch(`${iss}/.well-known/openid-configuration`, {
        headers: { accept: "application/json" },
      });
      if (!res.ok) throw new OllieAuthError(`Discovery failed for ${iss} (${res.status})`, res.status);
      return (await res.json()) as Discovery;
    })();
    found.catch(() => discoveryCache.delete(iss));
    discoveryCache.set(iss, found);
  }
  return found;
}

/** A token endpoint's answer. */
export interface TokenSet {
  access_token: string;
  token_type: string;
  /** Seconds. */
  expires_in?: number;
  refresh_token?: string;
  id_token?: string;
  scope?: string;
  /** Epoch milliseconds, added by the SDK from expires_in. */
  expires_at?: number;
}

type ClientAuth = {
  clientId: string;
  clientSecret?: string;
  authMethod?: "client_secret_basic" | "client_secret_post";
};

async function tokenRequest(
  endpoint: string,
  params: Record<string, string>,
  client: ClientAuth,
  doFetch: typeof fetch,
  signal?: AbortSignal,
): Promise<TokenSet> {
  const form = new URLSearchParams(params);
  const headers: Record<string, string> = {
    "content-type": "application/x-www-form-urlencoded",
    accept: "application/json",
  };
  if (client.clientSecret && (client.authMethod ?? "client_secret_basic") === "client_secret_basic") {
    const enc = (s: string) => encodeURIComponent(s);
    headers.authorization = `Basic ${btoa(`${enc(client.clientId)}:${enc(client.clientSecret)}`)}`;
  } else {
    form.set("client_id", client.clientId);
    if (client.clientSecret) form.set("client_secret", client.clientSecret);
  }
  const res = await doFetch(endpoint, { method: "POST", headers, body: form, ...(signal ? { signal } : {}) });
  const body = (await res.json().catch(() => undefined)) as (TokenSet & { error?: string }) | undefined;
  if (!res.ok || !body?.access_token) {
    throw new OllieAuthError(`Token request failed: ${body?.error ?? res.status}`, res.status, body);
  }
  return body.expires_in !== undefined ? { ...body, expires_at: Date.now() + body.expires_in * 1000 } : body;
}

export interface ClientCredentialsOptions extends ClientAuth {
  /** The issuer, such as `builtinIssuer(baseUrl)` or an external IdP's. */
  issuer: string;
  clientSecret: string;
  /** Space-separated scopes to ask for. Default: what the client was registered with. */
  scope?: string;
  /** Some IdPs (Auth0, Entra) need the API's audience or resource. */
  audience?: string;
  fetch?: typeof fetch;
}

/** A service account: OAuth client_credentials, cached and renewed before it expires. */
export function clientCredentials(options: ClientCredentialsOptions): TokenProvider {
  const doFetch = options.fetch ?? globalThis.fetch;
  return cachedToken(async (signal) => {
    const { token_endpoint } = await discover(options.issuer, doFetch);
    const params: Record<string, string> = { grant_type: "client_credentials" };
    if (options.scope) params.scope = options.scope;
    if (options.audience) params.audience = options.audience;
    const set = await tokenRequest(token_endpoint, params, options, doFetch, signal);
    return { token: set.access_token, expiresAt: set.expires_at ?? Number.POSITIVE_INFINITY };
  });
}

function base64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const randomString = (n = 32) => base64url(crypto.getRandomValues(new Uint8Array(n)));

export interface AuthorizationRequestOptions {
  issuer: string;
  clientId: string;
  redirectUri: string;
  /** Space-separated. Add `offline_access` to get a refresh token. */
  scope: string;
  /** Extra authorize parameters, such as `prompt`. */
  extra?: Record<string, string>;
  fetch?: typeof fetch;
}

/** Keep `state` and `codeVerifier` until the redirect comes back; send the user to `url`. */
export interface AuthorizationRequest {
  url: string;
  state: string;
  codeVerifier: string;
}

/** Starts an authorization code + PKCE (S256) sign-in for a browser or mobile app. */
export async function createAuthorizationRequest(
  options: AuthorizationRequestOptions,
): Promise<AuthorizationRequest> {
  const { authorization_endpoint } = await discover(options.issuer, options.fetch);
  const codeVerifier = randomString(48);
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(codeVerifier)),
  );
  const state = randomString(16);
  const url = new URL(authorization_endpoint);
  const params: Record<string, string> = {
    response_type: "code",
    client_id: options.clientId,
    redirect_uri: options.redirectUri,
    scope: options.scope,
    state,
    code_challenge: base64url(digest),
    code_challenge_method: "S256",
    ...options.extra,
  };
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  return { url: url.toString(), state, codeVerifier };
}

export interface CodeExchangeOptions extends ClientAuth {
  issuer: string;
  redirectUri: string;
  /** The `code` from the redirect. */
  code: string;
  /** From createAuthorizationRequest. */
  codeVerifier: string;
  fetch?: typeof fetch;
}

/** Trades the redirect's code for tokens. Check the redirect's `state` against yours first. */
export async function exchangeAuthorizationCode(options: CodeExchangeOptions): Promise<TokenSet> {
  const doFetch = options.fetch ?? globalThis.fetch;
  const { token_endpoint } = await discover(options.issuer, doFetch);
  return tokenRequest(
    token_endpoint,
    {
      grant_type: "authorization_code",
      code: options.code,
      redirect_uri: options.redirectUri,
      code_verifier: options.codeVerifier,
    },
    options,
    doFetch,
  );
}

export interface RefreshingTokenOptions extends ClientAuth {
  issuer: string;
  /** The tokens you have, such as from exchangeAuthorizationCode or your app's storage. */
  tokens: TokenSet;
  /** Called with each new token set: store it, since the refresh token may rotate. */
  onTokens?: (tokens: TokenSet) => void | Promise<void>;
  fetch?: typeof fetch;
}

/** A signed-in user's access token, renewed with its refresh token before it expires. */
export function refreshingToken(options: RefreshingTokenOptions): TokenProvider {
  const doFetch = options.fetch ?? globalThis.fetch;
  let tokens = options.tokens;
  let first = true;
  return cachedToken(async (signal) => {
    // The first time, use the access token as given while it is still good.
    if (first && (tokens.expires_at === undefined || tokens.expires_at - 60_000 > Date.now())) {
      first = false;
      return { token: tokens.access_token, expiresAt: tokens.expires_at ?? Number.POSITIVE_INFINITY };
    }
    first = false;
    if (!tokens.refresh_token)
      throw new OllieAuthError("The access token expired and there is no refresh token");
    const { token_endpoint } = await discover(options.issuer, doFetch);
    const next = await tokenRequest(
      token_endpoint,
      { grant_type: "refresh_token", refresh_token: tokens.refresh_token },
      options,
      doFetch,
      signal,
    );
    tokens = { ...next, refresh_token: next.refresh_token ?? tokens.refresh_token };
    await options.onTokens?.(tokens);
    return { token: tokens.access_token, expiresAt: tokens.expires_at ?? Number.POSITIVE_INFINITY };
  });
}
