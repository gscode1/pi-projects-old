// uncaughtException / unhandledRejection → fatal record → crash file → exit 70 (04 §5, §7.2).

import type { Logger } from "./logger.ts";

export const EXIT_INTERNAL = 70;

export function installCrashHandlers(logger: Logger, exit: (code: number) => never = process.exit): void {
  const die = (err: unknown) => {
    try {
      logger.fatal("uncaught error", {}, err);
    } finally {
      exit(EXIT_INTERNAL);
    }
  };
  process.on("uncaughtException", die);
  process.on("unhandledRejection", die);
}
