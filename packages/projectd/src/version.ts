/** Exact pi pin (AGENTS.md, 04 §7.5). `check:pins` asserts it equals the declared dependency. */
export const PI_PIN = "1.7.0";
export const PKG_VERSION: string = __PP_PKG_VERSION__;
export const BUILD: "release" | "test" = __PP_TEST__ ? "test" : "release";
