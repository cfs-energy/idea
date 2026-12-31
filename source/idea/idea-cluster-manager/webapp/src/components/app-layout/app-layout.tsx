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
import {Alert, cx, Flashbar, Header, Link, Tabs} from "../../ui"
import IdeaErrorBoundary from "../error-boundary"
import type {FlashbarProps, NonCancelableEventHandler} from "../../ui"
import {AppContext} from "../../common";
import {OnFlashbarChangeEvent, OnPageChangeEvent} from "../../App";
import {docsUrl} from "../../common/docs-links";
import {withRouter} from "../../navigation/navigation-utils";
import IdeaSideNavigation, {IdeaSideNavigationProps} from "../side-navigation";
import IdeaNavbar from "../navbar";
import Utils from "../../common/utils";
import {MaintenanceSettings, maintenanceFlashbarItems} from "../../service/cluster-settings-service";

import {resolveTask, tabViews} from '../../navigation/task-navigation';
import {EmbeddedPageContext} from './embedded-page-context';
import {PageMessagesContext, SplitPanelContext} from './shell-context';
import './shell.css';

// How often the banner is re-read while a page is open. Every page mounts this component, so a
// navigation picks up a change as well.
const MAINTENANCE_POLL_INTERVAL_MS = 60000

const NAV_ID = 'idea-nav'

// The prop shapes pages already pass (they came from Cloudscape's AppLayout and BreadcrumbGroup).
export declare namespace AppLayoutProps {
    type ContentType = 'default' | 'form' | 'table' | 'cards' | 'wizard' | 'dashboard'
    interface SplitPanelPreferences {position: 'side' | 'bottom'}
    interface ChangeDetail {open: boolean}
    interface SplitPanelResizeDetail {size: number}
    interface SplitPanelPreferencesDetail {position: 'side' | 'bottom'}
}

export declare namespace BreadcrumbGroupProps {
    interface Item {text: string; href: string}
}

export interface IdeaAppLayoutProps extends IdeaSideNavigationProps {
    ideaPageId: string
    contentType?: AppLayoutProps.ContentType
    header?: React.ReactNode
    content?: React.ReactNode
    disableContentHeaderOverlap?: boolean
    navigation?: React.ReactNode
    breadcrumbItems?: BreadcrumbGroupProps.Item[]
    splitPanel?: React.ReactNode
    onPageChange: (event: OnPageChangeEvent) => void
    splitPanelSize?: number
    splitPanelOpen?: boolean;
    splitPanelPreferences?: AppLayoutProps.SplitPanelPreferences;
    onSplitPanelResize?: NonCancelableEventHandler<AppLayoutProps.SplitPanelResizeDetail>;
    onSplitPanelToggle?: NonCancelableEventHandler<AppLayoutProps.ChangeDetail>;
    onSplitPanelPreferencesChange?: NonCancelableEventHandler<AppLayoutProps.SplitPanelPreferencesDetail>;
    onFlashbarChange: (event: OnFlashbarChangeEvent) => void
    flashbarItems: FlashbarProps.MessageDefinition[]
    sideNavActivePath?: string
}

export interface IdeaAppLayoutState {
    maintenance: MaintenanceSettings
    // phone only: the side navigation is folded away until asked for
    navOpen: boolean
    // used when the page does not control the split panel itself
    splitPanelOpen: boolean
    splitPanelSize?: number
    // the notice on My jobs after a visit to the retired /dashboard
    dashboardNoticeDismissed?: boolean
}

class IdeaAppLayout extends Component<IdeaAppLayoutProps, IdeaAppLayoutState> {

    static contextType = EmbeddedPageContext
    declare context: React.ContextType<typeof EmbeddedPageContext>

    private maintenancePoll?: ReturnType<typeof setInterval>
    private mounted: boolean = false
    private main = React.createRef<HTMLElement>()
    private shell = React.createRef<HTMLDivElement>()
    private headerObserver?: ResizeObserver

    constructor(props: IdeaAppLayoutProps) {
        super(props)
        // The page is served with the window as it stood, so the banner is on the first render
        // rather than appearing when the first poll comes back.
        this.state = {
            maintenance: AppContext.get().getClusterSettingsService().getMaintenance(),
            navOpen: false,
            splitPanelOpen: false
        }
    }

    private shownRow?: Element | null

    // a row picked with the detail panel open stays in view above the panel, not under it
    componentDidUpdate() {
        if (this.context || !this.props.splitPanel || !(this.props.splitPanelOpen ?? this.state.splitPanelOpen)) {
            this.shownRow = null
            return
        }
        const row = this.shell.current?.querySelector<HTMLElement>('.ui-table__row--selected')
        if (!row || row === this.shownRow) return
        this.shownRow = row
        requestAnimationFrame(() => {
            const split = this.shell.current?.querySelector<HTMLElement>('.idea-shell__split')
            if (!split || window.matchMedia?.('(max-width: 640px)').matches) return
            row.style.scrollMarginBottom = `${split.offsetHeight + 8}px`
            row.scrollIntoView?.({block: 'nearest'})
        })
    }

    componentDidMount() {

        if (this.context) return
        this.mounted = true

        Utils.hideLoadingAnimation()

        this.props.onPageChange({
            pageId: this.pageId()
        })

        this.refreshMaintenance()
        this.maintenancePoll = setInterval(this.refreshMaintenance, MAINTENANCE_POLL_INTERVAL_MS)

        // sticky table heads sit under the header, whose height changes when it wraps on a tablet
        const header = this.shell.current?.querySelector<HTMLElement>('.idea-header')
        if (header && typeof ResizeObserver !== 'undefined') {
            this.headerObserver = new ResizeObserver(() => {
                this.shell.current?.style.setProperty('--ui-table-sticky-top', `${header.offsetHeight}px`)
                // toasts live outside the shell: they read the header's full height from the root
                document.documentElement.style.setProperty('--idea-header-total', `${header.offsetHeight}px`)
            })
            this.headerObserver.observe(header)
        }
    }

    componentWillUnmount() {
        this.headerObserver?.disconnect()
        this.mounted = false
        if (this.maintenancePoll) {
            clearInterval(this.maintenancePoll)
        }
    }

    refreshMaintenance = () => {
        AppContext.get().getClusterSettingsService().fetchMaintenance().then(maintenance => {
            if (this.mounted) {
                this.setState({maintenance: maintenance})
            }
        })
    }

    // Help links by the task a route belongs to, else by the route's own page id.
    pageId(): string {
        return resolveTask(this.props.location.pathname, this.props.location.search)?.task.id ?? this.props.ideaPageId
    }

    buildBreadCrumbs() {
        let items = this.props.breadcrumbItems
        const resolved = resolveTask(this.props.location.pathname, this.props.location.search)
        if (resolved) {
            const first = tabViews(resolved.task, AppContext.get())[0]
            const leaf = items?.[items.length - 1]
            items = [{text: resolved.task.title, href: `#${first?.path ?? resolved.view.path}`}]
            if (resolved.task.views.length > 1 && resolved.task.id !== 'settings') items.push({text: resolved.view.label, href: `#${resolved.view.path}`})
            // a detail page adds its own crumb; so does the reports page, whose title the administrator names
            const named = resolved.task.id === 'reports' && leaf && leaf.text !== resolved.task.title
            if (leaf && (named || this.props.location.pathname !== resolved.view.path.split('?')[0])) items.push(leaf)
        }
        // one crumb only repeats the page title below it
        if (!items || items.length < 2) {
            return null
        }
        const last = items.length - 1
        // task, then the tab you are on: the tabs below already say both, so a phone drops this trail
        const tabbed = !!resolved && items.length === 2 && this.props.location.pathname === resolved.view.path.split('?')[0]
        return <nav className={cx('idea-crumbs', tabbed && 'idea-crumbs--tabbed')} aria-label="Breadcrumbs">
            <ol>
                {items.map((item, index) => <li key={`${index}:${item.href}`}>
                    {index === last ? <span aria-current="page">{item.text}</span> : <a href={item.href}>{item.text}</a>}
                </li>)}
            </ol>
        </nav>
    }

    // The maintenance notice stays in the page, above whatever the page shows. Page messages go to
    // the app's toast region, or sit here when there is no app root around this layout.
    buildNotifications(inline: boolean) {
        return <Flashbar items={[...maintenanceFlashbarItems(this.state.maintenance), ...(inline ? this.props.flashbarItems : [])]}/>
    }

    buildFooter() {
        return <footer className="idea-footer">
            <span>{AppContext.get().getCopyRightText()}</span>
            <span className="mono">Release v{AppContext.get().releaseVersion()}</span>
        </footer>
    }

    buildSplitPanel() {
        if (!this.props.splitPanel) return null
        const open = this.props.splitPanelOpen ?? this.state.splitPanelOpen
        const size = this.props.splitPanelSize ?? this.state.splitPanelSize
        return <SplitPanelContext.Provider value={{
            open, size,
            onToggle: next => {
                this.setState({splitPanelOpen: next})
                this.props.onSplitPanelToggle?.({detail: {open: next}} as any)
            },
            onResize: next => {
                this.setState({splitPanelSize: next})
                this.props.onSplitPanelResize?.({detail: {size: next}} as any)
            }
        }}>
            <div className={cx("idea-shell__split", open && "idea-shell__split--open")}>{this.props.splitPanel}</div>
        </SplitPanelContext.Provider>
    }

    render() {
        if (this.context) return <>{this.props.header}{this.props.content}</>
        const resolved = resolveTask(this.props.location.pathname, this.props.location.search)
        const views = resolved ? tabViews(resolved.task, AppContext.get()) : []
        const atViewRoot = resolved && this.props.location.pathname === resolved.view.path.split('?')[0]
        // a record under a view (a desktop, a stack) that names itself in an h1 is the page: its name is the title,
        // the breadcrumb carries the section, and the section tabs give way
        const ownH1 = React.isValidElement<{variant?: string}>(this.props.header) && this.props.header.props.variant === 'h1'
        // a create or edit form under a view (a queue, a license, a submission form) is a record too: its title is the h1,
        // so the section title and tabs do not stack above the form's own steps
        const formRecord = !!resolved && !atViewRoot && React.isValidElement(this.props.header) && /\/(create|update)$/.test(this.props.location.pathname)
        const record = !!resolved && !atViewRoot && (ownH1 || formRecord)
        const grouped = resolved && !record && resolved.task.id !== 'settings' && resolved.task.views.filter(view => view.tab !== false).length > 1
        const innerHeader = React.isValidElement<any>(this.props.header) ? React.cloneElement<any>(this.props.header, {variant: 'h2', ...(atViewRoot ? {children: resolved?.view.label} : {})}) : this.props.header
        const content = <>{grouped && innerHeader && <div className="idea-shell__tab-header">{innerHeader}</div>}{this.props.location.state?.retiredDashboard && !this.state.dashboardNoticeDismissed &&
            <div className="idea-shell__notice"><Alert type="info" dismissible onDismiss={() => this.setState({dashboardNoticeDismissed: true})}>The dashboard has moved here, to My jobs. Update your bookmark.</Alert></div>}{this.props.content}</>
        // My jobs reaches Submit job and Write script through its tabs, so its title carries no buttons
        const taskHeader = resolved ? <Header variant="h1"
            description={resolved.task.id === 'manage-jobs' ? 'All users' : undefined}>{resolved.task.title}</Header> : this.props.header
        // Home may pass its own h1 (greeting and actions) as the header, which then shares its row with Help
        const contentHeader = resolved?.task.id === 'home' ? (React.isValidElement(this.props.header) ? this.props.header : null) : record ? (ownH1 ? this.props.header : React.cloneElement<any>(this.props.header as React.ReactElement, {variant: 'h1'})) : resolved && !grouped && React.isValidElement<any>(this.props.header) ? React.cloneElement<any>(this.props.header, resolved.task.id === 'reports' ? {} : {children: resolved.task.title}) : taskHeader
        // On a phone Help moves to the account menu. A page that does not exist has no help topic.
        const helpHref = this.props.ideaPageId === 'not-found' ? undefined : docsUrl(this.pageId())
        const crumbs = this.buildBreadCrumbs()
        // a page part that throws takes down only the page content: the header, navigation and tabs stay usable
        const guarded = (node: React.ReactNode) => <IdeaErrorBoundary resetKey={`${this.props.location.pathname}${this.props.location.search}`} inline>{node}</IdeaErrorBoundary>
        return (
            <div ref={this.shell} className={cx('idea-shell', this.state.navOpen && 'idea-shell--nav-open')}
                 data-content-type={this.props.contentType ?? 'table'}>
                <button type="button" className="idea-skip" onClick={() => this.main.current?.focus()}>Skip to content</button>
                <IdeaNavbar navOpen={this.state.navOpen} navId={NAV_ID} helpHref={helpHref} onNavToggle={() => this.setState({navOpen: !this.state.navOpen})}/>
                <div className="idea-shell__body">
                    <div id={NAV_ID} className="idea-shell__nav">
                        {this.props.navigation ??
                            <IdeaSideNavigation
                                sideNavHeader={this.props.sideNavHeader}
                                sideNavItems={this.props.sideNavItems}
                                onSideNavChange={this.props.onSideNavChange}
                                activePath={this.props.sideNavActivePath}
                                navigate={this.props.navigate}
                                location={this.props.location}
                                params={this.props.params}
                                searchParams={this.props.searchParams}
                                setSearchParams={this.props.setSearchParams}
                            />}
                    </div>
                    <div className="idea-shell__column">
                        <div className="idea-shell__page">
                            {(crumbs || helpHref) && <div className={cx('idea-shell__bar', !crumbs && 'idea-shell__bar--help-only')}>
                                {crumbs}
                                {helpHref && <span className="idea-shell__help">
                                    <Link external href={helpHref} externalIconAriaLabel="(opens the documentation in a new tab)">Help</Link>
                                </span>}
                            </div>}
                            <PageMessagesContext.Consumer>{hosted => this.buildNotifications(!hosted)}</PageMessagesContext.Consumer>
                            {contentHeader && <div className="idea-shell__header">{contentHeader}</div>}
                            <main ref={this.main} tabIndex={-1} className="idea-shell__content">
                                {grouped && views.length ? <><Tabs activeTabId={resolved.view.path}
                                    onChange={event => this.props.navigate(event.detail.activeTabId)}
                                    tabs={views.map(view => ({id: view.path, label: view.label, content: view.path === resolved.view.path ? guarded(content) : null}))}/>
                                    {resolved.view.tab === false && guarded(content)}</>
                                    : guarded(resolved ? content : this.props.content)}
                            </main>
                        </div>
                        {this.buildSplitPanel()}
                        <div className="idea-shell__foot">{this.buildFooter()}</div>
                    </div>
                </div>
            </div>
        )
    }
}

export default withRouter(IdeaAppLayout)
