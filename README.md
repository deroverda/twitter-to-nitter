
<div align="center">

<img src="assets/logo.png" width="512" alt="Twitter/X to Nitter">

</div>

# Twitter/X to Nitter

[![Mozilla Add-on](https://img.shields.io/amo/v/twitter-x-to-nitter)](https://addons.mozilla.org/firefox/addon/twitter-x-to-nitter/)
[![Users](https://img.shields.io/amo/users/twitter-x-to-nitter)](https://addons.mozilla.org/firefox/addon/twitter-x-to-nitter/)
![License](https://img.shields.io/badge/license-MIT-blue)
![Last Commit](https://img.shields.io/github/last-commit/deroverda/twitter-to-nitter)

A tiny Firefox extension (desktop and Android) that redirects `x.com` and `twitter.com` to a working Nitter frontend.

The X request is **intercepted before it leaves your browser**. X never receives the navigation or gets to load first.

**[Install from Firefox Add-ons (AMO)](https://addons.mozilla.org/firefox/addon/twitter-x-to-nitter/)**

> [!NOTE]
> Since X Corp.'s cease-and-desist letters in August 2026, fewer public Nitter instances are running and they are less stable than before. To cope with this, the extension follows a [live instance health service](https://status.d420.de/) and falls back automatically; if every instance fails, it shows a failure page rather than sending you to X. See [Background](#background) for the full story.

## Install

Install from [Firefox Add-ons](https://addons.mozilla.org/firefox/addon/twitter-x-to-nitter/). Updates are delivered automatically. Requires Firefox 142 or newer, on desktop or Android.

## What it does

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/flow-diagram-dark.svg">
    <img src="assets/flow-diagram.svg" width="600" alt="Flowchart: you click an X link and the extension opens it on a Nitter instance instead. If the page works, you read it on Nitter. On a bot check that solves itself it stays until the check is solved, then checks the page again; a click puzzle counts as a page that does not work. If the page does not work and another instance can be tried within 45 seconds, it opens the next one; otherwise it shows an error page, never X.">
  </picture>
</p>

When you open an X/Twitter link:

1. The request is intercepted and redirected to Nitter **before it is sent**. Nothing is fetched or checked first.
2. The instance is selected from a locally cached ranking, refreshed in the background.
3. If the instance is rate limited, blocked, unreachable, or shows an error page, the extension falls back to the next candidate.

**Preferred instance:** Click the toolbar icon while on a Nitter page, then "Open future links on this site", to prefer that instance for future fresh redirects. "Let the extension choose the site" undoes it. This is useful because per-instance settings and capabilities such as RSS and NSFW support do not follow automatic switches, and the health ranking cannot know your preferences. If the preferred instance fails, normal fallback still applies, and the preference remains set for when it recovers.

**Another site for this page:** If a page opens but lacks something you need, such as NSFW posts, click "Open this page on another site" in the same popup. The page you are on opens on the next instance, and each further click moves on to one you have not seen yet for that page. When you find one that works, you can set it as your preferred instance.

**Pause:** The "Redirect X links to Nitter" switch in the same popup turns redirects off and on. While it is off, X and Nitter pages open as they are, with no automatic switching, and the toolbar icon shows an "OFF" badge. The setting stays until you switch it back on.

### Instance selection

The candidate list combines two independent sources:

* **Fleet health:** The [Nitter Instance Health](https://status.d420.de/) service is polled about every 15 minutes and cached locally - see [Instances](#instances) for which domains it can activate and how the seed list works.
* **Your results:** Actual navigation outcomes are specific to your network and take priority over the service's view. They stay in your browser, and the extension sends **no probe traffic** to Nitter instances.

It also:

* Keeps the original path and query string, minus X's share-tracking parameters (`s`, `t`, `ref_src`, `ref_url`), which would only pass X's tracking token to the instance operator.
* Leaves X-only pages such as `/home`, `/notifications`, `/messages`, `/settings` and `/login` on X.
* Remembers instances that failed for you and avoids them for a while, longer the worse the failure was and the more often it repeats.
* Waits on bot checks that solve themselves (Cloudflare, Anubis, go-away, Gandalf, wisteria and nitter.r4fo.com's own check). A check that needs a click, such as a picture puzzle, is skipped for another instance, unless none is left or it is the instance you chose to keep. A page it does not recognise gets 5 seconds before fallback.
* Moves on when the instance has a feature disabled, such as search, without marking the instance as failing.

## Instances

The extension can use any instance currently reported healthy by the [health service](https://status.d420.de/) **provided its domain is already in `manifest.json` host permissions**.

**Seed list** (`SEED_INSTANCES` in `background.js`):

* `nitter.netbub.com`
* `nitter.catsarch.com`
* `nitter.ip6arpa.uk`
* `ruf.st` (the new address of `nitter.mizuki.st`)
* `nitter.mie.foundation`
* `nitter.r4fo.com`

**Permitted superset** (`manifest.json`):

The seed list plus:

* `nitter.jaydenha.uk`, `nitter.click` and `nitter.xitter.cc`. These were dropped from the seed list but stay permitted, so the health service can bring them back without a release when they recover.
* `nitter.tiekoetter.com` and `nitter.tiekoetter.is` (where it redirects), `nitter.privacyredirect.com`, `nohup.cz`, `nitter.femboy.delivery` and `xcopy.uk`. These are never seeded and are used only while the health service reports them healthy.

The health service can activate or deprioritise these domains between releases, but cannot introduce new domains. Seed instances are never completely removed; unhealthy ones are simply pushed down the ranking.

`lightbrd.com` is permanently excluded because it does not proxy images/video/GIFs and loads Microsoft Clarity analytics, according to [zedeus/nitter#1209](https://github.com/zedeus/nitter/issues/1209).

If every reachable instance is unhealthy, the extension still redirects to the least-bad configured instance rather than X.

## Permissions and why they are needed

* `webRequest` + `webRequestBlocking` - intercept X/Twitter navigation before it is sent and observe Nitter response status.
* X/Twitter host access, including `www.`, `mobile.`, and `m.` - required to intercept those requests.
* Host access to the permitted Nitter instances - required to redirect to them and inspect their responses.
* `status.d420.de/api/*` - fetches fleet health data. No other path on that domain is requested.
* `storage` - stores the cached ranking and locally observed failures.

The X permission is necessary because blocking a request requires host permission for the domain being blocked. Without it, X would still receive the request while the extension decided where to redirect.

**No `<all_urls>`.** The extension has access only to X/Twitter, the configured Nitter instances, and the health API.

## Privacy

**No telemetry, analytics, tracking, or backend operated by this project.**

* **X normally never receives the navigation.** Exceptions:

  * X-only paths listed above intentionally remain on X.
  * If seven X links open in one tab within 10 seconds (a redirect loop, or fast clicking), interception pauses in that tab for 10 seconds and X links opened there in that time reach X.
  * `t.co` links are not intercepted, so Twitter's URL shortener sees the click before the resulting X navigation is redirected.
* **One Nitter instance receives each request at a time.** A failed instance may be followed sequentially by another permitted instance during the same navigation, never simultaneously and never outside the permitted superset.
* **Operators see your IP address.** Each Nitter instance you land on is run by an independent operator who can see your IP address and which pages you open, as with any website. The [health service](https://status.d420.de/about) is also run by an operator its site does not name, and it can see your IP address and when you are online. The extension cannot hide either from them.
* **The health service receives no browsing data.** The extension requests one fixed, parameter-free URL without cookies about every 15 minutes, identically for every user. It is never contacted as part of navigation.
* **Page checks stay in your browser.** For a navigation the extension is tracking, a small script reads the page's markup and text to tell a Nitter page from a verification page, an error page, or something else. That includes searching the text for known failure phrases such as "rate limit". The page is not stored or sent anywhere; only a temporary result for that navigation is kept.

### Media privacy

Many Nitter instances do not proxy media. On those instances, images and video load directly from Twitter's CDN (`pbs.twimg.com`, `video.twimg.com`), so Twitter-owned infrastructure can see your IP address and which profile/media was requested. Several instances run the shitter fork, which loads media directly unless the operator turns proxying on; some instances let you turn it on in their own preferences, but that setting does not follow you when the extension switches instance. Of the instances checked in November 2026, `nitter.catsarch.com` and `nitter.privacyredirect.com` proxied images. Use the toolbar button to prefer a proxying instance, or run your own if this matters.

## Known limitations

* Nitter's **Open in X** link is intercepted too. Use a private window or disable the extension to deliberately open X.
* Pressing **Back** after a fallback can trigger the same fallback again because the browser reloads the page the extension switched away from.
* A bot check that never finishes, for example Anubis with JavaScript blocked, is a dead end for that navigation. Opening the X link again picks a different instance.
* If an instance redirects to a domain outside the permitted superset, the extension stops tracking that tab, so fallback cannot help if that page fails.
* Failure phrases such as `"rate limit"`, `"no auth tokens"`, and `"too many requests"` are recognised only in English. Structural checks can still detect pages that do not resemble Nitter.

## Background

On 24 August 2026, X Corp. sent cease-and-desist letters demanding a permanent takedown of Nitter instances and the upstream [Nitter project](https://github.com/zedeus/nitter), causing most public instances to shut down. In an update on 10 October 2026, the Nitter maintainer wrote that they are seeking funding and legal help. Some public instances are running again, each operated independently of the project.

## Development

### Development install

1. Open `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on**.
3. Select `manifest.json`.

Temporary installations are removed when Firefox restarts.

### Maintaining a fork

A fork needs its own add-on ID: change `browser_specific_settings.gecko.id` in `manifest.json` before signing, since the current ID belongs to the AMO listing.

A new domain needs its host permission in `manifest.json`, a version bump, and a signed release. Add it to `SEED_INSTANCES` in `background.js` as well only if it should be tried before the health service has reported on it. Domains already in `manifest.json` become active or inactive without a release.

### Files

There is no build step, framework, or bundled dependency. `web-ext-config.cjs` lists what stays out of the package.

The repository also contains a `test/` harness run with `node --test` (`npm test`). It has one dev-only dependency, `linkedom`, for parsing HTML fixtures. Tests are not part of the extension and are excluded from the `.xpi`.
