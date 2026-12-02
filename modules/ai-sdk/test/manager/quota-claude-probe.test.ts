import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { getClaudeQuota } from "../../src/manager/quota/claude.ts";

test("falls back to the next probe model when the first one 404s (retired model)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ai-manager-claude-probe-"));
  const realFetch = globalThis.fetch;
  const models: string[] = [];
  globalThis.fetch = (async (_url: any, init: any) => {
    const { model } = JSON.parse(init.body);
    models.push(model);
    if (models.length === 1) {
      return new Response('{"type":"error","error":{"type":"not_found_error"}}', { status: 404 });
    }
    return new Response("{}", {
      status: 200,
      headers: {
        "anthropic-ratelimit-unified-status": "allowed",
        "anthropic-ratelimit-unified-5h-utilization": "0.08",
        "anthropic-ratelimit-unified-5h-reset": "1796202000",
      },
    });
  }) as typeof fetch;
  try {
    const q = await getClaudeQuota({
      cacheDir: dir,
      forceRefresh: true,
      credential: { kind: "api-key", token: "k", fingerprintInput: "k" },
    });
    assert.equal(models.length, 2);
    assert.notEqual(models[0], models[1]);
    assert.equal(q.source, "fresh");
    assert.equal(q.fiveHour.usedPercent, 8);
  } finally {
    globalThis.fetch = realFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});
