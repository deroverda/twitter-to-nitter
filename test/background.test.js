// Exercises the pure decision logic in background.js.
//
// background.js is a browser script: it touches `browser.*` at load and calls
// init() at the bottom. We run it in a vm context with those stubbed, then read
// the functions back through an epilogue appended to the same source (so the
// epilogue shares scope with the script's top-level const/function bindings).

const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const manifest = JSON.parse(
    readFileSync(path.join(__dirname, "..", "manifest.json"), "utf8")
);
const SRC = readFileSync(path.join(__dirname, "..", "background.js"), "utf8");

// A manifest with one extra host permission not in SEED_INSTANCES, for tests
// that need a status-service-only instance (permitted but never seeded).
function statusOnlyManifest() {
    const m = JSON.parse(JSON.stringify(manifest));
    m.permissions.push("https://nitter.status-only.example/*");
    return m;
}

const EXPORTS = [
    "originOf", "isRedirectablePath", "isHardFailure", "isDefinitiveNetworkFailure",
    "parseStatus", "sameAttempt", "candidateOrigins", "freshStatusHosts", "recordLocal",
    "PERMITTED_ORIGINS", "PERMITTED_DOMAINS", "SEED_INSTANCES", "refreshStatus",
    "noteRedirect", "breakerOpen", "terminalFailurePage", "isHTMLResponse",
    "pickInitialInstance", "templateMismatchTripped", "NAV_TIMEOUT_MS",
    "NAV_STREAM_TIMEOUT_MS", "MAX_FALLBACK_MS", "readBoundedJSON", "STATUS_MAX_BODY_BYTES",
    "locallyBroken", "failureTTL", "FAILURE_BASE_TTL_MS", "FAILURE_STRIKE_WINDOW_MS",
    "stripTrackingParams", "carriedPath"
];

// A controllable fake clock and timer queue, so watchdog/switchInstance tests
// can assert on what fires after N virtual milliseconds instead of sleeping
// in real time. setTimeout here only records {fn, due}; nothing runs until a
// test calls advance().
function load(manifestOverride, fetchOverride, randomOverride, options = {}) {
    const noop = () => {};

    // background.js registers two separate onBeforeRequest listeners on the
    // same event; capture both in registration order so tests can drive the
    // second one (the permitted-instance "follow" listener) directly.
    const beforeRequestListeners = [];
    const trackingListener = {
        addListener: (fn) => beforeRequestListeners.push(fn),
        removeListener: noop,
        hasListener: () => false
    };

    // onCompleted/onErrorOccurred/onResponseStarted each get exactly one
    // real listener; capture it in a box so tests can invoke it directly.
    function captureListener(box) {
        return { addListener: (fn) => { box.fn = fn; }, removeListener: noop, hasListener: () => false };
    }
    const onCompletedBox = {};
    const onErrorBox = {};
    const onResponseStartedBox = {};
    const onBeforeRedirectBox = {};
    const onMessageBox = {};
    const onRemovedBox = {};

    let clockValue = typeof options.now === "number" ? options.now : Date.now();
    let timerId = 1;
    const timers = new Map();

    async function advance(ms) {
        clockValue += ms;

        const due = Array.from(timers.entries())
            .filter(([, t]) => t.due <= clockValue)
            .sort((a, b) => a[1].due - b[1].due);

        for (const [id] of due) {
            timers.delete(id);
        }

        for (const [, t] of due) {
            await t.fn();
        }
    }

    const tabState = { url: undefined, status: "loading" };
    const tabsUpdateCalls = [];
    const storageData = { ...(options.initialStorage || {}) };
    const badge = { text: "" };

    const ctx = {
        console: { log: noop, warn: noop, error: noop },
        setTimeout: (fn, ms = 0) => {
            const id = timerId++;
            timers.set(id, { fn, due: clockValue + ms });
            return id;
        },
        clearTimeout: (id) => { timers.delete(id); },
        setInterval: () => 0,
        clearInterval: noop,
        URL,
        TextDecoder,
        Date: { now: () => clockValue },
        Math: randomOverride ? { random: randomOverride, floor: Math.floor } : Math,
        AbortController: class { constructor() { this.signal = {}; } abort() {} },
        fetch: fetchOverride || (() => Promise.reject(new Error("no network in test"))),
        browser: {
            browserAction: {
                setBadgeText: async ({ text }) => { badge.text = text; }
            },
            runtime: {
                getManifest: () => manifestOverride || manifest,
                getURL: (path) => `moz-extension://test-id/${path}`,
                onMessage: captureListener(onMessageBox)
            },
            webRequest: {
                onBeforeRequest: trackingListener,
                onCompleted: captureListener(onCompletedBox),
                onErrorOccurred: captureListener(onErrorBox),
                onResponseStarted: captureListener(onResponseStartedBox),
                onBeforeRedirect: captureListener(onBeforeRedirectBox)
            },
            tabs: {
                onRemoved: captureListener(onRemovedBox),
                get: options.tabsGet || (async () => ({ url: tabState.url, status: tabState.status })),
                query: async () => [{ id: 1, url: tabState.url, status: tabState.status }],
                update: async (tabId, opts) => {
                    tabsUpdateCalls.push({ tabId, ...opts });
                    return {};
                },
                executeScript: options.executeScript || (async () => [false])
            },
            storage: {
                local: {
                    get: async (keys) => {
                        if (!keys) {
                            return { ...storageData };
                        }

                        const keyList = Array.isArray(keys) ? keys : [keys];
                        const result = {};

                        for (const key of keyList) {
                            if (key in storageData) {
                                result[key] = storageData[key];
                            }
                        }

                        return result;
                    },
                    set: async (obj) => { Object.assign(storageData, obj); },
                    remove: async (keys) => {
                        for (const key of (Array.isArray(keys) ? keys : [keys])) {
                            delete storageData[key];
                        }
                    }
                }
            }
        }
    };
    ctx.globalThis = ctx;
    vm.createContext(ctx);

    const epilogue = `\n;globalThis.__t = { ${EXPORTS.join(", ")},
        setStatus: (hosts, fetchedAt) => { statusHosts = hosts; statusFetchedAt = fetchedAt; },
        getLocalHealth: () => localHealth,
        getActiveRedirects: () => activeRedirects,
        getRanked: () => ranked,
        getRankedTopTier: () => rankedTopTier,
        getPreferredInstance: () => preferredInstance,
        recomputeRanking: () => recomputeRanking() };`;
    vm.runInContext(SRC + epilogue, ctx);
    return {
        ...ctx.__t,
        followListener: beforeRequestListeners[1],
        interceptListener: beforeRequestListeners[0],
        // A tab whose URL a test never set shows the page that just loaded,
        // finished, as a real tab does by then; waitForPage would
        // otherwise wait on fake timers no test advances.
        onCompleted: (details) => {
            if (tabState.url === undefined) {
                tabState.url = details.url;
                tabState.status = "complete";
            }
            return onCompletedBox.fn(details);
        },
        onErrorOccurred: (details) => onErrorBox.fn(details),
        onResponseStarted: (details) => onResponseStartedBox.fn(details),
        onBeforeRedirect: (details) => onBeforeRedirectBox.fn(details),
        sendMessage: (message) => onMessageBox.fn(message),
        onRemoved: (tabId) => onRemovedBox.fn(tabId),
        advance,
        setTab: (url, status) => { tabState.url = url; tabState.status = status || "loading"; },
        getTabUpdateCalls: () => tabsUpdateCalls,
        getStorage: () => ({ ...storageData }),
        getBadgeText: () => badge.text,
        pendingTimerCount: () => timers.size
    };
}

const bg = load();

// Matches UNKNOWN_GRACE_MS in background.js.
const UNKNOWN_GRACE = 5000;

test("originOf accepts permitted origins, rejects everything else", () => {
    assert.equal(bg.originOf("https://nitter.xitter.cc/jack"), "https://nitter.xitter.cc");
    assert.equal(bg.originOf("https://nitter.xitter.cc/i/status/20?x=1"), "https://nitter.xitter.cc");
    assert.equal(bg.originOf("https://evil.example/jack"), null);
    assert.equal(bg.originOf("https://status.d420.de/api/v1/instances"), null);
    assert.equal(bg.originOf("not a url"), null);
});

test("isRedirectablePath passes profiles and status permalinks, blocks X-only surfaces", () => {
    assert.equal(bg.isRedirectablePath("/jack"), true);
    assert.equal(bg.isRedirectablePath("/jack/status/20"), true);
    assert.equal(bg.isRedirectablePath("/i/status/20"), true);
    assert.equal(bg.isRedirectablePath("/i/web/status/20"), true);
    assert.equal(bg.isRedirectablePath("/i/lists/123"), true);
    assert.equal(bg.isRedirectablePath("/i/lists/123/members"), true);
    assert.equal(bg.isRedirectablePath("/home"), false);
    assert.equal(bg.isRedirectablePath("/tos"), false);
    assert.equal(bg.isRedirectablePath("/settings/profile"), false);
    assert.equal(bg.isRedirectablePath("/i/bookmarks"), false);
    assert.equal(bg.isRedirectablePath("/i/spaces/abc"), false);
    assert.equal(bg.isRedirectablePath("/messages"), false);
});

test("isHardFailure covers instance-side failures only", () => {
    for (const code of [401, 403, 408, 429, 500, 503]) {
        assert.equal(bg.isHardFailure(code), true, `expected ${code} to be a hard failure`);
    }
    for (const code of [200, 301, 302, 404]) {
        assert.equal(bg.isHardFailure(code), false, `expected ${code} not to be a hard failure`);
    }
});

test("parseStatus keeps only permitted hosts, rejects junk", () => {
    const parsed = bg.parseStatus({
        hosts: [
            { domain: "nitter.xitter.cc", healthy: true, points: 68, ping_avg: 700 },
            { domain: "nitter.click", healthy: false, points: 40, ping_avg: 1200, is_bad_host: true },
            { domain: "ruf.st", healthy: "false", points: 40 },
            { domain: "not.permitted.example", healthy: true, points: 99 }
        ]
    });
    assert.deepEqual(Object.keys(parsed).sort(), ["nitter.click", "nitter.xitter.cc", "ruf.st"]);
    assert.equal(parsed["nitter.xitter.cc"].healthy, true);
    assert.equal(parsed["nitter.xitter.cc"].points, 68);
    assert.equal(parsed["nitter.click"].healthy, false);
    assert.equal(parsed["ruf.st"].healthy, false, "only a real true counts as healthy");
    assert.equal(parsed["nitter.click"].isBadHost, true);

    assert.equal(bg.parseStatus({}), null);
    assert.equal(bg.parseStatus({ hosts: [] }), null);
    assert.equal(bg.parseStatus({ hosts: [{ domain: "not.permitted.example", healthy: true }] }), null);
});

test("parseStatus drops non-finite scores, which JSON can carry as 1e999", () => {
    const parsed = bg.parseStatus(JSON.parse(
        '{"hosts":[{"domain":"nitter.xitter.cc","healthy":true,"points":1e999,"ping_avg":-1e999}]}'
    ));
    assert.equal(parsed["nitter.xitter.cc"].healthy, true);
    assert.equal(parsed["nitter.xitter.cc"].points, null);
    assert.equal(parsed["nitter.xitter.cc"].ping, null);
});

test("the 15-minute timer refetches status even though the last answer arrived just after its request started", async () => {
    let calls = 0;
    const seed = manifest.permissions.find((p) => /^https:\/\/nitter\./.test(p)).replace(/^https:\/\/|\/\*$/g, "");
    const fetchOk = async () => {
        calls++;
        return {
            status: 200,
            headers: { get: () => null },
            body: null,
            json: async () => ({ hosts: [{ domain: seed, healthy: true }] })
        };
    };
    const bg2 = load(undefined, fetchOk, undefined, { now: 0 });
    for (let i = 0; i < 5; i++) {
        await new Promise((resolve) => setImmediate(resolve));
    }
    const hosts = { [seed]: { healthy: true, points: null, ping: null } };

    // Answer stamped 300 ms after the previous timer tick started the request.
    bg2.setStatus(hosts, -(15 * 60 * 1000 - 300));
    calls = 0;
    await bg2.refreshStatus();
    assert.equal(calls, 1, "a timer tick 15 minutes after the last poll must fetch again");

    bg2.setStatus(hosts, -(10 * 60 * 1000));
    calls = 0;
    await bg2.refreshStatus();
    assert.equal(calls, 0, "data 10 minutes old is still fresh enough to skip");
});

test("parseStatus normalizes domain casing and a trailing dot", () => {
    const parsed = bg.parseStatus({
        hosts: [{ domain: "Nitter.Xitter.Cc.", healthy: true, points: 50 }]
    });
    assert.deepEqual(Object.keys(parsed), ["nitter.xitter.cc"]);
    assert.equal(parsed["nitter.xitter.cc"].healthy, true);
});

test("a seed instance without a matching host permission is excluded from ranking", () => {
    const strippedManifest = JSON.parse(JSON.stringify(manifest));
    strippedManifest.permissions = strippedManifest.permissions.filter(
        p => p !== "https://nitter.r4fo.com/*"
    );
    const bg2 = load(strippedManifest);

    assert.ok(!bg2.PERMITTED_ORIGINS.has("https://nitter.r4fo.com"));
    assert.ok(bg2.SEED_INSTANCES.includes("https://nitter.r4fo.com"), "the raw seed list itself is unchanged");
    assert.ok(
        !Array.from(bg2.candidateOrigins()).includes("https://nitter.r4fo.com"),
        "an unpermitted seed must not be redirected to -- its outcome events would be unobservable"
    );
});

test("refreshStatus recomputes ranking even when its own fetch fails, dropping stale-promoted instances", async () => {
    const bg2 = load(statusOnlyManifest());

    bg2.setStatus({ "nitter.status-only.example": { healthy: true, points: 99, ping: 10 } }, Date.now());
    bg2.recomputeRanking();
    assert.ok(bg2.getRanked().includes("https://nitter.status-only.example"), "promoted instance should be ranked while status is fresh");

    // Age the same data past STATUS_STALE_MS (6h) without calling recomputeRanking
    // directly -- only refreshStatus() itself should be relied on to notice.
    bg2.setStatus({ "nitter.status-only.example": { healthy: true, points: 99, ping: 10 } }, Date.now() - 7 * 60 * 60 * 1000);
    await bg2.refreshStatus();

    assert.ok(
        !bg2.getRanked().includes("https://nitter.status-only.example"),
        "a stale-promoted instance must drop out of ranking once refreshStatus runs, even if its own fetch fails"
    );
});

test("sameAttempt requires an exact request id match, no undefined wildcard", () => {
    assert.equal(bg.sameAttempt({ currentOrigin: "https://a", requestId: "5" }, "https://a", "5"), true);
    assert.equal(bg.sameAttempt({ currentOrigin: "https://a", requestId: "5" }, "https://a", "6"), false);
    // A record whose requestId hasn't been captured yet must not match any
    // request as a wildcard: by the time an outcome event can fire, the
    // onBeforeRequest listener for that request has already stamped
    // record.requestId, so an undefined requestId here means the event
    // belongs to no tracked request and must be rejected, not accepted.
    assert.equal(bg.sameAttempt({ currentOrigin: "https://a" }, "https://a", "6"), false);
    assert.equal(bg.sameAttempt({ currentOrigin: "https://a", requestId: "5" }, "https://b", "5"), false);
    assert.equal(bg.sameAttempt(null, "https://a", "5"), false);
});

test("X's own locale-prefixed policy pages stay on X", () => {
    // x.com/tos answers 302 -> x.com/en/tos, which arrives as its own
    // navigation; without locale handling it was redirected to Nitter and
    // rendered "Page not found".
    assert.equal(bg.isRedirectablePath("/en/tos"), false);
    assert.equal(bg.isRedirectablePath("/en/privacy"), false);
    assert.equal(bg.isRedirectablePath("/pt-br/tos"), false, "X uses region-qualified locales too");
    assert.equal(bg.isRedirectablePath("/en/settings"), false);

    // A locale segment is indistinguishable from a short username, so it must
    // never block on its own -- only when what follows is an X-only surface.
    assert.equal(bg.isRedirectablePath("/en"), true, "/en alone is a profile, not a locale prefix");
    assert.equal(bg.isRedirectablePath("/en/status/20"), true);
    assert.equal(bg.isRedirectablePath("/en/with_replies"), true);
});

test("PERMITTED_ORIGINS is exactly the manifest's fifteen instance origins", () => {
    const origins = [...bg.PERMITTED_ORIGINS].sort();
    assert.equal(origins.length, 15);
    assert.ok(!origins.includes("https://status.d420.de"));
    for (const seed of bg.SEED_INSTANCES) {
        assert.ok(bg.PERMITTED_ORIGINS.has(seed), `${seed} must be permitted`);
    }
});

test("SEED_INSTANCES has no duplicates", () => {
    const seeds = [...bg.SEED_INSTANCES];
    const dupes = seeds.filter((seed, i) => seeds.indexOf(seed) !== i);
    assert.deepEqual(dupes, []);
});

test("instances dropped from the seed list stay permitted, and return live once the service reports them healthy", () => {
    const dropped = ["nitter.click", "nitter.xitter.cc"];
    const seeds = [...bg.SEED_INSTANCES];

    for (const domain of dropped) {
        assert.ok(bg.PERMITTED_ORIGINS.has(`https://${domain}`), `${domain} must stay permitted`);
        assert.ok(!seeds.includes(`https://${domain}`), `${domain} must not be seeded`);
    }

    const bg2 = load();
    bg2.setStatus({ "nitter.click": { healthy: true } }, Date.now());
    assert.ok(Array.from(bg2.candidateOrigins()).includes("https://nitter.click"));
});

test("candidateOrigins is the seed list until fresh status data adds to it", () => {
    const bg2 = load(statusOnlyManifest());
    const sorted = (x) => Array.from(x).sort();
    assert.deepEqual(sorted(bg2.candidateOrigins()), sorted(bg2.SEED_INSTANCES));

    bg2.setStatus({ "nitter.status-only.example": { healthy: true } }, Date.now());
    assert.ok(Array.from(bg2.candidateOrigins()).includes("https://nitter.status-only.example"));

    // Stale data (older than STATUS_STALE_MS = 6h) is ignored.
    bg2.setStatus({ "nitter.status-only.example": { healthy: true } }, Date.now() - 7 * 60 * 60 * 1000);
    assert.ok(!Array.from(bg2.candidateOrigins()).includes("https://nitter.status-only.example"));
});

test("a link clicked from inside a Nitter instance is still tracked for fallback", () => {
    const tabId = 4242;
    assert.ok(!bg.getActiveRedirects().has(tabId));

    bg.followListener({
        type: "main_frame",
        tabId: tabId,
        requestId: "req-1",
        url: "https://nitter.xitter.cc/jack/status/1",
        originUrl: "https://nitter.xitter.cc/jack"
    });

    const record = bg.getActiveRedirects().get(tabId);
    assert.ok(record, "an internal Nitter link click must still be tracked, so a failure it leads to can fall back");
    assert.equal(record.tried[0], "https://nitter.xitter.cc");
});

test("record.path is kept in sync with a followed navigation, not left at its original value", () => {
    const tabId = 5252;

    bg.followListener({
        type: "main_frame",
        tabId: tabId,
        requestId: "req-a",
        url: "https://nitter.xitter.cc/jack"
    });
    assert.equal(bg.getActiveRedirects().get(tabId).path, "/jack");

    bg.followListener({
        type: "main_frame",
        tabId: tabId,
        requestId: "req-b",
        url: "https://nitter.xitter.cc/jack/status/123"
    });
    assert.equal(
        bg.getActiveRedirects().get(tabId).path,
        "/jack/status/123",
        "a later navigation on the same tracked attempt must update record.path, so a subsequent timeout falls back to the page the user is actually on"
    );
});

test("isHTMLResponse only judges text/html, defaults to true when the header is missing or malformed", () => {
    const htmlHeaders = [{ name: "Content-Type", value: "text/html; charset=utf-8" }];
    const imageHeaders = [{ name: "content-type", value: "image/jpeg" }];

    assert.equal(bg.isHTMLResponse(htmlHeaders), true);
    assert.equal(bg.isHTMLResponse(imageHeaders), false, "a directly-opened image must not be judged by check-page.js");
    assert.equal(bg.isHTMLResponse([]), true, "no content-type header present: default to checking");
    assert.equal(bg.isHTMLResponse(undefined), true, "responseHeaders unavailable: default to checking");
    assert.equal(bg.isHTMLResponse([{ name: "Content-Type" }]), true, "malformed header value: default to checking");
});

test("isDefinitiveNetworkFailure only matches genuine network-level errors", () => {
    for (const error of ["NS_ERROR_NET_TIMEOUT", "NS_ERROR_NET_RESET", "NS_ERROR_CONNECTION_REFUSED", "NS_ERROR_UNKNOWN_HOST"]) {
        assert.equal(bg.isDefinitiveNetworkFailure(error), true, `expected ${error} to be a definitive network failure`);
    }
    for (const error of ["NS_ERROR_PROXY_CONNECTION_REFUSED", "NS_ERROR_UNKNOWN_PROXY_HOST", "NS_ERROR_TRACKING_URI", "NS_BINDING_ABORTED", undefined, ""]) {
        assert.equal(bg.isDefinitiveNetworkFailure(error), false, `expected ${error} not to be a definitive network failure`);
    }
});

test("loop breaker tolerates rapid legitimate clicks and self-clears after 10 seconds", async () => {
    const bg = load();
    await flushMicrotasks();
    const tabId = 9191;
    assert.equal(bg.breakerOpen(tabId), false);

    for (let i = 0; i < 6; i++) {
        bg.noteRedirect(tabId);
    }
    assert.equal(bg.breakerOpen(tabId), false, "6 X interceptions in the window must not trip the breaker");

    bg.noteRedirect(tabId);
    assert.equal(bg.breakerOpen(tabId), true, "a 7th interception in the same window should trip it");
    assert.deepEqual({ ...bg.interceptListener({ type: "main_frame", tabId, url: "https://x.com/jack" }) }, {});

    await bg.advance(10001);
    assert.equal(bg.breakerOpen(tabId), false);
    assert.ok(bg.interceptListener({ type: "main_frame", tabId, url: "https://x.com/jack" }).redirectUrl);
});

test("refreshStatus rejects an oversized response before parsing it", async () => {
    const oversizedFetch = async () => ({
        status: 200,
        headers: { get: (name) => (name.toLowerCase() === "content-length" ? String(2 * 1024 * 1024) : null) },
        json: async () => ({ hosts: [{ domain: "nitter.status-only.example", healthy: true, points: 99 }] })
    });
    const bg2 = load(statusOnlyManifest(), oversizedFetch);

    await bg2.refreshStatus();

    assert.ok(
        !Array.from(bg2.candidateOrigins()).includes("https://nitter.status-only.example"),
        "an oversized response must be rejected before its data is parsed and applied"
    );
});

test("stripTrackingParams drops X's share-tracking parameters and leaves every other parameter byte-for-byte", () => {
    assert.equal(bg.stripTrackingParams(""), "");
    assert.equal(bg.stripTrackingParams("?s=20&t=AbC-123_x"), "");
    assert.equal(bg.stripTrackingParams("?t=AbC&s=46"), "");
    assert.equal(bg.stripTrackingParams("?s=20&f=live"), "?f=live");
    assert.equal(bg.stripTrackingParams("?q=a%20b+c&s=20&since=2024-01-01"), "?q=a%20b+c&since=2024-01-01");
    assert.equal(bg.stripTrackingParams("?ref_src=twsrc%5Etfw&ref_url=https%3A%2F%2Fexample.com&tab=media"), "?tab=media");
    assert.equal(bg.stripTrackingParams("?s"), "");
    assert.equal(bg.stripTrackingParams("?s=&&t"), "");
});

test("carriedPath drops bot-check tokens and keeps every other parameter as it was", () => {
    assert.equal(bg.carriedPath(new URL("https://nitter.click/search?__aragorn=x-y_z&q=musk")), "/search?q=musk");
    assert.equal(bg.carriedPath(new URL("https://nitter.click/search?__galadriel=abc")), "/search");
    assert.equal(bg.carriedPath(new URL("https://nitter.click/search?q=a%20b+c&f=tweets")), "/search?q=a%20b+c&f=tweets");
    assert.equal(bg.carriedPath(new URL("https://nitter.click/NASA?s=20")), "/NASA?s=20", "only bot-check tokens are dropped here");
});

test("stripTrackingParams matches whole keys only, not parameters that merely start with s or t", () => {
    assert.equal(bg.stripTrackingParams("?src=typed_query&status=1&text=hi&tab=media&since=1&until=2"), "?src=typed_query&status=1&text=hi&tab=media&since=1&until=2");
    assert.equal(bg.stripTrackingParams("?S=20&T=abc"), "?S=20&T=abc", "keys are case-sensitive, as X sends them lowercase");
});

test("a shared X link is redirected without its tracking parameters, and fallback keeps the cleaned path", async () => {
    const bg2 = load();
    await flushMicrotasks();
    const tabId = 7001;

    const redirect = bg2.interceptListener({ type: "main_frame", tabId, url: "https://x.com/jack/status/20?s=20&t=AbC-123&lang=en" });

    assert.ok(redirect.redirectUrl.endsWith("/jack/status/20?lang=en"), redirect.redirectUrl);
    assert.equal(bg2.getActiveRedirects().get(tabId).path, "/jack/status/20?lang=en");
});

test("terminalFailurePage returns a packaged extension page, not a data: URL", () => {
    const url = bg.terminalFailurePage("/jack/status/1?ref=<script>");

    assert.ok(
        url.startsWith("moz-extension://test-id/terminal-failure.html?path="),
        "must be an extension-page URL -- Firefox's tabs.update() rejects data: URLs outright"
    );
    assert.ok(
        url.includes(encodeURIComponent("/jack/status/1?ref=<script>")),
        "original path must survive URL encoding"
    );
});

test("pickInitialInstance spreads picks across the fully-healthy tier instead of always the top-ranked instance", () => {
    const picks = [0, 0.99];
    let i = 0;
    const bg2 = load(undefined, undefined, () => picks[i++ % picks.length]);

    const topTier = bg2.getRankedTopTier();
    assert.ok(topTier.length > 1, "seed instances with no local/remote failure signal should all be in the top tier");

    assert.equal(bg2.pickInitialInstance(), topTier[0]);
    assert.equal(bg2.pickInitialInstance(), topTier[topTier.length - 1]);
});

test("the spread is weighted toward higher-rated instances but never certain", () => {
    const top = "https://nitter.click";
    const weak = "https://nitter.netbub.com";
    const hosts = {};

    for (const seed of load().SEED_INSTANCES) {
        hosts[new URL(seed).hostname] = { healthy: true, points: 33, ping: 900 };
    }

    hosts["nitter.click"] = { healthy: true, points: 55, ping: 900 };

    // A roll at the very bottom of the weighted range lands on whichever
    // instance sorts first; one at the very top must still reach a weaker
    // instance, or the spread has collapsed onto the single best candidate.
    const atFloor = load(undefined, undefined, () => 0);
    atFloor.setStatus(hosts, Date.now());
    atFloor.recomputeRanking();
    assert.equal(atFloor.pickInitialInstance(), top, "the highest-rated instance sorts first and wins the lowest roll");

    const atCeiling = load(undefined, undefined, () => 0.999);
    atCeiling.setStatus(hosts, Date.now());
    atCeiling.recomputeRanking();
    assert.notEqual(
        atCeiling.pickInitialInstance(),
        top,
        "weighting must not collapse to always picking the best instance -- concentrating every user on one is what rate-limits it"
    );

    // Counted over many rolls the better instance should win more often than
    // an equal share, without starving the rest.
    let i = 0;
    const sequence = Array.from({ length: 100 }, (_, n) => n / 100);
    const spread = load(undefined, undefined, () => sequence[i++ % sequence.length]);
    spread.setStatus(hosts, Date.now());
    spread.recomputeRanking();

    const counts = {};

    for (let n = 0; n < 100; n++) {
        const pick = spread.pickInitialInstance();
        counts[pick] = (counts[pick] || 0) + 1;
    }

    assert.ok(counts[top] > counts[weak], "the higher-rated instance must be picked more often than a weaker one");
    assert.ok(counts[weak] > 0, "a weaker but fully healthy instance must still get picked sometimes");
});

test("response time sways the spread, not just the health score", () => {
    // Equal points, so only latency can separate these two: were ping ignored
    // in the weighting they would carry identical weight and the counts would
    // come out even.
    const fast = "https://nitter.click";
    const slow = "https://nitter.netbub.com";
    const hosts = {
        "nitter.click": { healthy: true, points: 50, ping: 276 },
        "nitter.netbub.com": { healthy: true, points: 50, ping: 2311 }
    };

    let i = 0;
    const sequence = Array.from({ length: 100 }, (_, n) => n / 100);
    const bg2 = load(undefined, undefined, () => sequence[i++ % sequence.length]);
    bg2.setStatus(hosts, Date.now());
    bg2.recomputeRanking();

    const counts = {};

    for (let n = 0; n < 100; n++) {
        const pick = bg2.pickInitialInstance();
        counts[pick] = (counts[pick] || 0) + 1;
    }

    assert.ok(
        counts[fast] > counts[slow],
        "a quick instance must be favoured over an equally healthy slow one -- nothing else in the extension ever demotes an instance for being slow"
    );
    assert.ok(counts[slow] > 0, "the slower instance must still get picked sometimes");
});

function spreadPicks(bg2, count) {
    const picks = new Set();

    for (let n = 0; n < count; n++) {
        picks.add(bg2.pickInitialInstance());
    }

    return picks;
}

function sweepingRandom() {
    let i = 0;
    const sequence = Array.from({ length: 100 }, (_, n) => n / 100);
    return () => sequence[i++ % sequence.length];
}

test("a tracked instance with no score stays in the spread instead of being starved out", () => {
    const unscored = "https://nitter.r4fo.com";

    // Two scored instances, so the signal can discriminate; a third the
    // service tracks but gives no points or ping must still be reachable.
    const hosts = {
        "nitter.click": { healthy: true, points: 55, ping: 276 },
        "nitter.netbub.com": { healthy: true, points: 40, ping: 900 },
        "nitter.r4fo.com": { healthy: true, points: null, ping: null }
    };

    const bg2 = load(undefined, undefined, sweepingRandom());
    bg2.setStatus(hosts, Date.now());
    bg2.recomputeRanking();

    assert.ok(spreadPicks(bg2, 100).has(unscored), "an instance the service tracks as healthy must keep a share of the spread");
});

test("while status data is fresh, a seed the service doesn't track is left out of the spread but kept as a fallback", () => {
    const untracked = "https://nitter.r4fo.com";
    const hosts = {
        "nitter.click": { healthy: true, points: 55, ping: 276 },
        "nitter.netbub.com": { healthy: true, points: 40, ping: 900 }
    };

    const bg2 = load(undefined, undefined, sweepingRandom());
    bg2.setStatus(hosts, Date.now());
    bg2.recomputeRanking();

    assert.ok(!spreadPicks(bg2, 100).has(untracked), "no evidence it works, so it must not take fresh redirects");
    assert.ok(Array.from(bg2.getRanked()).includes(untracked), "still a candidate for within-navigation fallback");
    assert.ok(
        bg2.getRanked().indexOf(untracked) > bg2.getRanked().indexOf("https://nitter.netbub.com"),
        "ranked after the tracked healthy instances"
    );
});

test("without fresh status data every seed stays in the spread", () => {
    const bg2 = load(undefined, undefined, sweepingRandom());

    assert.equal(spreadPicks(bg2, 200).size, bg2.SEED_INSTANCES.length);

    bg2.setStatus({ "nitter.click": { healthy: true } }, Date.now() - 7 * 60 * 60 * 1000);
    bg2.recomputeRanking();

    assert.equal(spreadPicks(bg2, 200).size, bg2.SEED_INSTANCES.length, "stale data is ignored, so nothing is filtered");
});

test("if the service tracks none of the otherwise-clean instances, nothing is filtered out of the spread", () => {
    const bg2 = load(undefined, undefined, sweepingRandom());

    // Only an unhealthy entry is tracked, so every clean candidate is untracked.
    bg2.setStatus({ "nitter.xitter.cc": { healthy: false } }, Date.now());
    bg2.recomputeRanking();

    assert.equal(spreadPicks(bg2, 200).size, bg2.SEED_INSTANCES.length);
});

test("pickInitialInstance falls back to the strict top pick once every candidate is locally broken", () => {
    const bg2 = load();

    for (const seed of bg2.SEED_INSTANCES) {
        bg2.recordLocal(seed, "BROKEN");
    }

    assert.equal(bg2.getRankedTopTier().length, 0, "every candidate is locally broken, so the top tier is empty");
    assert.equal(bg2.pickInitialInstance(), bg2.getRanked()[0]);
});

test("recordLocal keeps BROKEN entries and drops cleared ones", () => {
    bg.recordLocal("https://nitter.xitter.cc", "BROKEN");
    assert.ok("https://nitter.xitter.cc" in bg.getLocalHealth());

    bg.recordLocal("https://nitter.xitter.cc", "OK");
    assert.ok(!("https://nitter.xitter.cc" in bg.getLocalHealth()));
});

test("demotion length follows the failure kind, not a single flat TTL", () => {
    const bg2 = load(undefined, undefined, undefined, { now: 0 });
    const origin = "https://nitter.xitter.cc";

    bg2.recordLocal(origin, "BROKEN", "busy");
    assert.equal(bg2.failureTTL(bg2.getLocalHealth()[origin]), 5 * 60 * 1000);

    bg2.recordLocal(origin, "OK");
    bg2.recordLocal(origin, "BROKEN", "dead");
    assert.equal(
        bg2.failureTTL(bg2.getLocalHealth()[origin]),
        30 * 60 * 1000,
        "a host that doesn't resolve must outlast a rate limit by far -- conflating them demoted healthy-but-busy instances for half an hour"
    );
});

test("a rate limit and a dead host no longer bench an instance for the same time", async () => {
    const CT_HTML = [{ name: "Content-Type", value: "text/html" }];
    const origin = "https://nitter.click";

    const busy = load(undefined, undefined, undefined, { now: 0 });
    busy.followListener({ type: "main_frame", tabId: 1, requestId: "r1", url: origin + "/jack" });
    await busy.onCompleted({
        type: "main_frame", tabId: 1, requestId: "r1", url: origin + "/jack",
        statusCode: 429, responseHeaders: CT_HTML
    });

    const dead = load(undefined, undefined, undefined, { now: 0 });
    dead.followListener({ type: "main_frame", tabId: 1, requestId: "r1", url: origin + "/jack" });
    dead.onErrorOccurred({
        type: "main_frame", tabId: 1, requestId: "r1", url: origin + "/jack",
        error: "NS_ERROR_UNKNOWN_HOST"
    });

    const tenMinutes = 10 * 60 * 1000;
    assert.equal(busy.locallyBroken(origin, tenMinutes), false, "a 429 must clear well inside ten minutes");
    assert.equal(dead.locallyBroken(origin, tenMinutes), true, "an unresolvable host must still be demoted at ten minutes");
});

test("repeat failures escalate the demotion, and a success clears the accumulated strikes", () => {
    const bg2 = load(undefined, undefined, undefined, { now: 0 });
    const origin = "https://nitter.xitter.cc";
    const base = 5 * 60 * 1000;

    bg2.recordLocal(origin, "BROKEN", "busy");
    assert.equal(bg2.getLocalHealth()[origin].strikes, 1);
    assert.equal(bg2.failureTTL(bg2.getLocalHealth()[origin]), base);

    bg2.recordLocal(origin, "BROKEN", "busy");
    assert.equal(bg2.failureTTL(bg2.getLocalHealth()[origin]), 2 * base, "a second failure in the window costs longer than the first");

    for (let i = 0; i < 10; i++) {
        bg2.recordLocal(origin, "BROKEN", "busy");
    }
    assert.equal(
        bg2.failureTTL(bg2.getLocalHealth()[origin]),
        4 * base,
        "escalation is capped -- a flapping instance must not be benched indefinitely"
    );

    bg2.recordLocal(origin, "OK");
    bg2.recordLocal(origin, "BROKEN", "busy");
    assert.equal(bg2.getLocalHealth()[origin].strikes, 1, "a working load resets the instance's record");
});

test("a Cloudflare challenge leaves the tab alone but keeps the instance out of the next redirect", async () => {
    const origin = "https://nitter.click";
    const bg2 = load(undefined, undefined, undefined, {
        now: 0,
        executeScript: async () => ["challenge"]
    });

    bg2.followListener({ type: "main_frame", tabId: 1, requestId: "r1", url: origin + "/jack" });
    await bg2.onCompleted({
        type: "main_frame", tabId: 1, requestId: "r1", url: origin + "/jack",
        statusCode: 403,
        responseHeaders: [
            { name: "Content-Type", value: "text/html" },
            { name: "cf-mitigated", value: "challenge" }
        ]
    });

    assert.deepEqual(
        bg2.getTabUpdateCalls(),
        [],
        "the user may be mid-CAPTCHA -- nothing may navigate the tab away from a challenge"
    );
    assert.equal(bg2.getActiveRedirects().has(1), false, "the attempt ends rather than staying tracked");
    // Long past every watchdog window: nothing may fire later and navigate a
    // tab whose user is still working through the challenge.
    await bg2.advance(120000);
    assert.deepEqual(bg2.getTabUpdateCalls(), [], "no watchdog is left armed to yank the tab later");
    assert.equal(
        bg2.locallyBroken(origin, 0),
        true,
        "the instance is demoted so the next fresh redirect prefers one that isn't challenging this user"
    );
    assert.equal(bg2.locallyBroken(origin, 6 * 60 * 1000), false, "and only briefly -- it is a busy-grade demotion");
});

test("solving a challenge clears the demotion it caused", async () => {
    const origin = "https://nitter.click";
    let verdict = "challenge";
    const bg2 = load(undefined, undefined, undefined, {
        now: 0,
        executeScript: async () => [verdict]
    });
    const cfHeaders = [
        { name: "Content-Type", value: "text/html" },
        { name: "cf-mitigated", value: "challenge" }
    ];

    bg2.followListener({ type: "main_frame", tabId: 1, requestId: "r1", url: origin + "/jack" });
    await bg2.onCompleted({ type: "main_frame", tabId: 1, requestId: "r1", url: origin + "/jack", statusCode: 403, responseHeaders: cfHeaders });
    assert.equal(bg2.locallyBroken(origin, 0), true);

    // The user solves it: the real page loads on the same instance.
    verdict = false;
    bg2.followListener({ type: "main_frame", tabId: 1, requestId: "r2", url: origin + "/jack" });
    await bg2.onCompleted({
        type: "main_frame", tabId: 1, requestId: "r2", url: origin + "/jack",
        statusCode: 200, responseHeaders: [{ name: "Content-Type", value: "text/html" }]
    });

    assert.equal(bg2.locallyBroken(origin, 0), false, "a working page load clears the demotion straight away");
});

test("one instance that keeps failing the template check is demoted; a single miss is not", async () => {
    const origin = "https://nitter.click";
    const bg2 = load(undefined, undefined, undefined, {
        now: 0,
        executeScript: async () => ["unknown"]
    });
    const html = [{ name: "Content-Type", value: "text/html" }];
    const visit = async (requestId) => {
        // The page rendered, so switchInstance reads the tab's committed URL;
        // without one it abandons the attempt before the verdict is applied.
        bg2.setTab(origin + "/jack", "complete");
        bg2.followListener({ type: "main_frame", tabId: 1, requestId, url: origin + "/jack" });
        await bg2.onCompleted({ type: "main_frame", tabId: 1, requestId, url: origin + "/jack", statusCode: 200, responseHeaders: html });
        await bg2.advance(UNKNOWN_GRACE);
    };

    await visit("r1");
    assert.equal(
        bg2.locallyBroken(origin, 0),
        false,
        "one mismatch could be our own template markers going stale, so it must not demote"
    );

    await visit("r2");
    assert.equal(
        bg2.locallyBroken(origin, 0),
        true,
        "the same instance missing twice is that instance's problem, not the detector's"
    );
});

test("a fleet-wide template change never cascades into demoting the fleet", async () => {
    const html = [{ name: "Content-Type", value: "text/html" }];

    async function mismatchAll(visitsEach) {
        const bg2 = load(undefined, undefined, undefined, {
            now: 0,
            executeScript: async () => ["unknown"]
        });
        const fleet = [...bg2.PERMITTED_ORIGINS].slice(0, 5);
        let request = 0;

        for (const origin of fleet) {
            for (let visit = 0; visit < visitsEach; visit++) {
                request++;
                bg2.setTab(origin + "/jack", "complete");
                bg2.followListener({ type: "main_frame", tabId: 1, requestId: "r" + request, url: origin + "/jack" });
                await bg2.onCompleted({ type: "main_frame", tabId: 1, requestId: "r" + request, url: origin + "/jack", statusCode: 200, responseHeaders: html });
                await bg2.advance(UNKNOWN_GRACE);
            }
        }

        // Spread into a host-realm array: PERMITTED_ORIGINS comes from the vm
        // context, and deepStrictEqual compares prototypes, so a vm-realm
        // array never matches a literal here even when the contents agree.
        return [...fleet.filter(origin => bg2.locallyBroken(origin, 0))];
    }

    // One hop each is what a fallback chain looks like during a markup change,
    // and it is the case that matters: nothing is ever blamed.
    assert.deepEqual(await mismatchAll(1), [], "a fallback chain across the fleet must demote nobody");

    // Reloading one instance before moving on does let that first instance be
    // blamed, because at that moment it genuinely is the only thing failing --
    // indistinguishable from a single broken instance. What must not happen is
    // the blame spreading once the pattern becomes visible.
    const repeated = await mismatchAll(2);
    assert.ok(repeated.length <= 1, `at most the first instance may be blamed, got ${repeated.length}`);
});

test("an entry cached by an older version is still honoured and still expires", () => {
    const bg2 = load(undefined, undefined, undefined, { now: 0 });
    const origin = "https://nitter.xitter.cc";

    // No kind, no strikes -- the shape written before failure kinds existed.
    bg2.getLocalHealth()[origin] = { state: "BROKEN", at: 0 };

    assert.equal(bg2.locallyBroken(origin, 5 * 60 * 1000), true);
    assert.equal(bg2.locallyBroken(origin, 11 * 60 * 1000), false, "a legacy entry falls back to the server-grade TTL rather than never expiring");
});

// ============================================================
// Watchdog / switchInstance state machine, driven by the fake clock
// ============================================================

test("a pure timeout with no response at all falls back once NAV_TIMEOUT_MS elapses", async () => {
    const bg2 = load(undefined, undefined, undefined, { now: 0 });
    await flushMicrotasks();
    const tabId = 6000;

    bg2.interceptListener({ type: "main_frame", tabId, url: "https://x.com/jack" });
    assert.equal(bg2.getTabUpdateCalls().length, 0, "must not fall back before the watchdog fires");

    await bg2.advance(bg2.NAV_TIMEOUT_MS);

    assert.equal(bg2.getTabUpdateCalls().length, 1, "the dead-timeout must fall back once it elapses");
});

// The watchdog's liveness check decides whether a silent attempt is a hanging
// instance (fall back) or a tab the user already moved on from (leave alone).
// The URL-less case is the one that matters most: clicking an X link from an
// external site leaves the tab pending on an origin the extension can't read.

function startAttempt(bg2, tabId) {
    const redirect = bg2.interceptListener({ type: "main_frame", tabId, url: "https://x.com/jack" });
    const origin = new URL(redirect.redirectUrl).origin;

    return origin;
}

test("watchdog still falls back when the tab is pending with no readable URL, as after clicking an X link on an external site", async () => {
    const bg2 = load(undefined, undefined, undefined, { now: 0 });
    await flushMicrotasks();
    const tabId = 6100;
    const origin = startAttempt(bg2, tabId);

    bg2.setTab(undefined, "loading");
    await bg2.advance(bg2.NAV_TIMEOUT_MS);

    assert.equal(bg2.getTabUpdateCalls().length, 1, "a hanging instance must not be mistaken for a tab that moved away");
    assert.ok(!bg2.getTabUpdateCalls()[0].url.startsWith(origin), "the fallback must go to a different instance");
});

test("watchdog leaves the tab alone once it finished loading a site the extension can't read", async () => {
    const bg2 = load(undefined, undefined, undefined, { now: 0 });
    await flushMicrotasks();
    const tabId = 6101;

    startAttempt(bg2, tabId);

    bg2.setTab(undefined, "complete");
    await bg2.advance(bg2.NAV_TIMEOUT_MS);

    assert.equal(bg2.getTabUpdateCalls().length, 0, "must not yank the user back to Nitter from a page they navigated to");
    assert.equal(bg2.getActiveRedirects().has(tabId), false, "the abandoned attempt is dropped");
});

test("watchdog leaves the tab alone once it finished loading a different permitted instance", async () => {
    const bg2 = load(undefined, undefined, undefined, { now: 0 });
    await flushMicrotasks();
    const tabId = 6102;
    const origin = startAttempt(bg2, tabId);
    const other = bg2.SEED_INSTANCES.find((seed) => seed !== origin);

    bg2.setTab(other + "/jack", "complete");
    await bg2.advance(bg2.NAV_TIMEOUT_MS);

    assert.equal(bg2.getTabUpdateCalls().length, 0);
    assert.equal(bg2.getActiveRedirects().has(tabId), false);
});

test("watchdog still falls back when the tab finished loading the very instance it was waiting on", async () => {
    const bg2 = load(undefined, undefined, undefined, { now: 0 });
    await flushMicrotasks();
    const tabId = 6103;
    const origin = startAttempt(bg2, tabId);

    bg2.setTab(origin + "/jack", "complete");
    await bg2.advance(bg2.NAV_TIMEOUT_MS);

    assert.equal(bg2.getTabUpdateCalls().length, 1, "the same origin is not a tab that moved away");
});

test("a slow outside site reached through a Nitter link is not pulled back", async () => {
    const bg2 = load(undefined, undefined, undefined, { now: 0 });
    await flushMicrotasks();
    const tabId = 6104;
    const url = bg2.SEED_INSTANCES[0] + "/t.co/abc";

    bg2.followListener({ type: "main_frame", tabId, url, requestId: "r1" });
    bg2.onBeforeRedirect({ type: "main_frame", tabId, url, requestId: "r1", redirectUrl: "https://outside.example/" });
    bg2.setTab(undefined, "loading");
    await bg2.advance(bg2.NAV_TIMEOUT_MS);

    assert.equal(bg2.getTabUpdateCalls().length, 0);
    assert.equal(bg2.getActiveRedirects().has(tabId), false);
});

test("a redirect to another Nitter page keeps its fallback", async () => {
    const bg2 = load(undefined, undefined, undefined, { now: 0 });
    await flushMicrotasks();
    const tabId = 6105;
    const [first, second] = bg2.SEED_INSTANCES;
    const url = first + "/jack";

    bg2.followListener({ type: "main_frame", tabId, url, requestId: "r1" });
    bg2.onBeforeRedirect({ type: "main_frame", tabId, url, requestId: "r1", redirectUrl: second + "/jack" });
    bg2.setTab(undefined, "loading");
    await bg2.advance(bg2.NAV_TIMEOUT_MS);

    assert.equal(bg2.getTabUpdateCalls().length, 1);
});

test("a site that sends an X link to a slow outside site is still left for the next one", async () => {
    const bg2 = load(undefined, undefined, undefined, { now: 0 });
    await flushMicrotasks();
    const tabId = 6106;
    const url = startAttempt(bg2, tabId) + "/jack";

    bg2.followListener({ type: "main_frame", tabId, url, requestId: "r1" });
    bg2.onBeforeRedirect({ type: "main_frame", tabId, url, requestId: "r1", redirectUrl: "https://outside.example/" });
    bg2.setTab(undefined, "loading");
    await bg2.advance(bg2.NAV_TIMEOUT_MS);

    assert.equal(bg2.getTabUpdateCalls().length, 1);
});

test("a late redirect from a replaced request doesn't end the newer attempt", async () => {
    const bg2 = load(undefined, undefined, undefined, { now: 0 });
    await flushMicrotasks();
    const tabId = 6107;
    const url = bg2.SEED_INSTANCES[0] + "/t.co/abc";

    bg2.followListener({ type: "main_frame", tabId, url, requestId: "r1" });
    bg2.followListener({ type: "main_frame", tabId, url, requestId: "r2" });
    bg2.onBeforeRedirect({ type: "main_frame", tabId, url, requestId: "r1", redirectUrl: "https://outside.example/" });

    assert.equal(bg2.getActiveRedirects().has(tabId), true);
});

test("watchdog drops the attempt when the tab no longer exists", async () => {
    const bg2 = load(undefined, undefined, undefined, {
        now: 0,
        tabsGet: async () => { throw new Error("No tab with id"); }
    });
    await flushMicrotasks();
    const tabId = 6104;

    startAttempt(bg2, tabId);
    await bg2.advance(bg2.NAV_TIMEOUT_MS);

    assert.equal(bg2.getTabUpdateCalls().length, 0);
    assert.equal(bg2.getActiveRedirects().has(tabId), false);
});

// Pressing Stop, or starting another navigation, aborts the load with
// NS_BINDING_ABORTED. That is the user's action, not the instance failing.

function trackedRequest(bg2, tabId, requestId) {
    const origin = startAttempt(bg2, tabId);

    bg2.followListener({ type: "main_frame", tabId, url: origin + "/jack", requestId });

    return origin;
}

test("pressing Stop mid-load ends the attempt without demoting the instance or falling back", async () => {
    const bg2 = load(undefined, undefined, undefined, { now: 0 });
    await flushMicrotasks();
    const tabId = 6200;
    const origin = trackedRequest(bg2, tabId, "req-1");

    assert.equal(bg2.pendingTimerCount(), 1, "the watchdog is armed before the abort");

    bg2.onErrorOccurred({ type: "main_frame", tabId, url: origin + "/jack", requestId: "req-1", error: "NS_BINDING_ABORTED" });
    await bg2.advance(bg2.NAV_STREAM_TIMEOUT_MS);

    assert.equal(bg2.getActiveRedirects().has(tabId), false);
    assert.equal(bg2.pendingTimerCount(), 0, "no watchdog may survive to fire later");
    assert.equal(bg2.getTabUpdateCalls().length, 0, "the tab must not be sent to another instance");
    assert.equal(bg2.getLocalHealth()[origin], undefined, "an abort says nothing about the instance");
});

test("an abort from a superseded request does not end the attempt that replaced it", async () => {
    const bg2 = load(undefined, undefined, undefined, { now: 0 });
    await flushMicrotasks();
    const tabId = 6201;
    const origin = trackedRequest(bg2, tabId, "req-2");

    bg2.onErrorOccurred({ type: "main_frame", tabId, url: origin + "/jack", requestId: "req-1-stale", error: "NS_BINDING_ABORTED" });

    assert.equal(bg2.getActiveRedirects().has(tabId), true, "the live attempt keeps being tracked");
    assert.equal(bg2.pendingTimerCount(), 1, "and keeps its watchdog");
});

test("a genuine network failure demotes the instance as dead and falls back", async () => {
    const bg2 = load(undefined, undefined, undefined, { now: 0 });
    await flushMicrotasks();
    const tabId = 6202;
    const origin = trackedRequest(bg2, tabId, "req-3");

    bg2.onErrorOccurred({ type: "main_frame", tabId, url: origin + "/jack", requestId: "req-3", error: "NS_ERROR_UNKNOWN_HOST" });

    assert.equal(bg2.getLocalHealth()[origin].state, "BROKEN");
    assert.equal(bg2.getLocalHealth()[origin].kind, "dead");
    assert.equal(bg2.getTabUpdateCalls().length, 1);
    assert.ok(!bg2.getTabUpdateCalls()[0].url.startsWith(origin));
});

test("onResponseStarted re-arms the watchdog at the longer streaming timeout instead of treating a slow response as dead", async () => {
    const bg2 = load(undefined, undefined, undefined, { now: 0 });
    await flushMicrotasks();
    const tabId = 6001;

    const redirect = bg2.interceptListener({ type: "main_frame", tabId, url: "https://x.com/jack" });
    const origin = new URL(redirect.redirectUrl).origin;

    await bg2.onResponseStarted({ type: "main_frame", tabId, url: origin + "/jack", requestId: undefined });

    await bg2.advance(bg2.NAV_TIMEOUT_MS);
    assert.equal(
        bg2.getTabUpdateCalls().length,
        0,
        "the short dead-timeout must not fire once headers have started arriving"
    );

    await bg2.advance(bg2.NAV_STREAM_TIMEOUT_MS - bg2.NAV_TIMEOUT_MS);
    assert.equal(
        bg2.getTabUpdateCalls().length,
        1,
        "the longer streaming timeout should still fall back if the response never finishes"
    );
});

test("switchInstance bounds total fallback time by elapsed wall-clock time, not just instance count", async () => {
    // The seed list alone is shorter than MAX_FALLBACK_MS / NAV_TIMEOUT_MS, so
    // add status-promoted instances until the candidate count exceeds the
    // time budget; otherwise running out of instances would end the attempt
    // first and this would stop testing the wall-clock bound.
    const extraHosts = Array.from({ length: 4 }, (_, i) => `nitter.extra${i}.example`);
    const wideManifest = JSON.parse(JSON.stringify(manifest));
    wideManifest.permissions.push(...extraHosts.map((host) => `https://${host}/*`));

    const bg2 = load(wideManifest, undefined, undefined, { now: 0 });
    await flushMicrotasks();
    bg2.setStatus(Object.fromEntries(extraHosts.map((host) => [host, { healthy: true }])), 0);
    bg2.recomputeRanking();

    const candidateCount = bg2.candidateOrigins().length;
    const tabId = 6002;

    bg2.interceptListener({ type: "main_frame", tabId, url: "https://x.com/jack" });

    let iterations = 0;

    while (bg2.getActiveRedirects().has(tabId) && iterations < candidateCount + 2) {
        await bg2.advance(bg2.NAV_TIMEOUT_MS);
        iterations++;
    }

    assert.ok(
        !bg2.getActiveRedirects().has(tabId),
        "the attempt must end once MAX_FALLBACK_MS is exceeded, even with untried candidates left"
    );
    assert.ok(
        iterations < candidateCount,
        "it must stop well before exhausting every candidate by count"
    );

    const lastUpdate = bg2.getTabUpdateCalls().at(-1);
    assert.ok(
        lastUpdate.url.includes("terminal-failure.html"),
        "must land on the terminal failure page, not just stop silently"
    );
});

test("an 'unknown' page-template verdict falls back without demoting the instance, and trips the tripwire after enough distinct instances", async () => {
    const bg2 = load(undefined, undefined, undefined, {
        now: 0,
        executeScript: async () => ["unknown"]
    });

    const origins = [...bg2.PERMITTED_ORIGINS].slice(0, 4);
    assert.equal(bg2.templateMismatchTripped(), false);

    for (let i = 0; i < origins.length; i++) {
        const tabId = 8000 + i;
        const origin = origins[i];

        bg2.getActiveRedirects().set(tabId, {
            path: "/jack",
            tried: [origin],
            timer: null,
            switching: false,
            startedAt: 0,
            currentOrigin: origin
        });
        bg2.setTab(origin + "/jack", "complete");

        await bg2.onCompleted({
            type: "main_frame",
            tabId,
            url: origin + "/jack",
            requestId: undefined,
            statusCode: 200,
            responseHeaders: undefined
        });
        await bg2.advance(UNKNOWN_GRACE);

        assert.equal(
            bg2.getLocalHealth()[origin],
            undefined,
            "an 'unknown' verdict must never demote the instance fleet-wide"
        );
    }

    assert.equal(
        bg2.templateMismatchTripped(),
        true,
        `${origins.length} distinct instances judged unknown within the window should trip the diagnostic tripwire`
    );
});

test("a confirmed 'fail' verdict still demotes the instance fleet-wide", async () => {
    const bg2 = load(undefined, undefined, undefined, {
        now: 0,
        executeScript: async () => ["fail"]
    });
    const tabId = 8100;
    const origin = bg2.SEED_INSTANCES[0];

    bg2.getActiveRedirects().set(tabId, {
        path: "/jack",
        tried: [origin],
        timer: null,
        switching: false,
        startedAt: 0,
        currentOrigin: origin
    });
    bg2.setTab(origin + "/jack", "complete");

    await bg2.onCompleted({
        type: "main_frame",
        tabId,
        url: origin + "/jack",
        requestId: undefined,
        statusCode: 200,
        responseHeaders: undefined
    });

    assert.equal(bg2.getLocalHealth()[origin].state, "BROKEN");
});

test("an 'unsupported' verdict (feature disabled on the instance) falls back without demoting the instance", async () => {
    const bg2 = load(undefined, undefined, undefined, {
        now: 0,
        executeScript: async () => ["unsupported"]
    });
    const tabId = 8200;
    const origin = bg2.SEED_INSTANCES[0];

    bg2.getActiveRedirects().set(tabId, {
        path: "/search?f=tweets&q=nasa",
        tried: [origin],
        timer: null,
        switching: false,
        startedAt: 0,
        currentOrigin: origin
    });
    bg2.setTab(origin + "/search?f=tweets&q=nasa", "complete");

    await bg2.onCompleted({
        type: "main_frame",
        tabId,
        url: origin + "/search?f=tweets&q=nasa",
        requestId: undefined,
        statusCode: 200,
        responseHeaders: undefined
    });

    assert.equal(bg2.getLocalHealth()[origin], undefined, "search disabled must not demote an instance that still serves profiles");

    // switchInstance runs un-awaited from onCompleted and awaits tabs.get
    // before updating the tab; let it finish.
    for (let i = 0; i < 5; i++) {
        await new Promise((resolve) => setImmediate(resolve));
    }

    const updates = bg2.getTabUpdateCalls();
    assert.equal(updates.length, 1, "the navigation must move on to another instance");
    assert.ok(!updates[0].url.startsWith(origin), "it must not reload the same instance");
    assert.ok(updates[0].url.endsWith("/search?f=tweets&q=nasa"), "the search itself is kept");
});

// ============================================================
// Attempt-identity races (external audit findings, 2026-09-16)
// ============================================================

// A tracked attempt already in flight for `origin`, as if switchInstance had
// just redirected the tab there and armed a watchdog for it.
function activeRecord(origin) {
    return { path: "/jack", tried: [origin], timer: null, switching: false, startedAt: 0, currentOrigin: origin, attemptId: 1 };
}

test("a stale watchdog cannot hijack a newer same-origin attempt (self-redirect race)", async () => {
    let releaseTabsGet;
    const gate = new Promise((resolve) => { releaseTabsGet = resolve; });
    let tabsGetCalls = 0;

    const bg2 = load(undefined, undefined, undefined, {
        now: 0,
        tabsGet: async () => {
            tabsGetCalls++;
            await gate;
            return { url: undefined, status: "loading" };
        }
    });
    await flushMicrotasks();
    const tabId = 9000;

    const redirect = bg2.interceptListener({ type: "main_frame", tabId, url: "https://x.com/jack" });
    const origin = new URL(redirect.redirectUrl).origin;

    bg2.followListener({ type: "main_frame", tabId, url: origin + "/jack", requestId: "req-1" });

    // Fire the watchdog. Its callback starts and blocks inside
    // `await browser.tabs.get(tabId)` (held open by `gate` above).
    const watchdogFire = bg2.advance(bg2.NAV_TIMEOUT_MS);
    assert.equal(tabsGetCalls, 1, "the watchdog must have started its liveness check");

    // Before that await resolves, a same-origin self-redirect supersedes the
    // attempt (e.g. /i/web/status/<id> -> /i/status/<id>): the "follow"
    // listener reuses the same record and origin, with a new request id.
    bg2.followListener({ type: "main_frame", tabId, url: origin + "/i/status/1", requestId: "req-2" });

    // Now let the stale watchdog's liveness check resolve and finish.
    releaseTabsGet();
    await watchdogFire;

    assert.equal(
        bg2.getTabUpdateCalls().length,
        0,
        "the stale watchdog must not redirect the tab away from the newer, still-loading attempt"
    );
});

test("armWatchdog caps its re-arm delay by the remaining MAX_FALLBACK_MS budget", async () => {
    // Start the clock 44s into the attempt (1s before the 45s
    // MAX_FALLBACK_MS deadline) so response headers can "arrive now" without
    // an earlier, unrelated watchdog tick ever having a chance to fire first.
    const bg2 = load(undefined, undefined, undefined, { now: bg.MAX_FALLBACK_MS - 1000 });
    const tabId = 9100;
    const origin = bg2.SEED_INSTANCES[0];

    bg2.getActiveRedirects().set(tabId, activeRecord(origin));

    // A naive re-arm would wait the full 20s stream timeout (~64s total
    // elapsed); the capped watchdog must fire within the ~1s actually left.
    await bg2.onResponseStarted({ type: "main_frame", tabId, url: origin + "/jack", requestId: undefined });

    await bg2.advance(999);
    assert.equal(bg2.getTabUpdateCalls().length, 0, "must not fall back before the capped delay elapses");

    await bg2.advance(2);
    assert.equal(
        bg2.getTabUpdateCalls().length,
        1,
        "must fall back once the absolute MAX_FALLBACK_MS deadline passes, not wait out the full stream timeout"
    );
});

test("a hard HTTP failure falls back even when the tab's URL hasn't committed yet", async () => {
    const bg2 = load(undefined, undefined, undefined, { now: 0 });
    await flushMicrotasks(); // startup reads the saved settings first
    const tabId = 9200;
    const origin = bg2.SEED_INSTANCES[0];

    bg2.getActiveRedirects().set(tabId, activeRecord(origin));
    // onCompleted (network finished) firing does not mean the tab's URL has
    // been updated to reflect it yet -- those are two distinct moments, not
    // one. Leave it unreadable to simulate the gap between them.
    bg2.setTab(undefined, "loading");

    await bg2.onCompleted({
        type: "main_frame", tabId, url: origin + "/jack", requestId: undefined,
        statusCode: 503, responseHeaders: undefined
    });

    assert.equal(bg2.getLocalHealth()[origin].state, "BROKEN");
    assert.equal(
        bg2.getTabUpdateCalls().length,
        1,
        "must still fall back or show the terminal page instead of silently abandoning the attempt"
    );
});

test("a 403 with a Cloudflare challenge header is not treated as an immediate hard failure", async () => {
    const bg2 = load(undefined, undefined, undefined, {
        now: 0,
        executeScript: async () => [false] // check-page.js recognizes the challenge as transient
    });
    const tabId = 9300;
    const origin = bg2.SEED_INSTANCES[0];

    bg2.getActiveRedirects().set(tabId, activeRecord(origin));
    bg2.setTab(origin + "/jack", "complete");

    await bg2.onCompleted({
        type: "main_frame", tabId, url: origin + "/jack", requestId: undefined,
        statusCode: 403, responseHeaders: [{ name: "cf-mitigated", value: "challenge" }]
    });

    assert.equal(
        bg2.getLocalHealth()[origin],
        undefined,
        "a Cloudflare challenge response must not demote the instance the way a real hard failure would"
    );
});

test("a plain 403 with no Cloudflare challenge header is still a hard failure", async () => {
    const bg2 = load(undefined, undefined, undefined, { now: 0 });
    const tabId = 9301;
    const origin = bg2.SEED_INSTANCES[0];

    bg2.getActiveRedirects().set(tabId, activeRecord(origin));

    await bg2.onCompleted({
        type: "main_frame", tabId, url: origin + "/jack", requestId: undefined,
        statusCode: 403, responseHeaders: undefined
    });

    assert.equal(bg2.getLocalHealth()[origin].state, "BROKEN");
});

// ============================================================
// readBoundedJSON -- status response size guard
// ============================================================

test("readBoundedJSON enforces the size guard even without a Content-Length header (chunked bypass)", async () => {
    const body = new TextEncoder().encode(JSON.stringify({ hosts: [], padding: "x".repeat(bg.STATUS_MAX_BODY_BYTES) }));
    let sent = 0;
    const reader = {
        read: async () => {
            const value = body.slice(sent, sent + 256 * 1024);
            sent += value.length;
            return value.length > 0 ? { done: false, value } : { done: true, value: undefined };
        },
        cancel: async () => {}
    };

    await assert.rejects(
        () => bg.readBoundedJSON({ body: { getReader: () => reader } }, bg.STATUS_MAX_BODY_BYTES),
        { message: "status response exceeded size guard" }
    );
});

test("readBoundedJSON parses a normal streamed body under the size guard", async () => {
    const bytes = new TextEncoder().encode(JSON.stringify({ hosts: [] }));
    let delivered = false;
    const reader = {
        read: async () => {
            if (delivered) {
                return { done: true, value: undefined };
            }
            delivered = true;
            return { done: false, value: bytes };
        },
        cancel: async () => {}
    };

    const parsed = await bg.readBoundedJSON({ body: { getReader: () => reader } }, bg.STATUS_MAX_BODY_BYTES);
    // JSON.parse ran inside the vm context, so the result is a cross-realm
    // object; assert.deepEqual's identity checks on it are unreliable
    // (see Node's "same structure but not reference-equal" special case).
    assert.equal(JSON.stringify(parsed), JSON.stringify({ hosts: [] }));
});

// ============================================================
// Preferred instance -- popup messaging and pickInitialInstance bias
// ============================================================

function flushMicrotasks() {
    return new Promise((resolve) => setImmediate(resolve));
}

test("pickInitialInstance prefers a set instance while it's healthy", async () => {
    const bg2 = load(undefined, undefined, () => 0.99); // would otherwise pick the last top-tier entry
    await flushMicrotasks(); // let init()'s own storage read settle before this test's writes
    const preferred = bg2.SEED_INSTANCES[2];

    const setResult = await bg2.sendMessage({ type: "setPreferred", origin: preferred });
    assert.equal(setResult.preferredInstance, preferred);
    assert.equal(bg2.getPreferredInstance(), preferred);

    assert.equal(bg2.pickInitialInstance(), preferred);
});

test("a preferred instance the fresh status data omits is still honored", async () => {
    const bg2 = load(undefined, undefined, sweepingRandom());
    const preferred = "https://nitter.r4fo.com";

    await bg2.sendMessage({ type: "setPreferred", origin: preferred });
    bg2.setStatus({
        "nitter.xitter.cc": { healthy: true, points: 50, ping: 500 },
        "nitter.netbub.com": { healthy: true, points: 50, ping: 500 }
    }, Date.now());
    bg2.recomputeRanking();

    assert.ok(!Array.from(bg2.getRankedTopTier()).includes(preferred), "untracked, so outside the spread");
    assert.equal(spreadPicks(bg2, 50).size, 1);
    assert.ok(spreadPicks(bg2, 50).has(preferred), "an omission from the status data says nothing against an instance the user chose");
});

test("pickInitialInstance falls through to the normal spread once the preferred instance is broken", async () => {
    const bg2 = load();
    await flushMicrotasks();
    const preferred = bg2.SEED_INSTANCES[0];

    await bg2.sendMessage({ type: "setPreferred", origin: preferred });
    bg2.recordLocal(preferred, "BROKEN");

    assert.notEqual(
        bg2.pickInitialInstance(),
        preferred,
        "a down preferred instance must never be forced -- normal fallback selection takes over"
    );
    assert.equal(
        bg2.getPreferredInstance(),
        preferred,
        "the preference itself must stay set so it resumes once the instance recovers"
    );
});

test("setPreferred rejects an origin outside the permitted set", async () => {
    const bg2 = load();
    await flushMicrotasks();

    const result = await bg2.sendMessage({ type: "setPreferred", origin: "https://evil.example" });

    assert.equal(result, undefined);
    assert.equal(bg2.getPreferredInstance(), null);
});

test("clearPreferred resets state and removes the stored key", async () => {
    const bg2 = load();
    await flushMicrotasks();
    const preferred = bg2.SEED_INSTANCES[0];

    await bg2.sendMessage({ type: "setPreferred", origin: preferred });
    assert.ok("preferredInstance" in bg2.getStorage());

    const result = await bg2.sendMessage({ type: "clearPreferred" });
    assert.equal(result.preferredInstance, null);
    assert.equal(bg2.getPreferredInstance(), null);
    assert.ok(!("preferredInstance" in bg2.getStorage()));
});

async function blockAll(bg2, origins) {
    for (const origin of origins) {
        await bg2.sendMessage({ type: "setBlocked", origin, blocked: true });
    }
}

test("a blocked instance is never picked, is saved, and comes back when allowed", async () => {
    const bg2 = load(undefined, undefined, sweepingRandom());
    const blocked = bg2.SEED_INSTANCES[0];

    await bg2.sendMessage({ type: "setPreferred", origin: blocked });
    assert.equal((await bg2.sendMessage({ type: "setBlocked", origin: blocked, blocked: true })).changed, true);

    assert.equal(bg2.getPreferredInstance(), null, "blocking the preferred instance clears the preference");
    assert.ok(!("preferredInstance" in bg2.getStorage()));
    assert.ok(!bg2.getRanked().includes(blocked));
    for (let i = 0; i < 50; i++) {
        assert.notEqual(bg2.pickInitialInstance(), blocked);
    }
    assert.deepEqual([...bg2.getStorage().blockedInstances], [blocked]);
    assert.deepEqual([...(await bg2.sendMessage({ type: "getPopupState" })).blockedInstances], [blocked]);

    await bg2.sendMessage({ type: "setBlocked", origin: blocked, blocked: false });
    assert.ok(bg2.getRanked().includes(blocked));
    assert.deepEqual([...bg2.getStorage().blockedInstances], []);
});

test("a saved block list survives a restart, and an early popup change adds to it", async () => {
    const [first, second] = bg.SEED_INSTANCES;
    const bg2 = load(undefined, undefined, undefined, {
        initialStorage: { blockedInstances: [first, "https://evil.example"] }
    });

    await bg2.sendMessage({ type: "setBlocked", origin: second, blocked: true });

    assert.deepEqual([...bg2.getStorage().blockedInstances], [first, second]);
    assert.ok(!bg2.getRanked().includes(first) && !bg2.getRanked().includes(second));
});

test("blocking one of two domains that are the same site blocks both", async () => {
    const pair = ["https://nitter.tiekoetter.com", "https://nitter.tiekoetter.is"];
    const bg2 = load();

    await bg2.sendMessage({ type: "setBlocked", origin: pair[1], blocked: true });
    assert.deepEqual([...bg2.getStorage().blockedInstances], pair);

    await bg2.sendMessage({ type: "setBlocked", origin: pair[0], blocked: false });
    assert.deepEqual([...bg2.getStorage().blockedInstances], []);
});

test("with every seed blocked, X links still go to an allowed instance, and the last one can't be blocked", async () => {
    const bg2 = load();
    const all = [...bg2.PERMITTED_ORIGINS];
    const last = "https://nitter.click";

    await blockAll(bg2, bg2.SEED_INSTANCES);
    const { redirectUrl } = bg2.interceptListener({ type: "main_frame", tabId: 1, url: "https://x.com/jack" });
    const { origin } = new URL(redirectUrl);
    assert.ok(all.includes(origin) && !bg2.SEED_INSTANCES.includes(origin));

    await blockAll(bg2, all.filter((o) => o !== last));
    assert.equal((await bg2.sendMessage({ type: "setBlocked", origin: last, blocked: true })).changed, false);
    assert.deepEqual([...bg2.getRanked()], [last]);

    const bg3 = load(undefined, undefined, undefined, { initialStorage: { blockedInstances: all } });
    await bg3.sendMessage({ type: "getPopupState" });
    assert.ok(bg3.getRanked().length > 0, "a saved list covering everything is ignored");
});

test("automatic fallback and tryAnother skip a blocked instance", async () => {
    const bg2 = load();
    const [first, , third] = bg2.SEED_INSTANCES;
    const blocked = bg2.getRanked()[1];

    await bg2.sendMessage({ type: "setBlocked", origin: blocked, blocked: true });
    await bg2.sendMessage({ type: "setPreferred", origin: first });
    bg2.interceptListener({ type: "main_frame", tabId: 1, url: "https://x.com/jack" });
    await bg2.advance(bg2.NAV_TIMEOUT_MS);
    assert.equal(bg2.getTabUpdateCalls().at(-1).url, `${third}/jack`);

    bg2.setTab(`${first}/nasa`, "complete");
    await bg2.sendMessage({ type: "tryAnother" });
    assert.equal(bg2.getTabUpdateCalls().at(-1).url, `${third}/nasa`);
});

test("a restored tab that fails before the saved block list is read doesn't fall back to a blocked instance", async () => {
    const [first, ...others] = bg.SEED_INSTANCES;
    const allowed = others.pop();
    const bg2 = load(undefined, undefined, undefined, { initialStorage: { blockedInstances: others } });

    bg2.followListener({ type: "main_frame", tabId: 1, url: `${first}/jack`, requestId: "r1" });
    bg2.onErrorOccurred({ type: "main_frame", tabId: 1, url: `${first}/jack`, requestId: "r1", error: "NS_ERROR_UNKNOWN_HOST" });
    await bg2.sendMessage({ type: "getPopupState" });
    await flushMicrotasks();

    assert.deepEqual(bg2.getTabUpdateCalls().map((call) => call.url), [`${allowed}/jack`]);
});

test("setBlocked rejects an unknown origin, and preferring a blocked instance allows it again", async () => {
    const bg2 = load();
    const origin = bg2.SEED_INSTANCES[0];

    assert.equal(await bg2.sendMessage({ type: "setBlocked", origin: "https://evil.example", blocked: true }), undefined);

    await bg2.sendMessage({ type: "setBlocked", origin, blocked: true });
    await bg2.sendMessage({ type: "setPreferred", origin });
    assert.deepEqual([...bg2.getStorage().blockedInstances], []);
    assert.equal(bg2.pickInitialInstance(), origin);
});

test("getPopupState reports the active tab's origin only when it's a permitted Nitter instance", async () => {
    const bg2 = load();
    await flushMicrotasks();
    const preferred = bg2.SEED_INSTANCES[1];
    await bg2.sendMessage({ type: "setPreferred", origin: preferred });

    bg2.setTab(preferred + "/jack", "complete");
    let state = await bg2.sendMessage({ type: "getPopupState" });
    assert.equal(state.currentOrigin, preferred);
    assert.equal(state.preferredInstance, preferred);

    bg2.setTab("https://example.com/", "complete");
    state = await bg2.sendMessage({ type: "getPopupState" });
    assert.equal(state.currentOrigin, null, "a non-Nitter tab must not be reported as the current origin");
});

test("init() loads a valid stored preference, but discards one that's no longer a permitted origin", async () => {
    const validBg = load(undefined, undefined, undefined, {
        initialStorage: { preferredInstance: "https://nitter.xitter.cc" }
    });
    await flushMicrotasks();
    assert.equal(validBg.getPreferredInstance(), "https://nitter.xitter.cc");

    const staleBg = load(undefined, undefined, undefined, {
        initialStorage: { preferredInstance: "https://no-longer-permitted.example" }
    });
    await flushMicrotasks();
    assert.equal(
        staleBg.getPreferredInstance(),
        null,
        "a stored preference for an origin that's no longer permitted must be discarded, not applied"
    );
});

test("readBoundedJSON falls back to response.json() when no streaming body reader is available", async () => {
    const parsed = await bg.readBoundedJSON(
        { json: async () => ({ hosts: [] }) },
        bg.STATUS_MAX_BODY_BYTES
    );
    assert.deepEqual(parsed, { hosts: [] });
});

// ============================================================
// Bot checks and puzzles (live findings, 2026-11-18)
// ============================================================

const HTML_HEADERS = [{ name: "Content-Type", value: "text/html" }];

async function flushSwitch() {
    for (let i = 0; i < 5; i++) {
        await new Promise((resolve) => setImmediate(resolve));
    }
}

test("a bot check that clears does not make fallback retry instances it already tried", async () => {
    let verdict = false;
    const bg2 = load(undefined, undefined, undefined, { now: 0, executeScript: async () => [verdict] });
    const tabId = 9500;
    const path = "/search?q=nasa";
    const [first, second] = bg2.getRanked();

    // The top-ranked instance never answers, so the watchdog moves on.
    bg2.followListener({ type: "main_frame", tabId, requestId: "r1", url: first + path });
    bg2.setTab(undefined, "loading");
    await bg2.advance(bg2.NAV_TIMEOUT_MS);
    await flushSwitch();
    assert.equal(bg2.getTabUpdateCalls().at(-1).url, second + path);

    // The next one shows a bot check, which the tab is left alone to solve.
    verdict = "challenge";
    bg2.followListener({ type: "main_frame", tabId, requestId: "r2", url: second + path });
    bg2.setTab(second + path, "complete");
    await bg2.onCompleted({ type: "main_frame", tabId, requestId: "r2", url: second + path, statusCode: 200, responseHeaders: HTML_HEADERS });

    // It clears and loads the real page, which has search disabled.
    verdict = "unsupported";
    bg2.followListener({ type: "main_frame", tabId, requestId: "r3", url: second + path });
    await bg2.onCompleted({ type: "main_frame", tabId, requestId: "r3", url: second + path, statusCode: 200, responseHeaders: HTML_HEADERS });
    await flushSwitch();

    const updates = bg2.getTabUpdateCalls();
    assert.equal(updates.length, 2);
    const next = new URL(updates[1].url).origin;
    assert.notEqual(next, first, "the instance that already timed out must not be tried again");
    assert.notEqual(next, second);
});

test("a click-to-solve puzzle served as HTTP 403 moves on without marking the instance broken", async () => {
    const bg2 = load(undefined, undefined, undefined, { now: 0, executeScript: async () => ["puzzle"] });
    const tabId = 9501;
    const origin = bg2.getRanked()[0];

    bg2.getActiveRedirects().set(tabId, activeRecord(origin));
    bg2.setTab(origin + "/jack", "complete");
    await bg2.onCompleted({ type: "main_frame", tabId, url: origin + "/jack", requestId: undefined, statusCode: 403, responseHeaders: HTML_HEADERS });
    await flushSwitch();

    const updates = bg2.getTabUpdateCalls();
    assert.equal(updates.length, 1, "the navigation moves on to another instance");
    assert.ok(!updates[0].url.startsWith(origin));
    assert.equal(bg2.locallyBroken(origin, 0), true, "the next fresh redirect prefers an instance without a puzzle");
    assert.equal(bg2.locallyBroken(origin, 6 * 60 * 1000), false, "but only briefly, unlike a real 403 failure");
});

test("a puzzle is left for the user to solve when no other instance is left", async () => {
    const bg2 = load(undefined, undefined, undefined, { now: 0, executeScript: async () => ["puzzle"] });
    const tabId = 9502;
    const origin = bg2.getRanked()[0];
    const record = activeRecord(origin);
    record.tried = [...bg2.getRanked()];

    bg2.getActiveRedirects().set(tabId, record);
    bg2.setTab(origin + "/jack", "complete");
    await bg2.onCompleted({ type: "main_frame", tabId, url: origin + "/jack", requestId: undefined, statusCode: 200, responseHeaders: HTML_HEADERS });
    await flushSwitch();

    assert.deepEqual(bg2.getTabUpdateCalls(), [], "no failure page in place of a puzzle the user can still solve");
    assert.equal(bg2.getActiveRedirects().has(tabId), false);
});

test("a page that doesn't look like Nitter gets a short grace period before fallback", async () => {
    const bg2 = load(undefined, undefined, undefined, { now: 0, executeScript: async () => ["unknown"] });
    const tabId = 9503;
    const origin = bg2.getRanked()[0];

    bg2.getActiveRedirects().set(tabId, activeRecord(origin));
    bg2.setTab(origin + "/jack", "complete");
    await bg2.onCompleted({ type: "main_frame", tabId, url: origin + "/jack", requestId: undefined, statusCode: 200, responseHeaders: HTML_HEADERS });
    await flushSwitch();
    assert.equal(bg2.getTabUpdateCalls().length, 0, "no fallback straight away");

    await bg2.advance(UNKNOWN_GRACE - 1);
    await flushSwitch();
    assert.equal(bg2.getTabUpdateCalls().length, 0, "no fallback before the grace period is over");

    await bg2.advance(1);
    await flushSwitch();
    assert.equal(bg2.getTabUpdateCalls().length, 1, "fallback once the grace period is over and the page still isn't Nitter");
});

test("a bot check new to the extension that clears within the grace period is not skipped", async () => {
    let verdict = "unknown";
    const bg2 = load(undefined, undefined, undefined, { now: 0, executeScript: async () => [verdict] });
    const tabId = 9504;
    const origin = bg2.getRanked()[0];

    bg2.getActiveRedirects().set(tabId, activeRecord(origin));
    bg2.setTab(origin + "/jack", "complete");
    await bg2.onCompleted({ type: "main_frame", tabId, url: origin + "/jack", requestId: undefined, statusCode: 200, responseHeaders: HTML_HEADERS });

    // The check finishes and the page reloads as real Nitter.
    verdict = false;
    bg2.followListener({ type: "main_frame", tabId, requestId: "r2", url: origin + "/jack" });
    await bg2.onCompleted({ type: "main_frame", tabId, url: origin + "/jack", requestId: "r2", statusCode: 200, responseHeaders: HTML_HEADERS });

    await bg2.advance(bg2.NAV_STREAM_TIMEOUT_MS);
    await flushSwitch();
    assert.deepEqual(bg2.getTabUpdateCalls(), [], "the working page is kept");
});

test("a bot check served as HTTP 429 is waited out, not treated as a refusal", async () => {
    const bg2 = load(undefined, undefined, undefined, { now: 0, executeScript: async () => ["challenge"] });
    const tabId = 9505;
    const origin = bg2.getRanked()[0];

    bg2.getActiveRedirects().set(tabId, activeRecord(origin));
    bg2.setTab(origin + "/jack", "complete");
    await bg2.onCompleted({ type: "main_frame", tabId, url: origin + "/jack", requestId: undefined, statusCode: 429, responseHeaders: HTML_HEADERS });
    await bg2.advance(bg2.NAV_STREAM_TIMEOUT_MS);
    await flushSwitch();

    assert.deepEqual(bg2.getTabUpdateCalls(), [], "the tab is left on the bot check (nitter.catsarch.com sends Anubis as a 429)");
});

test("a plain HTML 429 is still a busy instance and falls back", async () => {
    const bg2 = load(undefined, undefined, undefined, { now: 0 });
    const tabId = 9506;
    const origin = bg2.getRanked()[0];

    bg2.getActiveRedirects().set(tabId, activeRecord(origin));
    bg2.setTab(origin + "/jack", "complete");
    await bg2.onCompleted({ type: "main_frame", tabId, url: origin + "/jack", requestId: undefined, statusCode: 429, responseHeaders: HTML_HEADERS });
    await flushSwitch();

    assert.equal(bg2.getTabUpdateCalls().length, 1);
    assert.equal(bg2.locallyBroken(origin, 0), true);
    assert.equal(bg2.locallyBroken(origin, 6 * 60 * 1000), false, "busy-grade, not the longer server demotion");
});

test("a puzzle on the instance the user chose to keep is left for them to solve", async () => {
    const bg2 = load(undefined, undefined, undefined, { now: 0, executeScript: async () => ["puzzle"] });
    const tabId = 9507;
    const origin = bg2.getRanked()[0];

    await bg2.sendMessage({ type: "setPreferred", origin });
    bg2.getActiveRedirects().set(tabId, activeRecord(origin));
    bg2.setTab(origin + "/jack", "complete");
    await bg2.onCompleted({ type: "main_frame", tabId, url: origin + "/jack", requestId: undefined, statusCode: 200, responseHeaders: HTML_HEADERS });
    await bg2.advance(bg2.NAV_STREAM_TIMEOUT_MS);
    await flushSwitch();

    assert.deepEqual(bg2.getTabUpdateCalls(), [], "the user picked this instance, so its puzzle is theirs to solve");
});

test("a puzzle on an instance the user opened directly is left for them to solve, also after its own reload", async () => {
    const bg2 = load(undefined, undefined, undefined, { now: 0, executeScript: async () => ["puzzle"] });
    const tabId = 9509;
    const origin = bg2.getRanked()[0];

    bg2.setTab(origin + "/jack", "complete");
    for (const requestId of ["r1", "r2"]) {
        bg2.followListener({ type: "main_frame", tabId, requestId, url: origin + "/jack" });
        await bg2.onCompleted({ type: "main_frame", tabId, requestId, url: origin + "/jack", statusCode: 403, responseHeaders: HTML_HEADERS });
        await bg2.advance(bg2.NAV_STREAM_TIMEOUT_MS);
        await flushSwitch();
        assert.deepEqual(bg2.getTabUpdateCalls(), [], `the tab stays put (${requestId})`);
    }
    assert.equal(bg2.locallyBroken(origin, bg2.NAV_STREAM_TIMEOUT_MS * 2), true, "X links still prefer an instance without a puzzle");
});

test("a puzzle on an instance that fallback picked moves on, even if the user opened the first one directly", async () => {
    let verdict = "fail";
    const bg2 = load(undefined, undefined, undefined, { now: 0, executeScript: async () => [verdict] });
    const tabId = 9510;
    const first = bg2.getRanked()[0];

    bg2.setTab(first + "/jack", "complete");
    bg2.followListener({ type: "main_frame", tabId, requestId: "r1", url: first + "/jack" });
    await bg2.onCompleted({ type: "main_frame", tabId, requestId: "r1", url: first + "/jack", statusCode: 200, responseHeaders: HTML_HEADERS });
    await flushSwitch();
    assert.equal(bg2.getTabUpdateCalls().length, 1, "the failing instance falls back");

    verdict = "puzzle";
    const second = bg2.getTabUpdateCalls()[0].url;
    bg2.setTab(second, "complete");
    bg2.followListener({ type: "main_frame", tabId, requestId: "r2", url: second });
    await bg2.onCompleted({ type: "main_frame", tabId, requestId: "r2", url: second, statusCode: 200, responseHeaders: HTML_HEADERS });
    await flushSwitch();
    assert.equal(bg2.getTabUpdateCalls().length, 2, "the user did not pick the second instance");
});

test("an X link that passes a self-solving check and then meets a puzzle still moves on", async () => {
    let verdict = "challenge";
    const bg2 = load(undefined, undefined, undefined, { now: 0, executeScript: async () => [verdict] });
    const tabId = 9511;
    const origin = bg2.getRanked()[0];

    bg2.getActiveRedirects().set(tabId, activeRecord(origin));
    bg2.setTab(origin + "/jack", "complete");
    for (const requestId of ["r1", "r2"]) {
        bg2.followListener({ type: "main_frame", tabId, requestId, url: origin + "/jack" });
        await bg2.onCompleted({ type: "main_frame", tabId, requestId, url: origin + "/jack", statusCode: 200, responseHeaders: HTML_HEADERS });
        await flushSwitch();
        verdict = "puzzle";
    }
    assert.equal(bg2.getTabUpdateCalls().length, 1);
});

test("the page check waits until the tab shows the instance before reading it", async () => {
    let tabUrl = "https://example.com/previous";
    const bg2 = load(undefined, undefined, undefined, {
        now: 0,
        tabsGet: async () => ({ url: tabUrl, status: tabUrl.startsWith(origin) ? "complete" : "loading" }),
        // Anubis on the new page; the old document reads as no failure.
        executeScript: async () => [tabUrl.startsWith(origin) ? "challenge" : false]
    });
    const tabId = 9508;
    const origin = bg2.getRanked()[0];

    bg2.getActiveRedirects().set(tabId, activeRecord(origin));
    const done = bg2.onCompleted({ type: "main_frame", tabId, url: origin + "/jack", requestId: undefined, statusCode: 429, responseHeaders: HTML_HEADERS });
    await flushSwitch();
    await bg2.advance(250);
    tabUrl = origin + "/jack";
    await flushSwitch();
    await bg2.advance(250);
    await done;
    await flushSwitch();

    assert.deepEqual(bg2.getTabUpdateCalls(), [], "the bot check is waited out, not read off the previous page as a refusal");
});

test("a tab that never shows the instance is not switched after the wait, only the instance is demoted", async () => {
    const bg2 = load(undefined, undefined, undefined, {
        now: 0,
        tabsGet: async () => ({ url: "https://example.com/previous", status: "loading" })
    });
    const tabId = 9509;
    const origin = bg2.getRanked()[0];

    bg2.getActiveRedirects().set(tabId, activeRecord(origin));
    const done = bg2.onCompleted({ type: "main_frame", tabId, url: origin + "/jack", requestId: undefined, statusCode: 429, responseHeaders: HTML_HEADERS });
    for (let i = 0; i < 20; i++) {
        await flushSwitch();
    await bg2.advance(250);
    }
    await done;
    await flushSwitch();

    assert.deepEqual(bg2.getTabUpdateCalls(), [], "the user may have left; the tab is not sent back to Nitter");
    assert.equal(bg2.locallyBroken(origin, 0), true, "the 429 still demotes the instance");
});

test("the page check also waits for the load to finish when the URL changed first", async () => {
    let status = "loading";
    const bg2 = load(undefined, undefined, undefined, {
        now: 0,
        tabsGet: async () => ({ url: origin + "/search", status }),
        // Until the load finishes, the old page (a working one) is still showing.
        executeScript: async () => [status === "complete" ? "unsupported" : false]
    });
    const tabId = 9510;
    const origin = bg2.getRanked()[0];

    bg2.getActiveRedirects().set(tabId, activeRecord(origin));
    const done = bg2.onCompleted({ type: "main_frame", tabId, url: origin + "/search", requestId: undefined, statusCode: 200, responseHeaders: HTML_HEADERS });
    await flushSwitch();
    await bg2.advance(250);
    status = "complete";
    await flushSwitch();
    await bg2.advance(250);
    await done;
    await flushSwitch();

    assert.equal(bg2.getTabUpdateCalls().length, 1, "the disabled-search page is seen and the search moves on");
});

test("a page check superseded by a new attempt does not credit the old instance", async () => {
    const bg2 = load(undefined, undefined, undefined, { now: 0 });
    const tabId = 9511;
    const [origin, other] = bg2.getRanked();

    bg2.getActiveRedirects().set(tabId, activeRecord(origin));
    bg2.getLocalHealth()[origin] = { state: "BROKEN", kind: "busy", at: 0, strikes: 1 };
    bg2.setTab(origin + "/jack", "loading");
    const done = bg2.onCompleted({ type: "main_frame", tabId, url: origin + "/jack", requestId: undefined, statusCode: 200, responseHeaders: HTML_HEADERS });
    await flushSwitch();
    // The user clicks elsewhere during the wait; a new attempt takes the tab.
    bg2.getActiveRedirects().set(tabId, activeRecord(other));
    bg2.setTab(other + "/jack", "complete");
    for (let i = 0; i < 20; i++) {
        await flushSwitch();
        await bg2.advance(250);
    }
    await done;

    assert.equal(bg2.locallyBroken(origin, 0), true, "the old instance keeps its demotion");
});

test("a previous page on the same instance is not mistaken for the new one", async () => {
    let tab = { url: undefined, status: "complete" };
    const bg2 = load(undefined, undefined, undefined, {
        now: 0,
        tabsGet: async () => tab,
        executeScript: async () => [tab.url.endsWith("/next") ? "unsupported" : false]
    });
    const tabId = 9512;
    const origin = bg2.getRanked()[0];
    tab = { url: origin + "/previous", status: "complete" };

    bg2.getActiveRedirects().set(tabId, activeRecord(origin));
    const done = bg2.onCompleted({ type: "main_frame", tabId, url: origin + "/next", requestId: undefined, statusCode: 200, responseHeaders: HTML_HEADERS });
    await flushSwitch();
    await bg2.advance(250);
    tab = { url: origin + "/next", status: "complete" };
    await flushSwitch();
    await bg2.advance(250);
    await done;
    await flushSwitch();

    assert.equal(bg2.getTabUpdateCalls().length, 1, "the new page is the one checked");
});

test("pausing stops redirects and fallback tracking, survives a restart, and resuming restores them", async () => {
    const bg2 = load();
    await flushMicrotasks();
    const tabId = 77;

    bg2.interceptListener({ type: "main_frame", tabId, url: "https://x.com/jack" });
    assert.ok(bg2.getActiveRedirects().has(tabId), "redirect tracked before pausing");

    const paused = await bg2.sendMessage({ type: "setPaused", paused: true });
    assert.equal(paused.redirectsPaused, true);
    assert.equal(bg2.getActiveRedirects().size, 0, "pausing drops tracked attempts");
    assert.equal(bg2.pendingTimerCount(), 0, "pausing clears watchdogs");
    assert.equal(bg2.getStorage().redirectsPaused, true);
    assert.equal(bg2.getBadgeText(), "OFF");

    assert.deepStrictEqual({ ...bg2.interceptListener({ type: "main_frame", tabId, url: "https://x.com/jack" }) }, {});
    bg2.followListener({ type: "main_frame", tabId, url: bg2.SEED_INSTANCES[0] + "/jack", requestId: "r1" });
    assert.equal(bg2.getActiveRedirects().size, 0, "a Nitter page opened while paused is not tracked");

    bg2.setTab("https://x.com/jack", "complete");
    assert.equal((await bg2.sendMessage({ type: "getPopupState" })).redirectsPaused, true);

    const restarted = load(undefined, undefined, undefined, { initialStorage: bg2.getStorage() });
    await flushMicrotasks();
    assert.deepStrictEqual({ ...restarted.interceptListener({ type: "main_frame", tabId, url: "https://x.com/jack" }) }, {});
    assert.equal(restarted.getBadgeText(), "OFF", "badge restored after a restart");

    await bg2.sendMessage({ type: "setPaused", paused: false });
    assert.ok(!("redirectsPaused" in bg2.getStorage()));
    assert.equal(bg2.getBadgeText(), "");
    const redirect = bg2.interceptListener({ type: "main_frame", tabId, url: "https://x.com/jack" });
    assert.ok(redirect.redirectUrl, "resuming redirects again");
});

test("tryAnother walks through the healthy instances for one page, then starts again", async () => {
    const bg2 = load();
    await flushMicrotasks();
    const all = [...bg2.getRankedTopTier()];
    const seen = [all[0]];

    for (let i = 1; i < all.length; i++) {
        bg2.setTab(seen.at(-1) + "/jack/status/20", "complete");
        assert.equal((await bg2.sendMessage({ type: "tryAnother" })).switched, true);
        const { tabId, url } = bg2.getTabUpdateCalls().at(-1);
        assert.equal(tabId, 1);
        assert.equal(new URL(url).pathname, "/jack/status/20", "the same page opens");
        seen.push(new URL(url).origin);
    }

    assert.deepStrictEqual([...seen].sort(), [...all].sort(), "every instance shown once");
    assert.deepStrictEqual({ ...bg2.getLocalHealth() }, {}, "leaving an instance by hand doesn't demote it");

    bg2.setTab(seen.at(-1) + "/jack/status/20", "complete");
    await bg2.sendMessage({ type: "tryAnother" });
    assert.notEqual(new URL(bg2.getTabUpdateCalls().at(-1).url).origin, seen.at(-1), "a new round never reopens the current instance");
});

test("tryAnother doesn't offer a domain that redirects back to the current instance", async () => {
    const [com, is] = ["https://nitter.tiekoetter.com", "https://nitter.tiekoetter.is"];
    const bg2 = load();
    await blockAll(bg2, [...bg2.PERMITTED_ORIGINS].filter((o) => o !== com && o !== is && o !== bg2.SEED_INSTANCES[0]));
    await blockAll(bg2, [bg2.SEED_INSTANCES[0]]);

    for (const origin of [is, com]) {
        bg2.setTab(origin + "/jack", "complete");
        assert.equal((await bg2.sendMessage({ type: "tryAnother" })).switched, false, `nowhere else to go from ${origin}`);
    }
});

test("fallback from 'Quick check' carries the page the user asked for", async () => {
    const origin = "https://nitter.jaydenha.uk";
    const check = origin + "/__shield/q/sTgQ4og8R7gzKZnw?d=%2FNASA";
    const bg2 = load();

    bg2.followListener({ type: "main_frame", tabId: 1, requestId: "r1", url: origin + "/NASA" });
    bg2.followListener({ type: "main_frame", tabId: 1, requestId: "r1", url: check });
    assert.equal(bg2.getActiveRedirects().get(1).path, "/NASA");
});

test("tryAnother's target falls back automatically, skipping instances already shown", async () => {
    const bg2 = load();
    await flushMicrotasks();
    // Needs four candidates; without seeds every other permitted instance is one.
    await blockAll(bg2, bg2.SEED_INSTANCES);
    const [first] = bg2.getRankedTopTier();

    bg2.setTab(first + "/jack", "complete");
    await bg2.sendMessage({ type: "tryAnother" });
    const second = new URL(bg2.getTabUpdateCalls().at(-1).url).origin;

    bg2.followListener({ type: "main_frame", tabId: 1, url: second + "/jack", requestId: "r1" });
    bg2.onErrorOccurred({ type: "main_frame", tabId: 1, url: second + "/jack", requestId: "r1", error: "NS_ERROR_UNKNOWN_HOST" });
    await flushMicrotasks();
    const third = new URL(bg2.getTabUpdateCalls().at(-1).url).origin;
    assert.ok(![first, second].includes(third));

    bg2.setTab(third + "/jack", "complete");
    await bg2.sendMessage({ type: "tryAnother" });
    const fourth = new URL(bg2.getTabUpdateCalls().at(-1).url).origin;
    assert.ok(![first, second, third].includes(fourth), "the automatic hop counts as shown");
});

test("tryAnother works while paused without tracking the tab", async () => {
    const bg2 = load();
    await flushMicrotasks();
    await bg2.sendMessage({ type: "setPaused", paused: true });

    bg2.setTab(bg2.SEED_INSTANCES[0] + "/jack", "complete");
    assert.equal((await bg2.sendMessage({ type: "tryAnother" })).switched, true);
    assert.equal(bg2.getTabUpdateCalls().length, 1);
    assert.equal(bg2.getActiveRedirects().size, 0);
    assert.equal(bg2.pendingTimerCount(), 0);
});

test("tryAnother carries the requested page off a bot check, and stays put when it can't", async () => {
    const bg2 = load();
    await flushMicrotasks();
    const origin = bg2.SEED_INSTANCES[0];
    const check = origin + "/.well-known/wisteria/check?to=%2Fjack";

    bg2.setTab(check, "complete");
    assert.equal((await bg2.sendMessage({ type: "tryAnother" })).switched, false, "requested page unknown");

    bg2.followListener({ type: "main_frame", tabId: 1, url: origin + "/jack", requestId: "r1" });
    bg2.followListener({ type: "main_frame", tabId: 1, url: check, requestId: "r1" });
    assert.equal((await bg2.sendMessage({ type: "tryAnother" })).switched, true);
    assert.equal(new URL(bg2.getTabUpdateCalls().at(-1).url).pathname, "/jack");

    bg2.setTab("https://example.com/", "complete");
    assert.equal((await bg2.sendMessage({ type: "tryAnother" })).switched, false, "not a Nitter page");
});

test("tryAnother carries the requested page off a bot check that parked the attempt", async () => {
    const bg2 = load(undefined, undefined, undefined, { executeScript: async () => ["challenge"] });
    await flushMicrotasks();
    const origin = bg2.SEED_INSTANCES[0];
    const check = origin + "/.well-known/wisteria/check";

    bg2.setTab(check, "complete");
    bg2.followListener({ type: "main_frame", tabId: 1, url: origin + "/jack", requestId: "r1" });
    bg2.followListener({ type: "main_frame", tabId: 1, url: check, requestId: "r1" });
    await bg2.onCompleted({
        type: "main_frame", tabId: 1, url: check, requestId: "r1", statusCode: 200,
        responseHeaders: [{ name: "content-type", value: "text/html" }]
    });
    assert.equal(bg2.getActiveRedirects().size, 0, "attempt parked");

    assert.equal((await bg2.sendMessage({ type: "tryAnother" })).switched, true);
    assert.equal(new URL(bg2.getTabUpdateCalls().at(-1).url).pathname, "/jack");
});

test("an X page loading before the stored pause is read still stays on X", async () => {
    const bg2 = load(undefined, undefined, undefined, { initialStorage: { redirectsPaused: true } });

    const early = await bg2.interceptListener({ type: "main_frame", tabId: 5, url: "https://x.com/NASA" });
    assert.deepStrictEqual({ ...early }, {}, "a restored x.com tab must not be redirected while paused");

    const unpaused = load();
    const redirect = await unpaused.interceptListener({ type: "main_frame", tabId: 5, url: "https://x.com/NASA" });
    assert.ok(redirect.redirectUrl, "without a stored pause the early request still redirects");
});

test("fallback from a bot check's own /.well-known/ page carries the page the user asked for", async () => {
    const origin = "https://ruf.st";
    const check = origin + "/.well-known/wisteria/forward_auth/challenge?redirect_uri=/NASA";
    const bg2 = load(undefined, undefined, undefined, { now: 0, executeScript: async () => ["unknown"] });
    const html = [{ name: "Content-Type", value: "text/html" }];

    bg2.followListener({ type: "main_frame", tabId: 1, requestId: "r1", url: origin + "/NASA" });
    bg2.followListener({ type: "main_frame", tabId: 1, requestId: "r1", url: check });
    assert.equal(bg2.getActiveRedirects().get(1).path, "/NASA", "the bot check's path must not replace the real one");

    bg2.setTab(check, "complete");
    await bg2.onCompleted({ type: "main_frame", tabId: 1, requestId: "r1", url: check, statusCode: 200, responseHeaders: html });
    await bg2.advance(UNKNOWN_GRACE);

    const updates = bg2.getTabUpdateCalls();
    assert.ok(updates.length > 0, "fell back to another instance");
    const next = new URL(updates[updates.length - 1].url);
    assert.notEqual(next.origin, origin);
    assert.equal(next.pathname + next.search, "/NASA");
});

test("fallback from nitter.click's click check drops its one-time __galadriel and __aragorn tokens", async () => {
    const origin = "https://nitter.click";
    const check = origin + "/search?__galadriel=tok1&q=musk";
    const bg2 = load(undefined, undefined, undefined, { now: 0, executeScript: async () => ["puzzle"] });
    const html = [{ name: "Content-Type", value: "text/html" }];

    bg2.getActiveRedirects().set(1, activeRecord(origin)); // sent here by an X link
    bg2.followListener({ type: "main_frame", tabId: 1, requestId: "r1", url: origin + "/search?q=musk" });
    bg2.followListener({ type: "main_frame", tabId: 1, requestId: "r1", url: check });
    assert.equal(bg2.getActiveRedirects().get(1).path, "/search?q=musk");

    bg2.setTab(origin + "/search?__aragorn=tok2&q=musk", "complete");
    bg2.followListener({ type: "main_frame", tabId: 1, requestId: "r2", url: origin + "/search?__aragorn=tok2&q=musk" });
    await bg2.onCompleted({ type: "main_frame", tabId: 1, requestId: "r2", url: origin + "/search?__aragorn=tok2&q=musk", statusCode: 200, responseHeaders: html });
    await flushSwitch();

    const updates = bg2.getTabUpdateCalls();
    assert.equal(updates.length, 1, "fell back to another instance");
    const next = new URL(updates[0].url);
    assert.notEqual(next.origin, origin);
    assert.equal(next.pathname + next.search, "/search?q=musk");
});

test("a Nitter tab that loads before the stored pause is read is not moved while paused", async () => {
    const bg2 = load(undefined, undefined, undefined, { initialStorage: { redirectsPaused: true } });
    const origin = bg2.SEED_INSTANCES[0];
    bg2.followListener({ type: "main_frame", tabId: 5, url: origin + "/NASA", requestId: "r1" });
    await flushMicrotasks();
    assert.equal(bg2.getBadgeText(), "OFF");
    bg2.onErrorOccurred({ type: "main_frame", tabId: 5, url: origin + "/NASA", requestId: "r1", error: "NS_ERROR_UNKNOWN_HOST" });
    await flushMicrotasks();
    assert.equal(bg2.getTabUpdateCalls().length, 0, "tab moved while paused");
});

for (const finished of [true, false]) test(`tryAnother skips an instance automatic fallback timed out on (${finished ? "page loaded" : "still loading"})`, async () => {
    const bg2 = load();
    await flushMicrotasks();
    const a = bg2.getRankedTopTier()[0];
    bg2.setTab(a + "/jack", "loading");
    bg2.followListener({ type: "main_frame", tabId: 1, url: a + "/jack", requestId: "r1" });
    await bg2.advance(bg2.NAV_TIMEOUT_MS);
    await flushMicrotasks();
    const b = new URL(bg2.getTabUpdateCalls().at(-1).url).origin;
    bg2.followListener({ type: "main_frame", tabId: 1, url: b + "/jack", requestId: "r2" });
    bg2.setTab(b + "/jack", "complete");
    if (finished) await bg2.onCompleted({ type: "main_frame", tabId: 1, url: b + "/jack", requestId: "r2", statusCode: 200, responseHeaders: [{ name: "content-type", value: "text/html" }] });
    await bg2.sendMessage({ type: "tryAnother" });
    assert.notEqual(new URL(bg2.getTabUpdateCalls().at(-1).url).origin, a, "back to the one that timed out");
});

test("an attempt that resumes at a bot check's own address keeps the requested page", async () => {
    const bg2 = load(undefined, undefined, undefined, { executeScript: async () => ["challenge"] });
    await flushMicrotasks();
    const origin = bg2.SEED_INSTANCES[0];
    const check = origin + "/.well-known/wisteria/check";

    bg2.setTab(check, "complete");
    bg2.followListener({ type: "main_frame", tabId: 1, url: origin + "/jack", requestId: "r1" });
    bg2.followListener({ type: "main_frame", tabId: 1, url: check, requestId: "r1" });
    await bg2.onCompleted({ type: "main_frame", tabId: 1, url: check, requestId: "r1", statusCode: 200, responseHeaders: [{ name: "content-type", value: "text/html" }] });
    bg2.followListener({ type: "main_frame", tabId: 1, url: check, requestId: "r2" });
    assert.equal(bg2.getActiveRedirects().get(1).path, "/jack");

    await bg2.onCompleted({ type: "main_frame", tabId: 1, url: check, requestId: "r2", statusCode: 200, responseHeaders: [{ name: "content-type", value: "text/html" }] });
    bg2.followListener({ type: "main_frame", tabId: 1, url: origin + "/other", requestId: "r3" });
    assert.equal(bg2.getActiveRedirects().get(1).path, "/other", "a real page opened meanwhile wins");
});

for (const check of ["/.well-known/wisteria/check?to=%2Fjack", "/.gandalf/check?gandalf_id=1&gandalf_redir=%2Fjack", "/.within.website/x/cmd/anubis/api/pass-challenge?redir=%2Fjack"]) {
    test(`a bot check's own page is never carried to the next instance: ${check.split("?")[0]}`, async () => {
        const bg2 = load();
        await flushMicrotasks();
        const origin = bg2.SEED_INSTANCES[0];

        bg2.followListener({ type: "main_frame", tabId: 1, url: origin + "/jack", requestId: "r1" });
        bg2.followListener({ type: "main_frame", tabId: 1, url: origin + check, requestId: "r1" });
        bg2.setTab(origin + check, "complete");
        await bg2.sendMessage({ type: "tryAnother" });
        assert.equal(new URL(bg2.getTabUpdateCalls().at(-1).url).pathname, "/jack");

        const next = new URL(bg2.getTabUpdateCalls().at(-1).url).origin;
        bg2.followListener({ type: "main_frame", tabId: 1, url: next + check, requestId: "r2" });
        bg2.onErrorOccurred({ type: "main_frame", tabId: 1, url: next + check, requestId: "r2", error: "NS_ERROR_UNKNOWN_HOST" });
        await flushMicrotasks();
        assert.equal(new URL(bg2.getTabUpdateCalls().at(-1).url).pathname, "/jack", "automatic fallback");
    });
}

// ============================================================
// Responses that aren't HTML pages
// ============================================================

// An X link that ends on an instance answering 200 with the given content type.
async function openXLink(contentType, verdict = "unknown") {
    let checks = 0;
    const bg2 = load(undefined, undefined, undefined, { executeScript: async () => { checks++; return [verdict]; } });
    await flushMicrotasks();
    const { redirectUrl } = bg2.interceptListener({ type: "main_frame", tabId: 1, url: "https://x.com/jack" });

    bg2.followListener({ type: "main_frame", tabId: 1, url: redirectUrl, requestId: "r1" });
    await bg2.onCompleted({ type: "main_frame", tabId: 1, url: redirectUrl, requestId: "r1", statusCode: 200, responseHeaders: [{ name: "Content-Type", value: contentType }] });
    await bg2.advance(UNKNOWN_GRACE);
    await flushSwitch();

    return { bg2, checks, origin: new URL(redirectUrl).origin };
}

test("an X link answered with plain text instead of a page falls back", async () => {
    const { bg2, origin } = await openXLink("text/plain; charset=utf-8");

    const updates = bg2.getTabUpdateCalls();
    assert.equal(updates.length, 1);
    assert.notEqual(new URL(updates[0].url).origin, origin);
    assert.equal(new URL(updates[0].url).pathname, "/jack");
});

test("an image, a feed or JSON is never judged as a page", async () => {
    for (const type of ["image/jpeg", "application/rss+xml", "application/json"]) {
        const { bg2, checks } = await openXLink(type);

        assert.equal(checks, 0, type);
        assert.deepEqual(bg2.getTabUpdateCalls(), [], type);
        assert.deepEqual({ ...bg2.getLocalHealth() }, {}, type);
    }
});

test("a plain-text file opened directly on an instance stays open", async () => {
    const bg2 = load(undefined, undefined, undefined, { executeScript: async () => ["unknown"] });
    await flushMicrotasks();
    const url = bg2.SEED_INSTANCES[0] + "/robots.txt";

    bg2.followListener({ type: "main_frame", tabId: 1, url, requestId: "r1" });
    await bg2.onCompleted({ type: "main_frame", tabId: 1, url, requestId: "r1", statusCode: 200, responseHeaders: [{ name: "Content-Type", value: "text/plain" }] });
    await bg2.advance(UNKNOWN_GRACE);
    await flushSwitch();

    assert.deepEqual(bg2.getTabUpdateCalls(), []);
});

// ============================================================
// Ranking and switching
// ============================================================

test("an instance avoided for a rate limit is used again as soon as its 5 minutes are over", async () => {
    const bg2 = load();
    await flushMicrotasks();
    const [busy, ...others] = bg2.SEED_INSTANCES;
    await blockAll(bg2, others);
    await blockAll(bg2, [...bg2.PERMITTED_ORIGINS].filter((o) => !bg2.SEED_INSTANCES.includes(o)));
    await bg2.sendMessage({ type: "setBlocked", origin: others[0], blocked: false });

    bg2.recordLocal(busy, "BROKEN", "busy");
    const picks = () => new Set(Array.from({ length: 200 }, () => bg2.pickInitialInstance()));
    assert.ok(!picks().has(busy));

    await bg2.advance(5 * 60 * 1000 + 1);
    assert.ok(picks().has(busy));
});

test("automatic fallback doesn't try the other domain of the same site", async () => {
    const [com, is] = ["https://nitter.tiekoetter.com", "https://nitter.tiekoetter.is"];

    for (const [from, twin] of [[com, is], [is, com]]) {
        const bg2 = load();
        await flushMicrotasks();
        const other = bg2.SEED_INSTANCES[0];
        // The twin ranks above the remaining instance.
        const now = Date.now();
        const good = { healthy: true, points: 90, ping: 100, isBadHost: false };
        bg2.setStatus({ "nitter.tiekoetter.com": good, "nitter.tiekoetter.is": good, [new URL(other).hostname]: { ...good, points: 10 } }, now);
        await blockAll(bg2, [...bg2.PERMITTED_ORIGINS].filter((o) => ![com, is, other].includes(o)));

        bg2.followListener({ type: "main_frame", tabId: 1, url: from + "/jack", requestId: "r1" });
        bg2.onErrorOccurred({ type: "main_frame", tabId: 1, url: from + "/jack", requestId: "r1", error: "NS_ERROR_UNKNOWN_HOST" });
        await flushSwitch();

        const next = bg2.getTabUpdateCalls().at(-1).url;
        assert.equal(next, other + "/jack", `left ${from}, must not try ${twin}`);
    }
});

test("a failure in one tab leaves another tab's attempt alone", async () => {
    const urls = {};
    const bg2 = load(undefined, undefined, undefined, { tabsGet: async (id) => ({ url: urls[id], status: "loading" }) });
    await flushMicrotasks();

    for (const tabId of [1, 2]) {
        const { redirectUrl } = bg2.interceptListener({ type: "main_frame", tabId, url: `https://x.com/user${tabId}` });
        urls[tabId] = redirectUrl;
        bg2.followListener({ type: "main_frame", tabId, url: redirectUrl, requestId: `r${tabId}` });
    }
    const second = { ...bg2.getActiveRedirects().get(2) };

    bg2.onErrorOccurred({ type: "main_frame", tabId: 1, url: urls[1], requestId: "r1", error: "NS_ERROR_UNKNOWN_HOST" });
    await flushSwitch();

    assert.deepEqual(bg2.getTabUpdateCalls().map((call) => [call.tabId, new URL(call.url).pathname]), [[1, "/user1"]]);
    assert.deepEqual({ ...bg2.getActiveRedirects().get(2) }, second);
});

test("closing a tab ends its attempt", async () => {
    const bg2 = load();
    await flushMicrotasks();
    bg2.interceptListener({ type: "main_frame", tabId: 1, url: "https://x.com/jack" });

    bg2.onRemoved(1);
    assert.equal(bg2.getActiveRedirects().size, 0);
    assert.equal(bg2.pendingTimerCount(), 0);
});

test("opening an X-only page ends the attempt the tab was on", async () => {
    const bg2 = load();
    await flushMicrotasks();
    bg2.interceptListener({ type: "main_frame", tabId: 1, url: "https://x.com/jack" });

    assert.deepEqual({ ...bg2.interceptListener({ type: "main_frame", tabId: 1, url: "https://x.com/home" }) }, {});
    await bg2.advance(bg2.NAV_TIMEOUT_MS);
    await flushSwitch();
    assert.deepEqual(bg2.getTabUpdateCalls(), []);
});

test("a request without a tab is neither redirected nor tracked", async () => {
    const bg2 = load();
    await flushMicrotasks();

    assert.deepEqual({ ...bg2.interceptListener({ type: "main_frame", tabId: -1, url: "https://x.com/jack" }) }, {});
    assert.equal(bg2.getActiveRedirects().size, 0);
});

test("a late error for a request already replaced doesn't move the tab", async () => {
    const bg2 = load();
    await flushMicrotasks();
    const origin = bg2.SEED_INSTANCES[0];
    const event = { type: "main_frame", tabId: 1, url: origin + "/jack" };

    bg2.followListener({ ...event, requestId: "old" });
    bg2.followListener({ ...event, requestId: "new" });
    await bg2.onCompleted({ ...event, requestId: "old", statusCode: 503, responseHeaders: HTML_HEADERS });
    await flushSwitch();

    assert.deepEqual(bg2.getTabUpdateCalls(), []);
    assert.ok(bg2.pendingTimerCount() > 0, "the new request keeps its watchdog");
});

test("two failure signals for one attempt move the tab once", async () => {
    let hold = null;
    let release;
    const bg2 = load(undefined, undefined, undefined, {
        tabsGet: async () => {
            await hold;
            return { url, status: "complete" };
        },
        executeScript: async () => {
            hold = new Promise((resolve) => { release = resolve; });
            return ["fail"];
        }
    });
    await flushMicrotasks();
    const url = bg2.SEED_INSTANCES[0] + "/jack";
    const event = { type: "main_frame", tabId: 1, url, requestId: "r1" };

    bg2.followListener(event);
    await bg2.onCompleted({ ...event, statusCode: 200, responseHeaders: HTML_HEADERS });
    bg2.onErrorOccurred({ ...event, error: "NS_ERROR_NET_RESET" });
    release();
    await flushSwitch();

    assert.equal(bg2.getTabUpdateCalls().length, 1);
});

test("pausing also forgets an attempt that stopped at a bot check", async () => {
    const bg2 = load(undefined, undefined, undefined, { executeScript: async () => ["challenge"] });
    await flushMicrotasks();
    const { redirectUrl } = bg2.interceptListener({ type: "main_frame", tabId: 1, url: "https://x.com/jack" });
    const event = { type: "main_frame", tabId: 1, url: redirectUrl };

    bg2.followListener({ ...event, requestId: "r1" });
    await bg2.onCompleted({ ...event, requestId: "r1", statusCode: 200, responseHeaders: HTML_HEADERS });
    await bg2.sendMessage({ type: "setPaused", paused: true });
    await bg2.sendMessage({ type: "setPaused", paused: false });

    bg2.followListener({ ...event, requestId: "r2" });
    assert.equal(bg2.getActiveRedirects().get(1).openedDirectly, true, "a new visit, not the old attempt resumed");
});

test("a page the check can't run on is left alone", async () => {
    const files = [];
    const bg2 = load(undefined, undefined, undefined, {
        executeScript: async (tabId, details) => {
            files.push(details.file);
            throw new Error("Missing host permission for the tab");
        }
    });
    await flushMicrotasks();
    const url = bg2.SEED_INSTANCES[0] + "/jack";

    bg2.followListener({ type: "main_frame", tabId: 1, url, requestId: "r1" });
    await bg2.onCompleted({ type: "main_frame", tabId: 1, url, requestId: "r1", statusCode: 200, responseHeaders: HTML_HEADERS });
    await flushSwitch();

    assert.deepEqual(bg2.getTabUpdateCalls(), []);
    assert.deepEqual({ ...bg2.getLocalHealth() }, {});
    assert.deepEqual(files, ["check-page.js"]);
    readFileSync(path.join(__dirname, "..", files[0]));
});

// ============================================================
// Health service requests and saved state
// ============================================================

test("the health service is asked without cookies, and left alone for an hour after a 429", async () => {
    const requests = [];
    const bg2 = load(undefined, async (url, init) => {
        requests.push([url, init.credentials]);
        return { status: 429 };
    });
    await flushSwitch();
    assert.deepEqual(requests, [["https://status.d420.de/api/v1/instances", "omit"]]);

    await bg2.advance(59 * 60 * 1000);
    await bg2.refreshStatus();
    assert.equal(requests.length, 1);

    await bg2.advance(60 * 1000);
    await bg2.refreshStatus();
    assert.equal(requests.length, 2);
});

test("a restart brings back the saved health data and failure marks", async () => {
    const [first, broken] = bg.SEED_INSTANCES;
    const promoted = "nitter.click";
    const bg2 = load(undefined, undefined, undefined, {
        now: 1000,
        initialStorage: {
            statusCache: { hosts: { [promoted]: { healthy: true, points: 50, ping: 500 } }, fetchedAt: 0 },
            instanceHealth: { [broken]: { state: "BROKEN", at: 0, kind: "server", strikes: 1 } }
        }
    });
    await flushMicrotasks();

    assert.ok(bg2.getRanked().includes("https://" + promoted));
    assert.equal(bg2.locallyBroken(broken, 1000), true);
    assert.equal(bg2.locallyBroken(first, 1000), false);
});

test("settings saved by 1.8.6 carry over, with nothing blocked", async () => {
    const preferredInstance = bg.SEED_INSTANCES[1];
    const bg2 = load(undefined, undefined, undefined, { initialStorage: { preferredInstance, redirectsPaused: true } });

    const state = await bg2.sendMessage({ type: "getPopupState" });
    assert.equal(state.preferredInstance, preferredInstance);
    assert.equal(state.redirectsPaused, true);
    assert.deepEqual([...state.blockedInstances], []);
});
