// `pp` entry point (04 §5). The release bundle is `dist/pp.js`, beside `dist/projectd.js` (04 §7.5).
import { run } from "./cli.ts";

const code = await run(process.argv.slice(2), process.env, process.cwd(), {
  out: (t) => process.stdout.write(t + "\n"),
  err: (t) => process.stderr.write(t + "\n"),
  isTTY: process.stdout.isTTY === true,
});
process.exitCode = code;
