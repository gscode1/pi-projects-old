// `pp` entry point (04 §5). The release bundle is `dist/pp.js`, beside `dist/projectd.js` (04 §7.5).
import { createInterface } from "node:readline";
import { run } from "./cli.ts";

const code = await run(process.argv.slice(2), process.env, process.cwd(), {
  out: (t) => process.stdout.write(t + "\n"),
  err: (t) => process.stderr.write(t + "\n"),
  isTTY: process.stdout.isTTY === true,
  confirm: (question) =>
    new Promise((resolve) => {
      // The question goes to stderr so stdout stays the result (or the one JSON object).
      const rl = createInterface({ input: process.stdin, output: process.stderr });
      let answered = false;
      rl.question(`${question} [y/N] `, (a) => {
        answered = true;
        rl.close();
        resolve(/^y(es)?$/iu.test(a.trim()));
      });
      rl.once("close", () => {
        if (!answered) resolve(false);
      });
    }),
});
process.exitCode = code;
