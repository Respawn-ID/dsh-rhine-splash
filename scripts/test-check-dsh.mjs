import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// This fixture only supplies the HTTP hosts and JSONL store. Other UI contracts are
// intentionally absent, so compare the affected rows instead of the total.
const dir = mkdtempSync(join(tmpdir(), "rhine-contracts-"));
const checker = fileURLToPath(new URL("./check-dsh.mjs", import.meta.url));
const authorize = 'ctx.on("webserver/authorize", decide)';
const dispatch = 'ctx.bail("webserver/authorize", request, policy); responder.handler(req, res, admission.peer)';
function check(connection, webServer, supported, files = true) {
  writeFileSync(join(dir, "connection.js"), `super(ctx, "connection"); ${connection}`);
  writeFileSync(join(dir, "server.js"), `super(ctx, "webServer"); webServer.register(route); ${webServer}`);
  const run = spawnSync(process.execPath, [checker, dir], { encoding: "utf8" });
  assert.equal(run.status, 1, run.stderr);
  const rows = run.stdout.split("\n");
  for (const feature of ["billing", "archives", "records", "update", "windowsNotify"]) {
    const row = rows.find((line) => line.startsWith(feature + ": "));
    assert.ok(row, feature);
    assert.equal(row.includes("requestRejection"), !supported, row);
  }
  assert.equal(rows.includes("windowsNotify: ok"), supported);
  assert.equal(rows.includes("records: ok"), supported && files);
  assert.equal(rows.some((row) => row.startsWith("archives: ") && row.includes("JSONL")), !files);
}
try {
  // An unrelated caller and the upgrade path must not satisfy the HTTP check.
  writeFileSync(join(dir, "other.js"), 'ctx.connection.requestRejection(req); route.handler(req, socket, head, admission.peer)');
  check(authorize, dispatch, true, false);
  writeFileSync(join(dir, "storage.js"), '"session-persistence-jsonl"; sessionPersistence; this.root = dir; locate(meta) {} async list() {}');
  check("requestRejection(request) {}", "responder.handler(req, res)", true);
  check(authorize, dispatch, true);
  check("", dispatch, false);
  check(authorize, dispatch.replace(", admission.peer", ""), false);
  check("", "", false);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log("Harness contract tests passed (legacy, admitted peer and missing HTTP APIs).");
