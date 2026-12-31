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

import LocalStorageService from "./local-storage-service";
import {User} from "../client/data-model";
import IdeaException from "../common/exceptions";
import {clearSignedOut, markSignedOut, rememberReturnPath} from "../common/session-return";
import {AUTH_LOGIN_CHALLENGE, AUTH_PASSWORD_RESET_REQUIRED, UNAUTHORIZED_ACCESS} from "../common/error-codes";
import Utils from "../common/utils";
import {JwtTokenClaims} from "../common/token-utils";
import {IdeaClients} from "../client";
import ReportingClient from "../client/reporting-client";
import AppLogger from "../common/app-logger";

export interface AuthServiceProps {
    localStorage: LocalStorageService,
    clients: IdeaClients,
    reporting: ReportingClient
}

const KEY_CHALLENGE_NAME = 'challenge-name'
const KEY_CHALLENGE_SESSION = 'challenge-session'
const KEY_CHALLENGE_PARAMS = 'challenge-params'
const KEY_FORGOT_PASSWORD_USERNAME = 'forgot-password-username'
const KEY_SSO_LOGGED_OUT = 'idea.sso-logged-out'
const KEY_SSO_LAST_REDIRECT = 'idea.sso-last-redirect'
const SSO_REDIRECT_WINDOW_MS = 60_000

class AuthService {
    private readonly props: AuthServiceProps
    private claims: JwtTokenClaims | null
    private autoSsoDisabled = false
    private sessionVersion = 0
    private reportingVersion = 0
    private reportingAllowed = false
    private reportingCheckFailed = false
    private reportingResolved = false
    private reportingIdentity = ''
    private reportingPending?: Promise<void>
    private reportingListeners = new Set<() => void>()

    canReadReporting(): boolean {
        return this.reportingResolved && this.reportingAllowed
    }

    /** The access check itself failed, which says nothing about whether this person has access. */
    isReportingCheckFailed(): boolean {
        return this.reportingCheckFailed
    }

    isReportingResolved(): boolean {
        return this.reportingResolved
    }

    subscribeReporting(listener: () => void): () => void {
        this.reportingListeners.add(listener)
        return () => this.reportingListeners.delete(listener)
    }

    private notifyReporting() {
        this.reportingListeners.forEach(listener => listener())
    }

    private clearReporting() {
        this.reportingVersion++
        this.reportingAllowed = false
        this.reportingResolved = false
        this.reportingIdentity = ''
        this.reportingPending = undefined
        this.notifyReporting()
    }

    private withStorage<T>(kind: 'localStorage' | 'sessionStorage', action: (storage: Storage) => T): T | undefined {
        try {
            return action(globalThis[kind])
        } catch {
            // Without a durable loop guard an automatic redirect is unsafe.
            this.autoSsoDisabled = true
            return undefined
        }
    }

    private async acceptClaims(claims: JwtTokenClaims, session: number): Promise<boolean> {
        if (session !== this.sessionVersion) return false
        this.claims = claims
        const identity = JSON.stringify([claims.username, claims.issued_at, claims.expires_at, claims.groups])
        if (identity === this.reportingIdentity) {
            await this.reportingPending
            return session === this.sessionVersion
        }
        this.clearReporting()
        this.reportingIdentity = identity
        const version = this.reportingVersion
        this.reportingCheckFailed = false
        this.reportingPending = this.props.reporting.getCapabilities().then(result => {
            if (session === this.sessionVersion && version === this.reportingVersion) {
                this.reportingAllowed = result.can_read_reporting === true
            }
        }).catch(() => {
            if (session === this.sessionVersion && version === this.reportingVersion) {
                this.reportingAllowed = false
                this.reportingCheckFailed = true
            }
        }).finally(() => {
            if (session === this.sessionVersion && version === this.reportingVersion) {
                this.reportingResolved = true
                this.notifyReporting()
            }
        })
        await this.reportingPending
        return session === this.sessionVersion
    }

    private onLogin?: () => Promise<boolean>
    private onLogout?: () => Promise<boolean>

    private activeIsLoggedInPromise: Promise<boolean> | null

    private logger: AppLogger

    constructor(props: AuthServiceProps) {
        this.props = props
        this.claims = null
        this.activeIsLoggedInPromise = null
        this.logger = new AppLogger({
            name: 'auth-service.ts'
        })
        window.addEventListener('pageshow', event => {
            if (event.persisted) window.location.reload()
        })
    }

    setHooks(onLogin: () => Promise<boolean>, onLogout: () => Promise<boolean>) {
        this.onLogin = onLogin
        this.onLogout = onLogout
    }

    /**
     * login using username and password. invokes Auth.Login API.
     * if Auth.Login is successful, saves the authentication result (accessToken, idToke, refreshToke and expiresIn)
     * in local storage.
     * if Auth.Login returns, a challenge, an exception is thrown with AUTH_LOGIN_CHALLENGE errorCode. invoking component
     * should redirect the user to respective challenge resolution UI
     * @param username
     * @param password
     */
    login(username: string, password: string): Promise<boolean> {
        clearSignedOut()
        this.withStorage('localStorage', storage => storage.removeItem(KEY_SSO_LOGGED_OUT))
        this.clearReporting()
        this.claims = null
        const session = ++this.sessionVersion
        this.activeIsLoggedInPromise = null
        return this.props.clients.auth().initiateAuth({
            auth_flow: 'USER_PASSWORD_AUTH',
            username: username,
            password: password
        }).then(result => {
            if (result.challenge_name) {
                this.saveChallengeParams(result?.challenge_name!, result?.session!, result?.challenge_params!)
                throw new IdeaException({
                    errorCode: AUTH_LOGIN_CHALLENGE
                })
            } else {
                return this.props.clients.auth().getClaims().then(async claims => {
                    if (!await this.acceptClaims(claims, session)) return false
                    this.withStorage('sessionStorage', storage => storage.removeItem(KEY_SSO_LAST_REDIRECT))
                    if (this.onLogin) {
                        return this.onLogin()
                    } else {
                        return true
                    }
                })
            }
        }).catch(error => {
            if (session === this.sessionVersion) this.clearReporting()
            if (error.errorCode === AUTH_PASSWORD_RESET_REQUIRED) {
                this.props.localStorage.setItem(KEY_FORGOT_PASSWORD_USERNAME, username)
            }
            throw error
        })
    }

    /**
     * login using SSO authorization code
     * if Auth.Login is successful, saves the authentication result (accessToken, idToke, refreshToken and expiresIn)
     * in local storage.
     * @param authorization_code
     */
    login_using_sso_auth_code(authorization_code: string): Promise<boolean> {
        clearSignedOut()
        if (authorization_code) this.withStorage('localStorage', storage => storage.removeItem(KEY_SSO_LOGGED_OUT))
        this.clearSession()
        const session = this.sessionVersion
        return this.props.clients.auth().initiateAuth({
            auth_flow: 'SSO_AUTH',
            authorization_code: authorization_code
        }).then(() => this.props.clients.auth().getClaims())
            .then(claims => this.acceptClaims(claims, session))
            .catch(error => {
                if (session === this.sessionVersion) this.clearReporting()
                throw error
            })
    }

    respondToAuthChallenge(newPassword: string): Promise<boolean> {
        const challengeParams = this.getChallengeParams()
        const username = challengeParams.params.USER_ID_FOR_SRP
        return this.props.clients.auth().respondToAuthChallenge({
            challenge_name: challengeParams.challenge_name,
            session: challengeParams.session,
            username: username,
            new_password: newPassword
        }).then(_ => {
            this.clearChallengeParams()
            return this.login(username, newPassword)
        })
    }

    /**
     * get user name from the JWT token.
     * the JWT token is not validated or verified.
     * synchronous invocation. to get all current details of the logged in user,
     * call getUser() which returns a Promise<User>
     *
     * this method is expected to be called after the user has logged in to render username
     * in the nav bar.
     */
    getUsername(): string {
        if (this.claims == null) {
            return ''
        }
        return this.claims.username
    }

    getClusterName(): string {
        if (this.claims == null) {
            return ''
        }
        return this.claims.cluster_name
    }

    getAwsRegion(): string {
        if (this.claims == null) {
            return ''
        }
        return this.claims.aws_region
    }

    getEmail(): string {
        if (this.claims == null) {
            return ''
        }
        return this.claims.email
    }

    getPasswordLastSet(): Date | null {
        if (this.claims == null) {
            return null
        }
        if(this.claims.password_last_set === -1) {
            return null
        }
        return new Date(this.claims.password_last_set!)
    }

    getPasswordMaxAge(): number | null {
        if (this.claims == null) {
            return null
        }
        if(this.claims.password_max_age === -1) {
            return null
        }
        return this.claims.password_max_age!
    }

    isPasswordExpirationApplicable(): boolean {
        return this.getPasswordLastSet() != null
    }

    getPasswordExpiresInDays(): number {
        const maxAge = this.getPasswordMaxAge()
        const passwordLastSet = this.getPasswordLastSet()
        if (maxAge == null || passwordLastSet == null) {
            return -1
        }
        const daysAgo = Utils.getDaysBetween(new Date(), passwordLastSet)
        const expiresIn = maxAge - daysAgo
        if (expiresIn <= 0) {
            return 0
        }
        return expiresIn
    }

    isAccessLoaded(): boolean {
        return this.claims !== null
    }

    getGroups(): string[] {
        if (this.claims == null) {
            return []
        }
        if (this.claims.groups == null) {
            return []
        }
        return this.claims.groups
    }

    getAccessToken(): Promise<string> {
        return this.props.clients.auth().getAccessToken().then(async token => {
            await this.isLoggedIn()
            return token
        }).catch(error => {
            this.clearReporting()
            throw error
        })
    }

    isAdmin(): boolean {
        const groups = this.getGroups()
        return groups.includes('administrators-cluster-group') || groups.includes('managers-cluster-group')
    }

    hasModuleAccess(moduleName: string): boolean {
        if (this.isAdmin()) {
            return true
        }
        const moduleId = Utils.getModuleId(moduleName)
        const groups = this.getGroups()
        return groups.includes(Utils.getUserGroupName(moduleId)) || groups.includes(Utils.getAdministratorGroup(moduleId))
    }

    isModuleAdmin(moduleName: string): boolean {
        if (this.isAdmin()) {
            return true
        }
        const moduleId = Utils.getModuleId(moduleName)
        const groups = this.getGroups()
        return groups.includes(`${moduleId}-administrators-module-group`)
    }

    /**
     * returns the username last saved when user called forgotPassword.
     * this is used when user wants to resend verification email
     */
    getForgotPasswordUserName(): string | null {
        return this.props.localStorage.getItem(KEY_FORGOT_PASSWORD_USERNAME)
    }

    forgotPassword(username: string): Promise<boolean> {
        return this.props.clients.auth().forgotPassword({
            username: username
        }).then(_ => {
            this.props.localStorage.setItem(KEY_FORGOT_PASSWORD_USERNAME, username)
            return true
        })
    }

    /** The username is the one the forgot-password step stored; a person who opened this step without it types it. */
    confirmForgotPassword(verificationCode: string, password: string, typedUsername?: string): Promise<boolean> {
        const username = this.props.localStorage.getItem(KEY_FORGOT_PASSWORD_USERNAME) || typedUsername?.trim() || null
        if (username == null) {
            return Promise.resolve(false)
        }
        return this.props.clients.auth().confirmForgotPassword({
            confirmation_code: verificationCode,
            username: username,
            password: password
        }).then(_ => {
            this.props.localStorage.removeItem(KEY_FORGOT_PASSWORD_USERNAME)
            return this.login(username, password)
        })
    }

    isLoggedIn(): Promise<boolean> {
        this.logger.debug('isLoggedIn method invoked.')

        if (this.activeIsLoggedInPromise != null) {
            this.logger.debug('Returning existing active isLoggedIn promise.')
            return this.activeIsLoggedInPromise
        }

        const session = this.sessionVersion
        this.logger.debug('Creating new isLoggedIn promise.')
        this.activeIsLoggedInPromise = this.props.clients.auth().isLoggedIn().then(status => {
            if (session !== this.sessionVersion) return false
            this.logger.debug(`Auth service reported login status: ${status}`)

            // if already logged in do, nothing
            if (status) {
                this.logger.debug('User is already logged in. Fetching claims.')
                return this.props.clients.auth().getClaims().then(claims => this.acceptClaims(claims, session))
            }

            this.claims = null
            this.clearReporting()
            if (!Utils.isSsoEnabled()) {
                this.logger.debug('SSO is not defined or not enabled.')
                return false
            }

            // Administrator password sign-in must stay reachable when the identity provider is down.
            const rawHash = typeof window.location?.hash === "string"
                ? window.location.hash
                : (window.location?.href?.includes("#") ? `#${window.location.href.split("#")[1]}` : "")
            const hashPath = rawHash.replace(/^#/, "").split(/[?#]/)[0]
            if (hashPath === "/auth/administrator") {
                return false
            }

            const authStatus = window.idea.app.sso_auth_status
            if (authStatus === 'FAIL') {
                return false
            }
            if (authStatus === 'SUCCESS' && window.idea.app.sso_auth_code) {
                return this.login_using_sso_auth_code(window.idea.app.sso_auth_code).then(status => {
                    // Authorization codes are single use; keep the redirect guard across callbacks.
                    window.idea.app.sso_auth_code = null
                    return status
                })
            }
            if (authStatus && authStatus !== 'SUCCESS') return false
            const loggedOut = this.withStorage('localStorage', storage => storage.getItem(KEY_SSO_LOGGED_OUT))
            if (loggedOut) return false

            // An idle service worker can lose its in-memory tokens after the code was consumed.
            // sessionStorage survives the SSO round trip, bounding retries across page loads.
            const lastRedirect = this.withStorage('sessionStorage', storage => storage.getItem(KEY_SSO_LAST_REDIRECT))
            if (this.autoSsoDisabled || lastRedirect === 'blocked') return false
            if (lastRedirect && Date.now() - Number(lastRedirect) < SSO_REDIRECT_WINDOW_MS) {
                // Recovery failed again. Stay at login even after the cooldown or a reload.
                this.withStorage('sessionStorage', storage => storage.setItem(KEY_SSO_LAST_REDIRECT, 'blocked'))
                return false
            }
            return this.initiateSso(false)
        }).catch(error => {
            if (session === this.sessionVersion) {
                this.claims = null
                this.clearReporting()
            }
            throw error
        }).finally(() => {
            this.logger.debug('isLoggedIn promise settled. Clearing active isLoggedIn promise.')
            if (session === this.sessionVersion) this.activeIsLoggedInPromise = null
        })

        return this.activeIsLoggedInPromise
    }

    /** The identity provider sent the person back without a session, or the automatic retry gave up. */
    ssoDidNotComplete(): boolean {
        const status = window.idea.app.sso_auth_status
        if (status && status !== 'SUCCESS') return true
        return this.withStorage('sessionStorage', storage => storage.getItem(KEY_SSO_LAST_REDIRECT)) === 'blocked'
    }

    initiateSso(explicit = true): Promise<boolean> {
        if (explicit) this.withStorage('localStorage', storage => storage.removeItem(KEY_SSO_LOGGED_OUT))
        const guardSaved = this.withStorage('sessionStorage', storage => {
            storage.setItem(KEY_SSO_LAST_REDIRECT, String(Date.now()))
            return true
        })
        if (!explicit && (!guardSaved || this.autoSsoDisabled)) return Promise.resolve(false)
        // the automatic redirect leaves before any route renders, so the page asked for is kept here
        rememberReturnPath((window.location.hash ?? '').replace(/^#/, ''), false)
        window.location.href = window.idea.app.sso_url
        // Navigation replaces this page; do not trigger callers' logout/login routing meanwhile.
        return new Promise<boolean>(() => {})
    }


    clearSession() {
        this.sessionVersion++
        this.claims = null
        this.activeIsLoggedInPromise = null
        this.clearReporting()
    }

    logout(explicit = true) {
        if (explicit) markSignedOut()
        if (explicit && Utils.isSsoEnabled()) {
            this.withStorage('localStorage', storage => storage.setItem(KEY_SSO_LOGGED_OUT, 'true'))
            window.idea.app.sso_auth_code = null
        }
        this.clearSession()
        const session = this.sessionVersion
        return this.props.clients.auth()
            .logout()
            .finally(() => {
                if (session !== this.sessionVersion) return false
                if (this.onLogout) {
                    return this.onLogout().finally()
                } else {
                    return true
                }
            })
    }

    getUser(): Promise<User> {
        return this.isLoggedIn().then(status => {
            if (status) {
                return this.props.clients.auth().getUser().then(result => {
                    return result!.user!
                })
            } else {
                this.claims = null
                this.clearReporting()
                throw new IdeaException({
                    errorCode: UNAUTHORIZED_ACCESS
                })
            }
        })
    }

    // a first-password challenge belongs to the tab that started it: it is kept in session storage, which other tabs
    // cannot read and which ends with the tab. Earlier versions kept it in local storage, so that copy is removed.
    private challengeStorage(action: (storage: Storage) => void) {
        try {
            action(sessionStorage)
        } catch {
            // without session storage the challenge page asks the person to sign in again
        }
    }

    private clearChallengeParams() {
        for (const key of [KEY_CHALLENGE_NAME, KEY_CHALLENGE_SESSION, KEY_CHALLENGE_PARAMS]) {
            this.props.localStorage.removeItem(key)
            this.challengeStorage(storage => storage.removeItem(this.props.localStorage.buildKey(key)))
        }
    }

    private saveChallengeParams(name: string, session: string, params: any) {
        this.clearChallengeParams()
        this.challengeStorage(storage => {
            storage.setItem(this.props.localStorage.buildKey(KEY_CHALLENGE_NAME), name)
            storage.setItem(this.props.localStorage.buildKey(KEY_CHALLENGE_SESSION), session)
            storage.setItem(this.props.localStorage.buildKey(KEY_CHALLENGE_PARAMS), JSON.stringify(params))
        })
    }

    getChallengeParams(): any | null {
        let challengeName: string | null = null
        let session: string | null = null
        let paramsStr: string | null = null
        this.challengeStorage(storage => {
            challengeName = storage.getItem(this.props.localStorage.buildKey(KEY_CHALLENGE_NAME))
            session = storage.getItem(this.props.localStorage.buildKey(KEY_CHALLENGE_SESSION))
            paramsStr = storage.getItem(this.props.localStorage.buildKey(KEY_CHALLENGE_PARAMS))
        })
        if (challengeName == null) {
            return null
        }

        let params = null
        if (paramsStr != null) {
            params = JSON.parse(paramsStr)
        }
        return {
            challenge_name: challengeName,
            session: session,
            params: params
        }
    }

    downloadPrivateKey(keyFormat: 'pem' | 'ppk') {
        return this.props.clients.auth().getUserPrivateKey({
            key_format: keyFormat,
            platform: Utils.getPlatform()
        }).then(result => {
            const element = document.createElement('a')
            element.setAttribute('href', 'data:text/plain;charset=utf-8,' + result.key_material)
            element.setAttribute('download', result.name!)
            element.style.display = 'none'
            document.body.appendChild(element)
            element.click()
            document.body.removeChild(element)
            return true
        })
    }

}

export default AuthService
