/*
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 *
 * Licensed under the Apache License, Version 2.0 (the "License"). You may not use this file except in compliance
 * with the License. A copy of the License is located at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * or in the 'license' file accompanying this file. This file is distributed on an 'AS IS' BASIS, WITHOUT WARRANTIES
 * OR CONDITIONS OF ANY KIND, express or implied. See the License for the specific language governing permissions
 * and limitations under the License.
 */

import React from 'react';
import ReactDOM from 'react-dom/client';
import {HashRouter} from "react-router-dom";
import './ui';
import IdeaWebPortal from "./App";
import {AppContext} from "./common";
import Utils, {decodeFileContent} from "./common/utils";
import * as serviceWorkerRegistration from './service-worker-registration'
import AppLogger from "./common/app-logger";
import {notifyPortalUpdate, watchForPortalUpdate} from "./components/update-notice";
import {installClientErrorReporting} from "./common/client-error-reporter";
import IdeaErrorBoundary from "./components/error-boundary";
import {applyTheme} from "./common/theme";
declare global {
    interface Window {
        idea: any
    }
}

const IDEA_RELEASE_VERSION = process.env.REACT_APP_IDEA_RELEASE_VERSION!

/**
 * load app initialization data from index.html
 * below code block ensures that app init data is available even during development when web-portal is running via `npm run serve`.
 * since index.html is not rendered via cluster-manager app server, app init data is empty and the jinja2 code block is not replaced.
 */
if (window.idea.app_init_data.startsWith('{{') && window.idea.app_init_data.endsWith('}}')) {
    // defaults for local development and testing

    // to test ServiceWorker in development mode:
    //  1. ensure your cluster ALB external endpoint is serving a trusted TLS context. (self-signed certs will not work)
    //  2. npm run build
    //  3. serve -s build (you might need to install serve npm package globally)

    // service workers for local dev can be disabled by setting session_management = 'local-storage'
    // by default, service workers are enabled and local dev mode will fall back to local-storage as service workers cannot be initialized in dev mode.

    // NOTE: session_management is an IDEA specific concept for handling sessions via either saving access and refresh tokens in-memory (within ServiceWorker) or in browser local-storage.
    // when using browser local storage, web portal can be exposed to XSS attacks (https://owasp.org/www-community/attacks/xss/).
    // refer to: https://create-react-app.dev/docs/making-a-progressive-web-app/ for additional documentation on react app support for service workers.

    window.idea.app = {
        sso: false,
        forgot_password_enabled: true,
        version: IDEA_RELEASE_VERSION,
        title: 'Integrated Digital Engineering on AWS',
        logo: '/logo.png',
        module_set: 'default',
        modules: Utils.getDefaultModuleSettings(),
        session_management: 'in-memory',
        default_log_level: 3
    }
} else {
    // the server encodes UTF-8 bytes: a title or message outside ASCII is decoded as text, not as Latin-1
    const appData = JSON.parse(decodeFileContent(window.idea.app_init_data))
    // enable ability to disable sso, even if enabled from server
    const currentUrl = new URL(window.location.href)
    const ssoParam = currentUrl.searchParams.get('sso')
    if(ssoParam != null) {
        appData.sso = Utils.asBoolean(ssoParam)
    }
    window.idea.app = appData
}

document.title = window.idea.app.title
if (window.idea.app.logo) {
    document.querySelectorAll('.app-logo').forEach(function (el) {
        el.setAttribute('href', window.idea.app.logo)
    })
}

/**
 * Remove all query params (excluding hash) provided by server or user on initial page load.
 */
const currentUrl = new URL(window.location.href)
window.history.replaceState({}, '', `${currentUrl.origin}${currentUrl.pathname}${currentUrl.hash}`)

/***
 * Lazy App Initialization after Service Worker is initialized.
 * loading animation is displayed in the initial page load until IdeaAppLayout/AuthLayout is mounted.
 * The IdeaAppLayout/AuthLayout -> componentDidMount() method hides the loading animation
 */

// print app banner
console.log(Utils.getBanner(IDEA_RELEASE_VERSION))

const LOGGER = new AppLogger({
    name: 'index.tsx'
})

interface InitializeAppProps {
    serviceWorkerRegistration?: ServiceWorkerRegistration
}

const initializeApp = (props: InitializeAppProps) => {
    let httpEndpoint;
    let albEndpoint;

    if (currentUrl.origin.startsWith('http://localhost')) {
        LOGGER.debug('Running in local environment');
        httpEndpoint = process.env.REACT_APP_IDEA_HTTP_ENDPOINT!;
        albEndpoint = process.env.REACT_APP_IDEA_ALB_ENDPOINT!;
    } else {
        LOGGER.debug('Running in production environment');
        httpEndpoint = currentUrl.origin;
        albEndpoint = currentUrl.origin;
    }

    LOGGER.debug('HTTP Endpoint: ', httpEndpoint);
    LOGGER.debug('ALB Endpoint: ', albEndpoint);

    if (window.idea.context == null) {
        LOGGER.debug('Initializing new AppContext');
        window.idea.context = new AppContext({
            httpEndpoint: httpEndpoint,
            albEndpoint: albEndpoint,
            releaseVersion: IDEA_RELEASE_VERSION,
            app: window.idea.app,
            serviceWorkerRegistration: props.serviceWorkerRegistration
        });
    } else {
        LOGGER.debug('AppContext already initialized');
    }

    // before the first paint, so the sign-in pages follow the stored theme too
    applyTheme(window.idea.context.isDarkMode(), window.idea.context.isCompactMode());

    installClientErrorReporting(
        (report) => window.idea.context.client().clientErrors().report(report),
        Utils.asString(window.idea.app.version, IDEA_RELEASE_VERSION)
    );

    LOGGER.debug('Getting root element for ReactDOM');
    const root = ReactDOM.createRoot(
        document.getElementById('app') as HTMLElement
    );

    LOGGER.debug('Rendering the application');
    root.render(
        <HashRouter>
            <IdeaErrorBoundary>
                <IdeaWebPortal />
            </IdeaErrorBoundary>
        </HashRouter>
    );

    LOGGER.debug('Application initialized');
};


// every session mode: an open tab learns a new release shipped without a service worker
watchForPortalUpdate()

const sessionManagement = Utils.asString(window.idea.app.session_management, 'local-storage')
if (sessionManagement === 'local-storage') {
    serviceWorkerRegistration.unregister()
    initializeApp({})
} else {
    serviceWorkerRegistration.register({
        onSuccess: () => {
            LOGGER.info('✓ service worker installed')
        },
        onUpdate: () => {
            LOGGER.info('⚠ service worker updates available')
            notifyPortalUpdate()
        },
        onReady: (registration) => {
            LOGGER.info('✓ service worker ready')
            initializeApp({
                serviceWorkerRegistration: registration
            })
        },
        onError: (error) => {
            LOGGER.warn('✗ failed to initialize service worker. ', error)
            LOGGER.info('✓ keeping the session in page memory: it ends when the tab closes or reloads')
            initializeApp({})
        }
    })
}
