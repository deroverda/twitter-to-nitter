"use strict";

function domainOf(origin) {
    return new URL(origin).hostname;
}

function renderBlocked(blockedInstances) {
    document.getElementById("blocked").hidden = blockedInstances.length === 0;
    document.getElementById("blockedList").replaceChildren(...blockedInstances.map((origin) => {
        const row = document.createElement("li");
        const name = document.createElement("span");
        const allowEl = document.createElement("button");

        name.textContent = domainOf(origin);
        allowEl.textContent = "Allow";
        allowEl.setAttribute("aria-label", `Allow ${domainOf(origin)}`);
        allowEl.onclick = async () => {
            await browser.runtime.sendMessage({ type: "setBlocked", origin, blocked: false });
            render();
        };
        row.append(name, allowEl);

        return row;
    }));
}

async function render() {
    const statusEl = document.getElementById("status");
    const actionEl = document.getElementById("action");

    const enabledEl = document.getElementById("enabled");

    const { currentOrigin, preferredInstance, redirectsPaused, blockedInstances } = await browser.runtime.sendMessage({ type: "getPopupState" });
    const currentBlocked = blockedInstances.includes(currentOrigin);

    renderBlocked(blockedInstances);

    enabledEl.checked = !redirectsPaused;
    enabledEl.disabled = false;
    enabledEl.onchange = async () => {
        await browser.runtime.sendMessage({ type: "setPaused", paused: !enabledEl.checked });
        render();
    };
    document.getElementById("pausedNote").hidden = !redirectsPaused;

    if (currentOrigin && currentOrigin === preferredInstance) {
        statusEl.textContent = `X links open on ${domainOf(currentOrigin)} when it's working.`;
        actionEl.textContent = "Let the extension choose the site";
        actionEl.onclick = async () => {
            await browser.runtime.sendMessage({ type: "clearPreferred" });
            render();
        };
    } else if (currentOrigin) {
        const where = currentBlocked
            ? `You're on ${domainOf(currentOrigin)}. The extension never redirects here.`
            : `You're on ${domainOf(currentOrigin)}.`;
        statusEl.textContent = preferredInstance
            ? `${where} X links open on ${domainOf(preferredInstance)} when it's working.`
            : where;
        actionEl.textContent = `Open X links on ${domainOf(currentOrigin)}`;
        actionEl.onclick = currentBlocked ? null : async () => {
            await browser.runtime.sendMessage({ type: "setPreferred", origin: currentOrigin });
            render();
        };
    } else if (preferredInstance) {
        statusEl.textContent = `X links open on ${domainOf(preferredInstance)} when it's working.`;
        actionEl.textContent = "Let the extension choose the site";
        actionEl.onclick = async () => {
            await browser.runtime.sendMessage({ type: "clearPreferred" });
            render();
        };
    } else {
        statusEl.textContent = "Open a Nitter page to choose a site for X links.";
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

    const blockEl = document.getElementById("block");
    blockEl.hidden = !currentOrigin || currentBlocked;
    blockEl.textContent = currentOrigin ? `Never redirect to ${domainOf(currentOrigin)}` : "";
    blockEl.onclick = async () => {
        const { changed } = await browser.runtime.sendMessage({ type: "setBlocked", origin: currentOrigin, blocked: true });

        if (changed) {
            render();
        } else {
            statusEl.textContent = "This is the only site left, so it can't be blocked.";
        }
    };

    // A preference only ever wins while the instance is still healthy (see
    // pickInitialInstance in background.js); it can silently stop applying
    // without the popup itself knowing, so nothing here claims it's guaranteed
    // to be honored on the next redirect.
    actionEl.disabled = false;
    actionEl.hidden = !actionEl.onclick;
}

render();
