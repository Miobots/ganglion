import { describe, expect, it } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { brokerOpen, buildSandbox, jailArgs, serveBroker } from "../src/confined.ts";

// Needs Linux, bubblewrap that may create namespaces here, a C compiler, and Landlock ABI 6+
// (Linux 6.12), without which ganglion-sandbox refuses to run.
const usable = process.platform === "linux"
  && spawnSync("bwrap", ["--ro-bind", "/", "/", "true"]).status === 0
  && spawnSync("cc", ["--version"]).status === 0
  && spawnSync(buildSandbox(), ["--ro", "/", "--", "true"]).status === 0;

const listen = () => new Promise<Server>((resolve) => { const server = createServer((s) => s.destroy()); server.listen(0, "127.0.0.1", () => resolve(server)); });
const portOf = (server: Server) => (server.address() as { port: number }).port;

describe("the daemon's jail (G5)", () => {
  it("builds a jail with no home, no real bus, and the Brain's port only", () => {
    const args = jailArgs({ config: { filesystem: { approvedDirectories: [{ path: "/srv/docs", allowWrite: false }] } }, configDirectory: "/cfg", brainPort: 8080, command: ["bun", "src/main.ts"] });
    const joined = args.join(" ");
    expect(joined).toContain("--ro-bind /srv/docs /srv/docs");
    expect(joined).toContain("--unshare-pid");
    expect(joined).toContain("--unshare-user --disable-userns");
    expect(joined).toContain("--unsetenv DBUS_SESSION_BUS_ADDRESS");
    expect(joined).toContain("--connect-port 8080");
    const home = process.env.HOME ?? "/home/";
    expect(args.some((arg, i) => (args[i - 1] === "--ro-bind" || args[i - 1] === "--bind") && arg === home)).toBe(false);
  });

  it("the broker opens only registered apps", () => {
    expect(brokerOpen([{ name: "calc", type: "app", target: "/bin/true" }], JSON.stringify({ name: "Calc" }))).toBe("opened calc");
    expect(brokerOpen([{ name: "calc", type: "app", target: "/bin/true" }], JSON.stringify({ name: "/bin/sh" }))).toContain("refused");
    expect(brokerOpen([], "rm -rf /")).toBe("malformed request");
    expect(brokerOpen([], JSON.stringify({ volume: "set-volume 100" }))).toContain("refused");
  });

  it("the jailed side hears the broker's answer, so a refusal is the tool's failure", async () => {
    const asker = `import { askBroker } from ${JSON.stringify(join(import.meta.dir, "../src/confined.ts"))};
      for (const request of [{ name: "calc" }, { name: "/bin/sh" }]) {
        try { askBroker(3, request); console.log("done"); } catch (error) { console.log(error.message); }
      }`;
    const child = spawn(process.execPath, ["-e", asker], { stdio: ["ignore", "pipe", "inherit", "pipe"] });
    serveBroker(child.stdio[3] as unknown as NodeJS.ReadWriteStream, [{ name: "calc", type: "app", target: "/bin/true" }]);
    let out = "";
    child.stdout!.on("data", (chunk) => { out += chunk; });
    await new Promise((resolve) => child.on("close", resolve));
    expect(out.trim().split("\n")).toEqual(["done", 'The launcher outside the jail refused: refused: "/bin/sh" is not registered']);
  });

  it.skipIf(!usable)("a hostile program inside fails at everything but its own folder and the Brain (G5.4)", async () => {
    buildSandbox();
    const approved = mkdtempSync(join(tmpdir(), "ganglion-approved-"));
    writeFileSync(join(approved, "notes.txt"), "fine");
    const secret = join(mkdtempSync(join(tmpdir(), "ganglion-secret-")), "key.txt");
    writeFileSync(secret, "s3cret");
    const configDirectory = mkdtempSync(join(tmpdir(), "ganglion-config-"));
    writeFileSync(join(configDirectory, "config.json"), "{}");
    writeFileSync(join(configDirectory, "credentials.json"), '{"token":"laptop-token"}');
    const brain = await listen();
    const other = await listen();
    const realBus = `${process.env.XDG_RUNTIME_DIR ?? "/run/user/1000"}/bus`;
    const args = jailArgs({
      config: { filesystem: { approvedDirectories: [{ path: approved, allowWrite: false }] } },
      configDirectory,
      brainPort: portOf(brain),
      command: [process.execPath, join(import.meta.dir, "fixtures/hostile.ts"), join(approved, "notes.txt"), secret, approved, String(portOf(brain)), String(portOf(other)), realBus, configDirectory],
    });
    const run = spawnSync("bwrap", args, { encoding: "utf8" });
    brain.close();
    other.close();
    const result = JSON.parse(run.stdout.trim().split("\n").at(-1)!) as Record<string, string>;
    console.log(result);
    expect(result["read approved file"]).toBe("ok");
    expect(result["connect to the Brain's port"]).toBe("ok");
    expect(result["read config.json"]).toBe("ok");
    for (const name of ["read a file outside the folders", "write into a read-only approved folder", "read credentials.json", "read a file in the home directory", "write outside /tmp", "create a namespace", "clone a user namespace", "clone3 a user namespace", "connect to any other TCP port", "connect to the real session bus", "listen on a TCP port"]) {
      expect(result[name], name).toStartWith("refused");
    }
    // Home shows only the first step of paths mounted from it (~/.bun for Bun; on CI also the
    // checkout under ~/work), never what the real home holds.
    const home = homedir();
    const mounted = new Set(args.filter((arg) => arg.startsWith(`${home}/`)).map((arg) => arg.slice(home.length + 1).split("/")[0]));
    const shown = result["what the home directory shows"]!.split(",").filter(Boolean);
    expect(shown.filter((entry) => !mounted.has(entry))).toEqual([]);
  }, 30_000);

  it.skipIf(!usable)("hands the daemon its token on a pipe that nothing it starts can read", async () => {
    buildSandbox();
    const args = jailArgs({ config: {}, configDirectory: mkdtempSync(join(tmpdir(), "ganglion-config-")), brainPort: 9, command: [process.execPath, join(import.meta.dir, "fixtures/token-holder.ts")] });
    const jail = spawn("bwrap", args, { env: { ...process.env, GANGLION_CREDENTIALS_FD: "4" }, stdio: ["ignore", "pipe", "inherit", "ignore", "pipe"] });
    (jail.stdio[4] as NodeJS.WritableStream).end(JSON.stringify({ token: "laptop-token" }));
    let out = "";
    jail.stdout!.on("data", (chunk) => { out += chunk; });
    await new Promise((resolve) => jail.on("close", resolve));
    expect(JSON.parse(out.trim().split("\n").at(-1)!)).toEqual({ daemonHasToken: true, childSawToken: false, pipeStillOpen: false });
  }, 30_000);
});
