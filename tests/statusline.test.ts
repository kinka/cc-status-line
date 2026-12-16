import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const statusline = resolve(import.meta.dir, "../statusline-command.sh");
let home: string;
let claudeDir: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "cc-statusline-home-"));
  claudeDir = join(home, ".claude");
  await mkdir(claudeDir);
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

function stripAnsi(value: string): string {
  return value.replace(/\u001b\[[0-9;]*m/g, "");
}

// 后台 collector 是 fire-and-forget;等它写出信号文件,而不是猜一个固定时长。
async function waitForText(path: string, timeoutMs = 5000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const text = await Bun.file(path)
      .text()
      .catch(() => null);
    if (text !== null) return text;
    if (Date.now() >= deadline) throw new Error(`timeout waiting for ${path}`);
    await Bun.sleep(20);
  }
}

async function render(
  baseUrl: string,
  modelId: string,
  displayName: string,
  columns = 500,
  env: Record<string, string> = {},
): Promise<string> {
  const input = JSON.stringify({
    cwd: home,
    model: { id: modelId, display_name: displayName },
    context_window: { remaining_percentage: 80 },
  });
  const result = Bun.spawnSync({
    cmd: ["sh", statusline],
    stdin: Buffer.from(input),
    env: {
      ...process.env,
      HOME: home,
      ANTHROPIC_BASE_URL: baseUrl,
      COLUMNS: String(columns),
      ...env,
    },
  });
  expect(result.exitCode).toBe(0);
  return result.stdout.toString();
}

function gemQuota(email: string, used5h: number, used7d: number) {
  const now = Math.floor(Date.now() / 1000);
  return {
    email,
    windows: [
      { seconds: 18000, used: used5h, reset_at: now + 3600 },
      { seconds: 604800, used: used7d, reset_at: now + 86400 },
    ],
  };
}

async function writeCache(value: unknown): Promise<void> {
  await writeFile(join(claudeDir, "cliproxy-quota.json"), JSON.stringify(value));
}

describe("base URL routing", () => {
  test("same provider reads independent pools by exact base URL", async () => {
    await writeCache({
      schema_version: 2,
      updated_at: Math.floor(Date.now() / 1000),
      instances: {
        "https://cpa-a.example": {
          antigravity: {
            accounts: [gemQuota("first@example.com", 10, 20)],
          },
        },
        "https://cpa-b.example": {
          antigravity: {
            accounts: [gemQuota("second@example.com", 30, 40)],
          },
        },
      },
    });

    const first = stripAnsi(
      await render("https://cpa-a.example/", "gemini-flash", "Gemini"),
    );
    const second = stripAnsi(
      await render("https://cpa-b.example", "gemini-flash", "Gemini"),
    );
    expect(first).toContain("first");
    expect(first).not.toContain("second");
    expect(second).toContain("second");
    expect(second).not.toContain("first");
  });

  test("unknown and lookalike URLs fail closed", async () => {
    await writeCache({
      schema_version: 2,
      updated_at: Math.floor(Date.now() / 1000),
      instances: {
        "https://cpa.example": {
          antigravity: {
            accounts: [gemQuota("private@example.com", 10, 20)],
          },
        },
      },
    });

    const unknown = stripAnsi(
      await render("https://cpa.example.evil.test", "gemini-flash", "Gemini"),
    );
    expect(unknown).not.toContain("| gem");
    expect(unknown).not.toContain("private");
  });

  test("reads legacy cache only for exact historical URL", async () => {
    await writeCache({
      updated_at: Math.floor(Date.now() / 1000),
      pad: {
        xai: {
          accounts: [
            {
              email: "legacy@example.com",
              used: 40,
              reset_at: Math.floor(Date.now() / 1000) + 86400,
            },
          ],
        },
      },
    });

    const matched = stripAnsi(
      await render(
        "http://pad.gf.com.cn:8317",
        "grok-code-fast-1",
        "Grok",
      ),
    );
    const unknown = stripAnsi(
      await render("http://pad.gf.com.cn.evil:8317", "grok-code-fast-1", "Grok"),
    );
    expect(matched).toContain("legacy");
    expect(unknown).not.toContain("legacy");
  });
});

describe("provider aliases", () => {
  test("shows the alias for the exact base URL independently of model and quota", async () => {
    await writeFile(join(claudeDir, "cliproxy-config.json"), JSON.stringify({ instances: {
      "https://provider-a.example/": { alias: "工作线路" },
      "https://provider-b.example": { alias: "个人线路" },
    } }));

    const first = stripAnsi(await render("https://provider-a.example/", "custom-model", "Custom"));
    const second = stripAnsi(await render("https://provider-b.example", "custom-model", "Custom"));
    const unknown = stripAnsi(await render("https://provider-a.example.evil", "custom-model", "Custom"));
    expect(first).toContain("Custom (工作线路)");
    expect(second).toContain("Custom (个人线路)");
    expect(unknown).not.toContain("线路");
    expect(unknown).not.toContain("provider-a.example.evil");
  });

  test("shows a colored alias after the quota type instead of the model", async () => {
    await writeFile(join(claudeDir, "cliproxy-config.json"), JSON.stringify({
      instances: { "https://cpa.example": { alias: "pad" } },
    }));
    await writeCache({
      schema_version: 2,
      updated_at: Math.floor(Date.now() / 1000),
      instances: { "https://cpa.example": {
        antigravity: { accounts: [gemQuota("first@example.com", 10, 20), gemQuota("second@example.com", 30, 40)] },
        xai: { accounts: [{ email: "grok@example.com", used: 25 }] },
      } },
    });
    const rawGem = await render("https://cpa.example", "gemini", "Gemini");
    const gem = stripAnsi(rawGem);
    expect(gem).not.toContain("Gemini (pad)");
    expect(gem).toContain("| gem[pad]");
    expect(rawGem).toContain("\u001b[36m[pad]\u001b[0m");
    expect(gem).toContain("first 5h:90%");
    expect(gem).toContain("second 5h:70%");
    const grok = stripAnsi(await render("https://cpa.example", "grok", "Grok"));
    expect(grok).not.toContain("Grok (pad)");
    expect(grok).toContain("| grok[pad]");
    expect(grok).toContain("grok wk:75%");
  });

  test("uses the official URL when no base URL is set", async () => {
    await writeFile(join(claudeDir, "cliproxy-config.json"), JSON.stringify({ instances: {
      "https://api.anthropic.com": { alias: "官方" },
    } }));
    expect(stripAnsi(await render("", "claude-opus", "Opus"))).toContain("Opus (官方)");
  });

  test("ignores invalid config and aliases with control characters", async () => {
    const path = join(claudeDir, "cliproxy-config.json");
    await writeFile(path, "{invalid");
    expect(stripAnsi(await render("https://provider.example", "model", "Model"))).toContain("Model");
    await writeFile(path, JSON.stringify({ instances: { "https://provider.example": { alias: "unsafe\u001b[31m" } } }));
    expect(stripAnsi(await render("https://provider.example", "model", "Model"))).not.toContain("unsafe");
  });

  test("reads aliases from CLAUDE_CONFIG_DIR", async () => {
    const altDir = await mkdtemp(join(tmpdir(), "cc-statusline-alias-"));
    try {
      await writeFile(join(altDir, "cliproxy-config.json"), JSON.stringify({ instances: {
        "https://provider.example": { alias: "备用配置" },
      } }));
      const out = stripAnsi(await render("https://provider.example", "model", "Model", 500, {
        CLAUDE_CONFIG_DIR: altDir,
      }));
      expect(out).toContain("Model (备用配置)");
    } finally {
      await rm(altDir, { recursive: true, force: true });
    }
  });
});

describe("rendering", () => {
  test("wraps only between complete account segments", async () => {
    await writeCache({
      schema_version: 2,
      updated_at: Math.floor(Date.now() / 1000),
      instances: {
        "https://cpa.example": {
          antigravity: {
            accounts: [
              gemQuota("account1@example.com", 10, 20),
              gemQuota("account2@example.com", 30, 40),
              gemQuota("account3@example.com", 50, 60),
            ],
          },
        },
      },
    });

    const output = stripAnsi(
      await render("https://cpa.example", "gemini-flash", "Gemini", 100),
    );
    const lines = output.trimEnd().split("\n");
    expect(lines.length).toBeGreaterThan(1);
    for (const line of lines) expect(line.length).toBeLessThanOrEqual(100);
    expect(output).toMatch(/account1 5h:90%.* 7d:80%/);
    expect(output).toMatch(/account2 5h:70%.* 7d:60%/);
    expect(output).toMatch(/account3 5h:50%.* 7d:40%/);
  });

  test("renders XAI weekly and Codex real windows", async () => {
    const now = Math.floor(Date.now() / 1000);
    await writeCache({
      schema_version: 2,
      updated_at: now,
      instances: {
        "https://cpa.example": {
          xai: {
            accounts: [
              { email: "grok@example.com", used: 25, reset_at: now + 86400 },
            ],
          },
          codex: {
            accounts: [
              {
                email: "gpt@example.com",
                windows: [
                  { seconds: 604800, used: 35, reset_at: now + 86400 },
                ],
              },
            ],
          },
        },
      },
    });

    const grok = stripAnsi(
      await render("https://cpa.example", "grok-4", "Grok"),
    );
    const gpt = stripAnsi(
      await render("https://cpa.example", "gpt-5-codex", "GPT"),
    );
    expect(grok).toContain("grok wk:75%");
    expect(gpt).toContain("gpt 7d:65%");
    expect(gpt).not.toContain("5h:");
  });

  test("routes Moonshot models to Kimi quota windows", async () => {
    const now = Math.floor(Date.now() / 1000);
    await writeCache({
      schema_version: 2,
      updated_at: now,
      instances: {
        "https://cpa.example": {
          kimi: {
            accounts: [gemQuota("moonshot@example.com", 40, 60)],
          },
        },
      },
    });

    const out = stripAnsi(
      await render("https://cpa.example", "kimi-k2-turbo", "Kimi K2"),
    );
    expect(out).toMatch(/kimi\b.*moonshot 5h:60%.* 7d:40%/);
  });
});

describe("config dir and refresh throttle", () => {
  test("reads cache from CLAUDE_CONFIG_DIR when set", async () => {
    const altDir = await mkdtemp(join(tmpdir(), "cc-statusline-alt-"));
    try {
      await writeFile(
        join(altDir, "cliproxy-quota.json"),
        JSON.stringify({
          schema_version: 2,
          updated_at: Math.floor(Date.now() / 1000),
          instances: {
            "https://cpa.example": {
              antigravity: {
                accounts: [gemQuota("alt-dir@example.com", 10, 20)],
              },
            },
          },
        }),
      );
      await writeCache({
        schema_version: 2,
        updated_at: Math.floor(Date.now() / 1000),
        instances: {
          "https://cpa.example": {
            antigravity: {
              accounts: [gemQuota("home-dir@example.com", 10, 20)],
            },
          },
        },
      });

      const out = stripAnsi(
        await render("https://cpa.example", "gemini-flash", "Gemini", 500, {
          CLAUDE_CONFIG_DIR: altDir,
        }),
      );
      expect(out).toContain("alt-dir");
      expect(out).not.toContain("home-dir");
    } finally {
      await rm(altDir, { recursive: true, force: true });
    }
  });

  test("refresh only targets the active provider", async () => {
    const collector = join(claudeDir, "cliproxy-quota.ts");
    const seen = join(claudeDir, "collector-argv.txt");
    await writeFile(
      collector,
      [
        "import { appendFileSync } from 'node:fs';",
        `appendFileSync(${JSON.stringify(seen)}, Bun.argv.slice(2).join(" ") + "\\n");`,
      ].join("\n"),
    );
    await writeCache({
      schema_version: 2,
      updated_at: 0,
      instances: { "https://cpa.example": { xai: { accounts: [] } } },
    });

    await render("https://cpa.example", "grok-4", "Grok");

    expect((await waitForText(seen)).trim()).toBe("--provider xai");
  });

  test("legacy schema only spawns collector once per TTL", async () => {
    const collector = join(claudeDir, "cliproxy-quota.ts");
    const counter = join(claudeDir, "collector-runs.txt");
    await writeFile(
      collector,
      [
        "import { appendFileSync } from 'node:fs';",
        `appendFileSync(${JSON.stringify(counter)}, "1\\n");`,
        "await Bun.sleep(50);",
      ].join("\n"),
    );
    await writeCache({
      updated_at: Math.floor(Date.now() / 1000),
      pad: {
        antigravity: {
          accounts: [gemQuota("legacy@example.com", 10, 20)],
        },
      },
    });

    await render("http://pad.gf.com.cn:8317", "gemini-flash", "Gemini");
    await render("http://pad.gf.com.cn:8317", "gemini-flash", "Gemini");

    const runs = (await waitForText(counter))
      .trim()
      .split("\n")
      .filter(Boolean).length;
    expect(runs).toBe(1);
  });
});

describe("path and git", () => {
  function renderCwd(cwd: string): string {
    const result = Bun.spawnSync({
      cmd: ["sh", statusline],
      stdin: Buffer.from(JSON.stringify({ cwd, model: { display_name: "Opus" } })),
      env: { ...process.env, HOME: home, ANTHROPIC_BASE_URL: "", COLUMNS: "500" },
    });
    expect(result.exitCode).toBe(0);
    return stripAnsi(result.stdout.toString());
  }

  function git(cwd: string, ...args: string[]): string {
    const result = Bun.spawnSync({
      cmd: ["git", "-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args],
      cwd,
      env: { ...process.env, HOME: home },
    });
    expect(result.exitCode).toBe(0);
    return result.stdout.toString().trim();
  }

  // 行首即路径:同时保证用户名不再出现。
  test("starts with at most the last two path levels", () => {
    expect(renderCwd(home)).toStartWith("~  Opus");
    expect(renderCwd(join(home, "foo"))).toStartWith("~/foo  Opus");
    expect(renderCwd(join(home, "space/chaos"))).toStartWith("space/chaos  Opus");
    expect(renderCwd(join(home, "a b/中文/深 层"))).toStartWith("中文/深 层  Opus");
    expect(renderCwd("/")).toStartWith("/  Opus");
    expect(renderCwd("/no-such/dir")).toStartWith("/no-such/dir  Opus");
    expect(renderCwd("/no-such/dir/leaf")).toStartWith("dir/leaf  Opus");
  });

  test("shows the branch name, or the short hash on detached HEAD", async () => {
    const repo = join(home, "repo");
    await mkdir(repo);
    git(repo, "init", "-q");
    git(repo, "symbolic-ref", "HEAD", "refs/heads/feat/x");
    expect(renderCwd(repo)).toContain("[±feat/x ✓]");
    git(repo, "commit", "-q", "--allow-empty", "-m", "init");
    expect(renderCwd(repo)).toContain("[±feat/x ✓]");
    git(repo, "checkout", "-q", "--detach");
    expect(renderCwd(repo)).toContain(`[±${git(repo, "rev-parse", "--short", "HEAD")} ✓]`);
  });
});

describe("bun entry", () => {
  // 按安装后的形态(符号链接)运行,确认仍能找到仓库里的 shell 脚本。
  test("statusline.ts forwards to the shell script through a symlink", async () => {
    const link = join(claudeDir, "statusline.ts");
    await symlink(resolve(import.meta.dir, "../statusline.ts"), link);
    const result = Bun.spawnSync({
      cmd: [process.execPath, link],
      stdin: Buffer.from(JSON.stringify({ cwd: join(home, "foo"), model: { display_name: "Opus" } })),
      env: { ...process.env, HOME: home, ANTHROPIC_BASE_URL: "", COLUMNS: "500" },
    });
    expect(result.exitCode).toBe(0);
    expect(stripAnsi(result.stdout.toString())).toStartWith("~/foo  Opus");
  });
});

describe("session cost", () => {
  function renderCost(cost?: Record<string, unknown>): string {
    const result = Bun.spawnSync({
      cmd: ["sh", statusline],
      stdin: Buffer.from(
        JSON.stringify({
          cwd: home,
          model: { display_name: "Opus" },
          context_window: { remaining_percentage: 73 },
          cost,
        }),
      ),
      env: { ...process.env, HOME: home, ANTHROPIC_BASE_URL: "", COLUMNS: "500" },
    });
    expect(result.exitCode).toBe(0);
    return stripAnsi(result.stdout.toString());
  }

  test("shows the cumulative cost with two decimals", () => {
    expect(renderCost({ total_cost_usd: 2.7897261 })).toContain("] $2.79 ctx:73%");
    expect(renderCost({ total_cost_usd: 123.4 })).toContain("] $123.40 ctx:73%");
  });

  test("hides the cost when zero, negligible or missing", () => {
    expect(renderCost({ total_cost_usd: 0 })).not.toContain("$");
    expect(renderCost({ total_cost_usd: 0.00001 })).not.toContain("$");
    expect(renderCost()).not.toContain("$");
  });
});
