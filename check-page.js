// Injected via tabs.executeScript({file: ...}) rather than an inline code
// string, because some pages (e.g. a Nitter operator's own custom shutdown
// page) serve a strict CSP that blocks inline script injection outright --
// confirmed live 2026-08-26 against nitter.catsarch.com's shutdown page,
// which sends "default-src 'none'". A file-based content script isn't
// subject to the page's CSP the same way an inline one is.
//
// Returns one of six values: false when the page is fine (a real page or a
// "not found" result); "challenge" for an anti-bot interstitial that hasn't
// resolved yet (Cloudflare, Anubis, go-away or Gandalf); "puzzle" for a bot
// check that only a click can pass (dogcaptcha, "Quick check", nitter.click's
// "click here to continue", ruf.st's "continue" button); "fail" for a
// confidently-identified instance failure (a named
// rate-limit/auth phrase, in content or Nitter's own error panel);
// "unsupported" when the instance renders its own notice that the requested
// feature (e.g. search) is disabled there; "unknown" when the page merely
// doesn't look like Nitter's template at all. "unknown" and "unsupported"
// still trigger fallback for this navigation (the page isn't usable either
// way), but the caller never treats them as a confirmed fleet-wide failure --
// a real Nitter template change would otherwise get every instance judged
// broken at once, and an instance with search disabled still serves profiles
// and tweets. "challenge" never triggers fallback: the tab is left alone so
// the user can complete it. "puzzle" moves on when another instance is left
// and the user didn't choose this one (kept it, or opened it without an X
// link), since a working instance beats solving a picture test.
(() => {
    // "rate limit" (no "-ed") also matches "rate limit exceeded" and "rate
    // limiting", wordings "rate limited" alone missed. The gates below
    // (structural .error-panel match, or no-content-rendered for the body
    // scan) already carry the false-positive protection that justified the
    // narrower phrase, so broadening it here doesn't weaken either gate.
    const INSTANCE_FAILURE_PHRASES = ["rate limit", "no auth tokens", "too many requests"];

    // Markers that only appear when Nitter itself rendered the page. Used by
    // step 1 to gate the title fallback and by step 7 below.
    //
    // A "/css/style.css" link is deliberately not one of these markers:
    // operators replacing
    // the page body commonly leave Nitter's static asset paths in place, so
    // the link survives on pages the template never rendered. Counting it
    // makes a shutdown notice pass as a healthy page, which fires no
    // fallback and leaves the user sitting on it.
    const looksLikeNitter = Boolean(
        document.querySelector('meta[property="og:site_name"][content="Nitter"]') ||
        document.querySelector(".inner-nav")
    );

    // 0. wisteria (ruf.st) since 2026-12-29: the same scripts as the older
    //    self-solving page matched in step 1, but the check starts only when
    //    the user clicks "continue".
    if (document.querySelector("button#startChallenge") && document.querySelector('script[src^="/.well-known/wisteria/"]')) {
        return "puzzle";
    }

    // 1. Anti-bot interstitial still resolving. This is transient -- it turns
    //    into a real Nitter page once the challenge passes -- so it is not a
    //    failure, and the caller must not redirect away from it mid-solve.
    //    Reported distinctly from a working page so the caller can still keep
    //    the instance out of the next fresh redirect. Cloudflare's challenge
    //    runtime always loads from
    //    /cdn-cgi/challenge-platform and its interactive form is
    //    #challenge-form; the localized "just a moment" title is only a cheap
    //    secondary signal, not the primary gate (it is English-only and
    //    Cloudflare translates it). It counts only on a page Nitter did not
    //    render: Nitter puts tweet text in the title, so a working tweet
    //    page that quotes the phrase must not read as a challenge.
    //
    //    Anubis and go-away are the self-hosted equivalents several instances
    //    run. Both solve themselves in the browser within a second or two and
    //    then reload the real page, so switching away mid-solve skips a working
    //    instance and never lets the browser earn the pass cookie. Anubis ships
    //    its parameters in script#anubis_challenge; go-away serves its assets
    //    and its meta-refresh from its own /go-away/cmd/go-away/ path. Gandalf
    //    (nitter.netbub.com since 2026-11) serves everything from /.gandalf/
    //    and passes on its own a couple of seconds later. wisteria's
    //    older page and r4fo's own check (nitter.r4fo.com), seen 2026-12-15, load their
    //    proof-of-work scripts from /.well-known/ and pass within 15 seconds.
    if (
        document.querySelector('script[src*="/cdn-cgi/challenge-platform"]') ||
        document.querySelector("#challenge-form") ||
        document.querySelector("script#anubis_challenge") ||
        document.querySelector('[href*="/go-away/cmd/go-away/"], [src*="/go-away/cmd/go-away/"]') ||
        document.querySelector('[href^="/.gandalf/"], [action^="/.gandalf/"]') ||
        document.querySelector('script[src^="/.well-known/wisteria/"], script[src^="/.well-known/r4fo-check/"]') ||
        (!looksLikeNitter && (document.title || "").toLowerCase().includes("just a moment"))
    ) {
        return "challenge";
    }

    // 1b. A bot check that never passes on its own: dogcaptcha's picture grid
    //     (shitter.thepixora.com) and the nine-button "Quick check" served
    //     from /__shield/ as HTTP 403 (nitter.jaydenha.uk), both seen live
    //     2026-11-18. The queue page that forwards to "Quick check" after a
    //     few seconds (2026-12-29) counts too. nitter.click's "click here to
    //     continue" link carries an __aragorn token (seen 2026-12-15).
    if (document.querySelector('[href^="/dogcaptcha/"], [action^="/__shield/"], [href^="/__shield/"], meta[http-equiv="refresh"][content*="url=/__shield/"], a[href*="__aragorn="]')) {
        return "puzzle";
    }

    // 2. Only an HTML document can be a Nitter page. RSS, JSON and plain-text
    //    are legitimate instance responses (Nitter serves RSS at /<user>/rss)
    //    and must never be judged by markup. An HTML root is an HTMLElement;
    //    an XML root (e.g. <rss>) is a plain Element.
    if (!(document.documentElement instanceof HTMLElement)) {
        return false;
    }

    // 3. A working Nitter page always renders one of these content containers,
    //    including for an empty profile or an empty search result. A tweet
    //    without replies has only .main-tweet (seen live 2026-12-29, xcopy.uk).
    const hasContent = Boolean(
        document.querySelector(".timeline, .timeline-container, .thread, .profile-card, .main-tweet")
    );

    const bodyText = ((document.body && document.body.innerText) || "").toLowerCase();

    // 4. Failure phrase anywhere on the page, but only when no content
    //    rendered -- a real tweet or bio could quote "rate limited". This
    //    catches forks that render the error outside a .error-panel.
    if (!hasContent && INSTANCE_FAILURE_PHRASES.some(phrase => bodyText.includes(phrase))) {
        return "fail";
    }

    // 5. Nitter's own error panel. It is also used for "user not found" /
    //    "tweet not found", which are legitimate answers, so the panel's text
    //    still has to name a known instance-level failure. Unlike step 4, this
    //    is NOT gated on !hasContent: a dedicated error panel is a precise,
    //    structural signal (a real tweet's text can't land inside it), not a
    //    loose body-text scan, so the false-positive risk step 4's gate exists
    //    for doesn't apply here. An explicit named failure is authoritative
    //    even if some content also rendered -- matching the README's own
    //    description of this behaviour.
    const panel = document.querySelector(".error-panel");

    if (panel) {
        const text = (panel.textContent || "").toLowerCase();

        return INSTANCE_FAILURE_PHRASES.some(phrase => text.includes(phrase)) ? "fail" : false;
    }

    // 6. The instance rendered its own "this feature is disabled on this
    //    instance" notice (seen live 2026-11-06 on nitter.tiekoetter.com for
    //    /search). It carries Nitter's normal header, so step 7 would pass it
    //    as a working page and leave the user on it.
    if (document.querySelector(".disabled-feature")) {
        return "unsupported";
    }

    // 7. Doesn't render as Nitter at all: an operator's own shutdown or
    //    maintenance page, whatever its wording. Checking for the absence of
    //    Nitter's own template markers (see looksLikeNitter above) catches
    //    these regardless of phrasing.
    return looksLikeNitter ? false : "unknown";
})();
