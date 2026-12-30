import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  getAgyQuota,
  parseAgyUsagePayload,
  resetAgyQuotaCachesForTests,
  resolveAgyCommandSpec,
} from "../../src/manager/quota/agy.js";

const SAMPLE_USAGE_PAYLOAD = {
  conversation_id: "",
  status: "SUCCESS",
  response: "",
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.875,
              reset_time: "2027-01-06T14:59:37Z",
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 0.6,
              reset_time: "2026-12-30T19:59:37Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            {
              id: "3p-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 1,
            },
            {
              id: "3p-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 0.9,
            },
          ],
        },
      ],
    },
  },
};

afterEach(() => {
  resetAgyQuotaCachesForTests();
});

describe("agy quota", () => {
  it("parses Gemini and 3P quota buckets from agy usage --json", () => {
    const quota = parseAgyUsagePayload(SAMPLE_USAGE_PAYLOAD);
    assert.equal(quota.tool, "agy");
    assert.equal(quota.source, "fresh");
    assert.equal(quota.error, undefined);
    assert.equal(quota.fiveHour?.remainingPercent, 60);
    assert.equal(quota.fiveHour?.usedPercent, 40);
    assert.equal(quota.fiveHour?.windowMinutes, 300);
    assert.equal(quota.fiveHour?.resetAt, Math.floor(Date.parse("2026-12-30T19:59:37Z") / 1000));
    assert.equal(quota.weekly?.remainingPercent, 87.5);
    assert.equal(quota.weekly?.usedPercent, 12.5);
    assert.equal(quota.weekly?.windowMinutes, 10080);
    assert.equal(quota.groups.length, 2);
    assert.equal(quota.groups[1].name, "Claude and GPT models");
    assert.equal(quota.groups[1].fiveHour?.remainingPercent, 90);
  });

  it("ignores null, empty-string, and boolean remaining_fraction instead of reporting 100% used", () => {
    const quota = parseAgyUsagePayload({
      status: "SUCCESS",
      command: {
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                { window: "5h", remaining_fraction: null },
                { window: "weekly", remaining_fraction: "" },
              ],
            },
            {
              name: "Other",
              buckets: [{ window: "5h", remaining_fraction: false }],
            },
          ],
        },
      },
    });
    assert.equal(quota.fiveHour, undefined);
    assert.equal(quota.weekly, undefined);
    assert.equal(quota.groups.length, 0);
  });

  it("parses quoted paths with spaces and wrapper scripts in resolveAgyCommandSpec", () => {
    assert.deepEqual(
      resolveAgyCommandSpec({
        command: '"/Applications/Antigravity CLI/agy" --dangerously-skip-permissions',
        configPath: "/nonexistent/config.yaml",
      }),
      { command: "/Applications/Antigravity CLI/agy", prefixArgs: [] },
    );
    assert.deepEqual(
      resolveAgyCommandSpec({
        command: "node /opt/agy/wrapper.js --model gemini-4-neon-high",
        configPath: "/nonexistent/config.yaml",
      }),
      { command: "node", prefixArgs: ["/opt/agy/wrapper.js"] },
    );
  });

  it("caches fresh results, preserves cache on empty groups or error, and applies negative cooldown", async () => {
    const cacheDir = await mkdtemp(path.join(os.tmpdir(), "agy-quota-cache-"));
    let calls = 0;

    try {
      const fresh = await getAgyQuota({
        command: "agy",
        configPath: "/nonexistent/config.yaml",
        cacheDir,
        ttlSeconds: 60,
        execImpl: async () => {
          calls += 1;
          return { code: 0, stdout: `banner line\n${JSON.stringify(SAMPLE_USAGE_PAYLOAD)}`, stderr: "" };
        },
      });
      assert.equal(fresh.source, "fresh");
      assert.equal(calls, 1);

      const cached = await getAgyQuota({
        command: "agy",
        configPath: "/nonexistent/config.yaml",
        cacheDir,
        ttlSeconds: 60,
        execImpl: async () => {
          calls += 1;
          throw new Error("should not execute while cached");
        },
      });
      assert.equal(cached.source, "cached");
      assert.equal(cached.fiveHour?.remainingPercent, 60);
      assert.equal(calls, 1);

      // Exit-0 empty groups must NOT clobber cached quota.
      const emptyFallback = await getAgyQuota({
        command: "agy",
        configPath: "/nonexistent/config.yaml",
        cacheDir,
        ttlSeconds: 0,
        forceRefresh: true,
        execImpl: async () => {
          calls += 1;
          return {
            code: 0,
            stdout: JSON.stringify({ status: "SUCCESS", command: { data: { groups: [] } } }),
            stderr: "",
          };
        },
      });
      assert.equal(emptyFallback.source, "stale");
      assert.equal(emptyFallback.fiveHour?.remainingPercent, 60);
      assert.equal(calls, 2);

      // Error fallback + cooldown suppresses repeated spawns when not forceRefresh.
      resetAgyQuotaCachesForTests();
      const emptyCacheDir = await mkdtemp(path.join(os.tmpdir(), "agy-quota-err-"));
      try {
        let errCalls = 0;
        const firstErr = await getAgyQuota({
          command: "agy",
          configPath: "/nonexistent/config.yaml",
          cacheDir: emptyCacheDir,
          ttlSeconds: 60,
          errorCooldownSeconds: 60,
          execImpl: async () => {
            errCalls += 1;
            return { code: 1, stdout: "", stderr: "authentication required" };
          },
        });
        assert.equal(firstErr.source, "unknown");
        assert.match(firstErr.error || "", /authentication required/);
        assert.equal(errCalls, 1);

        const cooledDown = await getAgyQuota({
          command: "agy",
          configPath: "/nonexistent/config.yaml",
          cacheDir: emptyCacheDir,
          ttlSeconds: 60,
          errorCooldownSeconds: 60,
          execImpl: async () => {
            errCalls += 1;
            throw new Error("should be suppressed by error cooldown");
          },
        });
        assert.equal(cooledDown.source, "unknown");
        assert.equal(errCalls, 1);
      } finally {
        await rm(emptyCacheDir, { recursive: true, force: true });
      }
    } finally {
      await rm(cacheDir, { recursive: true, force: true });
    }
  });

  it("short-circuits immediately when binary is missing without spawning", async () => {
    const cacheDir = await mkdtemp(path.join(os.tmpdir(), "agy-quota-missing-"));
    try {
      const missing = await getAgyQuota({
        command: "/nonexistent/agy-does-not-exist",
        configPath: "/nonexistent/config.yaml",
        cacheDir,
      });
      assert.equal(missing.source, "unknown");
      assert.match(missing.error || "", /not found in PATH/);
    } finally {
      await rm(cacheDir, { recursive: true, force: true });
    }
  });
});
