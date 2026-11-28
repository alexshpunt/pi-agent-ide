import { describe, expect, it } from "vitest";
import { AgentDataError } from "#agent-data/errors.ts";
import { SupabaseTaskMemory } from "#agent-data/supabase/client.ts";
import { createSupabaseProviders } from "#agent-data/supabase/provider.ts";

const ISSUE = "11111111-1111-4111-8111-111111111111";
const config = () =>
  Promise.resolve({ supabaseUrl: "https://example.supabase.co", secretKey: "sb_secret_x" });
const respond = (status: number, value: unknown) => () =>
  Promise.resolve(new Response(JSON.stringify(value), { status }));

async function failure(promise: Promise<unknown>): Promise<AgentDataError> {
  const error = await promise.then(
    () => undefined,
    (value: unknown) => value,
  );
  expect(error).toBeInstanceOf(AgentDataError);
  return error as AgentDataError;
}

describe("SupabaseTaskMemory", () => {
  it("sends the secret key on apikey only", async () => {
    let seen: RequestInit | undefined;
    let url = "";
    const client = new SupabaseTaskMemory(config, ((input: string, init: RequestInit) => {
      url = input;
      seen = init;
      return Promise.resolve(new Response("null", { status: 200 }));
    }) as typeof fetch);
    expect(await client.findIssue("LPT-7")).toBeNull();
    expect(url).toBe("https://example.supabase.co/rest/v1/rpc/task_memory_issue");
    expect(seen?.headers).toEqual({ apikey: "sb_secret_x", "Content-Type": "application/json" });
  });

  it.each([
    [respond(401, { message: "permission denied" }), "AGENT_DATA_UNAUTHORIZED", "not-applied"],
    [respond(500, { message: "boom" }), "AGENT_DATA_REQUEST_FAILED", "unknown"],
    [respond(400, { message: "bad" }), "AGENT_DATA_REQUEST_FAILED", "not-applied"],
    [() => Promise.reject(new TypeError("fetch failed")), "AGENT_DATA_UNAVAILABLE", "unknown"],
  ])("maps write failures", async (fetchImpl, expectedCode, effect) => {
    const client = new SupabaseTaskMemory(config, fetchImpl);
    const error = await failure(client.writeSection(ISSUE, "state", "x", 0, "a"));
    expect([error.code, error.effect]).toEqual([expectedCode, effect]);
  });

  it("maps function errors", async () => {
    const notFound = new SupabaseTaskMemory(
      config,
      respond(404, { error: "TASK_ISSUE_NOT_FOUND" }),
    );
    expect((await failure(notFound.resolveIssue("LPT-7"))).code).toBe("AGENT_DATA_TASK_NOT_FOUND");
    const busy = new SupabaseTaskMemory(config, respond(409, { error: "TASK_SYNC_BUSY" }));
    const error = await failure(busy.sync(ISSUE));
    expect([error.code, error.effect]).toEqual(["AGENT_DATA_SYNC_BUSY", "not-applied"]);
    const missing = new SupabaseTaskMemory(config, respond(404, "Function not found"));
    expect((await failure(missing.sync(ISSUE))).code).toBe("AGENT_DATA_SERVICE_FAILED");
  });

  it("missing configuration", async () => {
    const client = new SupabaseTaskMemory(() => Promise.resolve(undefined));
    expect((await failure(client.findIssue("LPT-7"))).code).toBe("AGENT_DATA_NOT_CONFIGURED");
  });
});

describe("Supabase provider requests", () => {
  it("reads a task the database does not know as empty without registering it", async () => {
    const urls: string[] = [];
    const { state, milestones } = createSupabaseProviders({
      config,
      fetch: ((input: string) => {
        urls.push(input);
        return Promise.resolve(new Response("null", { status: 200 }));
      }) as typeof fetch,
    });
    expect(await state.readSection("LPT-7", "state")).toBeUndefined();
    expect(await milestones.list("LPT-7")).toEqual([]);
    expect(urls.every((url) => url.endsWith("/rpc/task_memory_issue"))).toBe(true);
  });
});
