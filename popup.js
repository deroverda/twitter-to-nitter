"use strict";

function domainOf(origin) {
    return new URL(origin).hostname;
}

async function render() {
    const statusEl = document.getElementById("status");
    const actionEl = document.getElementById("action");

    const enabledEl = document.getElementById("enabled");

    const { currentOrigin, preferredInstance, redirectsPaused } = await browser.runtime.sendMessage({ type: "getPopupState" });

    enabledEl.checked = !redirectsPaused;
    enabledEl.disabled = false;
    enabledEl.onchange = async () => {
        await browser.runtime.sendMessage({ type: "setPaused", paused: !enabledEl.checked });
        render();
    };
    document.getElementById("pausedNote").hidden = !redirectsPaused;

    if (currentOrigin && currentOrigin === preferredInstance) {
        statusEl.textContent = `Future links open on ${domainOf(currentOrigin)} when it's working.`;
        actionEl.textContent = "Let the extension choose the site";
        actionEl.onclick = async () => {
            await browser.runtime.sendMessage({ type: "clearPreferred" });
            render();
        };
    } else if (currentOrigin) {
        statusEl.textContent = preferredInstance
            ? `You're on ${domainOf(currentOrigin)}. Future links open on ${domainOf(preferredInstance)} when it's working.`
            : `You're on ${domainOf(currentOrigin)}.`;
        actionEl.textContent = "Open future links on this site";
        actionEl.onclick = async () => {
            await browser.runtime.sendMessage({ type: "setPreferred", origin: currentOrigin });
            render();
        };
    } else if (preferredInstance) {
        statusEl.textContent = `Future links open on ${domainOf(preferredInstance)} when it's working.`;
        actionEl.textContent = "Let the extension choose the site";
        actionEl.onclick = async () => {
            await browser.runtime.sendMessage({ type: "clearPreferred" });
            render();
        };
    } else {
        statusEl.textContent = "Open a Nitter page to choose a site for future links.";
        actionEl.textContent = "Open future links on this site";
        actionEl.onclick = null;
    }

    const tryAnotherEl = document.getElementById("tryAnother");
    tryAnotherEl.hidden = !currentOrigin;
    tryAnotherEl.onclick = async () => {
        const { switched } = await browser.runtime.sendMessage({ type: "tryAnother" });

        if (switched) {
            window.close();
        } else {
            statusEl.textContent = "Can't switch from this page. Open the link again.";
        }
    };

    // A preference only ever wins while the instance is still healthy (see
    // pickInitialInstance in background.js); it can silently stop applying
    // without the popup itself knowing, so nothing here claims it's guaranteed
    // to be honored on the next redirect.
    actionEl.disabled = !actionEl.onclick;
}

render();
