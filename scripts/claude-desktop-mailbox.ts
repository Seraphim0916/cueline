#!/usr/bin/env node

import { publishHostMailboxResponse, waitForHostMailboxRequest } from "../src/browser/claude-desktop/host-mailbox.js";
import type { FileBridgeResponse } from "../src/browser/claude-desktop/file-bridge.js";

async function readStdin(): Promise<string> {
  let raw = "";
  for await (const chunk of process.stdin) raw += String(chunk);
  return raw;
}

const [command, root, id, ...extra] = process.argv.slice(2);
if (
  root !== undefined && root.trim() !== "" && command === "claim" && id === undefined
) {
  process.stdout.write(`${JSON.stringify(await waitForHostMailboxRequest(root))}\n`);
} else if (
  root !== undefined && root.trim() !== "" && command === "respond" &&
  id !== undefined && id.trim() !== "" && extra.length === 0
) {
  const raw = await readStdin();
  const response = JSON.parse(raw) as FileBridgeResponse;
  if (response.id !== id) {
    throw new Error(`response id ${response.id} does not match expected ${id}`);
  }
  await publishHostMailboxResponse(root, response);
  process.stdout.write(`${JSON.stringify({ id: response.id, published: true })}\n`);
} else {
  console.error("CLAUDE_DESKTOP_MAILBOX_USAGE: usage: cueline-claude-desktop-mailbox claim <bridge-root> | respond <bridge-root> <request-id>");
  process.exitCode = 2;
}
