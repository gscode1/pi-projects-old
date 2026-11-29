// `pnpm probes [--only S8,S9]`: runs stage-A probes and merges results into results/<os>.json.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { release, tmpdir } from "node:os";
import { join } from "node:path";
import { s01 } from "./probes/s01.ts";
import { s02 } from "./probes/s02.ts";
import { s03 } from "./probes/s03.ts";
import { s05 } from "./probes/s05.ts";
import { s08, s08c, s08d } from "./probes/s08.ts";
import { s09 } from "./probes/s09.ts";
import { s10 } from "./probes/s10.ts";
import { s12 } from "./probes/s12.ts";
import { s13 } from "./probes/s13.ts";
import { s15 } from "./probes/s15.ts";
import { s15b } from "./probes/s15b.ts";
import { s22 } from "./probes/s22.ts";
import { OS, type ProbeResult } from "./lib/result.ts";
import { PI_PIN, PROBES_ROOT, piRoot } from "./lib/spawn.ts";

// Temp XDG dirs for the harness itself; children get only the 03 §1.4 allowlist and a temp HOME.
const xdg = mkdtempSync(join(tmpdir(), "pp-probe-xdg-"));
for (const k of ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"])
  process.env[k] = join(xdg, k.toLowerCase());

const probes = [s01, s22, s15, s05, s02, s03, s08, s08c, s08d, s15b, s09, s10, s12, s13];
const only = process.argv.includes("--only")
  ? process.argv[process.argv.indexOf("--only") + 1]!.split(",").map((s) => s.toUpperCase())
  : undefined;

function osVersion(): string {
  try {
    if (process.platform === "darwin")
      return `macOS ${execFileSync("sw_vers", ["-productVersion"], { encoding: "utf8" }).trim()} (Darwin ${release()}, ${process.arch})`;
    const osr = readFileSync("/etc/os-release", "utf8");
    const name = /PRETTY_NAME="([^"]+)"/.exec(osr)?.[1] ?? "Linux";
    return `${name} (kernel ${release()}, ${process.arch})`;
  } catch {
    return `${process.platform} ${release()}`;
  }
}

const outDir = join(PROBES_ROOT, "results");
mkdirSync(outDir, { recursive: true });
const outFile = join(outDir, `${OS}.json`);
const prev = existsSync(outFile)
  ? (JSON.parse(readFileSync(outFile, "utf8")) as { probes: Record<string, ProbeResult> })
  : undefined;
const piPkg = JSON.parse(readFileSync(join(piRoot(), "package.json"), "utf8")) as { version: string };
const out = {
  os: OS,
  os_version: osVersion(),
  node: process.version,
  pi: { package: "@earendil-works/pi-coding-agent", version: piPkg.version, pin: PI_PIN },
  updated_at: new Date().toISOString(),
  probes: { ...(prev?.probes ?? {}) } as Record<string, ProbeResult>,
};

for (const p of probes) {
  if (only && !only.includes(p.id.toUpperCase())) continue;
  if (p.os && p.os !== OS) {
    console.log(`${p.id}: skipped on ${OS}`);
    continue;
  }
  const t0 = performance.now();
  process.stdout.write(`${p.id} ${p.title} ... `);
  let r: ProbeResult;
  try {
    r = await p.run();
  } catch (e) {
    r = {
      id: p.id,
      os: OS,
      runs: 0,
      passes: 0,
      pass: false,
      status: "fail",
      criterion: "",
      metrics: {},
      notes: [`harness error: ${e instanceof Error ? e.stack : String(e)}`],
    };
  }
  (r.metrics as Record<string, unknown>).wall_ms = Math.round(performance.now() - t0);
  out.probes[p.id] = r;
  console.log(`${r.status} ${r.passes}/${r.runs}`);
  writeFileSync(outFile, `${JSON.stringify(out, null, 2)}\n`);
}
console.log(`wrote ${outFile}`);
process.exit(0);
