import "server-only";
import { execFile } from "node:child_process";
import { RelayError, relayDraftForOwner } from "./relay";

/**
 * Relay's files (scripts/rebattery/relay_files.py): the files an email can carry, and attaching one to a draft. A file
 * someone sent us that goes to anyone else is cleaned of who sent it first (names, company, contacts, the traceable
 * fields of test reports, QR codes), or refused. Used by Alex's Claude chat and Relay's writer.
 */
const SCRIPT = process.env.RELAY_FILES || "/root/denchclaw/scripts-live/scripts/rebattery/relay_files.py";

function runFiles(args: string[], timeout: number): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    execFile("/usr/bin/python3", [SCRIPT, ...args], { timeout, maxBuffer: 4 << 20, cwd: "/root/denchclaw/scripts-live" }, (error, stdout) => {
      let answer: Record<string, unknown> | null = null;
      try { answer = JSON.parse(stdout || "null"); } catch { /* below */ }
      if (answer && typeof answer.error === "string") return reject(new RelayError(409, answer.error));
      if (error || !answer) return reject(new RelayError(502, "Relay couldn't handle the file. Try again."));
      resolve(answer);
    });
  });
}

/** The files Relay can attach to this email's drafts: this thread, other threads with them, the other drafts' people, signed documents. */
export async function listFiles(itemId: string): Promise<Record<string, unknown>> {
  return runFiles(["list", "--item", itemId], 60_000);
}

/** Attach one file (by the message it came on and its filename) to a draft of Alex's. name: a neutral filename for a cleaned copy. */
export async function attachFile(ownerId: string, draftId: string, messageId: string, file: string, name: string | null, dryRun: boolean): Promise<Record<string, unknown>> {
  const draft = await relayDraftForOwner(draftId, ownerId);
  if (!draft?.owner_ok) throw new RelayError(404, "That draft isn't Alex's.");
  return runFiles(["attach", "--draft", draftId, "--message", messageId, "--file", file, ...(name ? ["--name", name] : []), ...(dryRun ? ["--dry-run"] : [])], 300_000);
}

/**
 * Attach a file Alex uploaded in his Claude chat (path under its uploads folder) to a draft of Alex's, as it is: his own
 * file, so it isn't cleaned. relay_files.py refuses any path outside the uploads folder. name: what it is called in the email.
 */
export async function attachUpload(ownerId: string, draftId: string, path: string, name: string | null, dryRun: boolean): Promise<Record<string, unknown>> {
  const draft = await relayDraftForOwner(draftId, ownerId);
  if (!draft?.owner_ok) throw new RelayError(404, "That draft isn't Alex's.");
  return runFiles(["attach-upload", "--draft", draftId, "--path", path, ...(name ? ["--name", name] : []), ...(dryRun ? ["--dry-run"] : [])], 120_000);
}
