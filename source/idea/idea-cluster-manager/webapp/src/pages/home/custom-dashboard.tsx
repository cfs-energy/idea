import {Component} from "react";

import {Container, EmptyState, Header, Link} from "../../ui";
import {IdeaSideNavigationProps} from "../../components/side-navigation";
import {AppContext} from "../../common";
import IdeaAppLayout, {IdeaAppLayoutProps} from "../../components/app-layout";
import {withRouter} from "../../navigation/navigation-utils";
import {parseDashboardUrl} from "../../service/cluster-settings-service";

export interface CustomDashboardProps extends IdeaAppLayoutProps, IdeaSideNavigationProps {

}

export interface CustomDashboardState {

}

class CustomDashboard extends Component<CustomDashboardProps, CustomDashboardState> {

    render() {

        const clusterSettings = AppContext.get().getClusterSettingsService()
        const enabled = clusterSettings.isCustomDashboardEnabled()
        const title = clusterSettings.getCustomDashboardTitle()
        const dashboardUrl = parseDashboardUrl(clusterSettings.getCustomDashboard().url)

        const buildContent = () => {
            if (!enabled || dashboardUrl == null) {
                return <EmptyState title="No reports dashboard yet">
                    Your administrator can link one here, such as a shared Grafana or QuickSight dashboard. Ask them if you need it.
                </EmptyState>
            }
            // sandbox drops form submission, popups, downloads and top-level navigation.
            // allow-same-origin lets a cross-origin dashboard use its own storage and grants nothing
            // against the portal; on the portal's own origin it would void the sandbox, so it is dropped.
            const sameOrigin = dashboardUrl.origin === window.location.origin
            // Grafana and most dashboards take ?theme=light|dark; one the administrator pinned in the URL stays
            const src = new URL(dashboardUrl.href)
            if (!src.searchParams.has('theme')) src.searchParams.set('theme', AppContext.get().isDarkMode() ? 'dark' : 'light')
            return (
                <Container variant="default" disableContentPaddings={true}>
                    <iframe
                        src={src.href}
                        title={title}
                        sandbox={sameOrigin ? 'allow-scripts' : 'allow-scripts allow-same-origin'}
                        referrerPolicy="no-referrer"
                        style={{
                            border: 'none',
                            display: 'block',
                            // the frame's own colour shows while the dashboard loads
                            background: 'var(--surface-2)',
                            borderRadius: 'var(--radius-panel)',
                            width: '100%',
                            // the page's height under the header and the page title, so the frame ends with the screen
                            height: 'calc(100dvh - var(--idea-header-h, 57px) - 170px)',
                            minHeight: '400px'
                        }}
                    />
                </Container>
            )
        }

        // a dashboard that refuses framing renders an empty frame with no error event,
        // so the page always offers a way to open it directly.
        const buildHeader = () => {
            if (!enabled || dashboardUrl == null) {
                return <Header variant={"h1"}>{title}</Header>
            }
            return (
                <Header
                    variant={"h1"}
                    actions={<Link external={true} href={dashboardUrl.href}>Open in a new tab</Link>}>
                    {title}
                </Header>
            )
        }

        return (
            <IdeaAppLayout
                ideaPageId={this.props.ideaPageId}
                onPageChange={this.props.onPageChange}
                sideNavHeader={this.props.sideNavHeader}
                sideNavItems={this.props.sideNavItems}
                onSideNavChange={this.props.onSideNavChange}
                onFlashbarChange={this.props.onFlashbarChange}
                flashbarItems={this.props.flashbarItems}
                breadcrumbItems={[{text: title, href: ''}]}
                header={buildHeader()}
                contentType={"default"}
                content={buildContent()}/>
        )
    }
}

export default withRouter(CustomDashboard)
