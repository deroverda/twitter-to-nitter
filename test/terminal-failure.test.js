"use strict";

const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const SOURCE = fs.readFileSync(path.join(__dirname, "..", "terminal-failure.js"), "utf8");

function retryHref(query) {
  const link = { href: "" };
  vm.runInNewContext(SOURCE, {
    URL,
    location: { href: `moz-extension://test-id/terminal-failure.html${query}` },
    document: { getElementById: (id) => (id === "retry" ? link : null) },
  });
  return link.href;
}

test("retry link keeps the original x.com path and query", () => {
  const p = encodeURIComponent("/jack/status/20?s=1#top");
  assert.strictEqual(retryHref(`?path=${p}`), "https://x.com/jack/status/20?s=1#top");
});

test("retry link falls back to the x.com home page without a path", () => {
  assert.strictEqual(retryHref(""), "https://x.com/");
});

test("retry link never leaves x.com", () => {
  for (const evil of ["//evil.example/x", "https://evil.example/", "/\\evil.example", "javascript:alert(1)", "@evil.example"]) {
    const href = retryHref(`?path=${encodeURIComponent(evil)}`);
    assert.strictEqual(new URL(href).origin, "https://x.com", `${evil} -> ${href}`);
  }
});
