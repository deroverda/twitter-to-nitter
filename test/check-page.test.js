// Runs check-page.js (unmodified) against real HTML/XML fixtures.
//
// check-page.js is `(() => { ... })();` and evaluates to false ("leave this
// page alone"), "fail" (a confidently-identified instance failure), or
// "unknown" (doesn't look like Nitter's template at all, but not confidently
// a failure -- see check-page.js for why that distinction matters). It reads
// only `document` and the `HTMLElement` global, so we wrap the source in a
// Function that takes both.

const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const { parseHTML, DOMParser } = require("linkedom");

// check-page.js ends with `})();` -- strip the trailing `;` so it can be
// wrapped in `return ( ... )`.
const SRC = readFileSync(path.join(__dirname, "..", "check-page.js"), "utf8")
    .trim()
    .replace(/;$/, "");
const runCheck = new Function("document", "HTMLElement", "return (" + SRC + ");");

function classifyHTML(file) {
    const html = readFileSync(path.join(__dirname, "fixtures", file), "utf8");
    const { document, HTMLElement } = parseHTML(html);
    return runCheck(document, HTMLElement);
}

function classifyXML(file) {
    const xml = readFileSync(path.join(__dirname, "fixtures", file), "utf8");
    const { HTMLElement } = parseHTML("<html></html>");
    const document = new DOMParser().parseFromString(xml, "text/xml");
    return runCheck(document, HTMLElement);
}

test("working profile is not a failure", () => {
    assert.equal(classifyHTML("working-profile.html"), false);
});

test("empty profile (no tweets) is not a failure", () => {
    assert.equal(classifyHTML("empty-profile.html"), false);
});

test("Nitter error panel naming a rate limit is a failure", () => {
    assert.equal(classifyHTML("error-panel-rate-limited.html"), "fail");
});

test("Nitter error panel wording 'rate limit exceeded' is also a failure", () => {
    assert.equal(classifyHTML("error-panel-rate-limit-exceeded.html"), "fail");
});

test("Nitter error panel for a missing user is not a failure", () => {
    assert.equal(classifyHTML("error-panel-not-found.html"), false);
});

test("fork rate-limit page without .error-panel is a failure", () => {
    assert.equal(classifyHTML("fork-rate-limit-no-panel.html"), "fail");
});

test("operator shutdown page (no Nitter markers) is an unknown-template failure, not a confirmed one", () => {
    assert.equal(classifyHTML("shutdown-page.html"), "unknown");
});

test("shutdown page that kept Nitter's stylesheet link is still an unknown-template failure", () => {
    assert.equal(classifyHTML("shutdown-page-keeping-stylesheet.html"), "unknown");
});

test("Cloudflare challenge page reports as a challenge, not a failure", () => {
    assert.equal(classifyHTML("cloudflare-challenge.html"), "challenge");
});

test("localized Cloudflare challenge is detected by fingerprint, not title", () => {
    assert.equal(classifyHTML("cloudflare-challenge-localized.html"), "challenge");
});

test("Anubis challenge page reports as a challenge, not an unknown template", () => {
    assert.equal(classifyHTML("anubis-challenge.html"), "challenge");
});

test("Anubis page that loads its script from a honeypot path is still a challenge", () => {
    assert.equal(classifyHTML("anubis-challenge-honeypot.html"), "challenge");
});

test("go-away challenge page reports as a challenge, not an unknown template", () => {
    assert.equal(classifyHTML("go-away-challenge.html"), "challenge");
});

test("an operator's waiting-room page with no challenge markers is still an unknown template", () => {
    assert.equal(classifyHTML("access-queue.html"), "unknown");
});

test("RSS feed is not judged by markup", () => {
    assert.equal(classifyXML("rss-feed.xml"), false);
});

// Saved from nitter.tiekoetter.com/search on 2026-11-06: the operator's own
// "Search disabled" notice inside Nitter's normal header.
test("an instance's own 'feature disabled' notice is unsupported, not a working page", () => {
    assert.equal(classifyHTML("search-disabled.html"), "unsupported");
});

test("a working Nitter page whose title quotes 'just a moment' is not a challenge", () => {
    assert.equal(classifyHTML("working-page-just-a-moment-title.html"), false);
});

test("a page Nitter did not render, titled 'Just a moment', is still a challenge", () => {
    const { document, HTMLElement } = parseHTML(
        "<!DOCTYPE html><html><head><title>Just a moment...</title></head><body><p>Checking your browser</p></body></html>"
    );
    assert.equal(runCheck(document, HTMLElement), "challenge");
});

test("Gandalf bot-check page reports as a challenge, not an unknown template", () => {
    assert.equal(classifyHTML("gandalf-challenge.html"), "challenge");
});

test("dogcaptcha picture puzzle reports as a puzzle that needs a click", () => {
    assert.equal(classifyHTML("dogcaptcha-puzzle.html"), "puzzle");
});

test("'Quick check' button puzzle reports as a puzzle that needs a click", () => {
    assert.equal(classifyHTML("shield-quick-check.html"), "puzzle");
});

test("the queue page in front of 'Quick check' reports as a puzzle too", () => {
    assert.equal(classifyHTML("shield-queue.html"), "puzzle");
});

test("nitter.click's 'click here to continue' page reports as a puzzle that needs a click", () => {
    assert.equal(classifyHTML("aragorn-click-check.html"), "puzzle");
});

test("wisteria page that starts only on a click on 'continue' (ruf.st) reports as a puzzle", () => {
    assert.equal(classifyHTML("wisteria-click-check.html"), "puzzle");
});

test("wisteria proof-of-work page is a challenge, not unknown", () => {
    assert.equal(classifyHTML("wisteria-challenge.html"), "challenge");
});

test("r4fo-check proof-of-work page is a challenge, not unknown", () => {
    assert.equal(classifyHTML("r4fo-check-challenge.html"), "challenge");
});

// Saved from xcopy.uk (Shitter fork) on 2026-12-29: a tweet without replies,
// which has no timeline, thread or profile card on the page.
function tweetPage(edit = () => {}) {
    const html = readFileSync(path.join(__dirname, "fixtures", "working-tweet.html"), "utf8");
    const { document, HTMLElement } = parseHTML(html);
    edit(document);
    return runCheck(document, HTMLElement);
}

test("working tweet page is not a failure", () => {
    assert.equal(tweetPage(), false);
});

test("a working tweet that quotes 'rate limit' is not a failure", () => {
    assert.equal(tweetPage((document) => {
        document.querySelector(".tweet-content").textContent = "Instance has been rate limited. Too many requests!";
    }), false);
});

test("an error panel naming a rate limit is a failure even when a tweet also rendered", () => {
    assert.equal(tweetPage((document) => {
        const panel = document.createElement("div");
        panel.className = "error-panel";
        panel.textContent = "Instance has been rate limited.";
        document.querySelector(".container").append(panel);
    }), "fail");
});
