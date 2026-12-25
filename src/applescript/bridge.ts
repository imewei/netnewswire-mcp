import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

interface RunOptions {
  /** osascript subprocess timeout in ms. Defaults to 60s. */
  timeoutMs?: number;
}

const NOT_RUNNING =
  "NetNewsWire is not running. Please launch NetNewsWire and try again.";

// `tell application` would launch a quit app; `is not running` does not.
// Checking inside the same script saves a second osascript spawn per call.
const RUNNING_GUARD = `if application "NetNewsWire" is not running then error "${NOT_RUNNING}" number -600`;

/**
 * Execute an AppleScript string via osascript and return stdout.
 * Throws if NetNewsWire is not running or the script fails.
 */
export async function runAppleScript(
  script: string,
  options: RunOptions = {}
): Promise<string> {
  // Long default to accommodate large NetNewsWire libraries. Scripts that are
  // inherently slow should also wrap their work in `with timeout` at the
  // AppleScript layer, which caps individual Apple Events.
  const timeout = options.timeoutMs ?? 60_000;
  try {
    const { stdout } = await execFileAsync(
      "osascript",
      ["-e", `${RUNNING_GUARD}\n${script}`],
      {
        // A date search returns up to `limit` rows per feed before trimming:
        // 8 MB for 274 feeds. Exceeding this fails the whole call.
        maxBuffer: 100 * 1024 * 1024,
        timeout,
      }
    );
    return stdout.trim();
  } catch (error: unknown) {
    const { killed, stderr, message } = error as Error & {
      killed?: boolean;
      stderr?: string;
    };
    // Classify on stderr only: `message` echoes the whole script, and our
    // scripts contain "-600" in their own error handlers.
    if (stderr?.includes("(-600)")) {
      throw new Error(NOT_RUNNING);
    }
    if (killed) {
      throw new Error(`AppleScript timed out after ${timeout / 1000}s. If it was marking articles, some may already be marked; it is safe to repeat the call.`);
    }
    throw new Error(`AppleScript error: ${stderr?.trim() || message}`);
  }
}
