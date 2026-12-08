// Thin bridge to the printed Go CLI (gpsjam-pp-cli). Every analytics query runs
// there; this server only adds the MCP Apps views, events and skills on top.

import { execFile } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";

const here = process.cwd();

export const CLI_PATH =
  process.env.GPSJAM_CLI ?? path.resolve(here, "../cli/bin/gpsjam-pp-cli");
export const DATA_HOME =
  process.env.GPSJAM_HOME ?? path.resolve(here, ".gpsjam-data");
export const BASE_URL = process.env.GPSJAM_BASE_URL ?? "http://localhost:8787";

if (!existsSync(DATA_HOME)) mkdirSync(DATA_HOME, { recursive: true });

export class CliError extends Error {
  constructor(
    message: string,
    readonly stderr: string,
    readonly code: number | null
  ) {
    super(message);
  }
}

function env(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GPSJAM_BASE_URL: BASE_URL,
    GPSJAM_HOME: DATA_HOME,
    GPSJAM_CONFIG: path.join(DATA_HOME, "config.toml"),
    GPSJAM_NO_LEARN: "1",
    NO_COLOR: "1",
  };
}

/** Run the CLI and parse its JSON stdout. */
export function cli<T = any>(args: string[], timeoutMs = 120_000): Promise<T> {
  return new Promise((resolve, reject) => {
    execFile(
      CLI_PATH,
      [...args, "--no-input"],
      { env: env(), timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          const msg =
            tryJson(stdout)?.error ??
            stderr.trim().split("\n").filter(Boolean).at(-1) ??
            err.message;
          reject(new CliError(`gpsjam-pp-cli ${args[0]}: ${msg}`, stderr, (err as any).code ?? null));
          return;
        }
        const parsed = tryJson(stdout);
        if (parsed === undefined) {
          reject(new CliError(`gpsjam-pp-cli ${args[0]}: output was not JSON`, stderr, 0));
          return;
        }
        resolve(parsed as T);
      }
    );
  });
}

function tryJson(s: string): any {
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
}

/** Build CLI flags from an object, skipping undefined/empty values. */
export function flags(o: Record<string, string | number | boolean | undefined | null>): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(o)) {
    if (v === undefined || v === null || v === "" || v === false) continue;
    const name = "--" + k.replace(/_/g, "-");
    if (v === true) out.push(name);
    else out.push(name, String(v));
  }
  return out;
}

/** Live feed status straight from the API (generated `status` command). */
export async function feedStatus(): Promise<any> {
  const r = await cli(["status", "--json", "--no-cache"]);
  return r.results ?? r;
}

export async function regions(): Promise<Array<{ id: string; name: string; bbox: number[] }>> {
  const r = await cli(["regions", "--json"]);
  const res = r.results ?? r;
  return res.regions ?? res;
}
