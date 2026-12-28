import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { parseYaml, YamlParseError } from "../src/utils/yaml.js";

describe("YAML parser", () => {
  it("parses nested mappings, sequences of objects, scalars, and comments", () => {
    const yaml = [
      "# Top comment",
      "version: 1",
      "defaults:",
      "  concurrency: 4 # inline comment",
      "  monthlyBudgetUsd: 250.5",
      "  showSkipped: false",
      "  emptyVal: null",
      "  tildeVal: ~",
      "  quotedHash: \"hello # world\"",
      "  singleEscaped: 'it''s fine'",
      "  url: https://example.com:8443/path",
      "  emptyArr: []",
      "  inlineArr: [a, 2, true, \"x, y\"]",
      "  inlineObj: { a: 1, b: \"two\" }",
      "providers:",
      "  cloudflare:",
      "    - id: cf-1",
      "      enabled: true",
      "      name: Cloudflare (Prod)",
      "      accountIdEnv: CF_1_ID",
      "      tokenEnv: CF_1_TOKEN",
      "  githubOrg:",
      "  - id: org-1",
      "    enabled: false",
      "    account: acme",
      "    tokenEnv: GH_ACME",
    ].join("\r\n");

    const parsed = parseYaml(yaml);
    assert.deepEqual(parsed, {
      version: 1,
      defaults: {
        concurrency: 4,
        monthlyBudgetUsd: 250.5,
        showSkipped: false,
        emptyVal: null,
        tildeVal: null,
        quotedHash: "hello # world",
        singleEscaped: "it's fine",
        url: "https://example.com:8443/path",
        emptyArr: [],
        inlineArr: ["a", 2, true, "x, y"],
        inlineObj: { a: 1, b: "two" },
      },
      providers: {
        cloudflare: [
          {
            id: "cf-1",
            enabled: true,
            name: "Cloudflare (Prod)",
            accountIdEnv: "CF_1_ID",
            tokenEnv: "CF_1_TOKEN",
          },
        ],
        githubOrg: [
          {
            id: "org-1",
            enabled: false,
            account: "acme",
            tokenEnv: "GH_ACME",
          },
        ],
      },
    });
  });

  it("parses accounts.example.yaml cleanly", () => {
    const text = readFileSync(new URL("../accounts.example.yaml", import.meta.url), "utf8");
    const parsed = parseYaml(text);
    assert.equal(parsed.version, 1);
    assert.equal(parsed.providers.cloudflare.length, 2);
    assert.equal(parsed.providers.githubPersonal.length, 2);
    assert.equal(parsed.providers.githubOrg.length, 2);
    assert.equal(parsed.providers.blacksmith.enabled, true);
  });

  it("rejects tabs, duplicate keys, anchors, multi-doc, tags, block scalars, and unclosed quotes", () => {
    assert.throws(() => parseYaml("a:\n\tb: 1"), YamlParseError);
    assert.throws(() => parseYaml("a: 1\na: 2"), /Duplicate key/);
    assert.throws(() => parseYaml("a: &ref foo"), /anchors/i);
    assert.throws(() => parseYaml("---\na: 1"), /Multi-document/i);
    assert.throws(() => parseYaml("a: !custom foo"), /tags/i);
    assert.throws(() => parseYaml("a: |\n  hello"), /Block scalars/i);
    assert.throws(() => parseYaml('a: "unclosed'), /Unclosed double-quoted/i);
    assert.throws(() => parseYaml("a: 'unclosed"), /Unclosed single-quoted/i);
  });
});
