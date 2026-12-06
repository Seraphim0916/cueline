import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const cases = [
  ["lane", ["status", "--unexpected"], "CLAUDE_DESKTOP_LANE_USAGE"],
  ["mailbox", ["claim", "ROOT", "unexpected"], "CLAUDE_DESKTOP_MAILBOX_USAGE"],
  ["mailbox", ["respond", "ROOT"], "CLAUDE_DESKTOP_MAILBOX_USAGE"],
  ["mailbox", ["respond", "ROOT", "req-test-1", "unexpected"], "CLAUDE_DESKTOP_MAILBOX_USAGE"],
];

for (const [command, args, errorCode] of cases) {
  test(`${command} ${args.join(" ")} rejects invalid arguments before any mailbox work`, () => {
    const root = mkdtempSync(join(tmpdir(), "cueline-cli-"));
    try {
      const result = spawnSync(process.execPath, [
        `dist/scripts/claude-desktop-${command}.js`,
        ...args.map((arg) => arg === "ROOT" ? root : arg),
      ], {
        env: { ...process.env, CUELINE_HOST_BRIDGE: root, CUELINE_HOME: root },
        encoding: "utf8",
        input: "",
        timeout: 1_500,
      });
      assert.equal(result.status, 2, result.stderr || String(result.error ?? result.stdout));
      assert.equal(result.stdout, "");
      assert.match(result.stderr, new RegExp(`^${errorCode}: usage:`));
      assert.deepEqual(readdirSync(root), []);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}
