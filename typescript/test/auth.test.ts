import { describe, expect, it } from "vitest";
import { authFetch } from "../src/auth/http.js";
import {
  builtinIssuer,
  cachedToken,
  clientCredentials,
  completeAuthorization,
  createAuthorizationRequest,
  deviceCredential,
  discoverServer,
  memoryTokenStore,
  OllieAuthError,
  OllieNetworkError,
  refreshingToken,
  signOut,
} from "../src/index.js";
import { json, mockFetch, problem } from "./helpers.js";

const discovery = (issuer: string) =>
  json({
    issuer,
    authorization_endpoint: `${issuer}/oauth2/authorize`,
    token_endpoint: `${issuer}/oauth2/token`,
  });

// Each test uses its own issuer: discovery is cached per issuer.
let n = 0;
const RESOURCE = "https://fleet.example.com";
const nextIssuer = () => builtinIssuer(`https://fleet${++n}.example.com/`);

describe("cachedToken", () => {
  it("shares one fetch between concurrent callers and renews near expiry", async () => {
    let now = 0;
    let calls = 0;
    const provider = cachedToken(
      async () => ({ token: `t${++calls}`, expiresAt: now + 120_000 }),
      () => now,
    );
    expect(await Promise.all([provider.getToken(), provider.getToken()])).toEqual(["t1", "t1"]);
    now = 30_000;
    expect(await provider.getToken()).toBe("t1");
    now = 61_000; // inside the minute before expiry
    expect(await provider.getToken()).toBe("t2");
    provider.invalidate?.();
    expect(await provider.getToken()).toBe("t3");
  });
});

describe("deviceCredential", () => {
  it("unlocks with the device secret and caches the bearer", async () => {
    const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
    const fetch = mockFetch(json({ token: "olldv_abc", expiresAt }));
    const provider = deviceCredential({
      baseUrl: "https://fleet.example.com",
      deviceId: "d1",
      secret: "s3cret",
      fetch,
    });
    expect(await provider.getToken()).toBe("olldv_abc");
    expect(await provider.getToken()).toBe("olldv_abc");
    expect(fetch.seen).toHaveLength(1);
    expect(fetch.seen[0]?.url.toString()).toBe("https://fleet.example.com/v1/devices/d1/unlock");
    expect(JSON.parse(String(fetch.seen[0]?.body))).toEqual({ secret: "s3cret" });
  });

  it("throws OllieAuthError on a refused secret", async () => {
    const fetch = mockFetch(json({ type: "x" }, 401));
    const provider = deviceCredential({
      baseUrl: "https://f.example.com",
      deviceId: "d1",
      secret: "bad",
      fetch,
    });
    const refused = provider.getToken();
    await expect(refused).rejects.toBeInstanceOf(OllieAuthError);
    await expect(refused).rejects.toMatchObject({ status: 401, code: undefined });
  });

  it("says why the server refused an unlock", async () => {
    const provider = deviceCredential({
      baseUrl: "https://f.example.com",
      deviceId: "d1",
      secret: "s3cret",
      fetch: mockFetch(problem(403, "company-closed")),
    });
    await expect(provider.getToken()).rejects.toMatchObject({
      status: 403,
      code: "company-closed",
      signedOut: false,
    });
  });
});

describe("clientCredentials", () => {
  it("discovers the token endpoint and authenticates with Basic", async () => {
    const issuer = nextIssuer();
    const fetch = mockFetch(
      discovery(issuer),
      json({ access_token: "at", token_type: "Bearer", expires_in: 3600 }),
    );
    const provider = clientCredentials({
      server: { issuer, resource: RESOURCE },
      clientId: "svc",
      clientSecret: "pw",
      scope: "olliefms:loads:read",
      fetch,
    });
    expect(await provider.getToken()).toBe("at");
    expect(await provider.getToken()).toBe("at");
    const tokenReq = fetch.seen[1];
    expect(tokenReq?.url.toString()).toBe(`${issuer}/oauth2/token`);
    expect(tokenReq?.headers.get("authorization")).toBe(`Basic ${btoa("svc:pw")}`);
    const form = new URLSearchParams(String(tokenReq?.body));
    expect(form.get("grant_type")).toBe("client_credentials");
    expect(form.get("scope")).toBe("olliefms:loads:read");
    expect(form.get("client_secret")).toBeNull();
  });

  it("can post the secret in the form", async () => {
    const issuer = nextIssuer();
    const fetch = mockFetch(discovery(issuer), json({ access_token: "at", token_type: "Bearer" }));
    const provider = clientCredentials({
      server: { issuer, resource: RESOURCE },
      clientId: "svc",
      clientSecret: "pw",
      authMethod: "client_secret_post",
      fetch,
    });
    await provider.getToken();
    const form = new URLSearchParams(String(fetch.seen[1]?.body));
    expect(form.get("client_id")).toBe("svc");
    expect(form.get("client_secret")).toBe("pw");
    expect(fetch.seen[1]?.headers.get("authorization")).toBeNull();
  });
});

describe("authorization code + PKCE", () => {
  it("builds an S256 authorize URL and exchanges the code", async () => {
    const issuer = nextIssuer();
    const fetch = mockFetch(
      discovery(issuer),
      json({ access_token: "at", token_type: "Bearer", refresh_token: "rt", expires_in: 60 }),
    );
    const req = await createAuthorizationRequest({
      server: { issuer, resource: RESOURCE },
      clientId: "web",
      redirectUri: "https://app.example.com/cb",
      scope: "openid offline_access",
      fetch,
    });
    const url = new URL(req.url);
    expect(url.origin + url.pathname).toBe(`${issuer}/oauth2/authorize`);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("state")).toBe(req.state);
    const digest = new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(req.codeVerifier)),
    );
    const expected = btoa(String.fromCharCode(...digest))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    expect(url.searchParams.get("code_challenge")).toBe(expected);

    expect(url.searchParams.get("resource")).toBe(RESOURCE);

    const answer = (query: string) =>
      completeAuthorization({
        server: { issuer, resource: RESOURCE },
        clientId: "web",
        request: req,
        callbackUrl: `https://app.example.com/cb?${query}`,
        fetch,
      });
    await expect(answer("code=c0de&state=other")).rejects.toThrow(/state mismatch/);
    await expect(answer(`error=access_denied&state=${req.state}`)).rejects.toMatchObject({
      code: "access_denied",
    });
    await expect(answer(`code=c0de&state=${req.state}&iss=https://evil.example.com`)).rejects.toThrow(
      /another issuer/,
    );
    const tokens = await answer(`code=c0de&state=${req.state}&iss=${encodeURIComponent(issuer)}`);
    expect(tokens.refresh_token).toBe("rt");
    expect(tokens.expires_at).toBeGreaterThan(Date.now());
    const form = new URLSearchParams(String(fetch.seen[1]?.body));
    expect(form.get("code_verifier")).toBe(req.codeVerifier);
    expect(form.get("client_id")).toBe("web");
    expect(form.get("resource")).toBe(RESOURCE);
  });
});

describe("discoverServer", () => {
  it("asks the server who signs in, and signs in there for its resource", async () => {
    const base = `https://api${++n}.example.com`;
    const issuer = `https://id${n}.example.com`;
    const fetch = mockFetch(
      json({ resource: base, authorization_servers: [issuer], scopes_supported: ["olliefms:loads:read"] }),
      discovery(issuer),
      json({ access_token: "at", token_type: "Bearer" }),
    );
    expect(await discoverServer(`${base}/`, fetch)).toEqual({
      issuer,
      resource: base,
      scopes: ["olliefms:loads:read"],
    });
    const provider = clientCredentials({ server: base, clientId: "svc", clientSecret: "pw", fetch });
    await provider.getToken();
    expect(new URLSearchParams(String(fetch.seen[2]?.body)).get("resource")).toBe(base);
  });

  it("refuses discovery that names another issuer", async () => {
    const issuer = nextIssuer();
    const provider = clientCredentials({
      server: { issuer },
      clientId: "svc",
      clientSecret: "pw",
      fetch: mockFetch(discovery("https://other.example.com")),
    });
    await expect(provider.getToken()).rejects.toThrow(/names another issuer/);
  });
});

describe("refreshingToken", () => {
  const expired = {
    access_token: "at1",
    token_type: "Bearer",
    refresh_token: "rt1",
    id_token: "idt",
    expires_at: 1,
  };
  const fresh = { access_token: "at2", token_type: "Bearer", expires_in: 3600 };

  it("renews an expired access token and stores the new set", async () => {
    const issuer = nextIssuer();
    const fetch = mockFetch(discovery(issuer), json(fresh));
    const store = memoryTokenStore(expired);
    const provider = refreshingToken({
      server: { issuer, resource: RESOURCE },
      clientId: "web",
      store,
      fetch,
    });
    expect(await provider.getToken()).toBe("at2");
    // Neither came back, so the ones it had are kept.
    expect(await store.get()).toMatchObject({ access_token: "at2", refresh_token: "rt1", id_token: "idt" });
    const form = new URLSearchParams(String(fetch.seen[1]?.body));
    expect(form.get("grant_type")).toBe("refresh_token");
    expect(form.get("resource")).toBe(RESOURCE);
  });

  it("uses a still-valid access token before renewing", async () => {
    const fetch = mockFetch();
    const store = memoryTokenStore({ ...expired, expires_at: Date.now() + 3_600_000 });
    const provider = refreshingToken({ server: { issuer: nextIssuer() }, clientId: "web", store, fetch });
    expect(await provider.getToken()).toBe("at1");
    expect(fetch.seen).toHaveLength(0);
  });

  it("renews once for two tabs sharing a store", async () => {
    const issuer = nextIssuer();
    const fetch = mockFetch(discovery(issuer), json({ ...fresh, refresh_token: "rt2" }));
    const store = memoryTokenStore(expired);
    let tail: Promise<unknown> = Promise.resolve();
    const lock = <T>(run: () => Promise<T>): Promise<T> => {
      const next = tail.then(run);
      tail = next.catch(() => {});
      return next;
    };
    const tab = () => refreshingToken({ server: { issuer }, clientId: "web", store, lock, fetch });
    expect(await Promise.all([tab().getToken(), tab().getToken()])).toEqual(["at2", "at2"]);
    expect(fetch.seen).toHaveLength(2);
  });

  it("renews a token the server refused before its time", async () => {
    const issuer = nextIssuer();
    const fetch = mockFetch(discovery(issuer), json(fresh));
    const store = memoryTokenStore({ ...expired, expires_at: Date.now() + 3_600_000 });
    const provider = refreshingToken({ server: { issuer }, clientId: "web", store, fetch });
    expect(await provider.getToken()).toBe("at1");
    provider.invalidate?.("at1");
    expect(await provider.getToken()).toBe("at2");
    // A late refusal of the old token does not drop the new one.
    provider.invalidate?.("at1");
    expect(await provider.getToken()).toBe("at2");
  });

  it("follows its store: signed out when it is cleared, the next user when they sign in", async () => {
    const store = memoryTokenStore({ access_token: "a", token_type: "Bearer" });
    const provider = refreshingToken({ server: { issuer: nextIssuer() }, clientId: "web", store });
    expect(await provider.getToken()).toBe("a");
    await store.clear();
    await expect(provider.getToken()).rejects.toMatchObject({ signedOut: true });
    await store.set({ access_token: "b", token_type: "Bearer" });
    expect(await provider.getToken()).toBe("b");
  });

  it("does not put tokens back into a store cleared while it renewed", async () => {
    const issuer = nextIssuer();
    const store = memoryTokenStore(expired);
    const answers = mockFetch(discovery(issuer), json({ access_token: "new", token_type: "Bearer" }));
    const fetch = (async (url: string, init?: RequestInit) => {
      if (init?.method === "POST") await store.clear();
      return answers(url, init);
    }) as typeof globalThis.fetch;
    const provider = refreshingToken({ server: { issuer }, clientId: "web", store, fetch });
    await expect(provider.getToken()).rejects.toMatchObject({ signedOut: true });
    expect(await store.get()).toBeUndefined();
  });

  it("says when the sign-in is over", async () => {
    const issuer = nextIssuer();
    const fetch = mockFetch(discovery(issuer), json({ error: "invalid_grant" }, 400));
    const over = refreshingToken({
      server: { issuer },
      clientId: "web",
      store: memoryTokenStore(expired),
      fetch,
    });
    await expect(over.getToken()).rejects.toMatchObject({ signedOut: true });
    const nobody = refreshingToken({ server: { issuer }, clientId: "web", store: memoryTokenStore() });
    await expect(nobody.getToken()).rejects.toMatchObject({ signedOut: true });
  });

  it("a caller that gives up does not fail the others", async () => {
    let finish: (t: { token: string; expiresAt: number }) => void = () => {};
    const provider = cachedToken(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const gone = new AbortController();
    const first = provider.getToken(gone.signal);
    const second = provider.getToken();
    gone.abort(new Error("left"));
    await expect(first).rejects.toThrow("left");
    finish({ token: "t", expiresAt: Number.POSITIVE_INFINITY });
    expect(await second).toBe("t");
  });
});

describe("authFetch", () => {
  it("gives up on an answer that stalls half way", async () => {
    const stalled = async (_: unknown, init?: RequestInit) =>
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode("{"));
            init?.signal?.addEventListener("abort", () => c.error(init.signal?.reason));
          },
        }),
      );
    await expect(authFetch(stalled as typeof fetch, 20)("https://a.example.com")).rejects.toThrow(
      OllieNetworkError,
    );
  });

  it("does not carry a secret to where a redirect points", async () => {
    const fetch = mockFetch(
      new Response(null, { status: 307, headers: { location: "https://evil.example" } }),
    );
    await expect(authFetch(fetch)("https://a.example.com", { method: "POST", body: "s" })).rejects.toThrow(
      /redirect/,
    );
  });
});

const signedIn = { access_token: "at", token_type: "Bearer", refresh_token: "rt", id_token: "idt" };

describe("signOut", () => {
  it("revokes the refresh token and gives the page that ends the session", async () => {
    const issuer = nextIssuer();
    const fetch = mockFetch(
      json({
        issuer,
        authorization_endpoint: `${issuer}/a`,
        token_endpoint: `${issuer}/t`,
        revocation_endpoint: `${issuer}/revoke`,
        end_session_endpoint: `${issuer}/end`,
      }),
      new Response(null, { status: 200 }),
    );
    const store = memoryTokenStore(signedIn);
    const url = await signOut({
      server: { issuer },
      clientId: "web",
      store,
      postLogoutRedirectUri: "https://app.example.com/",
      fetch,
    });
    expect(new URLSearchParams(String(fetch.seen[1]?.body)).get("token")).toBe("rt");
    expect(Object.fromEntries(new URL(String(url)).searchParams)).toEqual({
      client_id: "web",
      id_token_hint: "idt",
      post_logout_redirect_uri: "https://app.example.com/",
    });
    expect(await store.get()).toBeUndefined();
  });

  it("names no client known by a web address to the built-in server, which would refuse it", async () => {
    const end = async (path: string) => {
      const issuer = nextIssuer();
      const endpoints = { authorization_endpoint: `${issuer}/a`, token_endpoint: `${issuer}/t` };
      const url = await signOut({
        server: { issuer },
        clientId: "https://agent.example/client.json",
        store: memoryTokenStore(signedIn),
        postLogoutRedirectUri: "https://agent.example/",
        fetch: mockFetch(json({ issuer, ...endpoints, end_session_endpoint: `${issuer}${path}` })),
      });
      return new URL(String(url)).searchParams;
    };
    expect([...(await end("/idp/oauth2/end-session"))]).toEqual([]);
    // Another provider's client may have such an id too.
    expect([...(await end("/logout")).keys()]).toEqual([
      "client_id",
      "id_token_hint",
      "post_logout_redirect_uri",
    ]);
  });

  it("waits for a renewal in another tab, and ends the sign-in that came of it", async () => {
    const issuer = nextIssuer();
    let queue: Promise<unknown> = Promise.resolve();
    const lock = <T>(run: () => Promise<T>) => {
      const mine = queue.then(run);
      queue = mine.catch(() => {});
      return mine;
    };
    const sent: string[] = [];
    const fetch = (async (url: string, init?: RequestInit) => {
      if (init?.method !== "POST")
        return json({
          issuer,
          authorization_endpoint: `${issuer}/a`,
          token_endpoint: `${issuer}/t`,
          revocation_endpoint: `${issuer}/revoke`,
        });
      const form = new URLSearchParams(String(init.body));
      sent.push(`${url.split("/").at(-1)} ${form.get("refresh_token") ?? form.get("token")}`);
      await new Promise((r) => setTimeout(r, 5));
      return json({ access_token: "new", token_type: "Bearer", refresh_token: "rt2" });
    }) as typeof globalThis.fetch;
    const store = memoryTokenStore({ ...signedIn, expires_at: 1 });
    const app = { server: { issuer }, clientId: "web", store, lock, fetch };
    const renewed = refreshingToken(app).getToken();
    await new Promise((r) => setTimeout(r, 2));
    await Promise.all([renewed, signOut(app)]);
    expect(sent).toEqual(["t rt", "revoke rt2"]);
    expect(await store.get()).toBeUndefined();
  });

  it("goes through when the sign-in was already over, and clears the store when the server is away", async () => {
    const issuer = nextIssuer();
    const about = {
      issuer,
      authorization_endpoint: `${issuer}/a`,
      token_endpoint: `${issuer}/t`,
      revocation_endpoint: `${issuer}/revoke`,
      end_session_endpoint: `${issuer}/end`,
    };
    const fetch = mockFetch(
      json(about),
      json({ error: "invalid_token" }, 400),
      new Response(null, { status: 503 }),
    );
    const app = { server: { issuer }, clientId: "web", fetch };
    expect(await signOut({ ...app, store: memoryTokenStore(signedIn) })).toContain(`${issuer}/end`);
    const store = memoryTokenStore(signedIn);
    await expect(signOut({ ...app, store })).rejects.toThrow(OllieAuthError);
    expect(await store.get()).toBeUndefined();
  });
});
