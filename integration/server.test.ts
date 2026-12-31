// Drives the TypeScript SDK against a running olliefms-server (compose.yml), as
// a browser app, a service account and a truck device would. Leaves the
// credentials it made in .state.json for the Kotlin SDK's own integration test.
import { createHash, randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { request } from "node:http";
import { beforeAll, describe, expect, it } from "vitest";
import pin from "../spec/server.json" with { type: "json" };
import {
  can,
  clientCredentials,
  completeAuthorization,
  type components,
  createAuthorizationRequest,
  createClient,
  deviceCredential,
  downloadName,
  FEATURES,
  featureOn,
  memoryTokenStore,
  type OllieClient,
  OPERATIONS,
  type OperationId,
  reach,
  refreshingToken,
  type StreamEvent,
  signOut,
  type TokenSet,
} from "../typescript/src/index.js";

const baseUrl = process.env.OLLIE_BASE_URL ?? "http://localhost:3000";
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
const web = { server: baseUrl, clientId: "sdk-web" };
// Who made a change here, and with what, as events tell it.
const byOwner = {
  clientId: "sdk-web",
  clientName: "SDK integration web app",
  actorName: expect.stringMatching(/./),
};
const run = Date.now().toString(36);

/** A browser at the sign-in page: keeps cookies, follows the form, stops at the app's own address. */
async function signIn(url: string, username: string, password: string): Promise<string> {
  const cookies = new Map<string, string>();
  // Not fetch: Node's says Sec-Fetch-Mode: cors, and the page is for navigation.
  const go = (to: string, form?: URLSearchParams) =>
    new Promise<{ status: number; location: string | undefined; text: string }>((resolve, reject) => {
      const headers: Record<string, string> = {
        cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join("; "),
        ...(form ? { origin: new URL(to).origin, "content-type": "application/x-www-form-urlencoded" } : {}),
      };
      const req = request(to, { method: form ? "POST" : "GET", headers }, async (res) => {
        for (const line of res.headers["set-cookie"] ?? []) {
          const [, name, value] = /^([^=]+)=([^;]*)/.exec(line) ?? [];
          if (name) cookies.set(name, value ?? "");
        }
        let text = "";
        for await (const chunk of res.setEncoding("utf8")) text += chunk;
        resolve({ status: res.statusCode ?? 0, location: res.headers.location, text });
      });
      req.on("error", reject);
      req.end(form?.toString());
    });
  let at = url;
  for (let i = 0; i < 10; i++) {
    let res = await go(at);
    // A page on its way to the app may answer 200 too, and name where in Location.
    if (res.status === 200 && !res.location) {
      const page = res.text;
      const field = (name: string) =>
        (new RegExp(`name="${name}" value="([^"]*)"`).exec(page)?.[1] ?? "").replaceAll("&amp;", "&");
      res = await go(
        new URL("/idp/sign-in", at).href,
        new URLSearchParams({
          oauth_query: field("oauth_query"),
          csrf: field("csrf"),
          method: "password",
          username,
          password,
        }),
      );
    }
    if (!res.location) throw new Error(`Sign-in stopped at ${at}: ${res.status} ${res.text}`);
    at = new URL(res.location, at).href;
    if (at.startsWith("http://localhost:5173/")) return at;
  }
  throw new Error("Sign-in went round in circles");
}

let tokens: TokenSet;
let owner: OllieClient;
let truckId: string;

beforeAll(async () => {
  const asked = await createAuthorizationRequest({
    ...web,
    redirectUri: "http://localhost:5173/callback",
  });
  const callbackUrl = await signIn(asked.url, "owner", "sdk-integration-owner");
  tokens = await completeAuthorization({ ...web, request: asked, callbackUrl });
  owner = createClient({ baseUrl, auth: refreshingToken({ ...web, store: memoryTokenStore(tokens) }) });
});

describe("a signed-in user", () => {
  it("is who they say, with every scope an owner holds", async () => {
    const me = await owner.me.get();
    expect(me.kind).toBe("user");
    expect(can(me, "loads.create", "idp.users.create")).toBe(true);
    expect(reach(me, "loads.list")).toBe("all");
    // One company's administrator, not the server's operator.
    expect(can(me, "settings.fleet.update")).toBe(true);
    expect(can(me, "instance.tenants.list")).toBe(false);
    // Where the company reads who of the server's operators looked at its setup.
    expect(can(me, "instance.tenants.supportLook")).toBe(false);
    expect(Array.isArray((await owner.settings.supportAccess.list()).items)).toBe(true);
    // What the MCP server keeps for a link: opened with no sign-in, gone once ended.
    const link = randomBytes(32).toString("base64url");
    const kept = await owner.agentLinks.keep(link, { sealed: "c2VhbGVk" });
    const anyone = createClient({ baseUrl });
    expect(await anyone.agentLinks.open(link)).toEqual({ sealed: "c2VhbGVk", ...kept });
    await owner.agentLinks.end(link);
    await expect(anyone.agentLinks.open(link)).rejects.toMatchObject({ status: 404 });
    // The company's own sign-in server: none here, and one that can't be reached isn't saved.
    const signInState = await owner.idp.companySignIn.get();
    expect(signInState).toMatchObject({ settings: null, connected: 0 });
    expect(signInState.redirectUri.startsWith(baseUrl)).toBe(true);
    // So nobody's sign-in brought a list of the company's apps.
    expect(await owner.me.apps()).toEqual({ apps: null });
    const nowhere = { name: "Nowhere", issuer: "https://sign-in.invalid", clientId: "x", clientSecret: null };
    await expect(owner.idp.companySignIn.set({ ...nowhere, enabled: true })).rejects.toMatchObject({
      status: 422,
      code: "provider-unusable",
    });
  });

  it("gets a new token when the old one is refused, and the refresh token turns over", async () => {
    const store = memoryTokenStore(tokens);
    const auth = refreshingToken({ ...web, store });
    const before = await auth.getToken();
    auth.invalidate?.(before);
    const after = await auth.getToken();
    expect(after).not.toBe(before);
    tokens = (await store.get()) as TokenSet;
    expect(tokens.refresh_token).toBeTruthy();
    expect((await createClient({ baseUrl, auth }).me.get()).kind).toBe("user");
    owner = createClient({ baseUrl, auth });
  });

  // Every list and report that needs nothing to be asked: the spec, the URL and
  // the answer's kind all agree with a real server.
  it("can call every operation that takes no arguments", async () => {
    const spec = (await import("../spec/openapi.json", { with: { type: "json" } })).default as unknown as {
      paths: Record<string, { get?: { operationId: string; parameters?: { required?: boolean }[] } }>;
    };
    const ids = Object.values(spec.paths)
      .map((item) => item.get)
      .filter((op) => op && !op.parameters?.some((p) => p.required))
      .map((op) => op?.operationId as OperationId)
      // positions.list wants a truck or a driver, which the spec can say only in words.
      .filter((id) => OPERATIONS[id].response === "json" && id !== "positions.list");
    expect(ids.length).toBeGreaterThan(50);
    const bad: string[] = [];
    await Promise.all(
      ids.map(async (id) => {
        try {
          const answer = await owner.transport.call(id, {});
          if (OPERATIONS[id].paginated && !Array.isArray((answer as { items: unknown }).items)) bad.push(id);
        } catch (err) {
          const e = err as { status?: number; code?: string };
          // A record that is not there yet, or a caller of another kind, is a proper answer.
          const proper =
            e.status !== undefined && e.status < 500 && e.code !== undefined && !e.code.startsWith("http-");
          if (!proper || e.code === "validation") bad.push(`${id}: ${String(err)}`);
        }
      }),
    );
    expect(bad).toEqual([]);
  });

  it("creates once for one key, lists, changes and clears", async () => {
    const customer = await owner.customers.create({ name: `Acme ${run}` });
    const key = { idempotencyKey: crypto.randomUUID() };
    const body = { customerId: customer.id, customerRef: `PO-${run}`, notes: "call first" };
    const [load, again] = [await owner.loads.create(body, key), await owner.loads.create(body, key)];
    expect(again.id).toBe(load.id);
    for (let i = 0; i < 3; i++) await owner.loads.create({ customerId: customer.id });
    const ids: string[] = [];
    for await (const l of owner.loads.listAll({ customerId: customer.id, limit: 2 })) ids.push(l.id);
    expect(new Set(ids).size).toBe(4);
    const { id: customerId } = customer;
    await owner.loads.cancel(load.id, { reason: "tonu" });
    const listed = async (query: Parameters<typeof owner.loads.list>[0]) =>
      (await owner.loads.list({ customerId, ...query })).items.map((l) => l.id);
    expect(await listed({ status: ["open"] })).toHaveLength(3);
    expect(await listed({ status: ["cancelled", "invoiced"] })).toEqual([load.id]);
    expect(await listed({ status: ["cancelled", "open"], order: "newest" })).toEqual([...ids].reverse());
    await expect(listed({ status: [] })).rejects.toMatchObject({ status: 400 });
    const paged: string[] = [];
    for await (const l of owner.loads.listAll({
      customerId,
      status: ["cancelled", "open"],
      order: "newest",
      limit: 2,
    }))
      paged.push(l.id);
    expect(paged).toEqual([...ids].reverse());
    expect(await listed({ q: `PO-${run}` })).toEqual([load.id]);

    // A truck ordered, not used, with no fee entered can't be billed.
    const due: string[] = [];
    for await (const item of owner.attention.listAll({ kind: "load_rate_missing" }))
      due.push(item.subject.id);
    expect(due).toContain(load.id);
    const { sections } = await owner.attention.counts();
    expect(sections.find((x) => x.section === "loads")?.total).toBeGreaterThan(0);
    const changed = await owner.loads.update(load.id, { notes: null });
    expect(changed.notes).toBeNull();
    expect(changed.customerRef).toBe(`PO-${run}`);

    // Its whole history has what is filed under it too.
    await owner.expenses.create({ category: "lumper", amount: 90, paidBy: "company", loadId: load.id });
    const kinds = async (related: "true" | "false") => {
      const query = { entityKind: "load", entityId: load.id, related, limit: 100 };
      return new Set((await owner.events.list(query)).items.map((e) => e.entityKind));
    };
    expect(await kinds("false")).toEqual(new Set(["load"]));
    expect(await kinds("true")).toEqual(new Set(["load", "expense"]));
    await expect(owner.loads.get(crypto.randomUUID())).rejects.toMatchObject({
      status: 404,
      code: "not-found",
    });
  });

  it("reads a trip's and a load's route, one line per leg", async () => {
    const at = (name: string, lat: number, lng: number) =>
      owner.facilities.create({
        name: `${name} ${run}`,
        address: { line1: "1 Main St", city: name, state: "TX" },
        lat,
        lng,
        timezone: "America/Chicago",
      });
    const [from, to] = [await at("Dallas", 32.75, -96.75), await at("Waco", 31.5, -97.25)];
    const truck = await owner.trucks.create({ unitNumber: `R-${run}` });
    const trip = await owner.trips.create({
      truckId: truck.id,
      stops: [
        { kind: "waypoint", facilityId: from.id },
        { kind: "waypoint", facilityId: to.id },
      ],
    });
    // Lines by road come from the server's own map, a moment after they are first asked for.
    const drawn = async (read: () => ReturnType<typeof owner.trips.route>) => {
      await expect.poll(async () => (await read()).status, { timeout: 20_000 }).not.toBe("pending");
      return read();
    };
    const route = await drawn(() => owner.trips.route(trip.id));
    expect(route).toMatchObject({ provider: "highways", truck: null });
    const byRoad = { kind: "road", provider: "highways", progress: "ahead", driven: null, issue: null };
    const leg = route.legs.at(-1);
    expect(leg).toMatchObject({ ...byRoad, fromStopId: trip.stops?.[0]?.id, stopId: trip.stops?.[1]?.id });
    // About 90 miles apart in a straight line.
    expect(leg?.miles).toBeGreaterThan(85);
    expect(leg?.miles).toBeLessThan(130);
    const points = leg?.ahead?.coordinates ?? [];
    expect(points.length).toBeGreaterThan(2);
    expect(points[0]?.[0]).toBeCloseTo(-96.75, 0);
    expect(points[0]?.[1]).toBeCloseTo(32.75, 0);

    const customer = await owner.customers.create({ name: `Routed ${run}` });
    const load = await owner.loads.create({
      customerId: customer.id,
      stops: [
        { type: "pickup", facilityId: from.id },
        { type: "delivery", facilityId: to.id },
      ],
    });
    const { legs } = await drawn(() => owner.loads.route(load.id));
    expect(legs).toHaveLength(1);
    expect(legs[0]).toMatchObject({ ...byRoad, stopId: load.stops?.[1]?.id, loaded: true });

    // The built-in map only suggests miles, unless the company lets it fill them in.
    expect(await owner.loads.get(load.id)).toMatchObject({
      miles: null,
      milesSource: null,
      suggestedMiles: { status: "ready", review: "empty" },
    });
    await owner.settings.fleet.update({ MILES_FILL: "all" });
    try {
      // The setting is used within ten seconds.
      const fill = () => owner.loads.update(load.id, { miles: null });
      await expect.poll(async () => (await fill()).milesSource, { timeout: 20_000 }).toBe("calculated");
      const { miles, suggestedMiles } = await owner.loads.get(load.id);
      expect(miles).toBe(suggestedMiles?.miles);
      const entered = await owner.loads.update(load.id, { miles: 500 });
      expect(entered).toMatchObject({
        miles: 500,
        milesSource: "entered",
        suggestedMiles: { review: "differs" },
      });
      expect(await fill()).toMatchObject({ miles, milesSource: "calculated" });
      // Where the truck comes from is not known, so its empty miles aren't either.
      expect(await owner.trips.update(trip.id, { deadheadMiles: null })).toMatchObject({
        deadheadMiles: null,
        deadheadMilesSource: null,
        suggestedMiles: { review: "incomplete", issues: ["no_previous_trip"] },
      });
    } finally {
      await owner.settings.fleet.update({ MILES_FILL: null });
    }
  });

  it("gives a loose customer's trucks time, unless the load or its stop is strict", async () => {
    const facility = await owner.facilities.create({
      name: `Loose dock ${run}`,
      address: { line1: "1 Main St", city: "Dallas", state: "TX" },
      timezone: "America/Chicago",
    });
    const customer = await owner.customers.create({ name: `Loose ${run}`, arrivalGraceMinutes: 1440 });
    expect(customer.arrivalGraceMinutes).toBe(1440);
    const load = await owner.loads.create({
      customerId: customer.id,
      stops: [
        { type: "pickup", facilityId: facility.id },
        { type: "delivery", facilityId: facility.id, arrivalGraceMinutes: 0 },
      ],
    });
    const graces = async () => (await owner.loads.get(load.id)).stops?.map((s) => s.arrivalGrace);
    const strict = { minutes: 0, source: "stop" };
    expect(await graces()).toEqual([{ minutes: 1440, source: "customer" }, strict]);
    await owner.loads.update(load.id, { arrivalGraceMinutes: 60 });
    expect(await graces()).toEqual([{ minutes: 60, source: "load" }, strict]);

    const truck = await owner.trucks.create({ unitNumber: `AG-${run}` });
    const trip = await owner.trips.create({
      truckId: truck.id,
      stops: (load.stops ?? []).map((s) => ({ loadStopId: s.id })),
    });
    expect(trip.stops?.map((s) => s.arrivalGrace)).toEqual([{ minutes: 60, source: "load" }, strict]);

    // null is not 0: it goes back to the next one that is set.
    await owner.loads.update(load.id, { arrivalGraceMinutes: null });
    await owner.customers.update(customer.id, { arrivalGraceMinutes: null });
    expect(await graces()).toEqual([{ minutes: 0, source: null }, strict]);
  });

  it("corrects a closed trip's pay, then approves the statement at the figures reviewed", async () => {
    const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
    const driver = await owner.drivers.create({
      name: `Paid ${run}`,
      payRates: {
        deadheadRatePerMile: 0,
        detentionRatePerHour: 0,
        freeDwellMinutes: 120,
        lateGraceMinutes: 60,
      },
    });
    const truck = await owner.trucks.create({ unitNumber: `P-${run}` });
    const place = await owner.facilities.create({
      name: `Yard ${run}`,
      address: { line1: "1 Main St", city: "Dallas", state: "TX" },
      lat: 33,
      lng: -97,
      timezone: "America/Chicago",
    });
    const trip = await owner.trips.create({
      truckId: truck.id,
      driverId: driver.id,
      loadedMiles: 0,
      deadheadMiles: 0,
      stops: [{ kind: "waypoint", facilityId: place.id }],
    });
    await owner.trips.dispatch(trip.id);
    await owner.trips.cancel(trip.id, { reason: "tonu" });
    const mine = (tonuPay: number | null) => [{ driverId: driver.id, payRates: { tonuPay } }];

    const fixed = await owner.trips.correctPay(trip.id, {
      driverRates: mine(75),
      was: { driverRates: mine(null) },
    });
    expect(fixed.status).toBe("cancelled");
    expect(fixed.pay?.[0]).toMatchObject({
      total: 75,
      rates: { tonuPay: { value: 75, source: "trip_driver" } },
    });
    await expect(
      owner.trips.correctPay(trip.id, { driverRates: mine(90), was: { driverRates: mine(60) } }),
    ).rejects.toMatchObject({
      status: 409,
      code: "trip-pay-changed",
      body: { fields: expect.anything() },
    });

    const draft = await owner.settlements.create({
      driverId: driver.id,
      periodStart: day(-7),
      periodEnd: day(2),
    });
    const waiting = async () => {
      const kinds: string[] = [];
      for await (const item of owner.attention.listAll({ section: "driver_pay" }))
        if (item.subject.id === draft.id) kinds.push(item.kind);
      return kinds;
    };
    expect(await waiting()).toEqual(["settlement_to_approve"]);
    const { earnings, deductions, netPay, carriedOut } = draft;
    expect(netPay).toBe(75);
    await expect(owner.settlements.approve(draft.id, { netPay: 70 })).rejects.toMatchObject({
      status: 409,
      code: "settlement-changed",
      body: { netPay: 75 },
    });
    const approved = await owner.settlements.approve(draft.id, { earnings, deductions, netPay, carriedOut });
    expect(approved.status).toBe("approved");
    // It waits to be paid from its pay date on, which is still to come.
    expect(await waiting()).toEqual([]);
    // The body can be left out.
    await expect(owner.settlements.approve(draft.id)).rejects.toMatchObject({ code: "settlement-state" });
  });

  it("pays per diem on days away, once the office has confirmed them", async () => {
    const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
    const driver = await owner.drivers.create({ name: `Away ${run}` });
    const terms = { method: "per_day", dailyAmount: 60, returningShare: 50, startsOn: day(-10) } as const;
    const put = await owner.settings.perDiem.put(terms);
    try {
      expect(put.own).toMatchObject({ ...terms, leavingShare: null });
      expect((await owner.settings.perDiem.get()).effective).toMatchObject({ ...terms, leavingShare: 75 });
      // The terms can go back as they were read, less the two fields only a driver has.
      const { homeFacilityId: _, joined: __, ...same } = put.own;
      expect((await owner.settings.perDiem.put(same)).own).toEqual(put.own);
      // What is left out comes from the level above.
      const own = await owner.drivers.perDiem.put(driver.id, { dailyAmount: 80 });
      expect(own.effective).toMatchObject({ method: "per_day", dailyAmount: 80, returningShare: 50 });

      // Out of a fixed total only with the company's word for it, and to drivers who join.
      const chosen = { ...terms, funding: "from_total", driversChoose: true } as const;
      await expect(owner.settings.perDiem.put(chosen)).rejects.toMatchObject({ status: 400 });
      await owner.settings.perDiem.put({ ...chosen, acceptTaxRisk: true });
      expect((await owner.drivers.perDiem.get(driver.id)).effective.method).toBe("none");
      // Joining counts from today unless it says otherwise.
      const joined = await owner.drivers.perDiem.put(driver.id, {
        dailyAmount: 80,
        joined: true,
        startsOn: day(-10),
      });
      expect(joined.effective).toMatchObject({ method: "per_day", funding: "from_total" });
      // These stay when left out, and null clears them.
      const kept = await owner.settings.perDiem.put(terms);
      expect(kept.effective).toMatchObject({ funding: "from_total", driversChoose: true });
      const back = await owner.settings.perDiem.put({ ...terms, funding: null, driversChoose: null });
      expect(back.effective).toMatchObject({ funding: "on_top", wagePercent: null, driversChoose: false });

      const away = { from: day(-4), to: day(-3) };
      const { items } = await owner.drivers.daysAway.correct(driver.id, {
        ...away,
        counts: "full",
        reason: "At the shipper",
      });
      expect(items.map((d) => [d.day, d.counts, d.correction?.reason])).toEqual([
        [away.from, "full", "At the shipper"],
        [away.to, "full", "At the shipper"],
      ]);
      const list = await owner.drivers.daysAway.list(driver.id, away);
      expect(list.items).toEqual(items);
      expect(list.counted).toEqual(expect.any(Array));

      const period = { driverId: driver.id, periodStart: day(-7), periodEnd: day(-1) };
      const draft = await owner.settlements.create(period);
      expect(draft.lines.map((l) => l.kind)).toContain("per_diem");
      const paid = (draft.perDiem?.taxFree ?? 0) + (draft.perDiem?.overLimit ?? 0);
      expect(paid).toBe(160);
      expect(draft.perDiem).toMatchObject({ fromPay: 0, daysWaiting: [] });
      await expect(owner.settlements.approve(draft.id, { perDiemTaxFree: 1 })).rejects.toMatchObject({
        code: "settlement-changed",
      });

      const pdf = await owner.drivers.daysAway.pdf(driver.id, { year: Number(away.from.slice(0, 4)) });
      expect(pdf.headers.get("content-type")).toBe("application/pdf");
      expect(new TextDecoder().decode(await pdf.arrayBuffer()).slice(0, 5)).toBe("%PDF-");
    } finally {
      await owner.settings.perDiem.put({ funding: null, wagePercent: null, driversChoose: null });
    }
  });

  it("makes a driver's pay up to the minimum, once the office has said how many days they missed", async () => {
    const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
    const driver = await owner.drivers.create({ name: `Guaranteed ${run}` });
    const terms = { basis: "pay", amount: 700, startsOn: day(-10) } as const;
    const { own, effective } = await owner.drivers.minimumPay.put(driver.id, terms);
    expect(effective).toMatchObject({ ...terms, per: "week", daysPerWeek: 5, from: "own" });
    if (!own) throw new Error("no terms of their own");
    // The terms can go back as they were read.
    expect((await owner.drivers.minimumPay.put(driver.id, own)).own).toEqual(own);

    const draft = await owner.settlements.create({
      driverId: driver.id,
      periodStart: day(-7),
      periodEnd: day(-1),
    });
    expect(draft).toMatchObject({
      minimumPayDaysMissed: null,
      minimumPay: { topUp: 700, needsReview: true },
    });
    await expect(owner.settlements.approve(draft.id)).rejects.toMatchObject({
      status: 409,
      code: "minimum-pay-review",
    });
    const said = await owner.settlements.update(draft.id, { minimumPayDaysMissed: 2.5 });
    expect(said.minimumPay).toMatchObject({ minimum: 350, daysMissed: 2.5, needsReview: false });
    expect(said.lines.map((l) => [l.kind, l.amount])).toEqual([["minimum_pay", 350]]);
    const approved = await owner.settlements.approve(draft.id, { netPay: 350 });
    expect(approved).toMatchObject({ status: "approved", minimumPay: null });

    expect((await owner.drivers.minimumPay.delete(driver.id)).own).toBeNull();
    expect((await owner.settings.minimumPay.get()).own).toBeNull();
  });

  it("runs a bonus program, and keeps a driver's safety record and measures", async () => {
    const today = new Date().toISOString().slice(0, 10);
    const month = today.slice(0, 7);
    const driver = await owner.drivers.create({ name: `Bonus ${run}` });
    const rules = {
      who: { driverIds: [driver.id] },
      musts: [{ measure: "safety_score", goal: 90 }],
      base: { basis: "amount", rate: 100 },
    } as const;
    const program = await owner.bonusPrograms.create({
      name: `Safe month ${run}`,
      category: "safety",
      period: "month",
      startsOn: `${month}-01`,
      rules: { ...rules, who: { driverIds: [driver.id] }, musts: [...rules.musts] },
    });
    expect(program).toMatchObject({ status: "running", rules });
    // The rules can go back as they were read, and are then no change.
    const same = await owner.bonusPrograms.update(program.id, { rules: program.rules });
    expect(same).toMatchObject({ rules: program.rules, next: null });
    await owner.driverMeasures.put({
      month,
      items: [{ driverId: driver.id, measure: "safety_score", value: 95 }],
    });
    expect((await owner.driverMeasures.list({ month, driverId: driver.id })).items).toMatchObject([
      { measure: "safety_score", value: 95 },
    ]);
    const { current } = await owner.drivers.bonuses(driver.id);
    expect(current.map((c) => c.program.id)).toEqual([program.id]);
    expect(current[0]?.rules?.who.driverIds).toBeNull();
    expect(current[0]?.result.musts).toEqual([
      { measure: "safety_score", goal: 90, days: null, met: true, clearOn: null },
    ]);
    expect(current[0]?.result.cut).toBeNull();

    // The company's day can still be the one before UTC's.
    const plus = (n: number) => new Date(Date.parse(today) + n * 86_400_000).toISOString().slice(0, 10);
    const record = await owner.safetyRecords.create({
      driverId: driver.id,
      kind: "accident",
      occurredOn: plus(-1),
      finding: "preventable",
      description: "Backed into a pole",
    });
    expect((await owner.safetyRecords.list({ driverId: driver.id })).items).toEqual([record]);

    // Each pay period, and a must counted over more days than that.
    const clear = await owner.bonusPrograms.create({
      name: `Clear record ${run}`,
      category: "safety",
      period: "pay_period",
      startsOn: plus(-7),
      rules: {
        who: { driverIds: [driver.id] },
        musts: [{ measure: "preventable_accidents", goal: 0, days: 90 }],
        base: { basis: "amount", rate: 25 },
      },
    });
    expect(clear).toMatchObject({ period: "pay_period", rules: { musts: [{ days: 90 }] } });
    const missed = (await owner.drivers.bonuses(driver.id)).current.find((c) => c.program.id === clear.id);
    expect(missed?.result.musts).toEqual([
      { measure: "preventable_accidents", goal: 0, days: 90, met: false, clearOn: plus(89) },
    ]);
    expect(missed?.result.measured).toMatchObject([{ measure: "preventable_accidents", days: 90, value: 1 }]);
    await owner.bonusPrograms.delete(clear.id);

    await owner.bonusPrograms.delete(program.id);
    await expect(owner.bonusPrograms.get(program.id)).rejects.toMatchObject({ status: 404 });
  });

  it("records what a carrier's statement paid and took off, and takes it back", async () => {
    const day = new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10);
    const carrier = await owner.customers.create({ name: `Leased to ${run}` });
    const load = await owner.loads.create({
      customerId: carrier.id,
      customerRef: `FB-${run}`,
      rateItems: [{ type: "linehaul", amount: 1000 }],
    });
    const read = await owner.carrierStatements.preview({
      customerId: carrier.id,
      text: `Description,Freight bill,Amount\nLinehaul,FB-${run},900\nTrailer rent,,-50\n`,
    });
    expect(read).toMatchObject({ total: 850, skipped: [], lines: [{ loadId: load.id }, { loadId: null }] });

    const [haul, rent] = [
      { description: "Linehaul", amount: 900, freightBill: `FB-${run}` },
      { description: "Trailer rent", amount: -50, category: "other" as const },
    ];
    const draft = await owner.carrierStatements.create({
      customerId: carrier.id,
      periodEnd: day,
      netPay: 800,
      lines: [haul, rent],
    });
    expect(draft).toMatchObject({ status: "draft", earnings: 900, deductions: -50, paymentId: null });
    expect(draft.checks.filter((c) => c.blocks).map((c) => c.code)).toEqual(["does_not_add_up"]);
    await expect(owner.carrierStatements.record(draft.id)).rejects.toMatchObject({
      status: 409,
      code: "carrier-statement-blocked",
      body: { checks: expect.any(Array) },
    });

    const right = await owner.carrierStatements.update(draft.id, { netPay: 850 });
    expect(right.lines.map((l) => l.id)).toEqual(draft.lines.map((l) => l.id));
    expect(right.effects).toMatchObject({ onAccount: 900, expensesMade: 50 });
    expect(right.loads).toMatchObject([{ loadId: load.id, choice: null }]);
    const loads = [{ loadId: load.id, treatment: "apply" as const }];
    const chosen = await owner.carrierStatements.update(draft.id, { loads });
    expect(chosen.loads).toMatchObject([{ loadId: load.id, choice: "apply" }]);
    const recorded = await owner.carrierStatements.record(draft.id);
    expect(recorded).toMatchObject({ status: "recorded", loads: [{ loadId: load.id, difference: -100 }] });
    const paymentId = recorded.paymentId ?? "";
    expect((await owner.payments.get(paymentId)).carrierStatementId).toBe(draft.id);
    await expect(owner.payments.void(paymentId, { reason: "Mistake" })).rejects.toMatchObject({
      code: "payment-on-statement",
    });

    const list = { customerId: carrier.id, total: "true", sort: "-periodEnd" } as const;
    expect(await owner.carrierStatements.list(list)).toMatchObject({ total: 1, items: [{ id: draft.id }] });
    const short: string[] = [];
    for await (const l of owner.carrierStatements.loadsAll({ customerId: carrier.id, state: ["short"] }))
      short.push(l.loadId);
    expect(short).toEqual([load.id]);

    const back = await owner.carrierStatements.void(draft.id, { reason: "Entered twice" });
    expect(back).toMatchObject({ status: "void", voided: { reason: "Entered twice" } });
  });

  it("records that a driver was paid back outside a statement, and takes it back", async () => {
    const driver = await owner.drivers.create({ name: `Paid back ${run}` });
    const day = new Date(Date.now() - 3 * 86_400_000).toISOString().slice(0, 10);
    const spent: string[] = [];
    for (const amount of [40, 12.25]) {
      const expense = await owner.expenses.create({
        category: "supplies",
        amount,
        paidBy: "driver",
        driverId: driver.id,
        incurredOn: day,
      });
      const waiveDocuments = { reason: "None came" };
      await owner.expenses.review(expense.id, { decision: "approve", waiveDocuments });
      spent.push(expense.id);
    }
    const owed = async () =>
      (await owner.expenses.list({ owedToDriver: "true", driverId: driver.id })).items
        .map((e) => e.id)
        .sort();
    expect(await owed()).toEqual([...spent].sort());

    const payment = { expenseIds: spent, paidOn: day, method: "ach" as const };
    await expect(owner.driverReimbursements.record({ ...payment, amount: 50 })).rejects.toMatchObject({
      status: 409,
      code: "expense-state",
    });
    const paid = await owner.driverReimbursements.record({ ...payment, amount: 52.25, reference: "T-1" });
    expect(paid).toMatchObject({ driverId: driver.id, amount: 52.25, inBooks: false, undone: null });
    expect(await owed()).toEqual([]);
    const first = await owner.expenses.get(spent[0] ?? "");
    expect(first.reimbursement).toEqual({
      id: paid.id,
      paidOn: day,
      method: "ach",
      reference: "T-1",
      amount: 40,
    });

    const undone = await owner.driverReimbursements.undo(paid.id, { reason: "Wrong day" });
    expect(undone.undone?.reason).toBe("Wrong day");
    expect(await owed()).toEqual([...spent].sort());
    // This one stays, for the Kotlin tests to read.
    const again = await owner.driverReimbursements.record(payment);
    const all: string[] = [];
    for await (const r of owner.driverReimbursements.listAll({ driverId: driver.id, limit: 1 }))
      all.push(r.id);
    expect(all.sort()).toEqual([paid.id, again.id].sort());
    expect((await owner.driverReimbursements.get(again.id)).reference).toBeNull();
  });

  it("leases trucks to a carrier, whose papers then count for them", async () => {
    const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
    const carrier = await owner.customers.create({
      name: `Carrier ${run}`,
      dotNumber: "241572",
      carrier: { legalName: "Big Road Inway, Inc.", scac: "bgrd" },
    });
    expect(carrier.carrier).toMatchObject({ scac: "BGRD", phone: null });
    // Only what is given changes.
    const called = await owner.customers.update(carrier.id, { carrier: { phone: "555-0100" } });
    expect(called.carrier).toMatchObject({ scac: "BGRD", phone: "555-0100" });

    const [one, two] = [
      await owner.trucks.create({ unitNumber: `LA-${run}` }),
      await owner.trucks.create({ unitNumber: `LB-${run}` }),
    ];
    expect(one.leasedTo).toBeNull();
    const terms = { carrierId: carrier.id, startsOn: day(-30), truckIds: [one.id] };
    const lease = await owner.leases.create({ ...terms, number: "BCO-1" });
    expect(lease).toMatchObject({
      status: "active",
      endsOn: null,
      carrier: { id: carrier.id, legalName: "Big Road Inway, Inc.", dotNumber: "241572" },
      trucks: [{ truckId: one.id, unitNumber: one.unitNumber, addedOn: day(-30), removedOn: null }],
    });
    await expect(owner.leases.create(terms)).rejects.toMatchObject({ status: 409, code: "lease-state" });
    const both = await owner.leases.addTrucks(lease.id, { truckIds: [two.id], addedOn: day(-10) });
    expect(both.trucks.map((t) => t.truckId)).toEqual([one.id, two.id]);
    expect((await owner.trucks.get(two.id)).leasedTo).toMatchObject({ leaseId: lease.id, endsOn: null });
    const leased = await owner.trucks.list({ carrierId: carrier.id, sort: "unitNumber" });
    expect(leased.items.map((t) => t.id)).toEqual([one.id, two.id]);

    const filing = await owner.compliance.records.create({
      kind: "filing",
      type: "ucr",
      carrierId: carrier.id,
      expiresOn: day(200),
    });
    expect(filing.holder).toMatchObject({ kind: "carrier", id: carrier.id });
    const counts = async (forTruckId: string) =>
      (await owner.compliance.records.list({ forTruckId })).items.map((r) => r.id);
    expect(await counts(two.id)).toContain(filing.id);

    const entry = both.trucks[1]?.id ?? "";
    const off = await owner.leases.removeTruck(lease.id, entry, { removedOn: day(-3) });
    expect(off.trucks[1]?.removedOn).toBe(day(-3));
    expect(await counts(two.id)).not.toContain(filing.id);
    const ended = await owner.leases.update(lease.id, { endsOn: day(-2) });
    expect(ended).toMatchObject({ status: "ended", number: "BCO-1" });
    const mine: string[] = [];
    for await (const l of owner.leases.listAll({ carrierId: carrier.id, status: "ended" })) mine.push(l.id);
    expect(mine).toEqual([lease.id]);
  });

  it("takes in a toll company's file, checks it, and makes an expense of it", async () => {
    const day = new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10);
    const { tolls } = owner;
    const truck = await owner.trucks.create({ unitNumber: `TL-${run}` });
    const account = await tolls.createAccount({ name: `Bestpass ${run}`, timezone: "America/New_York" });
    const tag = await tolls.createTag({
      accountId: account.id,
      number: `00${run}`,
      vehicles: [{ truckId: truck.id }],
    });
    expect(tag.vehicles).toEqual([{ truckId: truck.id, trailerId: null, from: null, until: null }]);

    const row = (time: string, plaza: string, amount: string, device: string) =>
      [day, time, plaza, amount, device].join(",");
    const csv = [
      "Txn Dt,Txn Tm,Where,Amt,Device",
      row("08:00", "Carlisle", "12.50", run),
      row("09:30", "Bedford", "7.25", run),
      row("10:00", "Plaza 9", "30.00", `X${run}`),
    ].join("\n");
    // A column goes by its heading or its number.
    const format = {
      columns: { date: "Txn Dt", time: 2, exitPlaza: "Where", amount: "Amt", tag: "Device" },
      negative: false,
    };
    const seen = await tolls.previewImport(account.id, { csv, format });
    expect(seen).toMatchObject({ added: 3, known: 0, total: 49.75, from: day });
    expect(seen.lines[0]).toMatchObject({ amount: 12.5, exitPlaza: "Carlisle", occurredOn: day });
    expect((await tolls.listCharges({ accountId: account.id })).items).toEqual([]);

    const file = await tolls.import(account.id, { csv, format, amountDue: 49.75 });
    expect(file).toMatchObject({ added: 3, total: 49.75, amountDue: 49.75 });
    // The format is kept, and the same file again adds nothing.
    expect(await tolls.import(account.id, { csv })).toMatchObject({ added: 0, known: 3 });

    const [stray] = (await tolls.listCharges({ accountId: account.id, status: "unmatched" })).items;
    if (!stray) throw new Error("no unmatched toll");
    expect(stray).toMatchObject({ amount: 30, truckId: null, expenseId: null });
    const disputed = await tolls.updateCharge(stray.id, {
      truckId: truck.id,
      review: "disputed",
      reviewNote: "Not our tag",
    });
    expect(disputed).toMatchObject({ truckId: truck.id, matchedBy: "person", review: "disputed" });
    expect(await tolls.match({ accountId: account.id })).toMatchObject({ unmatched: 0, toCheck: 0 });

    const trial = await tolls.book({ importId: file.id, dryRun: true });
    expect(trial).toMatchObject({
      amount: 19.75,
      left: { disputed: 1 },
      groups: [{ expenseId: null, charges: 2 }],
    });
    expect(trial.groups[0]?.chargeIds).toHaveLength(2);
    await expect(tolls.book({ importId: file.id, expectedAmount: 49.75 })).rejects.toMatchObject({
      code: "toll-state",
      body: { amount: 19.75 },
    });
    const booked = await tolls.book({ importId: file.id, expectedAmount: trial.amount });
    expect(booked.groups[0]?.chargeIds).toBeNull();
    const expenseId = booked.groups[0]?.expenseId ?? "";
    expect(await owner.expenses.get(expenseId)).toMatchObject({
      category: "toll",
      amount: 19.75,
      status: "submitted",
    });
    const review = { section: "expenses", kind: "expense_to_review" } as const;
    const waiting: unknown[] = [];
    for await (const item of owner.attention.listAll(review))
      if (item.subject.id === expenseId) waiting.push(item);
    expect(waiting).toEqual([
      expect.objectContaining({
        facts: expect.objectContaining({ category: "toll", cost: 19.75, vendor: account.name }),
        related: [expect.objectContaining({ type: "truck", id: truck.id })],
        operations: expect.arrayContaining(["expenses.review"]),
      }),
    ]);
    const under: number[] = [];
    for await (const c of tolls.listChargesAll({ expenseId, limit: 1 })) under.push(c.amount);
    expect(under.sort((a, b) => a - b)).toEqual([7.25, 12.5]);
    await expect(tolls.undoImport(file.id)).rejects.toMatchObject({ status: 409, code: "toll-state" });
    await expect(owner.expenses.update(expenseId, { amount: 1 })).rejects.toMatchObject({
      code: "expense-state",
    });

    const totals = await tolls.totals({ from: day, to: day, groupBy: "truck" });
    expect(totals.groups.find((g) => g.key === truck.id)).toMatchObject({ crossings: 3, tolls: 49.75 });

    const paid = await tolls.addPayment(account.id, { paidOn: day, amount: 100 });
    const balance = async () => (await tolls.listAccounts()).items.find((a) => a.id === account.id)?.balance;
    expect(await balance()).toBe(50.25);
    await tolls.removePayment(paid.id);
    expect(await balance()).toBe(-49.75);

    // Entered as one sum before: the plazas go under it, and come off again.
    await owner.expenses.delete(expenseId);
    const sum = await owner.expenses.create({
      category: "toll",
      amount: 19.75,
      paidBy: "company",
      incurredOn: day,
      truckId: truck.id,
    });
    await expect(tolls.book({ importId: file.id })).rejects.toMatchObject({
      code: "toll-state",
      body: { expenseIds: [sum.id] },
    });
    const again = await tolls.book({ importId: file.id, dryRun: true });
    expect(again.groups).toMatchObject([{ perhapsEntered: [sum.id] }]);
    const chargeIds = again.groups[0]?.chargeIds ?? [];
    expect(await tolls.putUnderExpense(sum.id, { chargeIds })).toEqual({
      expenseId: sum.id,
      charges: 2,
      amount: 19.75,
    });
    await tolls.takeOffExpense(sum.id);
    expect((await tolls.listCharges({ expenseId: sum.id })).items).toEqual([]);
  });

  it("says how the company did, beside the days before", async () => {
    // Over at the company too, wherever it is.
    const day = new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10);
    const truck = await owner.trucks.create({ unitNumber: `PF-${run}` });
    const spent = async () => (await owner.performance.get({ from: day, to: day })).current.spending;
    const before = (await spent())?.total ?? Number.NaN;
    const expense = await owner.expenses.create({
      category: "toll",
      amount: 12.5,
      paidBy: "company",
      incurredOn: day,
      // Without a truck, a second run would take it for that run's tolls entered already.
      truckId: truck.id,
    });
    await owner.expenses.review(expense.id, { decision: "approve", waiveDocuments: { reason: "None came" } });
    expect((await spent())?.total).toBe(before + 12.5);

    const month = await owner.performance.get();
    expect(month.series).toHaveLength(4);
    expect(month.previous.to < month.current.from).toBe(true);
    expect(month.current.work).toMatchObject({
      trips: expect.any(Number),
      pickups: { of: expect.any(Number) },
    });
    expect(month.current.revenue?.total).toEqual(expect.any(Number));
    expect(month.customers).toBeInstanceOf(Array);
    expect(month.trucks?.find((t) => t.id === truck.id)).toMatchObject({ unitNumber: `PF-${run}`, trips: 0 });
    await expect(owner.performance.get({ from: "2026-02-01", to: "2026-01-01" })).rejects.toMatchObject({
      status: 400,
    });
  });

  it("puts drivers and trucks in a fleet, and finds them by it", async () => {
    const fleet = await owner.fleets.create({ name: `Regional ${run}` });
    const driver = await owner.drivers.create({ name: `Fleet ${run}`, fleetId: fleet.id });
    const truck = await owner.trucks.create({ unitNumber: `F-${run}` });
    expect(truck.fleetId).toBeNull();
    expect(await owner.fleets.addMembers(fleet.id, { truckIds: [truck.id] })).toEqual({
      drivers: 0,
      trucks: 1,
      trailers: 0,
    });
    expect(await owner.fleets.get(fleet.id)).toMatchObject({ drivers: 1, trucks: 1, trailers: 0 });
    expect((await owner.trucks.list({ fleetId: fleet.id })).items.map((t) => t.id)).toEqual([truck.id]);
    expect((await owner.drivers.list({ fleetId: fleet.id })).items.map((d) => d.id)).toEqual([driver.id]);
    expect((await owner.trailers.list({ fleetId: fleet.id })).items).toEqual([]);
    expect((await owner.trips.list({ fleetId: fleet.id })).items).toEqual([]);

    await expect(owner.fleets.update(fleet.id, { archived: true })).rejects.toMatchObject({
      status: 409,
      code: "fleet-in-use",
    });
    await owner.trucks.update(truck.id, { fleetId: null });
    await owner.drivers.update(driver.id, { fleetId: null });
    expect((await owner.fleets.update(fleet.id, { archived: true })).archived).toBe(true);
    await expect(owner.trucks.update(truck.id, { fleetId: fleet.id })).rejects.toMatchObject({
      status: 409,
      code: "fleet-unavailable",
    });
  });

  it("puts drivers on a pay plan, and shows beforehand what it changes", async () => {
    // The company's first plan moves it from paying by terminal, for good.
    const standard = (await owner.payPlans.list()).items.find((p) => p.isDefault);
    const company = standard ?? (await owner.payPlans.create({ name: `Standard ${run}`, isDefault: true }));
    const driver = await owner.drivers.create({ name: `Planned ${run}` });
    expect(await owner.drivers.pay(driver.id)).toMatchObject({
      payPlan: { id: company.id, chosenBy: "company" },
    });
    const plan = await owner.payPlans.create({
      name: `Regional pay ${run}`,
      payRates: { payMethod: "per_mile", loadedRatePerMile: 0.6 },
      paySchedule: { frequency: "monthly", payDayOffsetDays: 5 },
    });
    expect(plan).toMatchObject({ isDefault: false, drivers: 0, hasMinimumPay: false, hasPerDiem: false });

    const seen = await owner.payPlans.preview({ driverIds: [driver.id], payPlanId: plan.id });
    expect(seen.drivers).toMatchObject([
      { driverId: driver.id, after: { payPlan: { id: plan.id, chosenBy: "driver" } } },
    ]);
    expect(seen.drivers[0]?.changed).toContain("payRates");
    expect((await owner.drivers.get(driver.id)).payPlanId).toBeNull();

    await owner.drivers.update(driver.id, { payPlanId: plan.id });
    expect(await owner.drivers.pay(driver.id)).toMatchObject({
      payPlan: { id: plan.id, name: plan.name, chosenBy: "driver" },
      payRates: { loadedRatePerMile: 0.6 },
      rateSources: { loadedRatePerMile: "plan", hourlyRate: null },
      paySchedule: { frequency: "monthly" },
    });
    expect((await owner.drivers.list({ payPlanId: plan.id })).items.map((d) => d.id)).toEqual([driver.id]);

    const { own } = await owner.payPlans.minimumPay.put(plan.id, { basis: "pay", amount: 500 });
    expect(own).toMatchObject({ basis: "pay", amount: 500 });
    expect((await owner.drivers.minimumPay.get(driver.id)).effective).toMatchObject({ from: "plan" });
    // Null in a preview: as if the plan had none.
    const without = await owner.payPlans.preview({ planId: plan.id, minimumPay: null });
    expect(without.drivers).toMatchObject([
      { changed: ["minimumPay"], before: { minimumPay: { amount: 500 } }, after: { minimumPay: null } },
    ]);
    expect((await owner.payPlans.minimumPay.get(plan.id)).own).toEqual(own);
    expect((await owner.payPlans.minimumPay.delete(plan.id)).own).toBeNull();
    const perDiem = await owner.payPlans.perDiem.put(plan.id, { method: "per_day", dailyAmount: 60 });
    expect(perDiem.own).toMatchObject({ method: "per_day", dailyAmount: 60 });
    expect(await owner.payPlans.get(plan.id)).toMatchObject({ drivers: 1, hasPerDiem: true });

    await expect(owner.payPlans.update(plan.id, { archived: true })).rejects.toMatchObject({
      status: 409,
      code: "pay-plan-in-use",
    });
    await owner.drivers.update(driver.id, { payPlanId: null });
    expect((await owner.payPlans.update(plan.id, { archived: true })).archived).toBe(true);
    await expect(owner.drivers.update(driver.id, { payPlanId: plan.id })).rejects.toMatchObject({
      status: 409,
      code: "pay-plan-unavailable",
    });
    expect((await owner.payPlans.moveFromTerminals()).moved).toBe(false);
  });

  it("opens a list by page number, with the total", async () => {
    const terminal = await owner.terminals.create({ name: `Pages ${run}`, timezone: "America/Chicago" });
    const ids: string[] = [];
    for (const n of [1, 2, 3, 4, 5]) {
      const truck = await owner.trucks.create({ unitNumber: `P${n}-${run}`, terminalId: terminal.id });
      ids.push(truck.id);
    }
    const query = { terminalId: terminal.id, limit: 2 };
    const third = await owner.trucks.list({ ...query, offset: 4, total: "true" });
    expect(third.total).toBe(5);
    const second = await owner.trucks.list({ ...query, offset: 2 });
    expect(second.total).toBeUndefined();
    const all: string[] = [];
    for await (const truck of owner.trucks.listAll(query)) all.push(truck.id);
    expect([...all].sort()).toEqual([...ids].sort());
    expect([...second.items, ...third.items].map((t) => t.id)).toEqual(all.slice(2));

    // From an offset to the end: the pager drops the offset once it has a cursor.
    const rest: string[] = [];
    const from = { query: { ...query, offset: 1 } };
    for await (const truck of owner.transport.paginate("trucks.list", from)) rest.push(truck.id);
    expect(rest).toEqual(all.slice(1));
  });

  it("sorts a list by a field, page after page", async () => {
    const terminal = await owner.terminals.create({ name: `Sorted ${run}`, timezone: "America/Chicago" });
    for (const n of [10, 9, 100])
      await owner.trucks.create({ unitNumber: `${n}-${run}`, terminalId: terminal.id });
    const query = { terminalId: terminal.id, limit: 1 };
    const units = async (sort: "unitNumber" | "-unitNumber") => {
      const found: string[] = [];
      for await (const truck of owner.trucks.listAll({ ...query, sort })) found.push(truck.unitNumber);
      return found;
    };
    const inOrder = [`9-${run}`, `10-${run}`, `100-${run}`];
    expect(await units("unitNumber")).toEqual(inOrder);
    expect(await units("-unitNumber")).toEqual([...inOrder].reverse());

    const page = await owner.trucks.list({ ...query, sort: "unitNumber", offset: 1, total: "true" });
    expect(page).toMatchObject({ sort: "unitNumber", total: 3, items: [{ unitNumber: `10-${run}` }] });
    expect((await owner.trucks.list(query)).sort).toBeUndefined();
    const cursor = page.nextCursor ?? "";
    await expect(owner.trucks.list({ ...query, cursor, sort: "-unitNumber" })).rejects.toMatchObject({
      status: 400,
      code: "invalid-cursor",
    });
  });

  it("sets and clears the company's time zone", async () => {
    const before = await owner.settings.timeZone.get();
    try {
      const timeZone = "America/Denver";
      expect(await owner.settings.timeZone.put({ timeZone })).toEqual({
        timeZone,
        effectiveTimeZone: timeZone,
        source: "company",
      });
    } finally {
      expect(await owner.settings.timeZone.put({ timeZone: before.timeZone })).toEqual(before);
    }
  });

  it("uploads a document and reads its page back; sets the logo", async () => {
    const doc = await owner.documents.create({
      metadata: { type: "other", title: `Upload ${run}` },
      pages: [{ data: PNG, filename: "page.png", contentType: "image/png" }],
    });
    const page = await owner.documents.pageContent(doc.id, 1);
    expect(page.headers.get("content-type")).toBe("image/png");
    expect(downloadName(page)).toBeTruthy();
    expect(Buffer.from(await page.arrayBuffer()).equals(PNG)).toBe(true);
    await owner.brand.logoSet(new Blob([PNG], { type: "image/png" }));
    await owner.brand.logoRemove();
  });

  it("says what documents are about, and finds the ones nobody has filed", async () => {
    const truck = await owner.trucks.create({ unitNumber: `DOC-${run}` });
    const upload = (title: string, more: object = {}) =>
      owner.documents.create({
        metadata: { type: "other", title: `${title} ${run}`, ...more },
        pages: [{ data: PNG, filename: `scan-${run}.png`, contentType: "image/png" }],
      });
    const loose = await upload("B loose");
    const filed = await upload("A filed", {
      links: [{ kind: "truck", id: truck.id }],
      audience: [{ kind: "truck", id: truck.id }],
    });
    expect(loose).toMatchObject({ about: [], aboutHidden: 0, uploadedByName: expect.any(String) });
    expect(filed.about).toEqual([{ kind: "truck", id: truck.id, name: truck.unitNumber, parentId: null }]);
    expect(filed.audience).toEqual([{ kind: "truck", id: truck.id, name: truck.unitNumber }]);

    // Found by the file's name.
    const find = async (query: object) =>
      (await owner.documents.list({ q: `scan-${run}`, ...query })).items.map((d) => d.id);
    expect(await find({ sort: "title" })).toEqual([filed.id, loose.id]);
    expect(await find({ sort: "-title" })).toEqual([loose.id, filed.id]);
    expect(await find({ linked: "false" })).toEqual([loose.id]);
    expect(await find({ shared: "true" })).toEqual([filed.id]);
    // An audience can be sent back as it was read, names and all.
    const same = await owner.documents.update(filed.id, { audience: filed.audience });
    expect(same.audience).toEqual(filed.audience);
  });

  it("takes the company's records and files out", async () => {
    expect((await owner.me.get()).company).toEqual({ status: "active", closing: null, accountUrl: null });
    const plan = await owner.export.get();
    const zipped = async (res: Response) =>
      Buffer.from(await res.arrayBuffer())
        .subarray(0, 2)
        .toString();
    const records = await owner.export.records();
    expect(downloadName(records)).toBe(plan.records.filename);
    expect(await zipped(records)).toBe("PK");
    const part = new URL(plan.files[0]?.url ?? "", baseUrl).searchParams;
    const range = { from: part.get("from") ?? "", through: part.get("through") ?? "" };
    expect(await zipped(await owner.export.files(range))).toBe("PK");
    expect((await owner.export.get()).downloads.map((d) => d.part)).toEqual(
      expect.arrayContaining(["files", "records"]),
    );
  });

  it("lists events newest first, with the program that made each change", async () => {
    const { id: entityId } = await owner.customers.create({ name: `Watched ${run}` });
    await owner.customers.update(entityId, { name: `Watched twice ${run}` });
    const seen = async (order: "oldest" | "newest") => {
      const types: string[] = [];
      for await (const e of owner.events.listAll({ entityKind: "customer", entityId, order, limit: 1 })) {
        expect(e).toMatchObject(byOwner);
        types.push(e.type);
      }
      return types;
    };
    expect(await seen("newest")).toEqual(["customer.updated", "customer.created"]);
    expect(await seen("oldest")).toEqual(["customer.created", "customer.updated"]);
    const { nextCursor } = await owner.events.list({ order: "newest", limit: 1 });
    await expect(owner.events.list({ cursor: nextCursor ?? "" })).rejects.toMatchObject({ status: 400 });
  });

  it("streams events as they happen, and resumes where it stopped", async () => {
    const stop = AbortSignal.timeout(20_000);
    const name = (n: number) => `Streamed ${run} ${n}`;
    let opened: () => void = () => {};
    const open = new Promise<void>((resolve) => {
      opened = resolve;
    });
    const stream = owner.events.stream(
      { entityKind: "customer" },
      { signal: stop, onStatus: (s) => s === "open" && opened() },
    );
    const first = stream.next();
    await open;
    const one = await owner.customers.create({ name: name(1) });
    const got = (await first).value as StreamEvent;
    expect(got).toMatchObject(byOwner);
    expect(got).toMatchObject({ entityKind: "customer", entityId: one.id });
    expect(got.type).toMatch(/^customer\./);
    await stream.return?.();
    const two = await owner.customers.create({ name: name(2) });
    for await (const e of owner.events.stream(
      { entityKind: "customer" },
      { signal: stop, lastEventId: got.id },
    )) {
      expect(e.entityId).toBe(two.id);
      const listed = await owner.events.list({ entityId: two.id });
      expect(listed.items[0]).toMatchObject(e);
      break;
    }
  });

  it("lets a listed web origin read what the app needs", async () => {
    const res = await fetch(`${baseUrl}/v1/system/version`, { headers: { origin: "http://localhost:5173" } });
    expect(res.headers.get("access-control-allow-origin")).toBe("http://localhost:5173");
    expect(res.headers.get("access-control-expose-headers")).toContain("Content-Disposition");
  });
});

describe("machines", () => {
  it("a truck device reports positions; a service account reads them", async () => {
    truckId = (await owner.trucks.create({ unitNumber: `T-${run}` })).id;
    const { device, secret } = await owner.devices.enrol({ truckId, name: "Tablet" });
    const tablet = createClient({
      baseUrl,
      auth: deviceCredential({ baseUrl, deviceId: device.id, secret }),
    });
    expect((await tablet.me.get()).truck?.id).toBe(truckId);
    const batch = {
      positions: [{ recordedAt: new Date(Date.now() - 60_000).toISOString(), lat: 41.9, lng: -87.6 }],
    };
    expect(await tablet.positions.send(batch)).toEqual({ accepted: 1, duplicates: 0 });
    expect(await tablet.positions.send(batch)).toEqual({ accepted: 0, duplicates: 1 });

    // What a driver needs at a stop, and nothing meant for the office.
    const place = await owner.facilities.create({
      name: `Dock ${run}`,
      address: { line1: "1 Main St", city: "Memphis", state: "TN", postalCode: "38103" },
      lat: 35.125,
      lng: -90,
      timezone: "America/Chicago",
      notes: "Slow payer",
      driverInstructions: "Gate 4, then dock 12",
      contacts: [
        { name: "Guard", role: "Gate", phone: "+19015550100", email: "guard@example.com", forDrivers: true },
        { name: "Billing", phone: "+19015550199" },
      ],
    });
    const driver = await owner.drivers.create({ name: `Cab ${run}` });
    await owner.trucks.setRoster(truckId, { driverIds: [driver.id] });
    const before = await owner.trips.create({
      truckId,
      driverId: driver.id,
      stops: [{ kind: "waypoint", facilityId: place.id }],
    });
    const { id: tripId } = await owner.trips.create({
      truckId,
      driverId: driver.id,
      previousTripId: before.id,
      stops: [{ kind: "waypoint", facilityId: place.id }],
    });
    await owner.trips.dispatch(tripId);
    const changed = async (notes: string) => {
      await owner.trips.update(tripId, { notes });
      const { items } = await tablet.me.tripChanges();
      expect(items).toMatchObject([{ tripId, driver: { id: driver.id }, what: "changed" }]);
      return items[0] as (typeof items)[number];
    };
    const shown = await tablet.trips.get(tripId);
    expect(shown.stops?.[0]?.facility).toEqual({
      id: place.id,
      name: `Dock ${run}`,
      city: "Memphis",
      state: "TN",
      address: {
        line1: "1 Main St",
        line2: null,
        city: "Memphis",
        state: "TN",
        postalCode: "38103",
        country: "US",
      },
      lat: 35.125,
      lng: -90,
      driverInstructions: "Gate 4, then dock 12",
      contacts: [{ name: "Guard", role: "Gate", phone: "+19015550100" }],
    });
    expect(shown.origin).toMatchObject({
      facility: { id: place.id, name: `Dock ${run}`, city: "Memphis", state: "TN" },
      departedAt: null,
    });

    // Nobody has entered hours for this driver.
    expect((await tablet.hos.available()).items).toMatchObject([
      { driver: { id: driver.id }, entered: null, now: null, unusable: "none" },
    ]);
    // A rest that is sent again after the driver worked counts from asOf only.
    const { id: driverId } = await owner.drivers.create({ name: `Rested ${run}` });
    const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
    const clocks = { driverId, driveMinutes: 300, windowMinutes: 400, cycleMinutes: 2000 };
    const rest = { ...clocks, status: "off_duty", restingSince: ago(12) } as const;
    expect((await owner.hos.hours.create({ ...rest, asOf: ago(11) })).restBroken).toBe(false);
    await owner.hos.hours.create({ ...clocks, status: "driving", asOf: ago(5) });
    const repeated = { ...rest, driveMinutes: 100, cycleMinutes: 1800, asOf: ago(1) };
    expect((await owner.hos.hours.create(repeated)).restBroken).toBe(true);
    let rested: boolean | undefined;
    for await (const one of owner.hos.availableAll()) if (one.driver.id === driverId) rested = one.restBroken;
    expect(rested).toBe(true);
    const stopId = shown.stops?.[0]?.id ?? "";
    const hazard = {
      topic: "hazard",
      text: "Low wire over the exit",
      place: { lat: 35.125, lng: -90 },
    } as const;
    const tip = await tablet.trips.leaveTip(tripId, stopId, hazard);
    expect(tip).toMatchObject({ ...hazard, facilityId: place.id, source: "crew", mine: true });
    // Only the office is told who and whether it needs a look.
    expect(tip).not.toHaveProperty("needsReview");
    const review: string[] = [];
    for await (const t of owner.facilityTips.listAll({ facilityId: place.id, needsReview: "true" }))
      review.push(t.id);
    expect(review).toEqual([tip.id]);
    const checked = await owner.facilityTips.update(tip.id, { checked: true });
    expect(checked).toMatchObject({ needsReview: false, tripId, status: "current" });
    const voted = await owner.trips.voteOnTip(tripId, stopId, tip.id, { verdict: "outdated", note: "Moved" });
    expect(voted).toMatchObject({ status: "disputed", reports: 1, doubts: ["reported"], myVote: "outdated" });
    const { items } = await tablet.trips.tips(tripId);
    expect(items).toMatchObject([{ facilityId: place.id, stopIds: [stopId], tips: [{ id: tip.id }] }]);

    // The driver is told what changed since dispatch until they, or the office for them, say they know.
    const { version, changes } = await changed("Call at the gate");
    expect(changes).toMatchObject([{ what: "trip_notes", was: null, now: { text: "Call at the gate" } }]);
    expect((await owner.trips.get(tripId)).planVersion).toBe(version);
    const confirm = { version, driverId: driver.id };
    expect((await tablet.me.confirmTrip(tripId, confirm)).items).toEqual([]);
    expect((await tablet.me.confirmTrip(tripId, confirm)).items).toEqual([]);
    const again = await changed("Call from the road");
    const told = await owner.trips.confirmFor(tripId, driver.id, { version: again.version });
    expect(told.confirmations).toMatchObject([
      { driver: { id: driver.id }, onTrip: true, waiting: null, confirmed: { via: "office" } },
    ]);
    await owner.trips.updateStop(tripId, stopId, { appointmentStart: "2027-01-04T15:00:00Z" });
    const booked = (await tablet.me.tripChanges()).items[0];
    expect(booked?.changes).toMatchObject([
      { stopId, stopType: "waypoint", now: { start: expect.any(String), timezone: "America/Chicago" } },
    ]);
    await owner.trips.confirmFor(tripId, driver.id, { version: booked?.version ?? 0 });
    // One is left for the Kotlin tests to confirm.
    await changed("Text on arrival");

    const service = await owner.idp.clients.create({
      kind: "service",
      name: `Reports ${run}`,
      scopes: [
        "olliefms:positions:read",
        "olliefms:assets:read",
        "olliefms:events:read",
        "olliefms:customers:read",
        "olliefms:blobs:read",
        "olliefms:blobs:write",
        "olliefms:company:import",
        "olliefms:expenses:read",
        "olliefms:trips:read",
        "olliefms:stops:read",
        "olliefms:revenue-settlements:read",
        "olliefms:driver-settlements:read",
      ],
      allowPrivileged: true,
    });
    const clientSecret = service.clientSecret ?? "";
    const reports = createClient({
      baseUrl,
      auth: clientCredentials({
        server: baseUrl,
        clientId: service.client.clientId,
        clientSecret,
      }),
    });
    const latest = await reports.positions.latest({ truckId });
    expect(latest.items[0]?.position.lat).toBe(41.9);
    expect(latest.items[0]?.near).toMatch(/, [A-Z]{2}$/);
    await expect(reports.loads.list()).rejects.toMatchObject({ code: "insufficient_scope" });

    // A second tablet, paired with a code: it starts with no credential at all.
    const cabId = (await owner.trucks.create({ unitNumber: `C-${run}` })).id;
    const made = await owner.devices.createPairingCode({ truckId: cabId, name: "Cab" });
    expect(made.link).toContain(encodeURIComponent(made.code));
    const paired = await createClient({ baseUrl }).devices.pair({ code: made.code });
    expect(paired.truck).toEqual({ id: cabId, unitNumber: `C-${run}` });
    expect(await owner.devices.getPairingCode(made.pairing.id)).toMatchObject({
      status: "used",
      deviceId: paired.device.id,
    });
    await expect(createClient({ baseUrl }).devices.pair({ code: made.code })).rejects.toMatchObject({
      status: 401,
    });
    const cab = createClient({
      baseUrl,
      auth: deviceCredential({ baseUrl, deviceId: paired.device.id, secret: paired.secret }),
    });
    expect((await cab.me.get()).tablet).toMatchObject({ trip: true, hours: true });
    // Told as something it shows changes: every version as the stream opens, then again when one differs.
    const live = cab.me.changesStream({ signal: AbortSignal.timeout(20_000) });
    const opened = (await live.next()).value;
    expect(opened).toEqual(await cab.me.changes());
    const seated = await owner.drivers.create({ name: `Seated ${run}` });
    await owner.trucks.setRoster(cabId, { driverIds: [seated.id] });
    const next = (await live.next()).value;
    expect(next?.crew).not.toBe(opened?.crew);
    expect(next?.brand).toBe(opened?.brand);
    await live.return?.();
    const mainColor = "#1f5fbf";
    const { displayName } = await owner.brand.get();
    await owner.brand.update({ displayName: `Company ${run}`, mainColor, menuColor: null });
    // What a sign-in page shows: it needs no credential.
    expect((await createClient({ baseUrl }).brand.shown()).brand).toMatchObject({
      name: `Company ${run}`,
      mainColor,
    });
    expect(await cab.me.get()).toMatchObject({
      roster: [{ name: `Seated ${run}` }],
      brand: { mainColor },
    });
    // Trying colors out changes nothing; saving a pair gives every app the palette shown.
    const tried = await owner.brand.palettes({ mainColor });
    const scheme = tried.schemes.find((one) => one.menuColor !== null);
    if (!scheme?.menuColor) throw new Error("no menu color was suggested");
    expect((await owner.brand.get()).menuColor).toBeNull();
    const { menuColor } = scheme;
    await owner.brand.update({ menuColor });
    const painted = { mainColor, menuColor, palette: scheme.palette };
    expect((await cab.me.get()).brand).toMatchObject(painted);
    expect((await createClient({ baseUrl }).brand.shown()).brand).toMatchObject(painted);
    expect(await owner.brand.update({ displayName, mainColor: null })).toMatchObject({
      mainColor: null,
      menuColor: null,
      palette: null,
    });
    // Left on for the Kotlin test, which reads them as a tablet.
    await owner.brand.update({ mainColor, menuColor });
    // A theme of the company's own: its files go up with it, and come back as paths anyone may read.
    const theme = {
      format: 1,
      name: `Theme ${run}`,
      brand: { logo: "logo.png" },
      density: "compact",
    } as const;
    const saved = await owner.brand.themeSet({ theme, files: { "logo.png": PNG.toString("base64") } });
    expect(saved).toMatchObject({ available: true, theme: { name: theme.name, density: "compact" } });
    expect((await createClient({ baseUrl }).brand.shown()).theme).toEqual(saved.theme);
    const logo = await fetch(new URL(saved.theme?.brand?.logo ?? "", baseUrl));
    expect(logo.headers.get("content-type")).toBe("image/png");
    await owner.brand.themeRemove();
    expect((await owner.brand.theme()).theme).toBeNull();
    // Whoever runs the server has set up no menu of the company's own.
    expect(await owner.settings.chrome.get()).toEqual({ chrome: null });
    expect((await createClient({ baseUrl }).brand.shown()).chrome).toBeNull();
    await expect(owner.settings.chrome.update({ on: true })).rejects.toMatchObject({
      status: 409,
      code: "no-chrome",
    });
    // Left on too, for the same reason.
    await owner.brand.themeSet({ theme: { format: 1, name: theme.name, radius: 4 } });
    await cab.me.reportHealth({ appVersion: "1.0.0", batteryPercent: 80, onPower: true });
    const office = await owner.devices.get(paired.device.id);
    expect(office.health).toMatchObject({ appVersion: "1.0.0", batteryPercent: 80, onPower: true });
    expect(office.lastSeenAt).not.toBeNull();
    await expect(owner.me.changes()).rejects.toMatchObject({ status: 403 });
    await owner.trucks.updateTabletSettings(cabId, { hours: false });
    expect((await cab.me.get()).tablet).toMatchObject({ trip: true, hours: false });
    await expect(cab.hos.available()).rejects.toMatchObject({
      status: 403,
      code: "tablet-feature-off",
      body: { features: ["hours"] },
    });
    // Null follows the company again.
    expect((await owner.trucks.updateTabletSettings(cabId, { hours: null })).own).toEqual({});

    // A trip not dispatched yet follows what the tablet hooks, unless told to keep its own.
    const { id: following } = await owner.trips.create({ truckId: cabId, stops: [] });
    const { id: kept } = await owner.trips.create({ truckId: cabId, trailersFollowTruck: false, stops: [] });
    const trailer = await owner.trailers.create({ unitNumber: `V-${run}`, type: "dry_van" });
    await cab.me.hookTrailers({ trailers: [{ trailerId: trailer.id }] });
    const pulls = async (id: string) => {
      const { trailersFollowTruck, trailers } = await owner.trips.get(id);
      return { trailersFollowTruck, trailers: trailers?.map((t) => t.id) };
    };
    expect(await pulls(following)).toEqual({ trailersFollowTruck: true, trailers: [trailer.id] });
    expect(await pulls(kept)).toEqual({ trailersFollowTruck: false, trailers: [] });
    await cab.me.hookTrailers({ trailers: [] });
    expect((await pulls(following)).trailers).toEqual([]);

    // A driver signs an inspection on the tablet, and the next review waits for the office.
    await owner.maintenance.inspections.updateChecklist({
      truck: [{ label: "Load straps", category: "other" }],
    });
    await owner.trucks.updateTabletSettings(cabId, { inspections: true });
    const form = await cab.me.inspectionForm();
    expect(form.units).toMatchObject([{ kind: "truck", id: cabId, openDefects: [] }]);
    const asked = form.items.truck;
    expect(asked.at(-1)).toMatchObject({ label: "Load straps", required: false });
    const itemKey = asked.find((i) => i.required)?.key ?? "";
    const report: components["schemas"]["InspectionSubmission"] = {
      submissionId: crypto.randomUUID(),
      kind: "post_trip",
      truckId: cabId,
      inspectedAt: new Date().toISOString(),
      signedName: `Seated ${run}`,
      driverId: seated.id,
      truck: {
        items: asked.map(({ key }) => ({ key, result: key === itemKey ? "defect" : "ok" })),
        defects: [{ itemKey, description: "Worn through" }],
      },
    };
    const signed = await cab.me.submitInspection(report);
    expect(signed).toMatchObject({
      signature: { driverId: seated.id, viaTablet: true, statement: form.statements.post_trip },
      units: [{ unitId: cabId, condition: "defects", awaitsReview: true }],
    });
    // Sent again with another key, it is saved once.
    expect((await cab.me.submitInspection(report)).id).toBe(signed.id);
    expect((await cab.me.inspections()).items.map((r) => r.id)).toEqual([signed.id]);
    expect((await owner.maintenance.inspections.get(signed.id)).units).toEqual(signed.units);
    const found = await owner.maintenance.inspections.list({ truckId: cabId, withDefects: "true" });
    expect(found.items.map((r) => r.id)).toEqual([signed.id]);
    const waiting = async (awaitsReview: "true" | "false") =>
      (await owner.maintenance.inspections.list({ truckId: cabId, awaitsReview })).items.map((r) => r.id);
    expect(await waiting("true")).toEqual([signed.id]);
    expect(await waiting("false")).toEqual([]);
    for (const pdf of [
      await cab.me.inspectionPdf(signed.id),
      await owner.maintenance.inspections.pdf(signed.id),
    ])
      expect(new TextDecoder().decode((await pdf.arrayBuffer()).slice(0, 5))).toBe("%PDF-");
    expect((await cab.me.inspectionForm()).toReview.map((r) => r.id)).toEqual([signed.id]);
    // The office is told, soon after. Waited for, so that nobody made later is told too.
    const news = async () => (await owner.notifications.list({ order: "newest", limit: 5 })).items;
    await expect
      .poll(async () => (await news()).map((n) => n.payload.inspectionId), { timeout: 10_000 })
      .toContain(signed.id);

    // The crew sees whom the truck runs under.
    const carrier = await owner.customers.create({ name: `Runs under ${run}`, mcNumber: "123456" });
    const startsOn = new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10);
    const lease = await owner.leases.create({ carrierId: carrier.id, startsOn, truckIds: [cabId] });
    const book = await cab.me.permitBook();
    expect(book.lease).toMatchObject({ id: lease.id, carrier: { mcNumber: "123456" }, documents: [] });
    expect(book.missing.map((m) => m.kind)).toContain("lease");

    // For the Kotlin tests to use: it works once, for 15 minutes.
    const { code: pairingCode } = await owner.devices.createPairingCode({ truckId: cabId, name: "Kotlin" });

    // One that only records expenses is answered with what it wrote, less what the server filled in.
    const recorder = await owner.idp.clients.create({
      kind: "service",
      name: `Recorder ${run}`,
      scopes: ["olliefms:expenses:write"],
      allowPrivileged: true,
    });
    const writer = { writerId: recorder.client.clientId, writerSecret: recorder.clientSecret ?? "" };
    const recorded = await createClient({
      baseUrl,
      auth: clientCredentials({
        server: baseUrl,
        clientId: writer.writerId,
        clientSecret: writer.writerSecret,
      }),
    }).expenses.create({ category: "wash", amount: 30, paidBy: "company", truckId });
    expect(recorded).toMatchObject({ category: "wash", amount: 30, status: "submitted" });
    for (const hidden of ["chargeTo", "truckId", "trailerId", "tripId", "payEffect", "reimbursement"])
      expect(recorded).not.toHaveProperty(hidden);
    expect((await owner.expenses.get(recorded.id)).truckId).toBe(truckId);

    writeFileSync(
      new URL(".state.json", import.meta.url),
      JSON.stringify({
        baseUrl,
        truckId,
        tripId,
        deviceId: device.id,
        deviceSecret: secret,
        cabId,
        pairingCode,
        clientId: service.client.clientId,
        clientSecret,
        ...writer,
      }),
    );
  });
});

describe("somebody else", () => {
  it("hears about their expense, marks it read, and is signed out by the owner", async () => {
    const [username, password] = [`dispatcher-${run}`, "sdk-integration-dispatcher"];
    const user = await owner.idp.users.create({ username, password, roles: ["dispatcher"] });
    const asked = await createAuthorizationRequest({ ...web, redirectUri: "http://localhost:5173/callback" });
    const callbackUrl = await signIn(asked.url, username, password);
    const auth = refreshingToken({
      ...web,
      store: memoryTokenStore(await completeAuthorization({ ...web, request: asked, callbackUrl })),
    });
    const theirs = createClient({ baseUrl, auth });
    expect((await theirs.me.get()).kind).toBe("user");

    const truck = await owner.trucks.create({ unitNumber: `DX-${run}` });
    const { id } = await theirs.expenses.create({
      category: "toll",
      amount: 12.5,
      paidBy: "company",
      truckId: truck.id,
    });
    await owner.expenses.review(id, {
      decision: "reject",
      note: "No receipt",
      waiveDocuments: { reason: "None came" },
    });
    const again = await theirs.expenses.resubmit(id, { note: "Lost it" });
    expect(again).toMatchObject({
      status: "submitted",
      resubmission: { note: "Lost it", rejectionNote: "No receipt" },
    });
    await owner.expenses.review(id, { decision: "approve" });
    // They are written just after the answer to the write that caused them.
    const list = async () => (await theirs.notifications.list({ order: "newest" })).items;
    await expect
      .poll(async () => (await list()).map((n) => n.title), { timeout: 10_000 })
      .toEqual(["Expense approved: toll", "Expense rejected: toll"]);
    const items = await list();
    expect(items[0]).toMatchObject({ path: `/expenses/${id}`, urgency: "normal", readAt: null });
    const [newest, oldest] = items.map((n) => n.id) as [number, number];
    expect(await theirs.notifications.markAllRead({ upTo: oldest })).toEqual({ marked: 1 });
    expect(await theirs.notifications.markAllRead({ upTo: newest })).toEqual({ marked: 1 });
    expect(await theirs.notifications.markAllRead({ upTo: newest })).toEqual({ marked: 0 });

    const before = await owner.idp.users.get(user.id);
    expect(before.signIns).toBeGreaterThan(0);
    expect(before.lastSeenAt).not.toBeNull();

    const { user: after, revoked } = await owner.idp.users.signOut(user.id);
    expect(after.id).toBe(user.id);
    expect(revoked.sessions + revoked.refreshTokens).toBeGreaterThan(0);
    expect((await owner.idp.users.get(user.id)).signIns).toBe(0);
    auth.invalidate?.(await auth.getToken());
    await expect(auth.getToken()).rejects.toMatchObject({ signedOut: true, code: "invalid_grant" });
  });
});

describe("features a company switches off", () => {
  it("refuses what is added to one, and still shows it", async () => {
    expect((await owner.me.get()).features.sort()).toEqual([...FEATURES]);
    try {
      const { features } = await owner.settings.features.update({
        expenses: false,
        ifta: false,
        carrier_statements: false,
      });
      expect(features.filter((f) => !f.on).map((f) => f.name)).toEqual([
        "carrier_statements",
        "expenses",
        "ifta",
      ]);
      const me = await owner.me.get();
      expect(featureOn(me, "expenses.list")).toBe(false);
      expect(can(me, "expenses.create")).toBe(false);
      await expect(
        owner.expenses.create({ category: "toll", amount: 1, paidBy: "company" }),
      ).rejects.toMatchObject({ status: 403, code: "feature-off", body: { feature: "expenses" } });
      expect(can(me, "expenses.list", "expenses.void", "loads.create")).toBe(true);
      expect((await owner.expenses.list()).items.length).toBeGreaterThan(0);
      await expect(owner.settings.features.update({ ifta: true })).rejects.toMatchObject({
        code: "feature-needed",
      });
    } finally {
      await owner.settings.features.update({ expenses: true, ifta: true, carrier_statements: true });
    }
    expect(can(await owner.me.get(), "expenses.create")).toBe(true);
  });
});

describe("moving in from v2", () => {
  // This company has records of its own, so a trial run is refused; a whole move needs a fresh server.
  it("takes the parts it was told of, and says how a trial run ended", async () => {
    const data = new TextEncoder().encode(`%PDF-1.4 ${run}`);
    const sha256 = createHash("sha256").update(data).digest("hex");
    const manifest = {
      format: "olliefms-v2-export" as const,
      version: 1 as const,
      tables: {},
      files: [{ sha256, size: data.length }],
    };
    const { upload } = await owner.v2Import.start(manifest);
    expect(upload).toMatchObject({ complete: false, missing: [sha256] });
    await expect(owner.v2Import.try({})).rejects.toMatchObject({ code: "upload-incomplete" });
    const part = { data, contentType: "application/octet-stream" };
    await expect(
      owner.v2Import.sendPart(sha256, { ...part, data: new Uint8Array(data.length) }),
    ).rejects.toMatchObject({ status: 400 });
    await owner.v2Import.sendPart(sha256, part);
    expect((await owner.v2Import.get()).upload?.complete).toBe(true);

    const { id } = await owner.v2Import.try({ payFrom: "none" });
    await expect
      .poll(async () => (await owner.v2Import.getRun(id)).status, { timeout: 30_000, interval: 500 })
      .toBe("failed");
    const ended = await owner.v2Import.getRun(id);
    expect(ended).toMatchObject({ kind: "trial", options: { payFrom: "none" }, summary: null });
    // This company has records and pay plans already, and either one ends an import.
    expect(["not-empty", "pay-plans"]).toContain(ended.failure?.reason);
    await owner.v2Import.discard();
    expect((await owner.v2Import.get()).upload).toBeNull();
  });
});

describe("the end", () => {
  it("signs out for good", async () => {
    const url = await signOut({
      ...web,
      store: memoryTokenStore(tokens),
      postLogoutRedirectUri: "http://localhost:5173/",
    });
    expect(url).toContain("/idp/");
    const gone = refreshingToken({
      ...web,
      store: memoryTokenStore({ ...tokens, expires_at: 1 }),
    });
    await expect(gone.getToken()).rejects.toMatchObject({ signedOut: true });
  });

  it("is the server version the SDK was made from", async () => {
    expect((await createClient({ baseUrl }).system.version()).version).toBe(pin.apiVersion);
  });
});
