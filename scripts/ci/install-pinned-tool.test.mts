import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  assertSupportedHost,
  PINNED_TOOLS,
  verifyArchiveChecksum,
} from "./install-pinned-tool.mts";

// Independent SHA-256 of the ASCII string "synthetic-archive-payload" (never computed via code under test).
const EXPECTED_PAYLOAD_SHA256 = "9c94c9474c1c6e5e45c400dd4b9aad346b4db4bfe8479f2cae668cf9000689fb";

test("all pinned CI security tools declare HTTPS URLs and 64-hex SHA256 digests", () => {
  for (const [name, spec] of Object.entries(PINNED_TOOLS)) {
    assert.match(spec.url, /^https:\/\/github\.com\//, `${name} URL must be GitHub HTTPS`);
    assert.match(spec.sha256, /^[0-9a-f]{64}$/, `${name} sha256 must be 64 lowercase hex chars`);
    assert.ok(spec.version.length > 0 && spec.binaryName.length > 0);
  }
});

test("verifyArchiveChecksum accepts known hardcoded SHA256 digest and rejects tampered bytes", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "machina-sha-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "sample.tar.gz");
  writeFileSync(file, "synthetic-archive-payload");
  assert.equal(verifyArchiveChecksum(file, EXPECTED_PAYLOAD_SHA256), EXPECTED_PAYLOAD_SHA256);
  assert.throws(() => verifyArchiveChecksum(file, "0".repeat(64)), /SHA256 mismatch/);
});

test("assertSupportedHost allows linux-x64 and rejects non-linux or arm64 hosts", () => {
  assert.doesNotThrow(() => assertSupportedHost("linux", "x64"));
  assert.throws(() => assertSupportedHost("win32", "x64"), /unsupported host/i);
  assert.throws(() => assertSupportedHost("darwin", "arm64"), /unsupported host/i);
});
