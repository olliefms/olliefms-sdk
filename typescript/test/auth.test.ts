import { describe, expect, it } from "vitest";
import {
  builtinIssuer,
  cachedToken,
  clientCredentials,
  createAuthorizationRequest,
  deviceCredential,
  exchangeAuthorizationCode,
  OllieAuthError,
  refreshingToken,
} from "../src/index.js";
import { json, mockFetch } from "./helpers.js";

const discovery = (issuer: string) =>
  json({
    issuer,
    authorization_endpoint: `${issuer}/oauth2/authorize`,
    token_endpoint: `${issuer}/oauth2/token`,
  });

// Each test uses its own issuer: discovery is cached per issuer.
let n = 0;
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
    await expect(provider.getToken()).rejects.toBeInstanceOf(OllieAuthError);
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
      issuer,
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
    const form = tokenReq?.body as URLSearchParams;
    expect(form.get("grant_type")).toBe("client_credentials");
    expect(form.get("scope")).toBe("olliefms:loads:read");
    expect(form.get("client_secret")).toBeNull();
  });

  it("can post the secret in the form", async () => {
    const issuer = nextIssuer();
    const fetch = mockFetch(discovery(issuer), json({ access_token: "at", token_type: "Bearer" }));
    const provider = clientCredentials({
      issuer,
      clientId: "svc",
      clientSecret: "pw",
      authMethod: "client_secret_post",
      fetch,
    });
    await provider.getToken();
    const form = fetch.seen[1]?.body as URLSearchParams;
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
      issuer,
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

    const tokens = await exchangeAuthorizationCode({
      issuer,
      clientId: "web",
      redirectUri: "https://app.example.com/cb",
      code: "c0de",
      codeVerifier: req.codeVerifier,
      fetch,
    });
    expect(tokens.refresh_token).toBe("rt");
    expect(tokens.expires_at).toBeGreaterThan(Date.now());
    const form = fetch.seen[1]?.body as URLSearchParams;
    expect(form.get("code_verifier")).toBe(req.codeVerifier);
    expect(form.get("client_id")).toBe("web");
  });

  it("refreshes an expired access token and reports the new set", async () => {
    const issuer = nextIssuer();
    const fetch = mockFetch(
      discovery(issuer),
      json({ access_token: "at2", token_type: "Bearer", expires_in: 3600 }),
    );
    const saved: string[] = [];
    const provider = refreshingToken({
      issuer,
      clientId: "web",
      tokens: { access_token: "at1", token_type: "Bearer", refresh_token: "rt1", expires_at: Date.now() - 1 },
      onTokens: (t) => {
        saved.push(`${t.access_token}/${t.refresh_token}`);
      },
      fetch,
    });
    expect(await provider.getToken()).toBe("at2");
    // The refresh token did not rotate, so the old one is kept.
    expect(saved).toEqual(["at2/rt1"]);
    expect((fetch.seen[1]?.body as URLSearchParams | undefined)?.get("grant_type")).toBe("refresh_token");
  });

  it("uses a still-valid access token before refreshing", async () => {
    const fetch = mockFetch();
    const provider = refreshingToken({
      issuer: nextIssuer(),
      clientId: "web",
      tokens: {
        access_token: "at1",
        token_type: "Bearer",
        refresh_token: "rt1",
        expires_at: Date.now() + 3_600_000,
      },
      fetch,
    });
    expect(await provider.getToken()).toBe("at1");
    expect(fetch.seen).toHaveLength(0);
  });
});
