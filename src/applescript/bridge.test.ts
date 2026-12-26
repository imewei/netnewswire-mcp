import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAppleScript } from "./bridge.js";
import { scripts } from "./scripts.js";

/** Runs the real bridge against a fake `osascript` on PATH. */
describe("runAppleScript", () => {
  const originalPath = process.env.PATH;
  let dir: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "nnw-bridge-"));
    process.env.PATH = `${dir}:${originalPath}`;
  });
  afterAll(() => {
    process.env.PATH = originalPath;
    rmSync(dir, { recursive: true });
  });

  const fakeOsascript = (body: string) =>
    writeFileSync(join(dir, "osascript"), `#!/bin/sh\n${body}\n`, { mode: 0o755 });

  // This script contains "-600" itself, which used to turn every failure into
  // "not running" because Node's error message echoes the command.
  const script = scripts.markArticles(["x"], "read");

  it("reports a permission error as itself, not as `not running`", async () => {
    fakeOsascript(`echo "execution error: Not authorized to send Apple events to NetNewsWire. (-1743)" >&2; exit 1`);
    const err = await runAppleScript(script).catch((e: Error) => e);
    expect((err as Error).message).toContain("Not authorized");
    expect((err as Error).message).not.toContain("not running");
  });

  it("reports -600 as not running", async () => {
    fakeOsascript(`echo "execution error: Application isn't running. (-600)" >&2; exit 1`);
    await expect(runAppleScript(script)).rejects.toThrow("NetNewsWire is not running");
  });

  it("reports a subprocess timeout as a timeout", async () => {
    fakeOsascript("exec sleep 5");
    await expect(runAppleScript(script, { timeoutMs: 100 })).rejects.toThrow("timed out after 0.1s");
  });

  it("removes only the newline that osascript adds", async () => {
    fakeOsascript(`printf ' id\\n\\n'`);
    expect(await runAppleScript("BODY")).toBe(" id\n");
  });

  it("checks that the app is running before the script, in one process", async () => {
    fakeOsascript(`printf '%s\\n' "$2"`);
    const sent = await runAppleScript("BODY");
    expect(sent).toMatch(/^if application "NetNewsWire" is not running then error .* number -600\nBODY$/);
  });
});
