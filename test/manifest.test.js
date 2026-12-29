// Mistakes in manifest.json that the other tests can't notice: they run the
// scripts with a stubbed browser, which accepts any manifest.

const test = require("node:test");
const assert = require("node:assert/strict");
const { existsSync, readFileSync } = require("node:fs");
const path = require("node:path");

const file = (name) => path.join(__dirname, "..", name);
const readJSON = (name) => JSON.parse(readFileSync(file(name), "utf8"));
const manifest = readJSON("manifest.json");

test("manifest.json and package.json have the same version", () => {
    assert.equal(manifest.version, readJSON("package.json").version);
});

test("the permissions that redirecting depends on are there, and nothing broader", () => {
    const hosts = manifest.permissions.filter((perm) => perm.includes("://"));

    assert.deepEqual(manifest.permissions.filter((perm) => !hosts.includes(perm)), ["webRequest", "webRequestBlocking", "storage"]);
    for (const domain of ["x.com", "twitter.com"]) {
        for (const prefix of ["", "www.", "mobile.", "m."]) {
            assert.ok(hosts.includes(`*://${prefix}${domain}/*`), prefix + domain);
        }
    }
    assert.ok(hosts.includes("https://status.d420.de/api/*"));
    assert.ok(!hosts.some((perm) => /^[^/]+:\/\/\*/.test(perm)), "no host wildcard");
});

test("the add-on ID and minimum Firefox versions are the released ones", () => {
    const { gecko, gecko_android } = manifest.browser_specific_settings;

    assert.equal(gecko.id, "twitter-to-nitter@local", "a new ID would cut off every installed copy");
    assert.equal(gecko.strict_min_version, "142.0");
    assert.equal(gecko_android.strict_min_version, "142.0");
});

test("every file the manifest and the extension pages load exists", () => {
    const pages = [manifest.browser_action.default_popup, "terminal-failure.html"];
    const scripts = pages.flatMap((page) =>
        [...readFileSync(file(page), "utf8").matchAll(/<script src="([^"]+)"/g)].map((m) => m[1]));

    assert.equal(scripts.length, 2);
    for (const name of [
        ...manifest.background.scripts,
        ...Object.values(manifest.icons),
        ...Object.values(manifest.browser_action.default_icon),
        ...pages,
        ...scripts
    ]) {
        assert.ok(existsSync(file(name)), name);
    }
});
