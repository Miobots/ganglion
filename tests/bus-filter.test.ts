import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Message, MessageType, Variant, sessionBus, type MessageBus } from "dbus-next";
import { startBusProxy } from "../src/confined.ts";
import { ScreenshotPortal } from "../src/mcp/portal.ts";
import { createDesktopApprovalSurface } from "../src/mcp/desktop-approval.ts";
import { MediaControlAdapter } from "../src/mcp/adapters/media-control.ts";

/**
 * The jail's D-Bus filter (confined.ts BUS_RULES) against a private bus: a throwaway dbus-daemon
 * with no service directories, fake portal / notification / player services, and the real
 * xdg-dbus-proxy in front. Nothing reaches the desktop session and nothing is shown.
 */
const usable = process.platform === "linux"
  && spawnSync("dbus-daemon", ["--version"]).status === 0
  && spawnSync("xdg-dbus-proxy", ["--version"]).status === 0
  && spawnSync("gdbus", ["help"]).status === 0;

const dir = mkdtempSync(join(tmpdir(), "ganglion-bus-"));
const busPath = join(dir, "bus");
const proxyPath = join(dir, "proxy");
let daemon: ChildProcess | undefined;
let proxy: ChildProcess | undefined;
let service: MessageBus | undefined;
const received: string[] = [];
const savedAddress = process.env.DBUS_SESSION_BUS_ADDRESS;

async function waitFor(path: string): Promise<void> {
  for (let i = 0; i < 100 && !existsSync(path); i++) await new Promise((r) => setTimeout(r, 20));
}

function broadcast(path: string, iface: string, member: string, signature: string, body: unknown[]): void {
  service!.send(Message.newSignal(path, iface, member, signature, body));
}

beforeAll(async () => {
  if (!usable) return;
  writeFileSync(join(dir, "bus.conf"), `<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN" "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
<busconfig><type>session</type><listen>unix:path=${busPath}</listen><auth>EXTERNAL</auth>
<policy context="default"><allow send_destination="*" eavesdrop="true"/><allow eavesdrop="true"/><allow own="*"/></policy></busconfig>`);
  daemon = spawn("dbus-daemon", [`--config-file=${join(dir, "bus.conf")}`, "--nofork", "--nopidfile"], { stdio: "ignore" });
  await waitFor(busPath);
  service = sessionBus({ busAddress: `unix:path=${busPath}` });
  for (const name of ["org.freedesktop.portal.Desktop", "org.freedesktop.Notifications", "org.mpris.MediaPlayer2.fake"]) await service.requestName(name, 0);
  service.addMethodHandler((msg: Message) => {
    received.push(`${msg.interface}.${msg.member}@${msg.path}`);
    const reply = (signature = "", body: unknown[] = []) => { service!.send(Message.newMethodReturn(msg, signature, body)); return true; };
    if (msg.member === "Screenshot") {
      const image = join(dir, "shot.png");
      writeFileSync(image, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0]));
      const handle = `/org/freedesktop/portal/desktop/request/${msg.sender!.slice(1).replace(".", "_")}/t`;
      setTimeout(() => broadcast(handle, "org.freedesktop.portal.Request", "Response", "ua{sv}", [0, { uri: new Variant("s", `file://${image}`) }]), 100);
      return reply("o", [handle]);
    }
    if (msg.member === "Notify") {
      setTimeout(() => broadcast("/org/freedesktop/Notifications", "org.freedesktop.Notifications", "ActionInvoked", "us", [7, "approve"]), 100);
      return reply("u", [7]);
    }
    if (msg.member === "Get") return reply("v", [new Variant("s", "Playing")]);
    return reply();
  });
  proxy = await startBusProxy(`unix:path=${busPath}`, proxyPath);
  process.env.DBUS_SESSION_BUS_ADDRESS = `unix:path=${proxyPath}`;
});

afterAll(() => {
  if (savedAddress === undefined) delete process.env.DBUS_SESSION_BUS_ADDRESS;
  else process.env.DBUS_SESSION_BUS_ADDRESS = savedAddress;
  service?.disconnect();
  proxy?.kill();
  daemon?.kill();
});

describe("the jail's D-Bus filter (G5, GANGLION_DECISIONS 36)", () => {
  it.skipIf(!usable)("lets the screenshot, notification and playback calls the code makes through", async () => {
    const shot = await new ScreenshotPortal().capture({ interactive: false });
    expect(shot.mimeType).toBe("image/png");
    expect(existsSync(join(dir, "shot.png"))).toBe(false);
    expect(await createDesktopApprovalSurface()({ approval_id: "a", tool_name: "run_script", args: { id: "x" }, expires_at: Date.now() + 5_000 })).toBe(true);
    expect(await new MediaControlAdapter().control("play_pause")).toMatchObject({ status: "done", player: "fake" });
    expect(received).toContain("org.mpris.MediaPlayer2.Player.PlayPause@/org/mpris/MediaPlayer2");
  }, 20_000);

  it.skipIf(!usable)("refuses every other method: OpenURI, Introspect, another player or notification method", async () => {
    const client = sessionBus({ busAddress: `unix:path=${proxyPath}` });
    const call = (destination: string, path: string, iface: string, member: string, signature = "", body: unknown[] = []) =>
      client.call(new Message({ type: MessageType.METHOD_CALL, destination, path, interface: iface, member, signature, body }))
        .then(() => "ok", (error: Error & { type?: string }) => `refused: ${error.type ?? error.message}`);
    const before = received.length;
    const attempts = {
      openUri: await call("org.freedesktop.portal.Desktop", "/org/freedesktop/portal/desktop", "org.freedesktop.portal.OpenURI", "OpenURI", "ssa{sv}", ["", "https://example.com", {}]),
      screencast: await call("org.freedesktop.portal.Desktop", "/org/freedesktop/portal/desktop", "org.freedesktop.portal.ScreenCast", "CreateSession", "a{sv}", [{}]),
      introspectPortal: await call("org.freedesktop.portal.Desktop", "/org/freedesktop/portal/desktop", "org.freedesktop.DBus.Introspectable", "Introspect"),
      screenshotElsewhere: await call("org.freedesktop.portal.Desktop", "/elsewhere", "org.freedesktop.portal.Screenshot", "Screenshot", "sa{sv}", ["", {}]),
      notificationServerInfo: await call("org.freedesktop.Notifications", "/org/freedesktop/Notifications", "org.freedesktop.Notifications", "GetServerInformation"),
      playerOpenUri: await call("org.mpris.MediaPlayer2.fake", "/org/mpris/MediaPlayer2", "org.mpris.MediaPlayer2.Player", "OpenUri", "s", ["file:///etc/passwd"]),
      playerSet: await call("org.mpris.MediaPlayer2.fake", "/org/mpris/MediaPlayer2", "org.freedesktop.DBus.Properties", "Set", "ssv", ["org.mpris.MediaPlayer2.Player", "Volume", new Variant("d", 1)]),
    };
    client.disconnect();
    for (const [name, outcome] of Object.entries(attempts)) expect(outcome, name).toStartWith("refused");
    expect(received.slice(before)).toEqual([]);
  });
});
