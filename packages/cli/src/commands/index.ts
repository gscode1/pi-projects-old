// The command table: one line per verb (see command.ts for the pattern). Order is the order of `pp --help`.

import { chat } from "./chat.ts";
import type { Command } from "./command.ts";
import { daemon } from "./daemon.ts";
import { evalVerb } from "./eval.ts";
import { decide } from "./decide.ts";
import { inbox } from "./inbox.ts";
import { init } from "./init.ts";
import { send } from "./send.ts";
import { status } from "./status.ts";

export const COMMANDS: readonly Command[] = [
  init,
  chat,
  send,
  inbox,
  status,
  daemon,
  ...(__PP_TEST__ ? [evalVerb] : []),
];
export const COMMANDS: readonly Command[] = [init, chat, send, inbox, status, daemon, decide];
