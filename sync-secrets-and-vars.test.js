import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { main, parseEnv, planSecrets } from "./sync-secrets-and-vars.js";

describe("parseEnv", () => {
  it("parses comments, blank lines, CRLF, export prefix, quotes, = and #, and duplicates", () => {
    const content = [
      "# Leading comment",
      "",
      "   ",
      "NO_EQUALS_LINE",
      "SIMPLE=value",
      "export EXPORTED=exported-val",
      'DOUBLE_QUOTED="hello world"',
      "SINGLE_QUOTED='literal # hash'",
      "WITH_EQUALS=a=b=c",
      "UNQUOTED_HASH=foo#bar",
      "DUPE=first",
      "DUPE=second",
      "EMPTY=",
      "=missing-key",
    ].join("\r\n");

    const entries = parseEnv(content);
    assert.deepEqual(entries, [
      ["SIMPLE", "value"],
      ["EXPORTED", "exported-val"],
      ["DOUBLE_QUOTED", "hello world"],
      ["SINGLE_QUOTED", "literal # hash"],
      ["WITH_EQUALS", "a=b=c"],
      ["UNQUOTED_HASH", "foo#bar"],
      ["DUPE", "second"],
      ["EMPTY", ""],
    ]);
  });
});

describe("planSecrets", () => {
  it("handles skip list, vars routing, empty values, GITHUB_* rejection/renaming, and invalid names", () => {
    const entries = [
      ["CLOUDFLARE_INCLUDE_SUBSCRIPTIONS", "true"],
      ["GITHUB_ORG", "example-org"],
      ["EMPTY_KEY", ""],
      ["GITHUB_PERSONAL_TOKEN", "pat-personal"],
      ["GITHUB_ORG_TOKEN", "pat-org"],
      ["BAD-NAME", "val"],
      ["CLOUDFLARE_API_TOKEN", "cf-secret"],
      ["MONTHLY_BUDGET_USD", "100"],
    ];

    const defaultPlan = planSecrets(entries, {
      skip: ["CLOUDFLARE_INCLUDE_SUBSCRIPTIONS"],
      vars: ["GITHUB_ORG", "MONTHLY_BUDGET_USD"],
      renameGithub: false,
    });
    assert.deepEqual(
      defaultPlan.actions.map((a) => [a.rawKey, a.secretName, a.target, a.status, a.reason ?? null]),
      [
        ["CLOUDFLARE_INCLUDE_SUBSCRIPTIONS", "CLOUDFLARE_INCLUDE_SUBSCRIPTIONS", "secret", "skip", "in --skip list"],
        ["EMPTY_KEY", "EMPTY_KEY", "secret", "skip", "empty value"],
        ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_API_TOKEN", "secret", "set", null],
        ["MONTHLY_BUDGET_USD", "MONTHLY_BUDGET_USD", "variable", "set", null],
      ]
    );
    assert.deepEqual(
      defaultPlan.errors.map((e) => e.rawKey),
      ["GITHUB_ORG", "GITHUB_PERSONAL_TOKEN", "GITHUB_ORG_TOKEN", "BAD-NAME"]
    );

    const renamedPlan = planSecrets(entries, {
      skip: ["CLOUDFLARE_INCLUDE_SUBSCRIPTIONS"],
      vars: ["GITHUB_ORG", "MONTHLY_BUDGET_USD"],
      renameGithub: true,
    });
    assert.deepEqual(
      renamedPlan.actions.map((a) => [a.rawKey, a.secretName, a.target, a.status]),
      [
        ["CLOUDFLARE_INCLUDE_SUBSCRIPTIONS", "CLOUDFLARE_INCLUDE_SUBSCRIPTIONS", "secret", "skip"],
        ["GITHUB_ORG", "GH_ORG", "variable", "set"],
        ["EMPTY_KEY", "EMPTY_KEY", "secret", "skip"],
        ["GITHUB_PERSONAL_TOKEN", "GH_PERSONAL_TOKEN", "secret", "set"],
        ["GITHUB_ORG_TOKEN", "GH_ORG_TOKEN", "secret", "set"],
        ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_API_TOKEN", "secret", "set"],
        ["MONTHLY_BUDGET_USD", "MONTHLY_BUDGET_USD", "variable", "set"],
      ]
    );
    assert.deepEqual(
      renamedPlan.errors.map((e) => e.rawKey),
      ["BAD-NAME"]
    );
  });
});

describe("main", () => {
  it("supports --dry-run without invoking gh or leaking secret values", async () => {
    const out = [];
    const err = [];
    let ghCalls = 0;

    const code = await main(
      ["--dry-run", "--rename-github", "--vars", "GITHUB_ORG,MONTHLY_BUDGET_USD", "--skip", "SKIP_ME"],
      {
        fileExists: () => true,
        readFile: () =>
          "SKIP_ME=ignored\nEMPTY=\nGITHUB_ORG=example-org\nMONTHLY_BUDGET_USD=100\nGITHUB_PERSONAL_TOKEN=super-secret-gh\nSLACK_WEBHOOK_URL=super-secret-slack\n",
        runGh: () => {
          ghCalls++;
          return { status: 0, stdout: "", stderr: "" };
        },
        stdout: (m) => out.push(m),
        stderr: (m) => err.push(m),
      }
    );

    assert.equal(code, 0);
    assert.equal(ghCalls, 0);
    assert.deepEqual(err, []);
    assert.deepEqual(out, [
      "SKIP  SKIP_ME (in --skip list)",
      "SKIP  EMPTY (empty value)",
      "DRY   [var] GITHUB_ORG -> GH_ORG",
      "DRY   [var] MONTHLY_BUDGET_USD",
      "DRY   [secret] GITHUB_PERSONAL_TOKEN -> GH_PERSONAL_TOKEN",
      "DRY   [secret] SLACK_WEBHOOK_URL",
    ]);
    const combined = [...out, ...err].join("\n");
    assert.ok(!combined.includes("super-secret-gh"));
    assert.ok(!combined.includes("super-secret-slack"));
  });

  it("invokes gh with expected secret and variable args without leaking secrets", async () => {
    const out = [];
    const err = [];
    const calls = [];

    const code = await main(
      [
        "--repo",
        "example-org/cloud-billing-checker",
        "--env",
        "production",
        "--rename-github",
        "--vars",
        "GITHUB_ORG,MONTHLY_BUDGET_USD",
      ],
      {
        fileExists: () => true,
        readFile: () =>
          "GITHUB_ORG=example-org\nMONTHLY_BUDGET_USD=250\nGITHUB_ORG_TOKEN=org-secret-val\nCLOUDFLARE_API_TOKEN=cf-secret-val\n",
        runGh: (args, input) => {
          calls.push({ args, input });
          return { status: 0, stdout: "", stderr: "" };
        },
        stdout: (m) => out.push(m),
        stderr: (m) => err.push(m),
      }
    );

    assert.equal(code, 0);
    assert.deepEqual(err, []);
    assert.deepEqual(calls, [
      {
        args: [
          "variable",
          "set",
          "GH_ORG",
          "--repo",
          "example-org/cloud-billing-checker",
          "--env",
          "production",
        ],
        input: "example-org",
      },
      {
        args: [
          "variable",
          "set",
          "MONTHLY_BUDGET_USD",
          "--repo",
          "example-org/cloud-billing-checker",
          "--env",
          "production",
        ],
        input: "250",
      },
      {
        args: [
          "secret",
          "set",
          "GH_ORG_TOKEN",
          "--repo",
          "example-org/cloud-billing-checker",
          "--env",
          "production",
        ],
        input: "org-secret-val",
      },
      {
        args: [
          "secret",
          "set",
          "CLOUDFLARE_API_TOKEN",
          "--repo",
          "example-org/cloud-billing-checker",
          "--env",
          "production",
        ],
        input: "cf-secret-val",
      },
    ]);
    assert.deepEqual(out, [
      "SET   [var] GITHUB_ORG -> GH_ORG",
      "SET   [var] MONTHLY_BUDGET_USD",
      "SET   [secret] GITHUB_ORG_TOKEN -> GH_ORG_TOKEN",
      "SET   [secret] CLOUDFLARE_API_TOKEN",
    ]);
    const combined = [...out, ...err].join("\n");
    assert.ok(!combined.includes("org-secret-val"));
    assert.ok(!combined.includes("cf-secret-val"));
  });

  it("returns 1 when the env file does not exist", async () => {
    const err = [];
    const code = await main(["--file", "missing.env"], {
      fileExists: () => false,
      stderr: (m) => err.push(m),
      stdout: () => {},
    });

    assert.equal(code, 1);
    assert.deepEqual(err, ["File not found: missing.env"]);
  });

  it("returns 1 and skips uploading unrenamed GITHUB_* keys", async () => {
    const calls = [];
    const out = [];
    const err = [];

    const code = await main([], {
      fileExists: () => true,
      readFile: () => "GITHUB_PERSONAL_TOKEN=pat-val\nCLOUDFLARE_API_TOKEN=cf-val\n",
      runGh: (args, input) => {
        calls.push({ args, input });
        return { status: 0, stdout: "", stderr: "" };
      },
      stdout: (m) => out.push(m),
      stderr: (m) => err.push(m),
    });

    assert.equal(code, 1);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].args, ["secret", "set", "CLOUDFLARE_API_TOKEN"]);
    assert.equal(err.length, 1);
    assert.ok(err[0].includes("GITHUB_PERSONAL_TOKEN"));
    assert.ok(!err[0].includes("pat-val"));
  });

  it("returns 1 when gh exits with a non-zero status", async () => {
    const err = [];
    const code = await main([], {
      fileExists: () => true,
      readFile: () => "CLOUDFLARE_API_TOKEN=cf-val\n",
      runGh: () => ({ status: 1, stdout: "", stderr: "auth required" }),
      stdout: () => {},
      stderr: (m) => err.push(m),
    });

    assert.equal(code, 1);
    assert.deepEqual(err, ["ERROR [secret] CLOUDFLARE_API_TOKEN: auth required"]);
  });
});
