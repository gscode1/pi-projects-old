// Bundled and run by log.test.ts: a process that logs, then throws an uncaught error.
import { realClock } from "../../src/clock/index.ts";
import { installCrashHandlers } from "../../src/log/crash.ts";
import { Logger } from "../../src/log/logger.ts";
import { MemorySink, writeCrashFile } from "../../src/log/sinks.ts";

const logsDir = process.argv[2] ?? "";
const logger: Logger = new Logger({
  clock: realClock,
  level: "info",
  sinks: [new MemorySink()],
  pid: process.pid,
  bootId: "boot",
  component: "crash-fixture",
  onFatal: () => writeCrashFile(logsDir, realClock.wallMs(), logger.ring),
});
installCrashHandlers(logger);
logger.debug("before crash", { step: "debug detail" });
logger.info("still fine", { n: 1 });
setTimeout(() => {
  throw new Error("boom");
}, 1);
