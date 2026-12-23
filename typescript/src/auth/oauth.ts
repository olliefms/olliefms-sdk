import { OllieAuthError } from "../errors.js";
import { authFetch } from "./http.js";
import { cachedToken, EXPIRY_SKEW_MS, type TokenProvider, unlessAborted } from "./provider.js";

/** An authorization server, and the API its access tokens are for. */
export interface AuthServer {
  /** The issuer: the server's own (`<baseUrl>/idp`) or your external identity provider's. */
  issuer: string;
  /**
   * The API's resource identifier (API_RESOURCE), sent with every request
   * (RFC 8707). The built-in authorization server refuses a request without it.
   */
  resource?: string;
  /** The scopes the server offers its users, with their prefix, when read from it. */
  scopes?: string[];
}

/**
 * Where to sign in: the OllieFMS server's base URL, which says itself who its
 * authorization server is, or an authorization server named outright.
 */
export type ServerOption = string | AuthServer;

/** The parts of an authorization server's discovery document the SDK uses. */
export interface Discovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  revocation_endpoint?: string;
  end_session_endpoint?: string;
}

const trimSlash = (url: string) => url.replace(/\/+$/, "");

/** The built-in authorization server's issuer for a server URL: `<baseUrl>/idp`. */
export const builtinIssuer = (baseUrl: string) => `${trimSlash(baseUrl)}/idp`;

const documents = new Map<string, Promise<unknown>>();

// Reads a well-known document once per URL; a failed read is tried again.
function readOnce<T>(url: string, what: string, doFetch: typeof fetch): Promise<T> {
  let found = documents.get(url) as Promise<T> | undefined;
  if (!found) {
    found = (async () => {
      const res = await doFetch(url, {
        headers: { accept: "application/json" },
      });
      if (!res.ok) throw new OllieAuthError(`${what} failed (${res.status}): ${url}`, res.status);
      return (await res.json()) as T;
    })();
    found.catch(() => documents.delete(url));
    documents.set(url, found);
  }
  return found;
}

/**
 * Asks an OllieFMS server who signs its users in, from its protected-resource
 * metadata (RFC 9728): the built-in authorization server or an external one.
 */
export async function discoverServer(baseUrl: string, fetch?: typeof globalThis.fetch): Promise<AuthServer> {
  const doc = await readOnce<{
    resource: string;
    authorization_servers?: string[];
    scopes_supported?: string[];
  }>(
    `${trimSlash(baseUrl)}/.well-known/oauth-protected-resource`,
    "Reading the server's metadata",
    authFetch(fetch),
  );
  const issuer = doc.authorization_servers?.[0];
  if (!issuer) throw new OllieAuthError(`${baseUrl} names no authorization server`);
  return { issuer, resource: doc.resource, scopes: doc.scopes_supported ?? [] };
}

/** Reads `<issuer>/.well-known/openid-configuration`, once per issuer. */
export async function discover(issuer: string, fetch?: typeof globalThis.fetch): Promise<Discovery> {
  const doc = await readOnce<Discovery>(
    `${trimSlash(issuer)}/.well-known/openid-configuration`,
    "Discovery",
    authFetch(fetch),
  );
  if (trimSlash(doc.issuer) !== trimSlash(issuer))
    throw new OllieAuthError(`Discovery for ${issuer} names another issuer, ${doc.issuer}`);
  return doc;
}

async function resolve(server: ServerOption, fetch: typeof globalThis.fetch | undefined) {
  const auth = typeof server === "string" ? await discoverServer(server, fetch) : server;
  return { auth, endpoints: await discover(auth.issuer, fetch) };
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

export interface ClientAuth {
  clientId: string;
  /** Confidential clients only. Never ship one in a browser or mobile app. */
  clientSecret?: string;
  /** Default client_secret_basic. */
  authMethod?: "client_secret_basic" | "client_secret_post";
}

// RFC 6749 section 2.3.1: each half is form-urlencoded before it is joined.
const formEncode = (s: string) => new URLSearchParams([["", s]]).toString().slice(1);

async function post(
  endpoint: string,
  params: Record<string, string | undefined>,
  client: ClientAuth,
  doFetch: typeof fetch,
): Promise<Response> {
  const form = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined) form.set(k, v);
  const headers: Record<string, string> = {
    "content-type": "application/x-www-form-urlencoded",
    accept: "application/json",
  };
  if (client.clientSecret && (client.authMethod ?? "client_secret_basic") === "client_secret_basic") {
    headers.authorization = `Basic ${btoa(`${formEncode(client.clientId)}:${formEncode(client.clientSecret)}`)}`;
  } else {
    form.set("client_id", client.clientId);
    if (client.clientSecret) form.set("client_secret", client.clientSecret);
  }
  // As a string: React Native's fetch does not label a URLSearchParams body.
  return doFetch(endpoint, {
    method: "POST",
    headers,
    body: form.toString(),
  });
}

async function tokenRequest(
  endpoint: string,
  params: Record<string, string | undefined>,
  client: ClientAuth,
  doFetch: typeof fetch,
): Promise<TokenSet> {
  const res = await post(endpoint, params, client, doFetch);
  const body = (await res.json().catch(() => undefined)) as
    | (TokenSet & { error?: string; error_description?: string })
    | undefined;
  if (!res.ok || !body?.access_token) {
    const why = [body?.error ?? res.status, body?.error_description].filter(Boolean).join(": ");
    throw new OllieAuthError(`Token request failed: ${why}`, res.status, body, body?.error);
  }
  return body.expires_in !== undefined ? { ...body, expires_at: Date.now() + body.expires_in * 1000 } : body;
}

export interface ClientCredentialsOptions extends ClientAuth {
  server: ServerOption;
  clientSecret: string;
  /** Space-separated scopes to ask for. Default: what the client was registered with. */
  scope?: string;
  /** Some identity providers (Auth0) want the API's audience. */
  audience?: string;
  fetch?: typeof fetch;
}

/** A service account: OAuth client_credentials, cached and renewed before it expires. */
export function clientCredentials(options: ClientCredentialsOptions): TokenProvider {
  return cachedToken(async () => {
    const { auth, endpoints } = await resolve(options.server, options.fetch);
    const set = await tokenRequest(
      endpoints.token_endpoint,
      {
        grant_type: "client_credentials",
        scope: options.scope,
        resource: auth.resource,
        audience: options.audience,
      },
      options,
      authFetch(options.fetch),
    );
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
  server: ServerOption;
  clientId: string;
  redirectUri: string;
  /**
   * Space-separated, with the server's scope prefix. `openid` gives an ID
   * token, `offline_access` a refresh token. Default: both, and every scope the
   * server lists; a user gets the ones they hold.
   */
  scope?: string;
  /** Extra authorize parameters, such as `prompt`. */
  extra?: Record<string, string>;
  fetch?: typeof fetch;
}

/** Keep all of it (sessionStorage will do) until the redirect comes back; send the user to `url`. */
export interface AuthorizationRequest {
  url: string;
  state: string;
  codeVerifier: string;
  redirectUri: string;
}

/** Starts an authorization code + PKCE (S256) sign-in for a browser or mobile app. */
export async function createAuthorizationRequest(
  options: AuthorizationRequestOptions,
): Promise<AuthorizationRequest> {
  if (!crypto.subtle) throw new OllieAuthError("Signing in needs https (or localhost): PKCE uses WebCrypto");
  const { auth, endpoints } = await resolve(options.server, options.fetch);
  const scope = options.scope ?? ["openid", "offline_access", ...(auth.scopes ?? [])].join(" ");
  const codeVerifier = randomString(48);
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(codeVerifier)),
  );
  const state = randomString(16);
  const url = new URL(endpoints.authorization_endpoint);
  const params: Record<string, string | undefined> = {
    ...options.extra,
    response_type: "code",
    client_id: options.clientId,
    redirect_uri: options.redirectUri,
    scope,
    resource: auth.resource,
    state,
    code_challenge: base64url(digest),
    code_challenge_method: "S256",
  };
  for (const [k, v] of Object.entries(params)) if (v !== undefined) url.searchParams.set(k, v);
  return { url: url.toString(), state, codeVerifier, redirectUri: options.redirectUri };
}

export interface CompleteAuthorizationOptions extends ClientAuth {
  server: ServerOption;
  /** What createAuthorizationRequest returned, as you kept it. */
  request: Pick<AuthorizationRequest, "state" | "codeVerifier" | "redirectUri">;
  /** The URL the user came back to, such as `location.href`. */
  callbackUrl: string;
  fetch?: typeof fetch;
}

/**
 * Finishes a sign-in: checks the redirect against the request it answers and
 * trades its code for tokens. Throws OllieAuthError, with the authorization
 * server's `code` (such as `access_denied`) when it refused.
 */
export async function completeAuthorization(options: CompleteAuthorizationOptions): Promise<TokenSet> {
  const answer = new URL(options.callbackUrl).searchParams;
  if (!options.request.state || answer.get("state") !== options.request.state)
    throw new OllieAuthError("The sign-in answer does not belong to this sign-in (state mismatch)");
  const { auth, endpoints } = await resolve(options.server, options.fetch);
  const iss = answer.get("iss");
  if (iss !== null && trimSlash(iss) !== trimSlash(auth.issuer))
    throw new OllieAuthError(`The sign-in was answered by another issuer, ${iss}`);
  const error = answer.get("error");
  if (error) {
    const detail = answer.get("error_description");
    throw new OllieAuthError(
      `Sign-in refused: ${detail ? `${error}: ${detail}` : error}`,
      undefined,
      undefined,
      error,
    );
  }
  const code = answer.get("code");
  if (!code) throw new OllieAuthError("The sign-in answer carries no code");
  return tokenRequest(
    endpoints.token_endpoint,
    {
      grant_type: "authorization_code",
      code,
      redirect_uri: options.request.redirectUri,
      code_verifier: options.request.codeVerifier,
      resource: auth.resource,
    },
    options,
    authFetch(options.fetch),
  );
}

/** Where an app keeps a signed-in user's tokens. */
export interface TokenStore {
  get(): TokenSet | null | undefined | Promise<TokenSet | null | undefined>;
  set(tokens: TokenSet): void | Promise<void>;
  clear(): void | Promise<void>;
}

/** Keeps tokens in memory only: signed out when the page or process ends. */
export function memoryTokenStore(tokens?: TokenSet): TokenStore {
  let current = tokens;
  return {
    get: () => current,
    set: (next) => {
      current = next;
    },
    clear: () => {
      current = undefined;
    },
  };
}

/** Runs a renewal or a sign-out alone among everything that shares a store. */
export type StoreLock = <T>(run: () => Promise<T>) => Promise<T>;

export interface RefreshingTokenOptions extends ClientAuth {
  server: ServerOption;
  /**
   * Where the tokens are kept. It is read for every request, so clearing it
   * stops the client, and a sign-in or renewal in one tab reaches the others.
   */
  store: TokenStore;
  /**
   * A refresh token works once, and using it twice ends the whole sign-in, so
   * two tabs must not renew together. Default: the browser's Web Locks, which
   * its tabs share. Elsewhere only this provider's own renewals are kept apart:
   * give a lock when several processes or providers share a store.
   */
  lock?: StoreLock;
  fetch?: typeof fetch;
}

type Locks = { request<T>(name: string, run: () => Promise<T>): Promise<T> };

// Node has Web Locks too, but there one process may hold many users' stores,
// which must not wait on each other.
function storeLock(options: { lock?: StoreLock; clientId: string }): StoreLock {
  if (options.lock) return options.lock;
  const inBrowser = "window" in globalThis || "WorkerGlobalScope" in globalThis;
  const locks = inBrowser ? (globalThis.navigator as { locks?: Locks } | undefined)?.locks : undefined;
  return (run) => (locks ? locks.request(`olliefms-sdk:refresh:${options.clientId}`, run) : run());
}

const signedOut = (message: string) => new OllieAuthError(message, undefined, undefined, "signed_out");

/**
 * A signed-in user's access token, renewed with its refresh token before it
 * expires. When the sign-in is over (the store is empty, there is no refresh
 * token, or the server refuses it with `invalid_grant`) it throws
 * OllieAuthError with `signedOut` true: send the user to sign in again.
 */
export function refreshingToken(options: RefreshingTokenOptions): TokenProvider {
  const lock = storeLock(options);
  // Tokens the server refused since the last renewal. One is not used again, however long it had left;
  // one another tab has stored since is.
  const refused = new Set<string>();
  let pending: Promise<string> | undefined;
  const good = (t: TokenSet) =>
    !refused.has(t.access_token) &&
    (t.expires_at === undefined || t.expires_at - EXPIRY_SKEW_MS > Date.now());
  const stored = async () => {
    const tokens = await options.store.get();
    if (!tokens) throw signedOut("Nobody is signed in");
    return tokens;
  };

  const renew = () =>
    lock(async () => {
      const tokens = await stored();
      if (good(tokens)) return tokens.access_token;
      if (!tokens.refresh_token) throw signedOut("The access token ran out and there is no refresh token");
      const { auth, endpoints } = await resolve(options.server, options.fetch);
      const next = await tokenRequest(
        endpoints.token_endpoint,
        { grant_type: "refresh_token", refresh_token: tokens.refresh_token, resource: auth.resource },
        options,
        authFetch(options.fetch),
      );
      // The store may have been cleared, or have taken another sign-in, while
      // this was out: that stands, and these tokens are not put back.
      const now = await stored();
      if (now.refresh_token !== tokens.refresh_token) return now.access_token;
      const kept: TokenSet = { ...next, refresh_token: next.refresh_token ?? tokens.refresh_token };
      // A renewal's answer need not repeat the ID token, which signing out names.
      const idToken = next.id_token ?? tokens.id_token;
      if (idToken) kept.id_token = idToken;
      await options.store.set(kept);
      refused.clear();
      return kept.access_token;
    });

  return {
    async getToken(signal) {
      const tokens = await stored();
      if (good(tokens)) return tokens.access_token;
      pending ??= renew().finally(() => {
        pending = undefined;
      });
      return unlessAborted(pending, signal);
    },
    invalidate(token) {
      if (token !== undefined) refused.add(token);
    },
  };
}

export interface SignOutOptions extends ClientAuth {
  server: ServerOption;
  /** The store of the sign-in to end. It is cleared whatever the server answers. */
  store: TokenStore;
  /** The same lock as refreshingToken's, when you give it one. */
  lock?: StoreLock;
  /**
   * Where the browser goes afterwards, exactly as the client has it registered.
   * OllieFMS's own sign-in does not use it for a client whose id is a web
   * address: the browser stays there.
   */
  postLogoutRedirectUri?: string;
  fetch?: typeof fetch;
}

/**
 * Signs a user out: clears the store, revokes the refresh token, and returns
 * the URL to send the browser to so its session at the authorization server
 * ends too (undefined when that server has no such page). Throws when the
 * server cannot be reached; the user is signed out of this app all the same.
 */
export function signOut(options: SignOutOptions): Promise<string | undefined> {
  return storeLock(options)(async () => {
    const tokens = await options.store.get();
    await options.store.clear();
    const { endpoints } = await resolve(options.server, options.fetch);
    if (tokens?.refresh_token && endpoints.revocation_endpoint) {
      const res = await post(
        endpoints.revocation_endpoint,
        { token: tokens.refresh_token, token_type_hint: "refresh_token" },
        options,
        authFetch(options.fetch),
      );
      // 400: the token is already over, which is what was wanted.
      if (!res.ok && res.status !== 400)
        throw new OllieAuthError(`Revoking the sign-in failed (${res.status})`, res.status);
    }
    if (!endpoints.end_session_endpoint) return undefined;
    const url = new URL(endpoints.end_session_endpoint);
    // OllieFMS's own authorization server ends no session at the ask of a client
    // known by a web address. Without a client named, it asks the user, who may
    // still say yes. Another provider may well know its clients by addresses.
    if (options.clientId.startsWith("https://") && url.pathname.endsWith("/idp/oauth2/end-session"))
      return url.toString();
    url.searchParams.set("client_id", options.clientId);
    if (tokens?.id_token) url.searchParams.set("id_token_hint", tokens.id_token);
    if (options.postLogoutRedirectUri)
      url.searchParams.set("post_logout_redirect_uri", options.postLogoutRedirectUri);
    return url.toString();
  });
}
