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

import React, {Component} from "react";
import {Navigate} from "react-router-dom";
import {IdeaAppNavigationProps, withRouter} from "../../navigation/navigation-utils";
import {Button} from "../../ui";
import PortalMessage from '../../components/portal-message';
import {clearSessionReturn, peekReturnPath, rememberReturnPath} from '../../common/session-return';
import {AppContext} from '../../common';
import {hasAccess, permittedViews, resolveTask} from '../../navigation/task-navigation';
import {terminalEnabled} from '../home/terminal/shell-store';

// Pages outside the task map get the same check the task pages get; before, anyone signed in reached them.
const UNLISTED_PAGES: Record<string, () => boolean> = {
    '/home/account-settings': () => hasAccess(AppContext.get(), 'cluster'),
    '/home/terminal': () => hasAccess(AppContext.get(), 'cluster') && terminalEnabled(),
    '/cluster/setup': () => hasAccess(AppContext.get(), 'cluster-admin')
}

/** False when the signed-in person may not open this path. */
export function mayOpen(pathname: string, search: string): boolean {
    const resolved = resolveTask(pathname, search)
    if (!resolved) return UNLISTED_PAGES[pathname]?.() ?? true
    // All costs tells checking, check failed and denied apart itself
    if (resolved.view.path === '/costs/all') return true
    // My jobs pages render an explicit "scheduler isn't turned on" state for signed-in users
    // rather than an access-denied screen when the scheduler module is not deployed.
    if (
        resolved.task.id === 'my-jobs' &&
        !AppContext.get().getClusterSettingsService().isSchedulerDeployed() &&
        hasAccess(AppContext.get(), 'cluster')
    ) {
        return true
    }
    if (resolved.task.id === 'settings') return permittedViews(resolved.task, AppContext.get()).length > 0
    const viewAccess = Array.isArray(resolved.view.access) ? resolved.view.access : [resolved.view.access]
    return viewAccess.some(access => hasAccess(AppContext.get(), access))
}

export interface IdeaAuthRouteProps extends IdeaAppNavigationProps {
    isLoggedIn: boolean
    children: React.ReactNode
}

class IdeaAuthenticatedRoute extends Component<IdeaAuthRouteProps, {sessionExpired: boolean}> {
    state = {sessionExpired: false}
    private authorizedPath?: string
    private mounted = false
    private checking = false
    private retryTimer?: ReturnType<typeof setTimeout>
    private retryAttempt = 0
    private wasLoggedIn = false

    componentDidMount() {
        this.mounted = true
        document.addEventListener('visibilitychange', this.onVisibilityChange)
        window.addEventListener('online', this.retryAccess)
        this.checkAccess()
    }

    componentDidUpdate() {
        if (this.state.sessionExpired && AppContext.get().auth().isAccessLoaded()) {
            this.setState({sessionExpired: false})
        } else {
            this.checkAccess()
        }
    }

    componentWillUnmount() {
        this.mounted = false
        clearTimeout(this.retryTimer)
        document.removeEventListener('visibilitychange', this.onVisibilityChange)
        window.removeEventListener('online', this.retryAccess)
    }

    private onVisibilityChange = () => {
        if (document.visibilityState === 'visible') this.retryAccess()
    }

    private retryAccess = () => {
        clearTimeout(this.retryTimer)
        this.retryTimer = undefined
        this.checkAccess()
    }

    private checkAccess = () => {
        const auth = AppContext.get().auth()
        if (!this.mounted || !this.props.isLoggedIn || this.state.sessionExpired || auth.isAccessLoaded() || this.checking || this.retryTimer != null) return
        this.checking = true
        auth.isLoggedIn().then(loggedIn => {
            this.checking = false
            if (!this.mounted) return
            this.retryAttempt = 0
            this.setState({sessionExpired: !loggedIn})
        }).catch(() => {
            this.checking = false
            if (!this.mounted) return
            const delay = [2000, 5000, 10000, 30000][Math.min(this.retryAttempt++, 3)]
            this.retryTimer = setTimeout(this.retryAccess, delay)
            this.forceUpdate()
        })
    }


    render() {
        const isAuthRoute = this.props.location.pathname.startsWith('/auth/')
        if (this.props.isLoggedIn && !this.state.sessionExpired) {
            // A failed renewal check can clear claims while App still considers us logged in.
            // Wait for the recovery check even on auth routes, so an expired session stays at login.
            const loading = !AppContext.get().auth().isAccessLoaded()
            const path = this.props.location.pathname + this.props.location.search
            const spinner = <div className="spinner-container" data-testid="access-loading"><div className="spinner"><div/><div/></div></div>
            if (loading && this.authorizedPath !== path) return spinner
            this.wasLoggedIn = true
            if (!loading && !isAuthRoute) {
                const back = peekReturnPath()
                if (back && back !== path) return <Navigate to={back} replace/>
                clearSessionReturn()
            }
            if (isAuthRoute) {
                return <Navigate to='/'/>
            } else {
                if (!loading && !mayOpen(this.props.location.pathname, this.props.location.search)) {
                    this.authorizedPath = undefined
                    // no page would open, Home included: a way home would only come back here
                    if (!hasAccess(AppContext.get(), 'cluster')) return <PortalMessage type="warning" header="Your account is not set up yet" action={<Button onClick={() => {
                        AppContext.get().auth().logout()
                        AppContext.get().routeTo('/auth/login')
                    }}>Sign out</Button>}>You are signed in, but your account has no access to the portal. Ask your administrator to give it access, then sign in again.</PortalMessage>
                    return <PortalMessage type="warning" header="You do not have access to this page" action={<Button href="#/">Go to home</Button>}>Ask your administrator if you need it.</PortalMessage>
                }
                if (!loading) this.authorizedPath = path
                // Keep the same tree during retries so form state and uploads survive.
                return <div style={{position: 'relative'}} aria-busy={loading}>
                    <div inert={loading ? true : undefined}>{this.props.children}</div>
                    {loading && <div role="status" aria-label="Reloading session" style={{position: 'absolute', inset: 0, zIndex: 1, display: 'grid', placeItems: 'center', background: 'color-mix(in srgb, var(--bg) 60%, transparent)'}}>{spinner}</div>}
                </div>
            }
        } else {
            this.authorizedPath = undefined
            if (isAuthRoute) {
                return this.props.children
            } else {
                rememberReturnPath(this.props.location.pathname + this.props.location.search, this.wasLoggedIn)
                return <Navigate to='/auth/login'/>
            }
        }
    }
}

export default withRouter(IdeaAuthenticatedRoute)
