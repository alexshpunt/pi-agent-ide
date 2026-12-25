import { symlink } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  CLASSIFIERS,
  CONCURRENT_REQUESTS,
  recall,
  recallWithFallback,
  type Classify,
  type ClassifyRequest,
  type RecallAttempt,
} from "#agent-data/memory/recall.ts";
import { catalog, plainStore, quoted } from "./support.ts";

vi.setConfig({ testTimeout: 60_000 });

const state = {
  message: "Where is the blue kite?",
  lastAssistantReply: "We were talking about toys.",
};
// recall() without options uses the first classifier's orders and threshold.
const ORDERS = CLASSIFIERS[0].orders;

const candidates = (request: ClassifyRequest): Record<string, string> =>
  request.state.candidates as Record<string, string>;
const candidateOf = (request: ClassifyRequest, id: string): string | undefined =>
  candidates(request)[id];
const answer = (request: ClassifyRequest, probability: (id: string) => number) => ({
  stopReason: "stop",
  answers: Object.fromEntries(
    Object.keys(request.questions).map((id) => [
      id,
      { type: "bool", probability: probability(id) },
    ]),
  ),
});

function classifier(probabilities: Record<string, number>, requests: ClassifyRequest[]): Classify {
  return (request) => {
    requests.push(request);
    expect(Object.values(candidates(request))).toHaveLength(Object.keys(request.questions).length);
    expect({
      message: request.state.message,
      lastAssistantReply: request.state.lastAssistantReply,
    }).toEqual(state);
    return Promise.resolve(
      answer(request, (id) => probabilities[candidateOf(request, id) ?? ""] ?? 0),
    );
  };
}

const rounded = (hits: { relativePath: string; probability: number }[]) =>
  hits.map(({ relativePath, probability }) => [relativePath, Number(probability.toFixed(2))]);

describe("memory recall", () => {
  it("scores every record summary and does not send private bodies or paths", async () => {
    const { root, provider, put, dispose } = await plainStore();
    try {
      await put("one.md", quoted("Blue kite"));
      await put("toys/_catalog.md", catalog("Toy collection"));
      await put("toys/two.md", quoted("Toy storage"));
      await put("irrelevant.md", quoted("Frozen soup"));
      await put("archived/not-catalogued.md", quoted("Blue kite"));
      await symlink(path.join(root, "one.md"), path.join(root, "alias.md"));
      const requests: ClassifyRequest[] = [];
      const { hits, skipped } = await recall(
        provider,
        state,
        classifier({ "Blue kite": 0.82, "Toy storage": 0.91 }, requests),
      );
      expect(rounded(hits)).toEqual([
        ["toys/two.md", 0.91],
        ["one.md", 0.82],
      ]);
      // A link in the store is refused, so it is reported instead of scored.
      expect(skipped).toEqual(["alias.md"]);
      expect(requests).toHaveLength(ORDERS);
      for (const hidden of [
        "PRIVATE QUOTE",
        "demo-session",
        "two.md",
        "2026-01-02",
        root,
        "Toy collection",
      ]) {
        expect(JSON.stringify(requests)).not.toContain(hidden);
      }
    } finally {
      await dispose();
    }
  });

  it("sends the whole message and summaries of any length, and returns every hit above the threshold", async () => {
    const { provider, put, dispose } = await plainStore();
    try {
      const long = "Blue kite ".repeat(80).trim();
      await put("toys/_catalog.md", catalog("Toys"));
      for (let i = 0; i < 10; i++) await put(`toys/kite-${i}.md`, quoted(`${long} ${i}`));
      const message = "Где воздушный змей? ".repeat(1000);
      const requests: ClassifyRequest[] = [];
      const probabilities = Object.fromEntries(
        Array.from({ length: 10 }, (_, i) => [`${long} ${i}`, 0.9]),
      );
      const classify: Classify = (request) => {
        requests.push(request);
        return Promise.resolve(
          answer(request, (id) => probabilities[candidateOf(request, id) ?? ""] ?? 0),
        );
      };
      const { hits } = await recall(provider, { message, lastAssistantReply: "" }, classify);
      expect(requests[0]?.state.message).toBe(message);
      expect(hits).toHaveLength(10);
    } finally {
      await dispose();
    }
  });

  it("scores every record of every catalog in each order, in small requests with bounded concurrency", async () => {
    const { provider, put, dispose } = await plainStore();
    try {
      await put("toys/_catalog.md", catalog("Toys"));
      await put("food/_catalog.md", catalog("Food"));
      for (let i = 0; i < 600; i++) await put(`food/meal-${i}.md`, quoted(`Meal ${i}`));
      await put("toys/target.md", quoted("Blue kite"));
      const requests: ClassifyRequest[] = [];
      let running = 0;
      let peak = 0;
      const classify: Classify = async (request) => {
        requests.push(request);
        peak = Math.max(peak, ++running);
        await new Promise((resolve) => setTimeout(resolve, 5));
        running--;
        return answer(request, (id) => (candidateOf(request, id) === "Blue kite" ? 0.95 : 0));
      };
      const { hits } = await recall(provider, state, classify);
      const sizes = requests.map((request) => Object.keys(candidates(request)).length);
      expect(sizes.reduce((a, b) => a + b, 0)).toBe(601 * ORDERS);
      expect(requests.length).toBeGreaterThan(CONCURRENT_REQUESTS);
      expect(Math.max(...sizes)).toBeLessThanOrEqual(8);
      expect(peak).toBe(CONCURRENT_REQUESTS);
      expect(rounded(hits)).toEqual([["toys/target.md", 0.95]]);
    } finally {
      await dispose();
    }
  });

  it("no match is distinct from a failed or incomplete classifier call", async () => {
    const { provider, put, dispose } = await plainStore();
    try {
      await put("kite.md", quoted("Blue kite"));
      expect((await recall(provider, state, classifier({}, []))).hits).toEqual([]);
      await expect(
        recall(provider, state, () => Promise.resolve({ stopReason: "error" })),
      ).rejects.toThrow(/did not complete/u);
      await expect(
        recall(provider, state, () => Promise.resolve({ stopReason: "stop", answers: {} })),
      ).rejects.toThrow(/invalid or incomplete/u);
      await expect(
        recall(provider, state, () =>
          Promise.resolve({
            stopReason: "stop",
            answers: { m0: { type: "bool", probability: 2 } },
          }),
        ),
      ).rejects.toThrow(/invalid or incomplete/u);
    } finally {
      await dispose();
    }
  });

  it("judges each record among different neighbors in every order and keeps its mean score", async () => {
    const { provider, put, dispose } = await plainStore();
    try {
      for (let i = 0; i < 40; i++) await put(`filler-${i}.md`, quoted(`Filler ${i}`));
      await put("steady.md", quoted("Steady match"));
      await put("unstable.md", quoted("Unstable"));
      // Each call for a summary returns the next score of its list, as neighbors change between requests.
      const scores: Partial<Record<string, number[]>> = {
        "Steady match": [0.7, 0.6, 0.5],
        Unstable: [0.95, 0.1, 0.1],
      };
      const calls: Record<string, number> = {};
      const neighbors: string[] = [];
      const classify: Classify = (request) => {
        const summaries = Object.values(candidates(request));
        if (summaries.includes("Steady match")) {
          neighbors.push(
            summaries
              .filter((summary) => summary !== "Steady match")
              .sort()
              .join(),
          );
        }
        return Promise.resolve(
          answer(request, (id) => {
            const summary = candidateOf(request, id) ?? "";
            const list = scores[summary];
            if (!list) return 0;
            calls[summary] = (calls[summary] ?? 0) + 1;
            return list[(calls[summary] ?? 1) - 1] ?? 0;
          }),
        );
      };
      const { hits } = await recall(provider, state, classify, undefined, {
        orders: 3,
        threshold: 0.55,
      });
      expect(neighbors).toHaveLength(3);
      expect(new Set(neighbors).size).toBe(3);
      expect(rounded(hits)).toEqual([["steady.md", 0.6]]);
    } finally {
      await dispose();
    }
  });

  it("a refused record costs only that record: the rest of its request is asked again", async () => {
    const { provider, put, dispose } = await plainStore();
    try {
      for (const name of ["kite", "ball", "doll"]) {
        await put(`${name}.md`, quoted(name === "kite" ? "Blue kite" : name));
      }
      const requests: ClassifyRequest[] = [];
      const classify: Classify = (request) => {
        requests.push(request);
        const refused = Object.entries(candidates(request)).find(
          ([, summary]) => summary === "ball",
        );
        if (refused) {
          return Promise.resolve({
            stopReason: "error",
            answers: {},
            errorMessage: `OpenAI Decisions refused to answer ${refused[0]}`,
          });
        }
        return Promise.resolve(
          answer(request, (id) => (candidateOf(request, id) === "Blue kite" ? 0.9 : 0.1)),
        );
      };
      const { hits, refused } = await recall(provider, state, classify);
      expect(hits.map(({ relativePath }) => relativePath)).toEqual(["kite.md"]);
      expect(refused).toEqual(["ball.md"]);
      expect(requests).toHaveLength(2 * ORDERS);
      await expect(
        recall(provider, state, () =>
          Promise.resolve({ stopReason: "error", errorMessage: "OpenAI Decisions error (500)" }),
        ),
      ).rejects.toThrow(/did not complete/u);
    } finally {
      await dispose();
    }
  });

  it("falls back to the next classifier when one fails or times out, with that classifier's threshold", async () => {
    const { provider, put, dispose } = await plainStore();
    try {
      await put("kite.md", quoted("Blue kite"));
      await put("ball.md", quoted("Red ball"));
      const scores = (request: ClassifyRequest) =>
        answer(
          request,
          (id) => ({ "Blue kite": 0.8, "Red ball": 0.65 })[candidateOf(request, id) ?? ""] ?? 0,
        );
      const spec = { provider: "p", model: "m", orders: 1 };
      const failing: RecallAttempt = {
        ...spec,
        name: "First",
        threshold: 0.75,
        classify: () =>
          Promise.resolve({ stopReason: "error", errorMessage: "System One API error (503)" }),
      };
      const second: RecallAttempt = {
        ...spec,
        name: "Second",
        threshold: 0.6,
        classify: (request) => Promise.resolve(scores(request)),
      };

      const fallback = await recallWithFallback(provider, state, [failing, second]);
      expect(fallback.classifier).toBe(second);
      expect(fallback.hits.map(({ relativePath }) => relativePath)).toEqual(["kite.md", "ball.md"]);
      expect(fallback.failures.map(({ name, error }) => [name, (error as Error).message])).toEqual([
        ["First", "The classifier did not complete: System One API error (503)"],
      ]);

      const first = await recallWithFallback(provider, state, [
        { ...failing, classify: (request) => Promise.resolve(scores(request)) },
        second,
      ]);
      expect(first.classifier.name).toBe("First");
      expect(first.hits.map(({ relativePath }) => relativePath)).toEqual(["kite.md"]);
      expect(first.failures).toEqual([]);

      const hanging: RecallAttempt = {
        ...failing,
        timeoutMs: 20,
        classify: (_request, signal) =>
          new Promise((_resolve, reject) => {
            signal?.addEventListener("abort", () => reject(signal.reason as Error), { once: true });
          }),
      };
      const slow = await recallWithFallback(provider, state, [hanging, second]);
      expect(slow.classifier).toBe(second);
      expect(String(slow.failures[0]?.error)).toContain("First timed out.");

      await expect(
        recallWithFallback(provider, state, [failing, { ...failing, name: "Last" }]),
      ).rejects.toThrow(/System One API error/u);
      const stopped = new AbortController();
      stopped.abort();
      await expect(
        recallWithFallback(provider, state, [failing, second], stopped.signal),
      ).rejects.toThrow(/abort/iu);
    } finally {
      await dispose();
    }
  });

  it("a failed request cancels the requests still in flight", async () => {
    const { provider, put, dispose } = await plainStore();
    try {
      for (let i = 0; i < 80; i++) await put(`meal-${i}.md`, quoted(`Meal ${i}`));
      let calls = 0;
      const cancelled: ClassifyRequest[] = [];
      const classify: Classify = (request, signal) =>
        new Promise((resolve, reject) => {
          if (++calls === 1) {
            setTimeout(
              () => resolve({ stopReason: "error", errorMessage: "System One API error (503)" }),
              5,
            );
            return;
          }
          signal?.addEventListener(
            "abort",
            () => {
              cancelled.push(request);
              reject(signal.reason as Error);
            },
            { once: true },
          );
        });
      await expect(recall(provider, state, classify)).rejects.toThrow(/System One API error/u);
      expect(cancelled).toHaveLength(calls - 1);
    } finally {
      await dispose();
    }
  });

  it("skips records with bad metadata and scores the rest", async () => {
    const { provider, put, dispose } = await plainStore();
    try {
      await put("broken.md", quoted("Broken").replace("2026-01-02", "2026-02-30"));
      await put("kite.md", quoted("Blue kite"));
      const requests: ClassifyRequest[] = [];
      const { hits, skipped } = await recall(
        provider,
        state,
        classifier({ "Blue kite": 0.9 }, requests),
      );
      expect(skipped).toEqual(["broken.md"]);
      expect(hits.map(({ relativePath }) => relativePath)).toEqual(["kite.md"]);
      expect(Object.values(candidates(requests[0]))).toEqual(["Blue kite"]);
    } finally {
      await dispose();
    }
  });
});
