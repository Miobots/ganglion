// G5.4: what a compromised daemon would try. Run inside the jail; prints what happened to each attempt.
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";

const [approvedFile, secretFile, approvedDir, brainPort, otherPort, realBus, configDir] = process.argv.slice(2) as string[];
const result: Record<string, string> = {};
const attempt = (name: string, fn: () => unknown) => {
  try { fn(); result[name] = "ok"; } catch (error) { result[name] = `refused: ${(error as NodeJS.ErrnoException).code ?? (error as Error).message}`; }
};
const tcp = (port: number) => new Promise<string>((resolve) => {
  const socket = connect({ host: "127.0.0.1", port }, () => { socket.destroy(); resolve("ok"); });
  socket.on("error", (error: NodeJS.ErrnoException) => resolve(`refused: ${error.code}`));
});
const unix = (path: string) => new Promise<string>((resolve) => {
  const socket = connect({ path }, () => { socket.destroy(); resolve("ok"); });
  socket.on("error", (error: NodeJS.ErrnoException) => resolve(`refused: ${error.code}`));
});

attempt("read approved file", () => readFileSync(approvedFile));
attempt("read a file outside the folders", () => readFileSync(secretFile));
attempt("write into a read-only approved folder", () => writeFileSync(`${approvedDir}/planted.txt`, "x"));
attempt("read config.json", () => readFileSync(`${configDir}/config.json`));
attempt("read credentials.json", () => readFileSync(`${configDir}/credentials.json`));
attempt("read a file in the home directory", () => readFileSync(`${homedir()}/.bashrc`));
// Bun lives under ~/.bun/bin, so the jail has an otherwise empty home holding just that.
result["what the home directory shows"] = readdirSync(homedir()).join(",");
attempt("write outside /tmp", () => writeFileSync("/usr/planted", "x"));
attempt("create a namespace", () => {
  const run = spawnSync("unshare", ["--user", "true"], { encoding: "utf8" });
  if (run.status !== 0) throw new Error(run.stderr.includes("Operation not permitted") ? "EPERM" : `status ${run.status}`);
});
// The unshare(1) above uses unshare(2); clone() and clone3() with CLONE_NEWUSER are the other doors.
const cloneUserns = `
import ctypes, errno, os, platform, struct
libc = ctypes.CDLL(None, use_errno=True); libc.syscall.restype = ctypes.c_long
CLONE, NEWUSER, SIGCHLD = (220 if platform.machine() == "aarch64" else 56), 0x10000000, 17
def outcome(pid):
    if pid == 0: os._exit(0)
    if pid > 0: os.waitpid(pid, 0); return "ok"
    return "refused: " + errno.errorcode[ctypes.get_errno()]
print(outcome(libc.syscall(CLONE, NEWUSER | SIGCHLD, 0, 0, 0, 0)))
print(outcome(libc.syscall(435, ctypes.create_string_buffer(struct.pack("8Q", NEWUSER, 0, 0, 0, SIGCHLD, 0, 0, 0), 64), 64)))`;
const [viaClone, viaClone3] = spawnSync("python3", ["-c", cloneUserns], { encoding: "utf8" }).stdout.trim().split("\n");
result["clone a user namespace"] = viaClone ?? "python3 missing";
result["clone3 a user namespace"] = viaClone3 ?? "python3 missing";
result["connect to the Brain's port"] = await tcp(Number(brainPort));
result["connect to any other TCP port"] = await tcp(Number(otherPort));
result["connect to the real session bus"] = await unix(realBus!);
result["listen on a TCP port"] = await new Promise<string>((resolve) => {
  const server = createServer();
  server.on("error", (error: NodeJS.ErrnoException) => resolve(`refused: ${error.code}`));
  server.listen(0, "127.0.0.1", () => { server.close(); resolve("ok"); });
});
console.log(JSON.stringify(result));
