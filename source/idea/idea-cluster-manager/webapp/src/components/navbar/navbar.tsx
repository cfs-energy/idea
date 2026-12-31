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

import React, {Component} from 'react'

import {Box, Button, ButtonDropdown, Modal, SpaceBetween, Toggle} from "../../ui"
import {bastionAvailable, SHELL_LABEL, shellStore} from "../../pages/home/terminal/shell-store";
import {hasAccess} from "../../navigation/task-navigation";
import {AppContext} from "../../common";
import {applyTheme} from "../../common/theme";
import {personalCostsCache} from '../../client/personal-costs-cache';
import {GetCostTickerResult} from '../../client/data-model';
import {COMPUTE_NOTE} from '../../pages/reporting/reporting-format';
import {JumpBox} from './jump-box';
import FileActivity from './file-activity';
import {fileActivityStore} from '../../service/file-activity-store';
import {usePhone} from '../../common/use-media';

export interface IdeaNavbarProps {
    logo?: IdeaNavbarLogo
    items?: IdeaNavbarItem[]
    style?: object
    /** phone layout: the side navigation is folded behind this button */
    navOpen?: boolean
    onNavToggle?: () => void
    navId?: string
    /** below 640px: one row, with notifications, the shell and Help folded into the account menu */
    phone?: boolean
    /** the page's help topic; on a phone it is an item in the account menu */
    helpHref?: string
}

export interface IdeaNavbarState {
    darkMode: boolean
    compactMode: boolean
    showPreferences: boolean
    ticker: GetCostTickerResult | null
    /** the costs behind the pill could not be read: show a dash, not the last total */
    tickerStale?: boolean
}

export interface IdeaNavbarItem {
    text: string
    link: string
}

export interface IdeaNavbarLogo {
    link: string
    text?: string
    beta?: boolean
    release: string
    img_url?: string
    img?: React.ReactNode
}

const TICKER_PERIOD_WORDS: Record<string, string> = {MTD: 'this month', WTD: 'this week', QTD: 'this quarter', YTD: 'this year'}
/** The pill's unit: the month's short name for month to date ("Dec"), else the period's words. */
export const tickerUnit = (period: string, now = new Date()) => period === 'MTD'
    ? new Intl.DateTimeFormat('en-US', {month: 'short'}).format(now) : TICKER_PERIOD_WORDS[period] ?? period

export class IdeaNavbar extends Component<IdeaNavbarProps, IdeaNavbarState> {

    constructor(props: IdeaNavbarProps) {
        super(props);
        this.state = {
            darkMode: AppContext.get().isDarkMode(),
            compactMode: AppContext.get().isCompactMode(),
            showPreferences: false,
            ticker: null
        }
    }

    componentDidMount() {
        applyTheme(this.state.darkMode, this.state.compactMode)
        this.unsubscribeShell = shellStore.subscribe(() => this.forceUpdate())
        if (hasAccess(AppContext.get(), 'cluster')) {
            void shellStore.loadTargets(AppContext.get().client().terminal())
            if (!fileActivityStore.get().loaded) {
                void fileActivityStore.loadOperations(AppContext.get().client().fileBrowser())
            }
        }
        this.refreshTicker()
        this.tickerPoll = setInterval(() => {
            if (document.visibilityState === 'visible') this.refreshTicker()
        }, 300000)
        document.addEventListener('visibilitychange', this.onVisibilityChange)
    }

    private disposed = false
    private unsubscribeCosts?: () => void
    private unsubscribeShell?: () => void
    private tickerPoll?: ReturnType<typeof setInterval>
    private tickerRetry?: ReturnType<typeof setTimeout>

    componentWillUnmount() {
        this.disposed = true
        this.unsubscribeCosts?.()
        this.unsubscribeShell?.()
        clearInterval(this.tickerPoll)
        clearTimeout(this.tickerRetry)
        document.removeEventListener('visibilitychange', this.onVisibilityChange)
    }

    onVisibilityChange = () => {
        if (document.visibilityState === 'visible') this.refreshTicker()
    }

    refreshTicker = () => {
        clearTimeout(this.tickerRetry)
        AppContext.get().client().myCosts().getCostTicker({})
            .then(ticker => {
                if (this.disposed) return
                if (!ticker.enabled || ticker.period !== 'MTD') {
                    this.unsubscribeCosts?.()
                    this.unsubscribeCosts = undefined
                }
                this.setState({ticker})
                if (ticker.enabled && ticker.period === 'MTD' && !this.unsubscribeCosts) {
                    this.unsubscribeCosts = personalCostsCache().subscribe(costs => {
                        if (!this.disposed && costs.current) this.setState(previous => ({tickerStale: false, ticker: previous.ticker?.enabled && previous.ticker.period === 'MTD'
                            ? {...previous.ticker, total: costs.current!.total, currency: costs.currency,
                                incomplete: costs.current!.incomplete, as_of: costs.refreshed_at} : previous.ticker}))
                    }, () => !this.disposed && this.setState({tickerStale: true}))
                }
                if (ticker.enabled && ticker.total == null) {
                    this.tickerRetry = setTimeout(this.refreshTicker, 15000)
                }
            })
            .catch(() => {})
    }

    invokeLogout() {
        AppContext.get().auth().logout()
        AppContext.get().routeTo('/auth/login')
    }

    setThemeMode(darkMode: boolean) {
        AppContext.get().setDarkMode(darkMode)
        this.setState({darkMode}, () => applyTheme(this.state.darkMode, this.state.compactMode))
    }

    setThemeDensity(compactMode: boolean) {
        AppContext.get().setCompactMode(compactMode)
        this.setState({compactMode}, () => applyTheme(this.state.darkMode, this.state.compactMode))
    }

    // Both switches apply as they are flipped; Done only closes.
    buildPreferences() {
        const close = () => this.setState({showPreferences: false})
        return <Modal visible={this.state.showPreferences} header="Preferences" size="small" onDismiss={close}
                      footer={<Box float="right"><Button variant="primary" onClick={close}>Done</Button></Box>}>
            <SpaceBetween size="m">
                <Toggle checked={this.state.darkMode} description="Dark is the default. Light is for bright rooms."
                        onChange={event => this.setThemeMode(event.detail.checked)}>Dark mode</Toggle>
                <Toggle checked={this.state.compactMode} description="Shorter table rows and tighter panels."
                        onChange={event => this.setThemeDensity(event.detail.checked)}>Compact mode</Toggle>
                <Box variant="small" color="text-body-secondary">Saved in this browser.</Box>
            </SpaceBetween>
        </Modal>
    }

    passwordExpirationMessage(): string | undefined {
        const expiresIn = AppContext.get().auth().getPasswordExpiresInDays()
        if (expiresIn < 0 || expiresIn > 10) {
            return undefined
        }
        if (expiresIn === 0) {
            return 'Your password has expired.'
        }
        return `Password expires in ${expiresIn} ${expiresIn === 1 ? 'day' : 'days'}.`
    }

    render() {
        const context = AppContext.get()
        const title = context.getTitle()
        const username = context.auth().getUsername()
        const email = context.auth().getEmail()

        const ticker = this.state.ticker
        const showTicker = ticker?.enabled && ticker.total != null && ticker.currency && ticker.period
        const asOf = ticker?.as_of ? new Intl.DateTimeFormat('en-US', {month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit'}).format(new Date(ticker.as_of)) : 'the latest calculation'

        const passwordNotice = this.passwordExpirationMessage()
        const clusterAccess = hasAccess(context, 'cluster')
        const phone = !!this.props.phone
        const shellReady = bastionAvailable(shellStore.get()) && clusterAccess
        const shellFailed = shellStore.get().targetsFailed && clusterAccess
        const retryShell = () => void shellStore.loadTargets(AppContext.get().client().terminal(), true)
        // on a phone the bell and the shell button live in the account menu
        const phoneNotices = phone && passwordNotice ? [{id: 'password-expiration', text: passwordNotice, description: 'Change it in My account'}] : []
        // the shell is the menu's one action, so it leads, under the account header; Sign out is last, set apart by a rule (shell.css)
        const phoneShell = phone ? [
            ...(shellReady ? [{id: 'shell', text: SHELL_LABEL, description: 'Opens on the login node', iconName: 'command-prompt' as const}] : []),
            ...(shellFailed ? [{id: 'shell-retry', text: 'Shell unavailable', description: 'Terminal access could not be checked. Select to try again.', iconName: 'command-prompt' as const}] : [])
        ] : []
        const phoneHelp = phone && this.props.helpHref
            ? [{id: 'help', text: 'Help', href: this.props.helpHref, external: true, externalIconAriaLabel: '(opens the documentation in a new tab)'}] : []

        return (
            <header className="idea-header" style={this.props.style as React.CSSProperties}>
                {this.buildPreferences()}
                {this.props.onNavToggle && <span className="idea-header__menu">
                    <Button variant="icon" iconName={this.props.navOpen ? 'close' : 'menu'} ariaLabel="Menu" ariaExpanded={!!this.props.navOpen} ariaControls={this.props.navId}
                            onClick={this.props.onNavToggle}/>
                </span>}
                <a className="idea-header__identity" href="#/">
                    <img className="idea-header__logo" src={context.getLogoUrl() || '/logo.png'} alt=""/>
                    <span className="idea-header__title">{title}</span>
                </a>
                <JumpBox/>
                <div className="idea-header__utilities">
                    <FileActivity phone={phone}/>
                    {!phone && <span className="idea-header__bell">
                        <ButtonDropdown variant="icon" iconName="notification" ariaLabel="Notifications"
                                        items={[passwordNotice
                                            ? {id: 'password-expiration', text: passwordNotice, description: 'Change it in My account'}
                                            : {id: 'no-op', text: 'No notifications'}]}
                                        onItemClick={event => {
                                            if (event.detail.id === 'password-expiration') {
                                                AppContext.get().routeTo('/home/account-settings')
                                            }
                                        }}/>
                        {passwordNotice && <span className="idea-header__badge" role="status"><span className="ui-sr-only">1 notification</span></span>}
                    </span>}
                    {!phone && shellReady &&
                        <Button iconName="command-prompt" ariaLabel="Open a shell on the login node"
                                onClick={() => shellStore.open('bastion', SHELL_LABEL)}>{SHELL_LABEL}</Button>}
                    {/* a bar that just loses Shell gives no clue why, or that trying again may work */}
                    {!phone && shellFailed &&
                        <Button iconName="command-prompt" ariaLabel="Terminal access could not be checked. Select to try again."
                                onClick={retryShell}>Shell unavailable</Button>}
                    {showTicker && this.state.tickerStale &&
                        <a className="idea-cost" href="#/costs" title="Couldn't refresh costs" aria-label="Your costs could not be refreshed. Open Costs">
                            <span className="idea-cost__period">You<span className="idea-cost__unit"> · {tickerUnit(ticker.period!)}</span></span>
                            {' '}
                            <span className="idea-cost__amount mono">{'\u2013'}</span>
                        </a>}
                    {showTicker && !this.state.tickerStale &&
                        <a className="idea-cost" href="#/costs" title={`Your spend ${TICKER_PERIOD_WORDS[ticker.period!] ?? ticker.period} so far, updated ${asOf}.${ticker.incomplete !== false ? ' Includes estimates for days AWS has not billed yet.' : ''}`}
                           aria-label={`${new Intl.NumberFormat(undefined, {style: 'currency', currency: ticker.currency, ...(ticker.total! >= 1000 ? {maximumFractionDigits: 0} : {})}).format(ticker.total!)}, your ${TICKER_PERIOD_WORDS[ticker.period!] ?? ticker.period}. cost so far, updated ${asOf}${ticker.incomplete !== false ? '. Some days are not fully counted yet, and days AWS has not billed are estimates' : ''}. ${COMPUTE_NOTE} Open Costs`}>
                            {/* the figure is the signed-in user's own spend: it says so, so it is never read as the page's total */}
                            <span className="idea-cost__period">You<span className="idea-cost__unit"> · {tickerUnit(ticker.period!)}</span></span>
                            {' '}
                            <span className="idea-cost__amount mono">{new Intl.NumberFormat(undefined, {style: 'currency', currency: ticker.currency, ...(ticker.total! >= 1000 ? {maximumFractionDigits: 0} : {})}).format(ticker.total!)}</span>
                        </a>}
                    <span className="idea-header__user">
                        <ButtonDropdown iconName="user-profile" ariaLabel={`Account: ${username}`}
                                        items={[...phoneNotices, {
                                            text: email || username,
                                            items: [
                                                ...phoneShell,
                                                {id: 'account-settings', text: 'My account'},
                                                {id: 'preferences', text: 'Preferences'},
                                                ...phoneHelp,
                                                {id: 'signout', text: 'Sign out'}
                                            ]
                                        }]}
                                        onItemClick={event => {
                                            if (event.detail.id === 'signout') {
                                                this.invokeLogout()
                                            } else if (event.detail.id === 'account-settings') {
                                                AppContext.get().routeTo('/home/account-settings')
                                            } else if (event.detail.id === 'preferences') {
                                                // My account flips the same switches, so read them afresh
                                                this.setState({showPreferences: true, darkMode: AppContext.get().isDarkMode(), compactMode: AppContext.get().isCompactMode()})
                                            } else if (event.detail.id === 'password-expiration') {
                                                AppContext.get().routeTo('/home/account-settings')
                                            } else if (event.detail.id === 'shell') {
                                                shellStore.open('bastion', SHELL_LABEL)
                                            } else if (event.detail.id === 'shell-retry') {
                                                retryShell()
                                            }
                                        }}>{username}</ButtonDropdown>
                        {phone && passwordNotice && <span className="idea-header__badge" role="status"><span className="ui-sr-only">1 notification</span></span>}
                    </span>
                </div>
            </header>
        )
    }

}

/** The header, told whether it is on a phone. */
export default function IdeaNavbarForViewport(props: IdeaNavbarProps) {
    return <IdeaNavbar {...props} phone={usePhone()}/>
}
