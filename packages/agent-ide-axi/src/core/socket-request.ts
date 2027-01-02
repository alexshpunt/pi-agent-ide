import http from "node:http";
import { text } from "node:stream/consumers";

export interface SocketAnswer {
  /** 0 when nobody answers. */
  readonly status: number;
  readonly body: string;
}

/** Sends a value as JSON to an HTTP server that listens on a local socket. */
export async function postToSocket(
  socketPath: string,
  path: string,
  message: unknown,
  signal?: AbortSignal,
): Promise<SocketAnswer> {
  const body = JSON.stringify(message);
  try {
    return await new Promise((resolve, reject) => {
      const request = http.request({
        socketPath,
        method: "POST",
        path,
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
        },
        ...(signal === undefined ? {} : { signal }),
      });
      request.once("error", reject);
      request.once("response", (response) => {
        text(response).then(
          (answer) => resolve({ status: response.statusCode ?? 0, body: answer }),
          reject,
        );
      });
      request.end(body);
    });
  } catch (error) {
    return { status: 0, body: (error as Error).message };
  }
}
