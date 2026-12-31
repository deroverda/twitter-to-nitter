
<div align="center">

<img src="assets/logo.png" width="512" alt="Twitter/X to Nitter">

</div>

# Twitter/X to Nitter

[![Mozilla Add-on](https://img.shields.io/amo/v/twitter-x-to-nitter)](https://addons.mozilla.org/firefox/addon/twitter-x-to-nitter/)
[![Users](https://img.shields.io/amo/users/twitter-x-to-nitter)](https://addons.mozilla.org/firefox/addon/twitter-x-to-nitter/)
[![Tests](https://github.com/deroverda/twitter-to-nitter/actions/workflows/test.yml/badge.svg)](https://github.com/deroverda/twitter-to-nitter/actions/workflows/test.yml)
[![License](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

A tiny Firefox extension (desktop and Android) that opens `x.com` and `twitter.com` links on [Nitter](https://github.com/zedeus/nitter), an open-source front end for reading X posts without an account. Nitter runs on many independent public sites, called instances. The extension picks one that works and switches to another if it fails.

The X request is **intercepted before it leaves your browser**. X never receives the navigation or gets to load first.

<p align="center">
  <img src="assets/popup.png" width="592" alt="The toolbar popup in light and dark mode. It has a switch named Redirect X links to Nitter and the buttons Open X links on nitter.r4fo.com, Open this page on another Nitter site, and Never redirect to nitter.r4fo.com. The dark one also lists two blocked sites, each with an Allow button."><br>
  <em>The toolbar popup in light and dark mode. The dark one also shows a list of blocked sites.</em>
</p>

## Install

Install from [Firefox Add-ons](https://addons.mozilla.org/firefox/addon/twitter-x-to-nitter/). Updates are delivered automatically. Requires Firefox 142 or newer, on desktop or Android.

> [!NOTE]
> Since X Corp.'s cease-and-desist letters in August 2026, fewer public Nitter instances are running and they are less stable than before. To cope with this, the extension follows a [live instance health service](https://status.d420.de/) and falls back automatically; if every instance fails, it shows a failure page rather than sending you to X. See [Background](#background) for the full story.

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

**Preferred instance:** Click the toolbar icon while on a Nitter page, then "Open X links on" followed by its name, to prefer that instance for future fresh redirects. "Let the extension choose the site" undoes it. This is useful because per-instance settings and capabilities such as RSS and NSFW support do not follow automatic switches, and the health ranking cannot know your preferences. If the preferred instance fails, normal fallback still applies, and the preference remains set for when it recovers.

**Another site for this page:** If a page opens but lacks something you need, such as NSFW posts, click "Open this page on another Nitter site" in the same popup. The page you are on opens on the next instance, and each further click moves on to one you have not seen yet for that page. When you find one that works, you can set it as your preferred instance.

**Blocked sites:** If an instance never works for you, for example because its bot check rejects your browser or its images don't load, click "Never redirect to" followed by its name while you are on it. The extension then stops sending you there, both for new X links and when it switches automatically. The popup lists the instances you blocked, each with an "Allow" button to undo it. The block only covers X links: a Nitter address you open yourself still opens. Also, the last remaining one can't be blocked.

**Pause:** The "Redirect X links to Nitter" switch in the same popup turns redirects off and on. While it is off, X and Nitter pages open as they are, with no automatic switching, and the toolbar icon shows an "OFF" badge. The setting stays until you switch it back on.

### Instance selection

The candidate list combines two independent sources:

* **Fleet health:** The [Nitter Instance Health](https://status.d420.de/) service is polled about every 15 minutes and cached locally - see [Instances](#instances) for which domains it can activate and how the seed list works.
* **Your results:** Actual navigation outcomes are specific to your network and take priority over the service's view. They stay in your browser, and the extension sends **no probe traffic** to Nitter instances.

It also:

* Keeps the original path and query string, minus X's share-tracking parameters (`s`, `t`, `ref_src`, `ref_url`), which would only pass X's tracking token to the instance operator.
* Leaves X-only pages such as `/home`, `/notifications`, `/messages`, `/settings` and `/login` on X.
* Remembers instances that failed for you and avoids them for a while, longer the worse the failure was and the more often it repeats.
* Waits on bot checks that solve themselves (Cloudflare, Anubis, go-away, Gandalf and nitter.r4fo.com's own check). A check that needs a click, such as a picture puzzle, is skipped for another instance, unless none is left, it is the instance you chose to keep, or you opened that instance yourself. `nitter.tiekoetter.com` is an exception: its check can end with an "I'm not a robot" box, and the extension stays there so you can click it. A page it does not recognise gets 5 seconds before fallback.
* Moves on when the instance has a feature disabled, such as search, without marking the instance as failing.

## Instances

The extension can use any instance currently reported healthy by the [health service](https://status.d420.de/) **provided its domain is already in `manifest.json` host permissions**.

**Seed list** (`SEED_INSTANCES` in `background.js`):

* `nitter.netbub.com`
* `nitter.catsarch.com`
* `nitter.r4fo.com`

**Permitted superset** (`manifest.json`):

The seed list plus:

* `nitter.jaydenha.uk`, `nitter.click`, `nitter.xitter.cc`, `nitter.mie.foundation`, `nitter.ip6arpa.uk` and `ruf.st` (the new address of `nitter.mizuki.st`). These were dropped from the seed list but stay permitted, so the health service can bring them back without a release when they recover.
* `nitter.tiekoetter.com` and `nitter.tiekoetter.is` (where it redirects), `nitter.privacyredirect.com`, `nohup.cz`, `nitter.femboy.delivery` and `xcopy.uk`. These are never seeded and are normally used only while the health service reports them healthy.

The health service can activate or deprioritise these domains between releases, but cannot introduce new domains. Seed instances are never completely removed unless you block them; unhealthy ones are simply pushed down the ranking.

`lightbrd.com` is excluded because it does not proxy media, which its operator confirmed in [zedeus/nitter#1209](https://github.com/zedeus/nitter/issues/1209). A user also found Microsoft Clarity analytics there; the operator says it ran for one hour.

If every reachable instance is unhealthy, the extension still redirects to the least-bad configured instance rather than X.

## Permissions and why they are needed

* `webRequest` + `webRequestBlocking` - intercept X/Twitter navigation before it is sent and observe Nitter response status.
* X/Twitter host access, including `www.`, `mobile.`, and `m.` - required to intercept those requests.
* Host access to the permitted Nitter instances - required to see whether a redirect worked and to check the page that loaded.
* `status.d420.de/api/*` - fetches fleet health data. No other path on that domain is requested.
* `storage` - stores the cached ranking, locally observed failures and your choices in the popup.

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

Many Nitter instances do not proxy media. On those instances, images and video load directly from Twitter's CDN (`pbs.twimg.com`, `video.twimg.com`), so Twitter-owned infrastructure can see your IP address and which profile/media was requested. Several instances run the shitter fork, which loads media directly unless the operator turns proxying on; some instances let you turn it on in their own preferences, but that setting does not follow you when the extension switches instance. When checked in December 2026, `nitter.catsarch.com` proxied images and video, while `nitter.netbub.com`, `nitter.r4fo.com` and `xcopy.uk` loaded both directly from Twitter. The other permitted instances were down or behind a bot check and could not be checked. Use the toolbar button to prefer a proxying instance, or run your own if this matters.

## Known limitations

* The extension has not been tested on a real Android phone.
* Nitter's **Open in X** link is intercepted too. To open X on purpose, turn off "Redirect X links to Nitter" in the popup first.
* Pressing **Back** after a fallback can trigger the same fallback again because the browser reloads the page the extension switched away from.
* A bot check that never finishes, for example Anubis with JavaScript blocked, is a dead end for that navigation. Opening the X link again picks a different instance.
* If an instance redirects to a domain outside the permitted superset, the extension cannot check that page. After an X link it still moves on if the page has not loaded within 8 seconds; otherwise the tab stays where it was sent.
* Failure phrases such as `"rate limit"`, `"no auth tokens"`, and `"too many requests"` are recognised only in English. Structural checks can still detect pages that do not resemble Nitter.

## Background

On 24 August 2026, X Corp. sent cease-and-desist letters demanding a permanent takedown of Nitter instances and the upstream [Nitter project](https://github.com/zedeus/nitter), causing most public instances to shut down. In an update on 10 October 2026, the Nitter maintainer wrote that they are seeking funding and legal help. Some public instances are running again, each operated independently of the project.

## Help and feedback

Report problems and suggest features in [Issues](https://github.com/deroverda/twitter-to-nitter/issues). For a problem, include the X link, the Nitter site you ended up on, and your Firefox version. A new instance can only be added if the [health service](https://status.d420.de/) lists it.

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

The repository also contains a `test/` harness run with `node --test`. It has one dev-only dependency, `linkedom`, for parsing HTML fixtures. Tests are not part of the extension and are excluded from the `.xpi`.

```sh
npm ci
npm test
npx web-ext lint
npx web-ext build
```

## License

[MIT](LICENSE). Made by [deroverda](https://github.com/deroverda).
