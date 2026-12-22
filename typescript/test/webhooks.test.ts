import { describe, expect, it } from "vitest";
import { OllieWebhookError, verifyWebhook } from "../src/index.js";

// The example of the Standard Webhooks specification.
const secret = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";
const good = {
  secret,
  headers: {
    "Webhook-Id": "msg_p5jXN8AQM9LWM0D4loKWxJek",
    "webhook-timestamp": "1614265330",
    "webhook-signature": "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=",
  },
  body: '{"test": 2432232314}',
  now: 1614265330_000,
};

describe("verifyWebhook", () => {
  it("accepts a signed call, from plain headers or Headers, text or bytes", async () => {
    expect(await verifyWebhook(good)).toEqual({ test: 2432232314 });
    const bytes = new TextEncoder().encode(good.body);
    expect(await verifyWebhook({ ...good, headers: new Headers(good.headers), body: bytes })).toEqual({
      test: 2432232314,
    });
  });

  it("accepts any one of several signatures and secrets, as during a rotation", async () => {
    const signature = `v1,AAAA v2,zzz ${good.headers["webhook-signature"]}`;
    const headers = { ...good.headers, "webhook-signature": signature };
    await verifyWebhook({ ...good, headers, secret: ["whsec_AAAA", secret] });
  });

  it.each([
    ["a changed body", { body: '{"test": 1}' }],
    ["another secret", { secret: "whsec_AAAA" }],
    ["an old call", { now: good.now + 301_000 }],
    ["a call from the future", { now: good.now - 301_000 }],
    ["a missing header", { headers: { "webhook-id": "x" } }],
    ["a timestamp that is no number", { headers: { ...good.headers, "webhook-timestamp": "NaN" } }],
    ["an unreadable signature", { headers: { ...good.headers, "webhook-signature": "v1,%%%" } }],
  ])("refuses %s", async (_, change) => {
    await expect(verifyWebhook({ ...good, ...change })).rejects.toBeInstanceOf(OllieWebhookError);
  });
});
