import React from 'react';
import {Button, toast} from '../../ui';

let notified = false;

/** Pages load fresh on a reload, so an open tab only needs telling, once. */
export function notifyPortalUpdate() {
    if (notified) {
        return;
    }
    notified = true;
    toast.info(<span>A new version of the portal is available. <Button variant="inline-link" onClick={() => window.location.reload()}>Reload</Button></span>, {
        autoClose: false,
        toastId: 'portal-update'
    });
}

const CHECK_EVERY_MS = 10 * 60 * 1000;
// focus and tab switches can come in bursts: one check per minute at most
const MIN_GAP_MS = 60 * 1000;

/** The bundle the page runs: its file name carries the build's hash. */
function entryScript(doc: Document): string | null {
    return doc.querySelector('script[type="module"][src*="static/js/"]')?.getAttribute('src') ?? null;
}

/**
 * Asks for the page again now and then and compares the bundle it names with the one
 * this tab runs. A release ships a new bundle, so a different name means a new release.
 * Works in every session mode; the service worker path still notifies on its own.
 * Returns a function that stops watching.
 */
export function watchForPortalUpdate(): () => void {
    const running = entryScript(document);
    if (running == null) {
        // dev server: no built bundle to compare
        return () => undefined;
    }
    let lastCheck = Date.now();
    let checking = false;

    const check = async () => {
        if (checking || Date.now() - lastCheck < MIN_GAP_MS) {
            return;
        }
        checking = true;
        lastCheck = Date.now();
        try {
            const response = await fetch(window.location.pathname, {cache: 'no-store', credentials: 'same-origin'});
            if (!response.ok) {
                return; // mid-upgrade or offline: ask again later
            }
            const served = entryScript(new DOMParser().parseFromString(await response.text(), 'text/html'));
            if (served != null && served !== running) {
                stop();
                notifyPortalUpdate();
            }
        } catch {
            // network trouble: ask again later
        } finally {
            checking = false;
        }
    };
    const onVisible = () => {
        if (document.visibilityState === 'visible') {
            void check();
        }
    };
    const timer = window.setInterval(() => void check(), CHECK_EVERY_MS);
    window.addEventListener('focus', onVisible);
    document.addEventListener('visibilitychange', onVisible);
    const stop = () => {
        window.clearInterval(timer);
        window.removeEventListener('focus', onVisible);
        document.removeEventListener('visibilitychange', onVisible);
    };
    return stop;
}
