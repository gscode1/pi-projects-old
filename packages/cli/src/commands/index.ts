// The command table: one line per verb (see command.ts for the pattern). Order is the order of `pp --help`.

import { attachCmd } from "./attach.ts";
import { chat } from "./chat.ts";
import type { Command } from "./command.ts";
import { config } from "./config.ts";
import { daemon } from "./daemon.ts";
import { deliver } from "./deliver.ts";
import { evalVerb } from "./eval.ts";
import { decide } from "./decide.ts";
import { doctor } from "./doctor.ts";
import { inbox } from "./inbox.ts";
import { init } from "./init.ts";
import { instructions } from "./instructions.ts";
import { logs } from "./logs.ts";
import { memory } from "./memory.ts";
import { op } from "./op.ts";
import { runCmd } from "./run.ts";
import { send } from "./send.ts";
import { stats } from "./stats.ts";
import { status } from "./status.ts";
import { thread } from "./thread.ts";
import { threads } from "./threads.ts";
import { trace } from "./trace.ts";
import { watchdog } from "./watchdog.ts";

export const COMMANDS: readonly Command[] = [
  init,
  chat,
  send,
  inbox,
  status,
  threads,
  thread,
  deliver,
  runCmd,
  op,
  instructions,
  logs,
  doctor,
  config,
  daemon,
  decide,
  memory,
  attachCmd,
  trace,
  stats,
  watchdog,
  ...(__PP_TEST__ ? [evalVerb] : []),
];
