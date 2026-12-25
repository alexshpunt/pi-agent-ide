import { authorizationHeader, type RefreshableNativeTokenProvider } from "#axi/app-token.ts";
import { isConnectionFailure } from "#axi/lib/connection-failure.ts";
import {
  isConnectPhaseFailure,
  resourceOperationFailure,
  type ResourceOperationFailure,
} from "#axi/lib/resource-failure.ts";
import { LinearRateLimitError, rejectRateLimit, type RateLimitObserver } from "#axi/rate-limit.ts";
import { asArrayOfUnknown, asRecord } from "#axi/types.ts";

/** Linear refused the request and said why, so nothing was read or written. */
export class Declined extends Error {
  readonly presentable: string;

  constructor(presentable: string) {
    super("LINEAR_GRAPHQL_FAILED");
    this.presentable = presentable;
  }
}

/** A referenced object does not exist. Our own lookups throw it with our own sentence. */
export class MissingEntity extends Declined {}

/** Linear's "Entity not found": its sentence is Linear's text, which a receipt never repeats. */
export class LinearMissingEntity extends MissingEntity {}

export interface TransportOptions {
  endpoint?: string;
  tokenProvider: RefreshableNativeTokenProvider;
  fetchImpl?: typeof fetch;
  onRateLimit?: RateLimitObserver;
}

type Variables = Record<string, unknown>;
type Data = Record<string, unknown>;

export interface ReadOptions {
  /** False returns stored text, without temporary signatures on uploaded-file links. */
  signed?: boolean;
}

export type LinearApi = Pick<LinearApiTransport, "read" | "write">;

/** A request that failed; `executed` is false only when Linear certainly ran nothing. */
class Rejection extends Error {
  readonly error: unknown;
  readonly executed: boolean;
  /** Linear answered, so a later read reflects anything this request did. */
  readonly answered: boolean;

  constructor(error: unknown, executed: boolean, answered: boolean) {
    super("LINEAR_GRAPHQL_FAILED", { cause: error });
    this.error = error;
    this.executed = executed;
    this.answered = answered;
  }
}

/** A failed write. `answered` tells whether a read can settle what happened. */
export interface WriteFailure {
  error: ResourceOperationFailure;
  answered: boolean;
  effect: "not-applied" | "unknown";
}

/** Sends fixed documents to Linear's public GraphQL API with the existing authorization. */
export class LinearApiTransport {
  private readonly endpoint: string;
  private readonly options: TransportOptions;

  constructor(options: TransportOptions) {
    this.options = options;
    this.endpoint = options.endpoint ?? "https://api.linear.app/graphql";
  }

  async read(query: string, variables: Variables = {}, options?: ReadOptions): Promise<Data> {
    try {
      return await this.send(query, variables, options?.signed ?? true);
    } catch (rejection) {
      throw rejection instanceof Rejection ? rejection.error : rejection;
    }
  }

  /**
   * Sent again only after a 401, which ran nothing. Failures are reported as `WriteFailed` with
   * the known effect.
   */
  async write(query: string, variables: Variables): Promise<Data> {
    try {
      return await this.send(query, variables, true);
    } catch (rejection) {
      if (!(rejection instanceof Rejection)) throw rejection;
      // A refusal is passed on as one only when it proves that nothing ran.
      if (rejection.error instanceof Declined && !rejection.executed) throw rejection.error;
      const effect = rejection.executed ? "unknown" : "not-applied";
      throw new WriteFailed({
        error: resourceOperationFailure("OPERATION", rejection.error, effect),
        answered: rejection.answered,
        effect,
      });
    }
  }

  private async send(query: string, variables: Variables, signed: boolean): Promise<Data> {
    let response: Response;
    for (let attempt = 0; ; attempt++) {
      let authorization: string;
      try {
        authorization = await authorizationHeader(this.options.tokenProvider, attempt === 1);
      } catch (error) {
        throw new Rejection(
          isConnectionFailure(error)
            ? error
            : new Error("LINEAR_GRAPHQL_AUTH_REQUIRED", { cause: error }),
          false,
          false,
        );
      }
      try {
        response = await (this.options.fetchImpl ?? fetch)(this.endpoint, {
          method: "POST",
          headers: {
            authorization,
            "content-type": "application/json",
            // Uploaded-file links in text are otherwise unreadable without this authorization.
            ...(signed ? { "public-file-urls-expire-in": "300" } : {}),
          },
          body: JSON.stringify({ query, variables }),
          redirect: "manual",
          signal: AbortSignal.timeout(60_000),
        });
      } catch (error) {
        // The shared cooldown throws this for a request it holds back and for an HTTP 429
        // answer: nothing ran in either case.
        const executed = !(error instanceof LinearRateLimitError) && !isConnectPhaseFailure(error);
        throw new Rejection(error, executed, false);
      }
      if (response.status !== 401 || attempt === 1) break;
      await this.options.tokenProvider.clearCache();
    }
    return this.decode(response);
  }

  private async decode(response: Response): Promise<Data> {
    let payload: Record<string, unknown> | undefined;
    try {
      payload = asRecord(await response.json());
    } catch {
      payload = undefined;
    }
    const errors = asArrayOfUnknown(payload?.errors) ?? [];
    const codes = new Set(errors.map((item) => asRecord(asRecord(item)?.extensions)?.code));
    const data = asRecord(payload?.data);
    const limited = codes.has("RATELIMITED") || codes.has("RATE_LIMITED");
    const refused =
      !data &&
      ([401, 403, 429].includes(response.status) ||
        limited ||
        (response.status === 400 && codes.has("GRAPHQL_VALIDATION_FAILED")));
    const reject = (error: unknown) => new Rejection(error, !refused, true);
    if (limited)
      throw reject(
        await rejectRateLimit(response.headers, this.options.onRateLimit).catch(
          (error: unknown) => error,
        ),
      );
    if (response.status === 401 || codes.has("UNAUTHENTICATED"))
      throw reject(new Error("LINEAR_GRAPHQL_AUTH_REQUIRED"));
    if (response.status === 403 || codes.has("FORBIDDEN"))
      throw reject(new Error("LINEAR_PERMISSION_DENIED"));
    if (response.status === 429) throw reject(new Error("LINEAR_RATE_LIMITED"));
    const first = asRecord(errors[0]);
    if (first) {
      const extensions = asRecord(first.extensions);
      const presentable = extensions?.userPresentableMessage;
      if (typeof presentable === "string") {
        // Data, or a failure inside the reply of a mutation, shows that something ran.
        const executed = !!data || (asArrayOfUnknown(first.path)?.length ?? 0) > 1;
        if (String(first.message).startsWith("Entity not found"))
          throw new Rejection(new LinearMissingEntity(presentable), executed, true);
        // Invalid input is checked before anything runs; no data confirms that nothing did.
        if (!data && extensions?.code === "INVALID_INPUT")
          throw new Rejection(new Declined(presentable), executed, true);
      }
      throw reject(new Error("LINEAR_GRAPHQL_FAILED"));
    }
    if (!response.ok) throw reject(new Error("LINEAR_GRAPHQL_FAILED"));
    if (!data) throw reject(new Error("LINEAR_INVALID_RESPONSE"));
    return data;
  }
}

export class WriteFailed extends Error {
  readonly failure: WriteFailure;

  constructor(failure: WriteFailure) {
    super(failure.error.message);
    this.failure = failure;
  }
}
