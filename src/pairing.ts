import { closeSync, readFileSync } from "node:fs";
import { chmod, mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { FilesystemPolicy } from "./mcp/types.ts";
import type { AppLauncherPolicy } from "./mcp/adapters/app-launcher.ts";
import type { RegisteredScript } from "./mcp/adapters/script-runner.ts";

/**
 * Where a paired daemon keeps what pairing gave it (G0.2, G0.3).
 *
 * `credentials.json` holds this laptop's own token, readable by this user only. `config.json` holds
 * the approved folders a human named at pairing. No tool writes either file, so the agent can never
 * widen the folder list; only re-pairing or a human editing the file can.
 */
export interface Credentials {
  brain_url: string;
  device_id: string;
  token: string;
}

export interface PairedConfig {
  filesystem?: FilesystemPolicy;
  /** The apps and sites `open_app_or_url` may open, written by a human (G2.1). */
  appLauncher?: AppLauncherPolicy;
  /** The scripts `run_script` may trigger, by id, written by a human (G2.2). */
  scripts?: RegisteredScript[];
  /** Also ask for approvals on this laptop's desktop (G2.3). Off unless a human turns it on. */
  desktopApprovals?: boolean;
  /** Per-tool tier overrides a human set (G6.1); see `src/tiers.ts`. */
  tiers?: Record<string, "read" | "action">;
  /** MCP servers a human added (G6.2); their tools start at the strictest tier. */
  connectors?: ConnectorConfig[];
}

export interface ConnectorConfig {
  /** Prefix for its tools, e.g. "notes" → "notes.search". */
  name: string;
  /** Program that speaks MCP on stdin/stdout, and its fixed arguments. */
  command: string;
  args?: string[];
}

/** Writes `config.json` alone, for the settings window. Credentials are never touched. */
export async function savePairedConfig(config: PairedConfig, dir = configDir()): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(join(dir, "config.json"), `${JSON.stringify(config, null, 2)}\n`, { mode: 0o644 });
}

export function configDir(): string {
  return process.env.GANGLION_CONFIG_DIR
    ?? join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "miobots-ganglion");
}

/** Resolves each folder to its real path and checks it is a directory. Read-only by default. */
export async function approvedFolders(folders: string[]): Promise<FilesystemPolicy | undefined> {
  if (folders.length === 0) return undefined;
  const approvedDirectories = [];
  for (const folder of folders) {
    approvedDirectories.push({ path: await approvedFolderPath(folder), allowWrite: false });
  }
  return { approvedDirectories };
}

/**
 * A folder's real path, if it may be approved: a directory, and not `/` or anything holding the
 * home directory, which would hand over SSH keys, browser profiles and credentials.json itself.
 */
export async function approvedFolderPath(folder: string): Promise<string> {
  const real = await realpath(folder); // resolve first: the policy compares real paths
  if (!(await stat(real)).isDirectory()) throw new Error(`Not a folder: ${folder}`);
  const home = await realpath(homedir()).catch(() => homedir());
  if (real === "/" || `${home}/`.startsWith(`${real.replace(/\/$/, "")}/`)) {
    throw new Error(`${folder} holds the whole home directory or more; approve a folder inside it`);
  }
  return real;
}

export async function savePairing(credentials: Credentials, config: PairedConfig, dir = configDir()): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const credentialsPath = join(dir, "credentials.json");
  await writeFile(credentialsPath, `${JSON.stringify(credentials, null, 2)}\n`, { mode: 0o600 });
  await chmod(credentialsPath, 0o600); // writeFile's mode does not apply to an existing file
  await writeFile(join(dir, "config.json"), `${JSON.stringify(config, null, 2)}\n`, { mode: 0o644 });
}

async function readJson<T>(path: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export function readCredentials(dir = configDir()): Promise<Credentials | undefined> {
  return readJson<Credentials>(join(dir, "credentials.json"));
}

export function readPairedConfig(dir = configDir()): Promise<PairedConfig | undefined> {
  return readJson<PairedConfig>(join(dir, "config.json"));
}

/** Reads credentials from an inherited pipe and closes it, so nothing started later inherits it. */
export function readCredentialsFd(fd: number): Credentials | undefined {
  try {
    const text = readFileSync(fd, "utf8");
    return text ? JSON.parse(text) as Credentials : undefined;
  } finally {
    closeSync(fd);
  }
}
