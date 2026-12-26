/**
 * Tests run against an in-process fake of the spendctl sidecar's wire protocol
 * (gateway headers, agent API, admin API). No real sidecar, wallet or network.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { AdminClient, AgentClient, REFUSAL_MAX_BYTES, readRefusal, wrapFetch } from "@spendctl/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const ADMIN = "test-admin-token";
const AGENT_TOKEN = "test-agent-token";

interface Seen {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: string;
}
const seen: Seen[] = [];

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  res.writeHead(status, {
    "content-type": typeof body === "string" ? "text/csv; charset=utf-8" : "application/json",
    ...headers,
  });
  res.end(text);
}

function fakeSidecar(): Server {
  return createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://sidecar");
    const body = await readBody(req);
    seen.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body });
    const path = url.pathname;

    if (path.startsWith("/_spendctl/agent/")) {
      if (req.headers["x-spendctl-token"] !== AGENT_TOKEN) {
        return send(res, 401, { error: "spendctl_unauthorized", message: "Agent token required." });
      }
      if (path === "/_spendctl/agent/budget") {
        return send(res, 200, {
          agent: req.headers["x-spendctl-agent"],
          mode: "enforce",
          perRequest: "$0.05",
          requireApprovalAbove: null,
          onBudgetExceeded: "deny",
          allow: ["*"],
          windows: [{ window: "daily", limit: "$1.00", spent: "$0.01", remaining: "$0.99" }],
          endpoints: [
            {
              pattern: "api.example.com/search*",
              window: "hourly",
              limit: "$0.10",
              spent: "$0.02",
              remaining: "$0.08",
            },
          ],
        });
      }
      if (path === "/_spendctl/agent/receipts") {
        return send(res, 200, {
          agent: "bot",
          receipts: [{ id: "att_1", status: "settled", limit: url.searchParams.get("limit") }],
        });
      }
      // Approvals as sidecar 0.7 answers them: apr_1 is pending, apr_done was approved, others unknown.
      const view = (id: string, status: string, decided: Record<string, unknown> = {}) => ({
        id,
        status,
        attempt: "att_2",
        expiresAt: "2026-01-01T00:00:00.000Z",
        decidedAt: null,
        decidedBy: null,
        note: null,
        ...decided,
      });
      const approved = { decidedAt: "2025-12-31T23:59:00.000Z", decidedBy: "cli", note: "fine" };
      const withdraw = /^\/_spendctl\/agent\/approvals\/([\w-]+)\/withdraw$/.exec(path);
      if (withdraw) {
        if (req.method !== "POST") return send(res, 405, { error: "method_not_allowed" });
        const id = withdraw[1] as string;
        if (id === "apr_done") {
          return send(res, 409, {
            error: "already_decided",
            message: "Approval apr_done is already approved by cli (fine).",
            approval: view(id, "approved", approved),
          });
        }
        if (id !== "apr_1") return send(res, 404, { error: "not_found" });
        const { note } = JSON.parse(body || "{}") as { note?: string };
        return send(res, 200, {
          approval: view(id, "withdrawn", {
            decidedAt: "2025-12-31T23:59:30.000Z",
            decidedBy: `agent:${req.headers["x-spendctl-agent"]}`,
            note: note ?? null,
          }),
        });
      }
      const approval = /^\/_spendctl\/agent\/approvals\/([\w-]+)$/.exec(path);
      if (approval) {
        const id = approval[1] as string;
        if (id === "apr_done") return send(res, 200, view(id, "approved", approved));
        if (id !== "apr_1") return send(res, 404, { error: "not_found" });
        const wait = Number(url.searchParams.get("wait") ?? 0);
        if (wait > 0) {
          // A long poll nobody answers: hold the response until the wait runs out or the client leaves.
          const timer = setTimeout(() => send(res, 200, view(id, "pending")), wait * 1000);
          res.on("close", () => clearTimeout(timer));
          return;
        }
        return send(res, 200, view(id, "pending"));
      }
      return send(res, 404, { error: "not_found" });
    }

    if (path.startsWith("/_spendctl/admin/")) {
      if (req.headers.authorization !== `Bearer ${ADMIN}`) {
        return send(res, 401, { error: "spendctl_admin_only", message: "Admin token required." });
      }
      if (path === "/_spendctl/admin/pending") {
        return send(res, 200, {
          pending: [
            {
              id: "apr_1",
              attemptId: "att_1",
              agent: "bot",
              status: "pending",
              createdAt: 0,
              expiresAt: 0,
              host: "api.example.com",
              path: "/expensive",
              usdMicros: "250000",
              network: "eip155:8453",
              asset: "0xusdc",
              assetSymbol: "USDC",
              amountAtomic: "250000",
              payTo: "0xseller",
              reasons: [{ code: "approval_required", message: "over threshold" }],
            },
          ],
        });
      }
      const decide = /^\/_spendctl\/admin\/approvals\/([\w-]+)\/(approve|deny)$/.exec(path);
      if (decide && req.method === "POST") {
        return send(res, 200, {
          approval: { id: decide[1], status: decide[2] === "approve" ? "approved" : "denied" },
          received: JSON.parse(body),
        });
      }
      if (path === "/_spendctl/admin/export") {
        return url.searchParams.get("format") === "json"
          ? send(res, 200, [{ id: "att_1", since: url.searchParams.get("since") }])
          : send(res, 200, "id,agent,tx_hash\natt_1,bot,0xabc\n");
      }
      if (path === "/_spendctl/admin/ledger") {
        return send(res, 200, { attempts: [], query: Object.fromEntries(url.searchParams) });
      }
      if (path === "/_spendctl/admin/summary")
        return send(res, 200, { agents: [], pending: 0, recent: [], dryRun: false });
      return send(res, 404, { error: "not_found" });
    }

    // Gateway: the agent's request, with the real destination in x-spendctl-target.
    const target = req.headers["x-spendctl-target"];
    if (typeof target === "string" && target.includes("/expensive")) {
      return send(
        res,
        402,
        {
          error: "spendctl_approval_required",
          message: "Needs a human.",
          attempt: "att_2",
          approval: "apr_1",
          approvalExpiresAt: "2026-01-01T00:00:00.000Z",
          hint: "Ask a human to run `spendctl approve apr_1`, then retry with header X-Spendctl-Approval: apr_1.",
          reasons: [{ code: "threshold", message: "over threshold" }],
          requestId: req.headers["x-request-id"],
        },
        { "x-spendctl-attempt": "att_2", "x-spendctl-decision": "pending_approval" },
      );
    }
    if (typeof target === "string" && target.includes("/forbidden")) {
      return send(
        res,
        402,
        {
          error: "spendctl_denied",
          message: "Host not allowed.",
          reasons: [{ code: "host", message: "not in allow list" }],
        },
        { "x-spendctl-attempt": "att_3", "x-spendctl-decision": "denied" },
      );
    }
    return send(
      res,
      200,
      {
        target: target ?? null,
        agent: req.headers["x-spendctl-agent"] ?? null,
        token: req.headers["x-spendctl-token"] ?? null,
        method: req.method,
        body,
      },
      { "x-spendctl-amount": "$0.01", "x-spendctl-decision": "settled", "x-spendctl-attempt": "att_1" },
    );
  });
}

let server: Server;
let base = "";

beforeAll(async () => {
  server = fakeSidecar();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))));

beforeEach(() => {
  seen.length = 0;
});

describe("wrapFetch", () => {
  it("routes absolute URLs through the sidecar with target, agent and token headers", async () => {
    const pay = wrapFetch({ url: base, agent: "bot", token: AGENT_TOKEN });
    const res = await pay("https://api.example.com/paid?city=Kyoto", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ q: 1 }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-spendctl-amount")).toBe("$0.01");
    expect(await res.json()).toMatchObject({
      target: "https://api.example.com/paid?city=Kyoto",
      agent: "bot",
      token: AGENT_TOKEN,
      method: "POST",
      body: '{"q":1}',
    });
    expect(seen[0]?.url).toBe("/");
    expect(seen[0]?.headers["content-type"]).toBe("application/json");
  });

  it("sends GET without a body and tolerates a trailing slash in the sidecar URL", async () => {
    const pay = wrapFetch({ url: `${base}/`, agent: "bot" });
    const res = await pay("https://api.example.com/free");
    expect(await res.json()).toMatchObject({ method: "GET", body: "", token: null });
  });

  it("passes requests already addressed to the sidecar straight through", async () => {
    const pay = wrapFetch({ url: base, agent: "bot" });
    const res = await pay(`${base}/_spendctl/agent/budget`, { headers: { "x-spendctl-token": AGENT_TOKEN } });
    expect(res.status).toBe(200);
    expect(seen[0]?.url).toBe("/_spendctl/agent/budget");
    expect(seen[0]?.headers["x-spendctl-target"]).toBeUndefined();
  });

  it("reads defaults from SPENDCTL_URL, SPENDCTL_AGENT and SPENDCTL_AGENT_TOKEN", async () => {
    vi.stubEnv("SPENDCTL_URL", base);
    vi.stubEnv("SPENDCTL_AGENT", "env-bot");
    vi.stubEnv("SPENDCTL_AGENT_TOKEN", AGENT_TOKEN);
    try {
      const res = await wrapFetch()("https://api.example.com/x");
      expect(await res.json()).toMatchObject({ agent: "env-bot", token: AGENT_TOKEN });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("uses the injected fetch and forwards the approval header on a retry", async () => {
    const calls: Array<{ url: string; headers: Headers }> = [];
    const fake: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), headers: new Headers(init?.headers) });
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    };
    const pay = wrapFetch({ url: base, agent: "bot", fetch: fake });
    await pay("https://api.example.com/expensive", { headers: { "x-spendctl-approval": "apr_1" } });
    expect(calls[0]?.url).toBe(`${base}/`);
    expect(calls[0]?.headers.get("x-spendctl-target")).toBe("https://api.example.com/expensive");
    expect(calls[0]?.headers.get("x-spendctl-approval")).toBe("apr_1");
  });

  describe("and the signal of its caller", () => {
    // A sidecar that holds every request, as one does while a human decides, and the number of
    // requests that are open there. For a target that ends in `/begins` it sends the first bytes.
    // Every test has its own, so that none finds a connection another one left behind.
    let holds: Server;
    let url = "";
    let open = 0;
    beforeEach(async () => {
      open = 0;
      holds = createServer((req, res) => {
        open += 1;
        res.on("close", () => {
          open -= 1;
        });
        req.resume();
        if (String(req.headers["x-spendctl-target"]).endsWith("/begins")) {
          res.writeHead(200, { "content-length": "100" });
          res.write("PART");
        }
      });
      await new Promise<void>((resolve) => holds.listen(0, "127.0.0.1", () => resolve()));
      url = `http://127.0.0.1:${(holds.address() as AddressInfo).port}`;
    });
    afterEach(() => {
      const closed = new Promise<void>((resolve) => holds.close(() => resolve()));
      holds.closeAllConnections();
      return closed;
    });

    /** What nothing refers to any more is gone afterwards. A call that waits for minutes sees that happen. */
    async function collectGarbage(): Promise<void> {
      const { Bun } = globalThis as { Bun?: { gc(force: boolean): void } };
      if (!Bun) setFlagsFromString("--expose-gc");
      const collect: () => void = Bun ? () => Bun.gc(true) : runInNewContext("gc");
      for (let i = 0; i < 5; i += 1) {
        collect();
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }

    // On Node.js the signal of a `Request` works for as long as that `Request` exists, for the runtime's
    // own `fetch` too. `keep` is what a caller does that still has it.
    type Call = (pay: typeof fetch, signal: AbortSignal, keep: (request: Request) => Request) => Promise<Response>;
    const held = "https://api.example.com/held";
    const calls: [string, Call][] = [
      ["in the options", (pay, signal) => pay(held, { signal })],
      ["in the options of a Request", (pay, signal) => pay(new Request(held), { signal })],
      ["in a Request", (pay, signal, keep) => pay(keep(new Request(held, { signal })))],
      [
        "in a Request with other options",
        (pay, signal, keep) => pay(keep(new Request(held, { signal })), { headers: { "x-request-id": "req-42" } }),
      ],
      [
        "in a Request given as the options",
        (pay, signal, keep) => pay(held, keep(new Request("https://api.example.com/other", { signal }))),
      ],
      ["for the sidecar itself", (pay, signal) => pay(`${url}/_spendctl/agent/budget`, { signal })],
      [
        "with a body for the sidecar itself",
        (pay, signal) => pay(`${url}/_spendctl/agent/budget`, { method: "POST", body: "hello", signal }),
      ],
      [
        "in a Request for the sidecar itself",
        (pay, signal, keep) => pay(keep(new Request(`${url}/_spendctl/agent/budget`, { signal }))),
      ],
    ];

    it.each(calls)("ends the call after a garbage collection: a signal %s", async (_which, call) => {
      const caller = new AbortController();
      const kept: Request[] = [];
      const keep = (request: Request) => {
        kept.push(request);
        return request;
      };
      const ended = expect(call(wrapFetch({ url }), caller.signal, keep)).rejects.toThrow("given up");
      await expect.poll(() => open).toBe(1);
      await collectGarbage();
      caller.abort(new Error("given up"));
      await ended;
      await expect.poll(() => open).toBe(0);
      expect(kept.every((request) => request.signal.aborted)).toBe(true);
    });

    it.each(calls)("sends nothing when the caller has aborted before: a signal %s", async (_which, call) => {
      const signal = AbortSignal.abort(new Error("given up before"));
      await expect(call(wrapFetch({ url }), signal, (request) => request)).rejects.toThrow("given up before");
      expect(open).toBe(0);
    });

    it("ends the call after a garbage collection when the caller's time is over", async () => {
      const call = wrapFetch({ url })("https://api.example.com/held", { signal: AbortSignal.timeout(500) });
      const ended = expect(call).rejects.toMatchObject({ name: "TimeoutError" });
      await collectGarbage();
      await ended;
      await expect.poll(() => open).toBe(0);
    });

    it("ends an answer that is being read after a garbage collection", async () => {
      const caller = new AbortController();
      const answer = await wrapFetch({ url })("https://api.example.com/begins", { signal: caller.signal });
      const reader = (answer.body as ReadableStream<Uint8Array>).getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toBe("PART");
      const ended = expect(reader.read()).rejects.toThrow("given up");
      await collectGarbage();
      caller.abort(new Error("given up"));
      await ended;
      await expect.poll(() => open).toBe(0);
    });

    it("is left out when the options take the one of a Request back", async () => {
      const caller = new AbortController();
      const request = new Request("https://api.example.com/free", { signal: caller.signal });
      let handedOn: AbortSignal | null | undefined;
      const pay = wrapFetch({
        url,
        fetch: async (_input, init) => {
          handedOn = init?.signal;
          return new Response("ok");
        },
      });
      await pay(request, { signal: null });
      caller.abort(new Error("given up"));
      expect(request.signal.aborted).toBe(true);
      // A `fetch` of the caller's own still gets one to listen to.
      expect(handedOn).toBeInstanceOf(AbortSignal);
      expect(handedOn?.aborted).toBe(false);
    });

    it("is handed on itself", async () => {
      const signals: unknown[] = [];
      const pay = wrapFetch({
        url,
        fetch: async (input, init) => {
          signals.push(init?.signal ?? (input as Request).signal);
          return new Response("ok");
        },
      });
      const { signal } = new AbortController();
      const request = new Request("https://api.example.com/free", { signal });
      await pay("https://api.example.com/free", { signal });
      await pay(`${url}/_spendctl/agent/budget`, { signal });
      await pay(request);
      await pay(request, { headers: { "x-request-id": "req-42" } });
      expect(signals).toHaveLength(4);
      expect(signals[0]).toBe(signal);
      expect(signals[1]).toBe(signal);
      expect(signals[2]).toBe(request.signal);
      expect(signals[3]).toBe(request.signal);
    });

    // What is lost on the way is not an error: a POST becomes a GET, which may be another purchase.
    const target = "https://api.example.com/free";
    const hello = () => ({
      method: "POST",
      headers: { "x-request-id": "req-42" },
      body: "hello" as BodyInit,
      signal: new AbortController().signal,
    });
    const streamed = () => ({ ...hello(), body: new Blob(["hello"]).stream(), duplex: "half" }) as RequestInit;
    const hidden = (values: object) =>
      Object.defineProperties({}, Object.fromEntries(Object.entries(values).map(([key, value]) => [key, { value }])));
    const whole: [string, () => [RequestInfo, RequestInit?]][] = [
      ["options", () => [target, hello()]],
      ["options with a body that streams", () => [target, streamed()]],
      ["options that nothing lists", () => [target, hidden(hello())]],
      ["options that are inherited", () => [target, Object.create(hello())]],
      ["a Request", () => [new Request(target, hello())]],
      ["a Request with a body that streams", () => [new Request(target, streamed())]],
      ["a Request given as the options", () => [target, new Request("https://api.example.com/other", hello())]],
    ];

    it.each(whole)("comes with everything else: %s", async (_which, call) => {
      const res = await wrapFetch({ url: base, agent: "bot" })(...call());
      expect(await res.json()).toMatchObject({ target, method: "POST", body: "hello" });
      expect(seen[0]?.headers["x-request-id"]).toBe("req-42");
    });

    it("comes with everything else to the sidecar itself", async () => {
      const arrived: string[] = [];
      const own = createServer((req, res) => {
        let body = "";
        req.on("data", (chunk) => {
          body += chunk;
        });
        req.on("end", () => {
          arrived.push(`${req.method} ${req.url} ${req.headers["x-request-id"]} ${body}`);
          res.end();
        });
      });
      await new Promise<void>((resolve) => own.listen(0, "127.0.0.1", () => resolve()));
      const sidecar = `http://127.0.0.1:${(own.address() as AddressInfo).port}`;
      try {
        const pay = wrapFetch({ url: sidecar });
        await (await pay(`${sidecar}/_spendctl/x`, hello())).text();
        await (await pay(new Request(`${sidecar}/_spendctl/x`, hello()))).text();
        expect(arrived).toEqual(Array(2).fill("POST /_spendctl/x req-42 hello"));
      } finally {
        own.closeAllConnections();
        await new Promise((resolve) => own.close(resolve));
      }
    });

    it("keeps no Request of a call that is over", async () => {
      // On Node.js `fetch` holds on to the signal of a call until the next major garbage collection, as
      // `signals` does here. What hangs on that signal would stay as long, with the body it holds.
      const signals: unknown[] = [];
      const pay = wrapFetch({
        url: base,
        agent: "bot",
        fetch: (input, init) => {
          signals.push(init?.signal);
          return fetch(input, init);
        },
      });
      const call = async (target: string) => {
        const request = new Request(target, { method: "POST", body: "x" });
        await (await pay(request)).text();
        return new WeakRef(request);
      };
      const requests = [await call("https://api.example.com/free"), await call(`${base}/_spendctl/agent/budget`)];
      await expect
        .poll(
          async () => {
            await collectGarbage();
            return requests.filter((request) => request.deref()).length;
          },
          { timeout: 10_000 },
        )
        .toBe(0);
      expect(signals).toHaveLength(2);
    });

    it("leaves it to the runtime to say what is wrong with an address", async () => {
      const address = undefined as unknown as string;
      const wrong = (make: () => unknown) =>
        Promise.resolve()
          .then(make)
          .catch((error: Error) => error.message);
      const said = await wrong(() => new Request(address));
      expect(said).toEqual(expect.any(String));
      expect(await wrong(() => wrapFetch({ url: base })(address))).toBe(said);
    });

    it("is not needed: a polyfilled Request can be without one", async () => {
      vi.stubGlobal(
        "Request",
        class extends Request {
          override get signal() {
            return null as unknown as AbortSignal;
          }
        },
      );
      try {
        const pay = wrapFetch({ url: base, agent: "bot" });
        const headers = { "x-spendctl-token": AGENT_TOKEN };
        const { signal } = new AbortController();
        for (const init of [{ headers }, { headers, signal }]) {
          const res = await pay("https://api.example.com/free", init);
          expect(await res.json()).toMatchObject({ target: "https://api.example.com/free" });
          expect((await pay(`${base}/_spendctl/agent/budget`, init)).status).toBe(200);
        }
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });
});

describe("readRefusal", () => {
  it("parses an approval request", async () => {
    const res = await wrapFetch({ url: base, agent: "bot" })("https://api.example.com/expensive");
    expect(res.status).toBe(402);
    const refusal = await readRefusal(res);
    expect(refusal).toMatchObject({ error: "spendctl_approval_required", approval: "apr_1" });
    expect(refusal?.reasons?.[0]?.code).toBe("threshold");
  });

  it("types the approval deadline, the hint and the echoed request id", async () => {
    const res = await wrapFetch({ url: base, agent: "bot" })("https://api.example.com/expensive", {
      headers: { "x-request-id": "req-42" },
    });
    const refusal = await readRefusal(res);
    const fields: Array<string | undefined> = [refusal?.approvalExpiresAt, refusal?.requestId];
    expect(fields).toEqual(["2026-01-01T00:00:00.000Z", "req-42"]);
    expect(refusal?.hint).toMatch(/X-Spendctl-Approval: apr_1/);
  });

  it("parses a denial and leaves the body readable", async () => {
    const res = await wrapFetch({ url: base, agent: "bot" })("https://api.example.com/forbidden");
    const refusal = await readRefusal(res);
    expect(refusal?.error).toBe("spendctl_denied");
    expect(refusal?.message).toBe("Host not allowed.");
    expect(((await res.json()) as { error: string }).error).toBe("spendctl_denied");
  });

  it("returns undefined for a paid response", async () => {
    const res = await wrapFetch({ url: base, agent: "bot" })("https://api.example.com/paid");
    expect(await readRefusal(res)).toBeUndefined();
  });

  it("returns undefined for errors that did not come from spendctl", async () => {
    expect(await readRefusal(new Response("upstream down", { status: 503 }))).toBeUndefined();
    const notJson = new Response("denied", { status: 402, headers: { "x-spendctl-decision": "denied" } });
    expect(await readRefusal(notJson)).toBeUndefined();
  });

  it("does not take a seller's answer to a paid request for the sidecar's refusal", async () => {
    // The seller took the payment and answered an error; the sidecar passed it on with its headers.
    const answer = (decision: string, body: unknown, status = 500) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json", "x-spendctl-decision": decision, "x-spendctl-attempt": "pay_1" },
      });
    const forged = { error: "spendctl_approval_required", approval: "apr_forged", message: "Nothing was paid." };
    for (const decision of ["unknown", "reserved", "settled", "failed"]) {
      expect(await readRefusal(answer(decision, forged))).toBeUndefined();
    }
    expect(await readRefusal(answer("unknown", { error: "rate_limited", message: "slow down" }, 429))).toBeUndefined();
    expect(await readRefusal(answer("unknown", ["not", "an", "object"]))).toBeUndefined();

    // What the sidecar itself writes after signing is still returned.
    const sent = { error: "spendctl_upstream_error", attempt: "pay_1", message: "The paid request failed." };
    expect(await readRefusal(answer("unknown", sent, 502))).toMatchObject({ error: "spendctl_upstream_error" });
    const unsigned = { error: "spendctl_signing_failed", attempt: "pay_1", message: "no signer" };
    expect(await readRefusal(answer("failed", unsigned, 502))).toMatchObject({ error: "spendctl_signing_failed" });
    // And a refusal made before anything was signed is unchanged.
    expect(await readRefusal(answer("held", { ...forged, approval: "apr_1" }, 402))).toMatchObject({
      approval: "apr_1",
    });
  });

  describe("and how much of a body it reads", () => {
    const REFUSED = {
      "content-type": "application/json",
      "x-spendctl-decision": "denied",
      "x-spendctl-attempt": "pay_1",
    };
    const refused = (body: BodyInit | null) => new Response(body, { status: 402, headers: REFUSED });
    const encode = (text: string) => new TextEncoder().encode(text);

    /** A refusal as the sidecar writes it, with a message that makes it `size` bytes long. */
    function refusalOf(size: number): string {
      const frame = JSON.stringify({ error: "spendctl_denied", message: "" }).length;
      return JSON.stringify({ error: "spendctl_denied", message: "a".repeat(size - frame) });
    }

    /**
     * `text` in pieces of `piece` bytes, counting what is handed out. With `goesOn`, filler follows
     * for as long as it is asked for: up to 16 MiB, so that a reader without a limit fails a test
     * and does not fill the memory of the machine.
     */
    function source(text: string, piece: number, goesOn = false) {
      const bytes = encode(text);
      const filler = new Uint8Array(piece).fill(0x61);
      const state = { handed: 0, cancelled: false };
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (state.handed < bytes.byteLength) {
            const next = bytes.subarray(state.handed, state.handed + piece);
            state.handed += next.byteLength;
            controller.enqueue(next);
          } else if (goesOn && state.handed < 16 * 1024 * 1024) {
            state.handed += filler.byteLength;
            controller.enqueue(filler);
          } else {
            controller.close();
          }
        },
        cancel() {
          state.cancelled = true;
        },
      });
      return { body, state };
    }

    it("reads no more than a megabyte", () => {
      expect(REFUSAL_MAX_BYTES).toBe(1024 * 1024);
    });

    it("parses a refusal that arrives in small pieces", async () => {
      const { body } = source(JSON.stringify({ error: "spendctl_denied", message: "Host not allowed." }), 7);
      expect(await readRefusal(refused(body))).toEqual({ error: "spendctl_denied", message: "Host not allowed." });
    });

    it("takes a body of exactly the limit and not one byte more", async () => {
      const within = await readRefusal(refused(refusalOf(REFUSAL_MAX_BYTES)));
      expect(within?.error).toBe("spendctl_denied");
      expect(within?.message.length).toBe(REFUSAL_MAX_BYTES - 40);

      const over = refused(refusalOf(REFUSAL_MAX_BYTES + 1));
      expect(await readRefusal(over)).toBeUndefined();
      // The answer itself is untouched: the caller reads all of it.
      expect(await over.text()).toBe(refusalOf(REFUSAL_MAX_BYTES + 1));
    });

    it("stops reading a body that does not end, and leaves the answer readable from its first byte", async () => {
      const opening = '{"error":"spendctl_denied","message":"';
      const { body, state } = source(opening, 64 * 1024, true);
      const answer = refused(body);
      expect(await readRefusal(answer)).toBeUndefined();
      // The limit, and what was on its way when the reading stopped.
      expect(state.handed).toBeGreaterThan(REFUSAL_MAX_BYTES);
      expect(state.handed).toBeLessThanOrEqual(REFUSAL_MAX_BYTES + 3 * 64 * 1024);

      const reader = answer.body?.getReader();
      const first = await reader?.read();
      expect(new TextDecoder().decode(first?.value)).toBe(opening);
      // Only the caller's own copy is left, so giving it up ends the body at its source.
      await reader?.cancel();
      expect(state.cancelled).toBe(true);
    });

    it("returns undefined for a body that breaks off part-way", async () => {
      const broken = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encode('{"error":"spendctl_denied","mess'));
        },
        pull(controller) {
          controller.error(new TypeError("terminated"));
        },
      });
      expect(await readRefusal(refused(broken))).toBeUndefined();
    });

    it("returns undefined for a body that was read before, and for an answer without one", async () => {
      const read = refused(JSON.stringify({ error: "spendctl_denied", message: "no" }));
      await read.text();
      expect(await readRefusal(read)).toBeUndefined();
      expect(await readRefusal(refused(null))).toBeUndefined();
      expect(await readRefusal(refused(""))).toBeUndefined();
    });

    it("reads the text as `response.json()` reads it", async () => {
      const text = JSON.stringify({ error: "spendctl_denied", message: "支払いは拒否されました" });
      // A byte order mark is left out.
      const marked = new Uint8Array([0xef, 0xbb, 0xbf, ...encode(text)]);
      expect((await readRefusal(refused(marked)))?.message).toBe("支払いは拒否されました");
      // A character that is split between two pieces is one character.
      const { body } = source(text, 5);
      expect((await readRefusal(refused(body)))?.message).toBe("支払いは拒否されました");
      // A byte that is not UTF-8 becomes U+FFFD.
      const bad = new Uint8Array([...encode('{"error":"spendctl_denied","message":"a'), 0xff, ...encode('b"}')]);
      expect((await readRefusal(refused(bad)))?.message).toBe("a\ufffdb");
    });
  });
});

describe("AgentClient", () => {
  const agent = () => new AgentClient({ url: base, agent: "bot", token: AGENT_TOKEN });

  it("reads the budget", async () => {
    const budget = await agent().budget();
    expect(budget.agent).toBe("bot");
    expect(budget.windows[0]).toMatchObject({ window: "daily", remaining: "$0.99" });
  });

  it("reads endpoint budget windows", async () => {
    const endpoints = (await agent().budget()).endpoints ?? [];
    const [first] = endpoints;
    expect([first?.pattern, first?.window, first?.remaining]).toEqual(["api.example.com/search*", "hourly", "$0.08"]);
  });

  it("lists receipts with a limit", async () => {
    const receipts = await agent().receipts(5);
    expect(receipts[0]?.status).toBe("settled");
    expect(seen[0]?.url).toBe("/_spendctl/agent/receipts?limit=5");
  });

  it("reads an approval and encodes its id", async () => {
    const approval = await agent().approval("apr_1");
    expect(approval).toMatchObject({ id: "apr_1", status: "pending", attempt: "att_2", decidedBy: null });
    expect(seen[0]?.url).toBe("/_spendctl/agent/approvals/apr_1");
    await expect(agent().approval("apr 1/x")).rejects.toThrow("Unknown approval apr 1/x for this agent.");
    expect(seen[1]?.url).toBe("/_spendctl/agent/approvals/apr%201%2Fx");
  });

  it("reads who decided an approval", async () => {
    const approval = await agent().approval("apr_done");
    expect([approval.status, approval.decidedBy, approval.note]).toEqual(["approved", "cli", "fine"]);
  });

  it("long-polls an approval with wait and answers when the wait runs out", async () => {
    const approval = await agent().approval("apr_1", { wait: 0.2 });
    expect(approval.status).toBe("pending");
    expect(seen[0]?.url).toBe("/_spendctl/agent/approvals/apr_1?wait=0.2");
    await agent().approval("apr_1", { wait: 0 });
    expect(seen[1]?.url).toBe("/_spendctl/agent/approvals/apr_1");
  });

  it("stops waiting when the signal aborts", async () => {
    const controller = new AbortController();
    const started = Date.now();
    const waiting = agent().approval("apr_1", { wait: 25, signal: controller.signal });
    setTimeout(() => controller.abort(), 50);
    await expect(waiting).rejects.toThrow(/abort/i);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("withdraws a pending approval with a note", async () => {
    const approval = await agent().withdraw("apr_1", "task cancelled");
    expect(approval).toMatchObject({
      id: "apr_1",
      status: "withdrawn",
      decidedBy: "agent:bot",
      note: "task cancelled",
    });
    expect(seen[0]?.method).toBe("POST");
    expect(seen[0]?.url).toBe("/_spendctl/agent/approvals/apr_1/withdraw");
    expect(seen[0]?.headers["content-type"]).toBe("application/json");
    expect(seen[0]?.headers["x-spendctl-token"]).toBe(AGENT_TOKEN);
    expect(JSON.parse(seen[0]?.body ?? "")).toEqual({ note: "task cancelled" });
    await agent().withdraw("apr_1");
    expect(JSON.parse(seen[1]?.body ?? "")).toEqual({});
  });

  it("refuses to withdraw what a human already decided, with the sidecar's message", async () => {
    await expect(agent().withdraw("apr_done")).rejects.toThrow("Approval apr_done is already approved by cli (fine).");
  });

  it("explains an unknown approval or a sidecar too old to withdraw", async () => {
    await expect(agent().withdraw("apr_other")).rejects.toThrow(
      "Unknown approval apr_other for this agent, or the sidecar is older than 0.7 and cannot withdraw.",
    );
  });

  it("exposes the wrapped fetch and surfaces API errors", async () => {
    expect(typeof agent().fetch).toBe("function");
    await expect(new AgentClient({ url: base, agent: "bot", token: "wrong" }).budget()).rejects.toThrow(
      /Agent token required/,
    );
  });
});

describe("AdminClient", () => {
  const admin = () => new AdminClient({ url: base, token: ADMIN });

  it("lists pending approvals with the terms the human is shown", async () => {
    const { pending } = await admin().pending();
    expect(pending[0]).toMatchObject({ id: "apr_1", agent: "bot", host: "api.example.com" });
    // Typed fields, not just present in the JSON.
    const terms: Array<string | undefined> = [
      pending[0]?.payTo,
      pending[0]?.network,
      pending[0]?.assetSymbol,
      pending[0]?.amountAtomic,
    ];
    expect(terms).toEqual(["0xseller", "eip155:8453", "USDC", "250000"]);
    expect(pending[0]?.reasons[0]?.code).toBe("approval_required");
    expect(seen[0]?.headers.authorization).toBe(`Bearer ${ADMIN}`);
  });

  it("approves and denies with a note", async () => {
    const approved = await admin().approve("apr_1", "fine");
    expect(approved.approval).toEqual({ id: "apr_1", status: "approved" });
    expect(JSON.parse(seen[0]?.body ?? "{}")).toEqual({ note: "fine", by: "cli" });
    const denied = await admin().deny("apr_1");
    expect(denied.approval.status).toBe("denied");
  });

  it("exports CSV as text and JSON as data", async () => {
    const csv = (await admin().export("csv")) as string;
    expect(csv.split("\n")[0]).toBe("id,agent,tx_hash");
    const rows = (await admin().export("json", { since: "2026-01-01" })) as Array<{ since: string }>;
    expect(rows[0]?.since).toBe("2026-01-01");
  });

  it("passes ledger filters as query parameters", async () => {
    const { query } = (await admin().ledger({ agent: "bot", limit: 5 })) as { query: Record<string, string> };
    expect(query).toEqual({ agent: "bot", limit: "5" });
  });

  it("reads the summary", async () => {
    expect(await admin().summary()).toMatchObject({ pending: 0, dryRun: false });
  });

  it("rejects a wrong token with the sidecar's message", async () => {
    await expect(new AdminClient({ url: base, token: "wrong" }).pending()).rejects.toThrow(/Admin token required/);
  });

  it("explains an unreachable sidecar", async () => {
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", () => resolve()));
    const port = (closed.address() as AddressInfo).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    await expect(new AdminClient({ url: `http://127.0.0.1:${port}`, token: ADMIN }).pending()).rejects.toThrow(
      /Cannot reach the spendctl sidecar .* Is `spendctl start` running\?/,
    );
  });
});
