// Plays the jailed daemon: takes the token from the pipe as main.ts does, then runs a "script" that
// looks where a child could: its own environment, the daemon's environ, the daemon's open fds.
import { spawnSync } from "node:child_process";
import { readlinkSync } from "node:fs";
import { readCredentialsFd } from "../../src/pairing.ts";

const fd = Number(process.env.GANGLION_CREDENTIALS_FD);
delete process.env.GANGLION_CREDENTIALS_FD;
const pipe = readlinkSync(`/proc/self/fd/${fd}`); // "pipe:[inode]"
const credentials = readCredentialsFd(fd);
const child = spawnSync("sh", ["-c", "env; cat /proc/$PPID/environ; ls -l /proc/$PPID/fd /proc/self/fd"], { encoding: "utf8" });
console.log(JSON.stringify({
  daemonHasToken: credentials?.token === "laptop-token",
  childSawToken: child.stdout.includes("laptop-token"),
  pipeStillOpen: child.stdout.includes(pipe),
}));
