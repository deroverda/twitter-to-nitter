// Runs popup.js (unmodified) on the real popup.html with a stubbed background
// script: which buttons show, what they say, and which message each one sends.

const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { parseHTML } = require("linkedom");

const read = (name) => readFileSync(path.join(__dirname, "..", name), "utf8");
const HTML = read("popup.html");
const SOURCE = read("popup.js");
const SITE = "https://nitter.click";
const OTHER = "https://ruf.st";

async function openPopup(state, replies = {}) {
    const { document } = parseHTML(HTML);
    const sent = [];
    let closed = false;
    const sendMessage = async (message) => {
        sent.push({ ...message });
        return message.type === "getPopupState"
            ? { currentOrigin: null, preferredInstance: null, redirectsPaused: false, blockedInstances: [], ...state }
            : replies[message.type] || {};
    };

    vm.runInNewContext(SOURCE, { document, URL, window: { close: () => { closed = true; } }, browser: { runtime: { sendMessage } } });
    await new Promise((resolve) => setImmediate(resolve));

    const el = (id) => document.getElementById(id);
    return {
        el,
        shown: (id) => !el(id).hidden,
        lastSent: () => sent.filter((message) => message.type !== "getPopupState").at(-1),
        isClosed: () => closed
    };
}

test("away from Nitter only the switch and a hint show", async () => {
    const popup = await openPopup({});

    assert.equal(popup.el("enabled").checked, true);
    assert.equal(popup.el("status").textContent, "Open a Nitter page to choose a site for X links.");
    for (const id of ["action", "tryAnother", "block", "blocked", "pausedNote"]) {
        assert.equal(popup.shown(id), false, id);
    }
});

test("on a Nitter page the buttons name the site and send its address", async () => {
    const popup = await openPopup({ currentOrigin: SITE }, { setBlocked: { changed: true }, tryAnother: { switched: true } });

    assert.equal(popup.el("action").textContent, "Open X links on nitter.click");
    await popup.el("action").onclick();
    assert.deepEqual(popup.lastSent(), { type: "setPreferred", origin: SITE });

    assert.equal(popup.el("block").textContent, "Never redirect to nitter.click");
    await popup.el("block").onclick();
    assert.deepEqual(popup.lastSent(), { type: "setBlocked", origin: SITE, blocked: true });

    assert.equal(popup.shown("tryAnother"), true);
    await popup.el("tryAnother").onclick();
    assert.deepEqual(popup.lastSent(), { type: "tryAnother" });
    assert.equal(popup.isClosed(), true);
});

test("on a blocked site neither 'Open X links' nor 'Never redirect' is offered", async () => {
    const popup = await openPopup({ currentOrigin: SITE, blockedInstances: [SITE] });

    assert.equal(popup.shown("action"), false);
    assert.equal(popup.shown("block"), false);
    assert.equal(popup.shown("tryAnother"), true);
    assert.equal(popup.el("status").textContent, "You're on nitter.click. The extension never redirects here.");
});

test("every blocked site is listed, and its Allow button unblocks that one", async () => {
    const popup = await openPopup({ blockedInstances: [SITE, OTHER] });
    const rows = [...popup.el("blockedList").querySelectorAll("li")];

    assert.equal(popup.shown("blocked"), true);
    assert.deepEqual(rows.map((row) => row.querySelector("span").textContent), ["nitter.click", "ruf.st"]);

    await rows[1].querySelector("button").onclick();
    assert.deepEqual(popup.lastSent(), { type: "setBlocked", origin: OTHER, blocked: false });
});

test("the popup says so when the last site can't be blocked or the page can't be switched", async () => {
    const popup = await openPopup({ currentOrigin: SITE }, { setBlocked: { changed: false }, tryAnother: { switched: false } });

    await popup.el("block").onclick();
    assert.equal(popup.el("status").textContent, "This is the only site left, so it can't be blocked.");

    await popup.el("tryAnother").onclick();
    assert.equal(popup.el("status").textContent, "Can't switch from this page. Open the link again.");
    assert.equal(popup.isClosed(), false);
});

test("a chosen site can be given up again", async () => {
    for (const currentOrigin of [null, SITE]) {
        const popup = await openPopup({ currentOrigin, preferredInstance: SITE });

        assert.equal(popup.el("status").textContent, "X links open on nitter.click when it's working.");
        assert.equal(popup.el("action").textContent, "Let the extension choose the site");
        await popup.el("action").onclick();
        assert.deepEqual(popup.lastSent(), { type: "clearPreferred" });
    }
});

test("while paused the switch is off with a note, and turning it on resumes", async () => {
    const popup = await openPopup({ redirectsPaused: true });

    assert.equal(popup.el("enabled").checked, false);
    assert.equal(popup.shown("pausedNote"), true);

    popup.el("enabled").checked = true;
    await popup.el("enabled").onchange();
    assert.deepEqual(popup.lastSent(), { type: "setPaused", paused: false });
});
