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

import React, {Component} from 'react';
import './App.css';
import {IdeaAuthChallenge, IdeaAuthConfirmForgotPassword, IdeaAuthenticatedRoute, IdeaAuthForgotPassword, IdeaAuthLogin} from "./pages/auth";
import Costs from "./pages/costs/costs-page";
import {AppContext} from "./common";
import PortalMessage from "./components/portal-message";
import IdeaAppLayout from "./components/app-layout";
import NotFound from "./components/not-found/not-found";
import Users from "./pages/user-management/users";
import Groups from "./pages/user-management/groups";
import Queues from "./pages/hpc/queues";
import {ActiveJobs, CompletedJobs, AdminActiveJobs, AdminCompletedJobs} from "./pages/hpc/jobs";
import HpcApplications from "./pages/hpc/hpc-applications";
import HpcUpdateQueueProfile from "./pages/hpc/update-queue-profile";
import SocaFileBrowser from "./pages/home/file-browser";
import VirtualDesktopDashboard from "./pages/virtual-desktops/virtual-desktop-dashboard";
import VirtualDesktopSessions from "./pages/virtual-desktops/virtual-desktop-sessions";
import VirtualDesktopSoftwareStacks from "./pages/virtual-desktops/virtual-desktop-software-stacks";
import MyVirtualDesktopSessions from "./pages/virtual-desktops/my-virtual-desktop-sessions";
import VirtualDesktopSessionDetail from "./pages/virtual-desktops/virtual-desktop-session-detail";
import VirtualDesktopDebug from "./pages/virtual-desktops/virtual-desktop-debug";
import {Navigate} from "react-router-dom";
import UpdateHpcApplication from "./pages/hpc/update-hpc-application";
import SubmitJob from "./pages/hpc/submit-job";
import AccountSettings from "./pages/account/account-settings";
import {ShellDock, TerminalRedirect, terminalEnabled} from "./pages/home/terminal";
import {shellStore} from "./pages/home/terminal/shell-store";
import {fileActivityStore} from "./service/file-activity-store";
import SSHAccess from "./pages/home/ssh-access";
import HomeCockpit from "./pages/home/home";
import CustomDashboard from "./pages/home/custom-dashboard";
import PortalSettings from "./pages/cluster-admin/portal-settings";
import HpcNodes from "./pages/hpc/hpc-nodes";
import {ServicesPage} from "./pages/cluster-admin/services-page";
import ReconciliationRuns from "./pages/cluster-admin/reconciliation-runs";
import ScratchCleanup from "./pages/hpc/scratch-cleanup";
import ClusterStatus from "./pages/cluster-admin/cluster-status";
import ClusterSetup from "./pages/cluster-admin/cluster-setup";
import Projects from "./pages/cluster-admin/projects";
import {Alert, Button, StatusIndicator, Toasts, toast} from "./ui"
import type {FlashbarProps, NonCancelableCustomEvent} from "./ui"
import type {SideNavigationProps} from "./components/side-navigation";
import {PageMessagesContext} from "./components/app-layout/shell-context";
import HpcLicenses from "./pages/hpc/hpc-licenses";
import HpcCustomAmis from "./pages/hpc/hpc-custom-amis";
import UpdateHpcLicense from "./pages/hpc/update-hpc-license";
import VirtualDesktopPermissionProfiles from "./pages/virtual-desktops/virtual-desktop-permission-profiles";
import VirtualDesktopPermissionProfileDetail from "./pages/virtual-desktops/virtual-desktop-permission-profile-detail";
import MySharedVirtualDesktopSessions from "./pages/virtual-desktops/my-shared-virtual-desktop-sessions";
import VirtualDesktopSoftwareStackDetail from "./pages/virtual-desktops/virtual-desktop-software-stack-detail";
import {IdeaSideNavHeader, IdeaSideNavItems} from "./navigation/side-nav-items";
import IdeaErrorBoundary from './components/error-boundary';
import {IdeaAppNavigationProps, withRouter} from './navigation/navigation-utils';
import {Routes, Route} from "react-router-dom";
import IdeaLogTail from "./pages/home/log-tail";
import Utils from './common/utils';
import {hasAccess, legacyRoute} from './navigation/task-navigation';
import {LandingPage} from './navigation/landing-page';
import ScriptWorkbench from "./pages/hpc/script-workbench";

// the design kit's gallery, in dev builds only
const UiGallery = import.meta.env.DEV ? React.lazy(() => import('./ui/gallery')) : null

export interface IdeaWebPortalAppProps extends IdeaAppNavigationProps {
}

export interface IdeaWebPortalAppState {
    startupFailed: boolean
    sideNavHeader: SideNavigationProps.Header
    sideNavItems: SideNavigationProps.Item[]
    isLoggedIn: boolean
    isInitialized: boolean
    flashbarItems: FlashbarProps.MessageDefinition[]
}

export interface OnPageChangeEvent {
    pageId: string
}

// What a page hands onFlashbarChange. Only the handler signatures differ from the kit's item, and
// onFlashbarChange replaces onDismiss anyway.
export type PageMessage = Omit<FlashbarProps.MessageDefinition, 'onDismiss' | 'onButtonClick' | 'buttonText'> & {
    onDismiss?: (event: any) => void
    onButtonClick?: (event: any) => void
    buttonText?: React.ReactNode
}

export interface OnFlashbarChangeEvent {
    items: PageMessage[]
    append?: boolean
}

class IdeaWebPortalApp extends Component<IdeaWebPortalAppProps, IdeaWebPortalAppState> {

    constructor(props: IdeaWebPortalAppProps) {
        super(props);
        this.state = {
            isLoggedIn: false,
            isInitialized: false,
            sideNavHeader: {
                text: '...',
                href: '#/'
            },
            sideNavItems: [],
            flashbarItems: [],
            startupFailed: false
        }
    }

    private unsubscribeReporting?: () => void
    private serviceFocus?: MutationObserver

    componentDidUpdate(previous: IdeaWebPortalAppProps, previousState: IdeaWebPortalAppState) {
        if (previous.location.pathname === this.props.location.pathname && previous.location.search === this.props.location.search && previousState.isInitialized === this.state.isInitialized) return;
        this.serviceFocus?.disconnect();
        if (this.props.location.pathname !== '/cluster/services') return;
        const group = this.props.searchParams.get('group');
        const title = ({desktop: 'Desktop services', jobs: 'Job service', 'control-plane': 'Control plane'} as Record<string, string>)[group ?? ''];
        if (!title) return;
        const focus = () => {
            const heading = Array.from(document.querySelectorAll('h2')).find(node => node.textContent === title);
            if (!heading) return;
            // 'nearest' scrolls only when the group is out of view: 'start' pulled a group already on screen to the
            // top and slid the app header off the page (the old /soca/settings?tab=general links)
            // the whole marked panel, not only its heading, so a panel at the bottom does not land with just its title showing
            heading.tabIndex = -1; (heading.closest('.admin-target') ?? heading).scrollIntoView?.({block: 'nearest'}); heading.focus({preventScroll: true});
            this.serviceFocus?.disconnect();
        };
        this.serviceFocus = new MutationObserver(focus);
        this.serviceFocus.observe(document.body, {childList: true, subtree: true});
        focus();
    }

    componentWillUnmount() {
        this.unsubscribeReporting?.()
        this.serviceFocus?.disconnect()
    }

    componentDidMount() {
        AppContext.setOnRoute(this.onRoute)
        const context = AppContext.get()
        this.unsubscribeReporting = context.auth().subscribeReporting(() => {
            // Claims change on every refresh; a different user must not inherit open terminals or file activity.
            shellStore.setOwner(context.auth().getUsername())
            fileActivityStore.setOwner(context.auth().getUsername())
            this.setState({
                sideNavHeader: IdeaSideNavHeader(context),
                sideNavItems: IdeaSideNavItems(context)
            })
        })
        context.auth().isLoggedIn().then(loginStatus => {

            const init = () => {
                this.setState({
                    isInitialized: true,
                    isLoggedIn: loginStatus,
                    sideNavHeader: IdeaSideNavHeader(context),
                    sideNavItems: IdeaSideNavItems(context)
                })
                context.setHooks(this.onLogin, this.onLogout)
            }

            if (loginStatus) {
                context.getClusterSettingsService().initialize().then(loaded => {
                    this.setState({startupFailed: this.modulesMissing(loaded)})
                    init()
                })
            } else {
                init()
            }
        }).catch(error => {
            console.error(error)
            this.setState({
                isInitialized: true,
                isLoggedIn: false
            })
        })
    }

    // Without the module list every page would claim the person has no access.
    private modulesMissing(loaded: boolean): boolean {
        return loaded === false && !AppContext.get().getClusterSettingsService().clusterModules?.length
    }

    onLogin = (): Promise<boolean> => {
        return new Promise((resolve, reject) => {
            const context = AppContext.get()
            // A new sign-in never restores an earlier session's terminals or file activity.
            shellStore.endSession()
            shellStore.setOwner(context.auth().getUsername())
            fileActivityStore.endSession()
            fileActivityStore.setOwner(context.auth().getUsername())
            context.getClusterSettingsService().initialize().then(loaded => {
                this.setState({
                    isLoggedIn: true,
                    startupFailed: this.modulesMissing(loaded),
                    sideNavHeader: IdeaSideNavHeader(context),
                    sideNavItems: IdeaSideNavItems(context)
                }, () => {
                    resolve(true)
                })
            }).catch(error => {
                console.error(error)
                reject(false)
            })
        })
    }

    onLogout = (): Promise<boolean> => {
        // Every session end reaches this hook: sign-out, expiry, refresh failure and expired-token API responses.
        shellStore.endSession()
        fileActivityStore.endSession()
        AppContext.get().getClusterSettingsService().reset()
        return new Promise((resolve, _) => {
            // nothing the previous person was shown stays on screen for the next one
            toast.dismiss()
            this.setState({
                isLoggedIn: false,
                startupFailed: false,
                flashbarItems: []
            }, () => {
                // the sign-in pages keep the theme this browser chose
                resolve(true)
            })
        })
    }

    onRoute = (path: string) => {
        this.props.navigate(path)
    }

    onSideNavChange = (event: NonCancelableCustomEvent<SideNavigationProps.ChangeDetail>) => {
        const items = this.state.sideNavItems
        items.forEach((item) => {
            if (item.type === 'section') {
                if (item.text === event.detail.item.text) {
                    item.defaultExpanded = event.detail.expanded
                }
            }
        })
        this.setState({
            sideNavItems: [...items]
        })
    }

    onPageChange = (event: OnPageChangeEvent) => {
        if (this.state.flashbarItems.length > 0) {
            this.setState({
                flashbarItems: []
            })
        }
    }

    onFlashbarChange = (event: OnFlashbarChangeEvent) => {
        let items: FlashbarProps.MessageDefinition[] = []
        if (typeof event.append !== 'undefined' && event.append) {
            this.state.flashbarItems.forEach(item => {
                items.push(item)
            })
        }
        event.items.forEach((item, index) => {
            item.id = Utils.getUUID()
            if (item.dismissible) {
                // create a closure to retain the index
                const dismiss = (id: string) => {
                    return () => {
                        let updatedItems = [...this.state.flashbarItems]
                        updatedItems = updatedItems.filter(item => item.id !== id)
                        this.setState({
                            flashbarItems: updatedItems
                        })
                    }
                }
                item.onDismiss = dismiss(item.id!)
            }
            items.push(item as FlashbarProps.MessageDefinition)
        })
        this.setState({
            flashbarItems: items
        })
    }

    render() {
        // The dock sits beside the routes so terminals stay open while navigating.
        return <PageMessagesContext.Provider value={true}>
            <IdeaErrorBoundary resetKey={this.props.location.pathname}>{this.renderPage()}</IdeaErrorBoundary>
            {this.state.isInitialized && this.state.isLoggedIn && terminalEnabled() && <ShellDock client={AppContext.get().client().terminal()}/>}
            {/* page messages (cleared on page change) and imperative toasts share the one top-right region */}
            <Toasts items={this.state.flashbarItems}/>
        </PageMessagesContext.Provider>
    }

    renderPage() {
        if (this.state.isInitialized && this.state.isLoggedIn && this.state.startupFailed) {
            return <PortalMessage type="error" header="The portal could not load"
                                  action={<Button variant="primary" onClick={() => window.location.reload()}>Reload page</Button>}>
                The portal could not load its settings. Reload the page. If this keeps happening, contact your administrator.
            </PortalMessage>
        }
        // not a portal route: dev builds only, so it is in neither ROUTE_PATTERNS nor the server's route list
        if (UiGallery && this.props.location.pathname === '/ui-gallery') return <React.Suspense fallback={null}><UiGallery/></React.Suspense>
        const view = this.props.searchParams.get('view')
        const AdminJobs = view === 'nodes' ? HpcNodes : AdminActiveJobs
        const redirected = legacyRoute(this.props.location.pathname, this.props.location.search, AppContext.get());
        const costs = /\/settings\/(cost-collection|costs)\/?$/.test(this.props.location.pathname) || (this.props.location.pathname === '/cluster/status' && this.props.searchParams.get('operation') === 'backfill-history');
        if (this.state.isInitialized && costs && !hasAccess(AppContext.get(), 'cluster-admin') && !hasAccess(AppContext.get(), 'jobs-admin')) return <IdeaAuthenticatedRoute isLoggedIn={this.state.isLoggedIn}><PortalMessage type="warning" header="You do not have access to this page" action={<Button href="#/">Go to home</Button>}>Costs settings need cluster or jobs administrator access.</PortalMessage></IdeaAuthenticatedRoute>;
        if (this.state.isInitialized && redirected) return <IdeaAuthenticatedRoute isLoggedIn={this.state.isLoggedIn}><Navigate to={redirected} replace/></IdeaAuthenticatedRoute>;

        return (this.state.isInitialized &&
            <Routes>
                {/* My costs and All costs; All costs checks its own grant, which has three states */}
                <Route path="/costs/*" element={
                    <IdeaAuthenticatedRoute isLoggedIn={this.state.isLoggedIn}>
                        <Costs
                            ideaPageId="costs"
                            onPageChange={this.onPageChange}
                            sideNavItems={this.state.sideNavItems}
                            sideNavHeader={this.state.sideNavHeader}
                            onSideNavChange={this.onSideNavChange}
                            onFlashbarChange={this.onFlashbarChange}
                            flashbarItems={this.state.flashbarItems}
                        />
                    </IdeaAuthenticatedRoute>
                }/>
                {/*authentication pages*/}
                <Route path="/auth/login" element={
                    <IdeaAuthenticatedRoute path="/auth/login" isLoggedIn={this.state.isLoggedIn}>
                        <IdeaAuthLogin/>
                    </IdeaAuthenticatedRoute>
                }/>
                <Route path="/auth/administrator" element={
                    <IdeaAuthenticatedRoute path="/auth/administrator" isLoggedIn={this.state.isLoggedIn}>
                        <IdeaAuthLogin administrator={true}/>
                    </IdeaAuthenticatedRoute>
                }/>
                <Route path="/auth/forgot-password" element={
                    <IdeaAuthenticatedRoute path="/auth/forgot-password" isLoggedIn={this.state.isLoggedIn}>
                        {Utils.isForgotPasswordEnabled() ? <IdeaAuthForgotPassword/> : <Navigate to="/auth/login" replace/>}
                    </IdeaAuthenticatedRoute>
                }/>
                <Route path="/auth/confirm-forgot-password" element={
                    <IdeaAuthenticatedRoute path="/auth/confirm-forgot-password" isLoggedIn={this.state.isLoggedIn}>
                        {Utils.isForgotPasswordEnabled() ? <IdeaAuthConfirmForgotPassword/> : <Navigate to="/auth/login" replace/>}
                    </IdeaAuthenticatedRoute>
                }/>
                <Route path="/auth/challenge" element={
                    <IdeaAuthenticatedRoute isLoggedIn={this.state.isLoggedIn}>
                        <IdeaAuthChallenge/>
                    </IdeaAuthenticatedRoute>
                }/>

                {/*home*/}
                <Route path="/" element={
                    <IdeaAuthenticatedRoute isLoggedIn={this.state.isLoggedIn}>
                        <LandingPage/>
                    </IdeaAuthenticatedRoute>
                }/>

                <Route path="/home" element={
                    <IdeaAuthenticatedRoute isLoggedIn={this.state.isLoggedIn}>
                        <HomeCockpit
                            ideaPageId="home"
                            onPageChange={this.onPageChange}
                            sideNavItems={this.state.sideNavItems}
                            sideNavHeader={this.state.sideNavHeader}
                            onSideNavChange={this.onSideNavChange}
                            onFlashbarChange={this.onFlashbarChange}
                            flashbarItems={this.state.flashbarItems}
                        />
                    </IdeaAuthenticatedRoute>
                }/>

                <Route path="/dashboard" element={
                    <IdeaAuthenticatedRoute isLoggedIn={this.state.isLoggedIn}>
                        <Navigate to={`/home/active-jobs${this.props.location.search}`} replace state={{retiredDashboard: true}}/>
                    </IdeaAuthenticatedRoute>
                }/>

                {/*account settings*/}
                <Route path="/home/account-settings" element={
                    <IdeaAuthenticatedRoute isLoggedIn={this.state.isLoggedIn}>
                        <AccountSettings
                            ideaPageId="account-settings"
                            onPageChange={this.onPageChange}
                            sideNavItems={this.state.sideNavItems}
                            sideNavHeader={this.state.sideNavHeader}
                            onSideNavChange={this.onSideNavChange}
                            onFlashbarChange={this.onFlashbarChange}
                            flashbarItems={this.state.flashbarItems}
                        />
                    </IdeaAuthenticatedRoute>
                }/>

                {/*user home*/}
                <Route path="/home/virtual-desktops" element={
                    <IdeaAuthenticatedRoute isLoggedIn={this.state.isLoggedIn}>
                        <MyVirtualDesktopSessions
                            ideaPageId="my-virtual-desktop-sessions"
                            onPageChange={this.onPageChange}
                            sideNavItems={this.state.sideNavItems}
                            sideNavHeader={this.state.sideNavHeader}
                            onSideNavChange={this.onSideNavChange}
                            onFlashbarChange={this.onFlashbarChange}
                            flashbarItems={this.state.flashbarItems}
                        />
                    </IdeaAuthenticatedRoute>
                }/>
                <Route path="/home/shared-desktops" element={
                    <IdeaAuthenticatedRoute isLoggedIn={this.state.isLoggedIn}>
                        <MySharedVirtualDesktopSessions
                            ideaPageId="my-shared-virtual-desktop-sessions"
                            onPageChange={this.onPageChange}
                            sideNavItems={this.state.sideNavItems}
                            sideNavHeader={this.state.sideNavHeader}
                            onSideNavChange={this.onSideNavChange}
                            onFlashbarChange={this.onFlashbarChange}
                            flashbarItems={this.state.flashbarItems}
                        />
                    </IdeaAuthenticatedRoute>
                }/>
                <Route path="/home/active-jobs" element={
                    <IdeaAuthenticatedRoute isLoggedIn={this.state.isLoggedIn}>
                        <ActiveJobs
                            ideaPageId="active-jobs"
                            onPageChange={this.onPageChange}
                            sideNavItems={this.state.sideNavItems}
                            sideNavHeader={this.state.sideNavHeader}
                            onSideNavChange={this.onSideNavChange}
                            onFlashbarChange={this.onFlashbarChange}
                            flashbarItems={this.state.flashbarItems}
                        />
                    </IdeaAuthenticatedRoute>
                }/>
                <Route path="/home/completed-jobs" element={
                    <IdeaAuthenticatedRoute isLoggedIn={this.state.isLoggedIn}>
                        <CompletedJobs
                            ideaPageId="completed-jobs"
                            onPageChange={this.onPageChange}
                            sideNavItems={this.state.sideNavItems}
                            sideNavHeader={this.state.sideNavHeader}
                            onSideNavChange={this.onSideNavChange}
                            onFlashbarChange={this.onFlashbarChange}
                            flashbarItems={this.state.flashbarItems}
                        />
                    </IdeaAuthenticatedRoute>
                }/>
                <Route path="/home/file-browser" element={
                    <IdeaAuthenticatedRoute isLoggedIn={this.state.isLoggedIn}>
                        <SocaFileBrowser
                            ideaPageId="file-browser"
                            onPageChange={this.onPageChange}
                            sideNavItems={this.state.sideNavItems}
                            sideNavHeader={this.state.sideNavHeader}
                            onSideNavChange={this.onSideNavChange}
                            onFlashbarChange={this.onFlashbarChange}
                            flashbarItems={this.state.flashbarItems}
                        />
                    </IdeaAuthenticatedRoute>
                }/>
                <Route path="/home/file-browser/tail" element={
                    <IdeaAuthenticatedRoute isLoggedIn={this.state.isLoggedIn}>
                        <IdeaLogTail
                            ideaPageId="log-tail"
                            onPageChange={this.onPageChange}
                            sideNavItems={this.state.sideNavItems}
                            sideNavHeader={this.state.sideNavHeader}
                            onSideNavChange={this.onSideNavChange}
                            onFlashbarChange={this.onFlashbarChange}
                            flashbarItems={this.state.flashbarItems}
                        />
                    </IdeaAuthenticatedRoute>
                }/>
                <Route path="/home/terminal" element={
                    <IdeaAuthenticatedRoute isLoggedIn={this.state.isLoggedIn}>
                        <TerminalRedirect client={AppContext.get().client().terminal()}/>
                    </IdeaAuthenticatedRoute>
                }/>
                <Route path="/home/ssh-access" element={
                    <IdeaAuthenticatedRoute isLoggedIn={this.state.isLoggedIn}>
                        <SSHAccess
                            ideaPageId="ssh-access"
                            onPageChange={this.onPageChange}
                            sideNavItems={this.state.sideNavItems}
                            sideNavHeader={this.state.sideNavHeader}
                            onSideNavChange={this.onSideNavChange}
                            onFlashbarChange={this.onFlashbarChange}
                            flashbarItems={this.state.flashbarItems}
                        />
                    </IdeaAuthenticatedRoute>
                }/>
                <Route path="/home/custom-dashboard" element={
                    <IdeaAuthenticatedRoute isLoggedIn={this.state.isLoggedIn}>
                        <CustomDashboard
                            ideaPageId="custom-dashboard"
                            onPageChange={this.onPageChange}
                            sideNavItems={this.state.sideNavItems}
                            sideNavHeader={this.state.sideNavHeader}
                            onSideNavChange={this.onSideNavChange}
                            onFlashbarChange={this.onFlashbarChange}
                            flashbarItems={this.state.flashbarItems}
                        />
                    </IdeaAuthenticatedRoute>
                }/>

                {/*hpc management pages*/}

                <Route path="/soca/completed-jobs" element={
                    <IdeaAuthenticatedRoute isLoggedIn={this.state.isLoggedIn}>
                        <AdminCompletedJobs
                            ideaPageId="completed-jobs"
                            onPageChange={this.onPageChange}
                            sideNavItems={this.state.sideNavItems}
                            sideNavHeader={this.state.sideNavHeader}
                            onSideNavChange={this.onSideNavChange}
                            onFlashbarChange={this.onFlashbarChange}
                            flashbarItems={this.state.flashbarItems}
                        />
                    </IdeaAuthenticatedRoute>
                }/>
                <Route path="/soca/active-jobs" element={
                    <IdeaAuthenticatedRoute isLoggedIn={this.state.isLoggedIn}>
                        <AdminJobs
                            ideaPageId="active-jobs"
                            onPageChange={this.onPageChange}
                            sideNavItems={this.state.sideNavItems}
                            sideNavHeader={this.state.sideNavHeader}
                            onSideNavChange={this.onSideNavChange}
                            onFlashbarChange={this.onFlashbarChange}
                            flashbarItems={this.state.flashbarItems}
                        />
                    </IdeaAuthenticatedRoute>
                }/>
                <Route path="/soca/applications/create" element={
                    <IdeaAuthenticatedRoute isLoggedIn={this.state.isLoggedIn}>
                        <UpdateHpcApplication
                            ideaPageId="create-hpc-application"
                            onPageChange={this.onPageChange}
                            sideNavItems={this.state.sideNavItems}
                            sideNavHeader={this.state.sideNavHeader}
                            onSideNavChange={this.onSideNavChange}
                            onFlashbarChange={this.onFlashbarChange}
                            flashbarItems={this.state.flashbarItems}
                        />
                    </IdeaAuthenticatedRoute>
                }/>
                <Route path="/soca/applications/update" element={
                    <IdeaAuthenticatedRoute isLoggedIn={this.state.isLoggedIn}>
                        <UpdateHpcApplication
                            ideaPageId="update-hpc-application"
                            onPageChange={this.onPageChange}
                            sideNavItems={this.state.sideNavItems}
                            sideNavHeader={this.state.sideNavHeader}
                            onSideNavChange={this.onSideNavChange}
                            onFlashbarChange={this.onFlashbarChange}
                            flashbarItems={this.state.flashbarItems}
                        />
                    </IdeaAuthenticatedRoute>
                }/>
                <Route path="/soca/applications" element={
                    <IdeaAuthenticatedRoute isLoggedIn={this.state.isLoggedIn}>
                        <HpcApplications
                            ideaPageId="hpc-applications"
                            onPageChange={this.onPageChange}
                            sideNavItems={this.state.sideNavItems}
                            sideNavHeader={this.state.sideNavHeader}
                            onSideNavChange={this.onSideNavChange}
                            onFlashbarChange={this.onFlashbarChange}
                            flashbarItems={this.state.flashbarItems}
                        />
                    </IdeaAuthenticatedRoute>
                }/>
                <Route path="/soca/queues/create" element={
                    <IdeaAuthenticatedRoute isLoggedIn={this.state.isLoggedIn}>
                        <HpcUpdateQueueProfile
                            ideaPageId="create-queue-profile"
                            onPageChange={this.onPageChange}
                            sideNavItems={this.state.sideNavItems}
                            sideNavHeader={this.state.sideNavHeader}
                            onSideNavChange={this.onSideNavChange}
                            onFlashbarChange={this.onFlashbarChange}
                            flashbarItems={this.state.flashbarItems}
                        />
                    </IdeaAuthenticatedRoute>
                }/>
                <Route path="/soca/queues/update" element={
                    <IdeaAuthenticatedRoute isLoggedIn={this.state.isLoggedIn}>
                        <HpcUpdateQueueProfile
                            ideaPageId="update-queue-profile"
                            onPageChange={this.onPageChange}
                            sideNavItems={this.state.sideNavItems}
                            sideNavHeader={this.state.sideNavHeader}
                            onSideNavChange={this.onSideNavChange}
                            onFlashbarChange={this.onFlashbarChange}
                            flashbarItems={this.state.flashbarItems}
                        />
                    </IdeaAuthenticatedRoute>
                }/>
                <Route path="/soca/queues" element={
                    <IdeaAuthenticatedRoute isLoggedIn={this.state.isLoggedIn}>
                        <Queues
                            ideaPageId="queue-profiles"
                            onPageChange={this.onPageChange}
                            sideNavItems={this.state.sideNavItems}
                            sideNavHeader={this.state.sideNavHeader}
                            onSideNavChange={this.onSideNavChange}
                            onFlashbarChange={this.onFlashbarChange}
                            flashbarItems={this.state.flashbarItems}
                        />
                    </IdeaAuthenticatedRoute>
                }/>
                <Route path="/soca/jobs/submit-job" element={
                    <IdeaAuthenticatedRoute isLoggedIn={this.state.isLoggedIn}>
                        <SubmitJob
                            ideaPageId="submit-job"
                            onPageChange={this.onPageChange}
                            sideNavItems={this.state.sideNavItems}
                            sideNavHeader={this.state.sideNavHeader}
                            onSideNavChange={this.onSideNavChange}
                            onFlashbarChange={this.onFlashbarChange}
                            flashbarItems={this.state.flashbarItems}
                        />
                    </IdeaAuthenticatedRoute>
                }/>
                <Route path="/soca/licenses/create" element={
                    <IdeaAuthenticatedRoute isLoggedIn={this.state.isLoggedIn}>
                        <UpdateHpcLicense
                            ideaPageId="hpc-license-create"
                            onPageChange={this.onPageChange}
                            sideNavItems={this.state.sideNavItems}
                            sideNavHeader={this.state.sideNavHeader}
                            onSideNavChange={this.onSideNavChange}
                            onFlashbarChange={this.onFlashbarChange}
                            flashbarItems={this.state.flashbarItems}
                        />
                    </IdeaAuthenticatedRoute>
                }/>
                <Route path="/soca/licenses/update" element={
                    <IdeaAuthenticatedRoute isLoggedIn={this.state.isLoggedIn}>
                        <UpdateHpcLicense
                            ideaPageId="hpc-license-update"
                            onPageChange={this.onPageChange}
                            sideNavItems={this.state.sideNavItems}
                            sideNavHeader={this.state.sideNavHeader}
                            onSideNavChange={this.onSideNavChange}
                            onFlashbarChange={this.onFlashbarChange}
                            flashbarItems={this.state.flashbarItems}
                        />
                    </IdeaAuthenticatedRoute>
                }/>
                <Route path="/soca/licenses" element={
                    <IdeaAuthenticatedRoute isLoggedIn={this.state.isLoggedIn}>
                        <HpcLicenses
                            ideaPageId="hpc-licenses"
                            onPageChange={this.onPageChange}
                            sideNavItems={this.state.sideNavItems}
                            sideNavHeader={this.state.sideNavHeader}
                            onSideNavChange={this.onSideNavChange}
                            onFlashbarChange={this.onFlashbarChange}
                            flashbarItems={this.state.flashbarItems}
                        />
                    </IdeaAuthenticatedRoute>
                }/>
                <Route path="/soca/custom-amis" element={
                    <IdeaAuthenticatedRoute isLoggedIn={this.state.isLoggedIn}>
                        <HpcCustomAmis
                            ideaPageId="hpc-custom-amis"
                            onPageChange={this.onPageChange}
                            sideNavItems={this.state.sideNavItems}
                            sideNavHeader={this.state.sideNavHeader}
                            onSideNavChange={this.onSideNavChange}
                            onFlashbarChange={this.onFlashbarChange}
                            flashbarItems={this.state.flashbarItems}
                        />
                    </IdeaAuthenticatedRoute>
                }/>
                <Route path="/soca/settings/*" element={
                    <IdeaAuthenticatedRoute isLoggedIn={this.state.isLoggedIn}>
                        <PortalSettings
                            ideaPageId="hpc-settings"
                            onPageChange={this.onPageChange}
                            sideNavItems={this.state.sideNavItems}
                            sideNavHeader={this.state.sideNavHeader}
                            onSideNavChange={this.onSideNavChange}
                            onFlashbarChange={this.onFlashbarChange}
                            flashbarItems={this.state.flashbarItems}
                        />
                    </IdeaAuthenticatedRoute>
                }/>

                {/*virtual desktop*/}
                <Route path="/virtual-desktop/dashboard" element={
                    <IdeaAuthenticatedRoute isLoggedIn={this.state.isLoggedIn}>
                        <VirtualDesktopDashboard
                            ideaPageId="virtual-desktop-dashboard"
                            onPageChange={this.onPageChange}
                            sideNavItems={this.state.sideNavItems}
                            sideNavHeader={this.state.sideNavHeader}
                            onSideNavChange={this.onSideNavChange}
                            onFlashbarChange={this.onFlashbarChange}
                            flashbarItems={this.state.flashbarItems}
                        />
                    </IdeaAuthenticatedRoute>
                }/>
                <Route path="/virtual-desktop/sessions/:idea_session_id" element={
                    <IdeaAuthenticatedRoute isLoggedIn={this.state.isLoggedIn}>
                        <VirtualDesktopSessionDetail
                            ideaPageId="virtual-desktop-session-detail"
                            onPageChange={this.onPageChange}
                            sideNavItems={this.state.sideNavItems}
                            sideNavHeader={this.state.sideNavHeader}
                            onSideNavChange={this.onSideNavChange}
                            onFlashbarChange={this.onFlashbarChange}
                            flashbarItems={this.state.flashbarItems}
                        />
                    </IdeaAuthenticatedRoute>
                }/>
                <Route path="/virtual-desktop/sessions" element={
                    <IdeaAuthenticatedRoute isLoggedIn={this.state.isLoggedIn}>
                        <VirtualDesktopSessions
                            ideaPageId="virtual-desktop-sessions"
                            onPageChange={this.onPageChange}
                            sideNavItems={this.state.sideNavItems}
                            sideNavHeader={this.state.sideNavHeader}
                            onSideNavChange={this.onSideNavChange}
                            onFlashbarChange={this.onFlashbarChange}
                            flashbarItems={this.state.flashbarItems}
                        />
                    </IdeaAuthenticatedRoute>
                }/>
                <Route path="/virtual-desktop/software-stacks" element={
                    <IdeaAuthenticatedRoute isLoggedIn={this.state.isLoggedIn}>
                        <VirtualDesktopSoftwareStacks
                            ideaPageId="virtual-desktop-software-stacks"
                            onPageChange={this.onPageChange}
                            sideNavItems={this.state.sideNavItems}
                            sideNavHeader={this.state.sideNavHeader}
                            onSideNavChange={this.onSideNavChange}
                            onFlashbarChange={this.onFlashbarChange}
                            flashbarItems={this.state.flashbarItems}
                        />
                    </IdeaAuthenticatedRoute>
                }/>
                <Route path="/virtual-desktop/software-stacks/:software_stack_id" element={
                    <IdeaAuthenticatedRoute isLoggedIn={this.state.isLoggedIn}>
                        <VirtualDesktopSoftwareStackDetail
                            ideaPageId="virtual-desktop-software-stack-detail"
                            onPageChange={this.onPageChange}
                            sideNavItems={this.state.sideNavItems}
                            sideNavHeader={this.state.sideNavHeader}
                            onSideNavChange={this.onSideNavChange}
                            onFlashbarChange={this.onFlashbarChange}
                            flashbarItems={this.state.flashbarItems}
                        />
                    </IdeaAuthenticatedRoute>
                }/>
                <Route path="/virtual-desktop/settings/*" element={
                    <IdeaAuthenticatedRoute isLoggedIn={this.state.isLoggedIn}>
                        <PortalSettings
                            ideaPageId="virtual-desktop-settings"
                            onPageChange={this.onPageChange}
                            sideNavItems={this.state.sideNavItems}
                            sideNavHeader={this.state.sideNavHeader}
                            onSideNavChange={this.onSideNavChange}
                            onFlashbarChange={this.onFlashbarChange}
                            flashbarItems={this.state.flashbarItems}
                        />
                    </IdeaAuthenticatedRoute>
                }/>
                <Route path="/virtual-desktop/debug" element={
                    <IdeaAuthenticatedRoute isLoggedIn={this.state.isLoggedIn}>
                        <VirtualDesktopDebug
                            ideaPageId="virtual-desktop-debug"
                            onPageChange={this.onPageChange}
                            sideNavItems={this.state.sideNavItems}
                            sideNavHeader={this.state.sideNavHeader}
                            onSideNavChange={this.onSideNavChange}
                            onFlashbarChange={this.onFlashbarChange}
                            flashbarItems={this.state.flashbarItems}
                        />
                    </IdeaAuthenticatedRoute>
                }/>
                <Route path="/virtual-desktop/permission-profiles/:profile_id" element={
                    <IdeaAuthenticatedRoute isLoggedIn={this.state.isLoggedIn}>
                        <VirtualDesktopPermissionProfileDetail
                            ideaPageId="virtual-desktop-permission-profile-detail"
                            onPageChange={this.onPageChange}
                            sideNavItems={this.state.sideNavItems}
                            sideNavHeader={this.state.sideNavHeader}
                            onSideNavChange={this.onSideNavChange}
                            onFlashbarChange={this.onFlashbarChange}
                            flashbarItems={this.state.flashbarItems}
                        />
                    </IdeaAuthenticatedRoute>
                }/>
                <Route path="/virtual-desktop/permission-profiles" element={
                    <IdeaAuthenticatedRoute isLoggedIn={this.state.isLoggedIn}>
                        <VirtualDesktopPermissionProfiles
                            ideaPageId="virtual-desktop-permission-profiles"
                            onPageChange={this.onPageChange}
                            sideNavItems={this.state.sideNavItems}
                            sideNavHeader={this.state.sideNavHeader}
                            onSideNavChange={this.onSideNavChange}
                            onFlashbarChange={this.onFlashbarChange}
                            flashbarItems={this.state.flashbarItems}
                        />
                    </IdeaAuthenticatedRoute>
                }/>
                {/* cluster*/}
                <Route path="/cluster/projects" element={
                    <IdeaAuthenticatedRoute isLoggedIn={this.state.isLoggedIn}>
                        <Projects
                            ideaPageId="projects"
                            onPageChange={this.onPageChange}
                            sideNavItems={this.state.sideNavItems}
                            sideNavHeader={this.state.sideNavHeader}
                            onSideNavChange={this.onSideNavChange}
                            onFlashbarChange={this.onFlashbarChange}
                            flashbarItems={this.state.flashbarItems}
                        />
                    </IdeaAuthenticatedRoute>
                }/>
                <Route path="/cluster/users" element={
                    <IdeaAuthenticatedRoute isLoggedIn={this.state.isLoggedIn}>
                        <Users
                            ideaPageId="users"
                            onPageChange={this.onPageChange}
                            sideNavItems={this.state.sideNavItems}
                            sideNavHeader={this.state.sideNavHeader}
                            onSideNavChange={this.onSideNavChange}
                            onFlashbarChange={this.onFlashbarChange}
                            flashbarItems={this.state.flashbarItems}
                        />
                    </IdeaAuthenticatedRoute>
                }/>
                <Route path="/cluster/groups" element={
                    <IdeaAuthenticatedRoute isLoggedIn={this.state.isLoggedIn}>
                        <Groups
                            ideaPageId="groups"
                            onPageChange={this.onPageChange}
                            sideNavItems={this.state.sideNavItems}
                            sideNavHeader={this.state.sideNavHeader}
                            onSideNavChange={this.onSideNavChange}
                            onFlashbarChange={this.onFlashbarChange}
                            flashbarItems={this.state.flashbarItems}
                        />
                    </IdeaAuthenticatedRoute>
                }/>
                <Route path="/cluster/services" element={
                    <IdeaAuthenticatedRoute isLoggedIn={this.state.isLoggedIn}>
                        <ServicesPage {...this.props}
                            ideaPageId="services"
                            onPageChange={this.onPageChange}
                            sideNavItems={this.state.sideNavItems}
                            sideNavHeader={this.state.sideNavHeader}
                            onSideNavChange={this.onSideNavChange}
                            onFlashbarChange={this.onFlashbarChange}
                            flashbarItems={this.state.flashbarItems}
                        />
                    </IdeaAuthenticatedRoute>
                }/>
                <Route path="/soca/scratch-cleanup" element={
                    <IdeaAuthenticatedRoute isLoggedIn={this.state.isLoggedIn}>
                        <ScratchCleanup
                            ideaPageId="scratch-cleanup"
                            onPageChange={this.onPageChange}
                            sideNavItems={this.state.sideNavItems}
                            sideNavHeader={this.state.sideNavHeader}
                            onSideNavChange={this.onSideNavChange}
                            onFlashbarChange={this.onFlashbarChange}
                            flashbarItems={this.state.flashbarItems}
                        />
                    </IdeaAuthenticatedRoute>
                }/>
                <Route path="/cluster/reconciliation-runs" element={
                    <IdeaAuthenticatedRoute isLoggedIn={this.state.isLoggedIn}>
                        <ReconciliationRuns
                            ideaPageId="reconciliation-runs"
                            onPageChange={this.onPageChange}
                            sideNavItems={this.state.sideNavItems}
                            sideNavHeader={this.state.sideNavHeader}
                            onSideNavChange={this.onSideNavChange}
                            onFlashbarChange={this.onFlashbarChange}
                            flashbarItems={this.state.flashbarItems}
                        />
                    </IdeaAuthenticatedRoute>
                }/>
                <Route path="/cluster/status" element={
                    <IdeaAuthenticatedRoute isLoggedIn={this.state.isLoggedIn}>
                        <ClusterStatus
                            ideaPageId="cluster-status"
                            onPageChange={this.onPageChange}
                            sideNavItems={this.state.sideNavItems}
                            sideNavHeader={this.state.sideNavHeader}
                            onSideNavChange={this.onSideNavChange}
                            onFlashbarChange={this.onFlashbarChange}
                            flashbarItems={this.state.flashbarItems}
                        />
                    </IdeaAuthenticatedRoute>
                }/>
                <Route path="/cluster/setup" element={
                    <IdeaAuthenticatedRoute isLoggedIn={this.state.isLoggedIn}>
                        <ClusterSetup
                            ideaPageId="cluster-setup"
                            onPageChange={this.onPageChange}
                            sideNavItems={this.state.sideNavItems}
                            sideNavHeader={this.state.sideNavHeader}
                            onSideNavChange={this.onSideNavChange}
                            onFlashbarChange={this.onFlashbarChange}
                            flashbarItems={this.state.flashbarItems}
                        />
                    </IdeaAuthenticatedRoute>
                }/>
                <Route path="/cluster/email-templates" element={
                    <IdeaAuthenticatedRoute isLoggedIn={this.state.isLoggedIn}>
                        <PortalSettings
                            ideaPageId="email-templates"
                            onPageChange={this.onPageChange}
                            sideNavItems={this.state.sideNavItems}
                            sideNavHeader={this.state.sideNavHeader}
                            onSideNavChange={this.onSideNavChange}
                            onFlashbarChange={this.onFlashbarChange}
                            flashbarItems={this.state.flashbarItems}
                        />
                    </IdeaAuthenticatedRoute>
                }/>
                <Route path="/cluster/settings/*" element={
                    <IdeaAuthenticatedRoute isLoggedIn={this.state.isLoggedIn}>
                        <PortalSettings
                            ideaPageId="cluster-settings"
                            onPageChange={this.onPageChange}
                            sideNavItems={this.state.sideNavItems}
                            sideNavHeader={this.state.sideNavHeader}
                            onSideNavChange={this.onSideNavChange}
                            onFlashbarChange={this.onFlashbarChange}
                            flashbarItems={this.state.flashbarItems}
                        />
                    </IdeaAuthenticatedRoute>
                }/>
                <Route path="/home/script-workbench" element={
                    <IdeaAuthenticatedRoute isLoggedIn={this.state.isLoggedIn}>
                        <ScriptWorkbench
                            ideaPageId="script-workbench"
                            onPageChange={this.onPageChange}
                            sideNavItems={this.state.sideNavItems}
                            sideNavHeader={this.state.sideNavHeader}
                            onSideNavChange={this.onSideNavChange}
                            onFlashbarChange={this.onFlashbarChange}
                            flashbarItems={this.state.flashbarItems}
                        />
                    </IdeaAuthenticatedRoute>
                }/>
                <Route path="*" element={
                    <IdeaAuthenticatedRoute isLoggedIn={this.state.isLoggedIn}>
                        <IdeaAppLayout
                            ideaPageId="not-found"
                            onPageChange={this.onPageChange}
                            sideNavItems={this.state.sideNavItems}
                            sideNavHeader={this.state.sideNavHeader}
                            onSideNavChange={this.onSideNavChange}
                            onFlashbarChange={this.onFlashbarChange}
                            flashbarItems={this.state.flashbarItems}
                            content={<NotFound/>}
                        />
                    </IdeaAuthenticatedRoute>
                }/>
            </Routes>
        )
    }
}


export default withRouter(IdeaWebPortalApp)
