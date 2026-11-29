// Role tools (04 §1): schemas, views and the error-text mapping shared by the package and projectd.

import type { ErrorBody } from "../errors.ts";

export * from "./common.ts";
export * from "./schemas.ts";
export * from "./views.ts";

/** 04 §1.1: an error frame becomes a pi tool error whose text is `"<code>: <message>"`, so the model can correct. */
export function toolErrorText(e: Pick<ErrorBody, "code" | "message">): string {
  return `${e.code}: ${e.message}`;
}
