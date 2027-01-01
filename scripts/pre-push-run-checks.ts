import { inflateSync } from "node:zlib";
import { runChecks } from "./pre-push-checks.ts";

const paths: unknown = JSON.parse(
  inflateSync(Buffer.from(process.argv[2] ?? "", "base64url")).toString("utf8"),
);
if (!Array.isArray(paths) || paths.some((name) => typeof name !== "string")) {
  throw new Error("Invalid pre-push paths");
}
runChecks(paths.map((name: unknown) => String(name)));
