// Costs: /costs (My costs) and /costs/all (All costs). One page, two tabs; switching keeps the period.
import {useEffect, useSyncExternalStore} from 'react';
import {useLocation, useNavigate} from 'react-router-dom';
import {Alert, Button, Header, StatusIndicator, Tabs} from '../../ui';
import {AppContext} from '../../common';
import IdeaAppLayout, {IdeaAppLayoutProps} from '../../components/app-layout';
import PortalMessage from '../../components/portal-message';
import {withRouter} from '../../navigation/navigation-utils';
import {PERIOD_PARAMS} from './costs-query';
import {MyCostsView} from './my-costs-view';
import {AllCostsView} from './all-costs-view';
import '../reporting/costs.css';
import './costs.css';

export const COSTS_DESCRIPTION = "Billed where AWS has billed it, and marked as an estimate where it hasn't.";

export function CostsContent() {
    const auth = AppContext.get().auth();
    // re-render when the Reporting grant resolves
    useSyncExternalStore(listener => auth.subscribeReporting(listener), () => `${auth.isReportingResolved()}:${auth.isReportingCheckFailed()}:${auth.canReadReporting()}`);
    const location = useLocation();
    const navigate = useNavigate();
    const all = location.pathname.replace(/\/$/, '') === '/costs/all';
    // a link to a panel (#idle, #disks, #orphaned): scroll to it once the view has drawn it
    useEffect(() => {
        const id = location.hash.slice(1);
        if (!id) return;
        let tries = 0;
        const timer = setInterval(() => {
            const target = document.getElementById(id);
            if (target || ++tries > 40) clearInterval(timer);
            if (target) {target.scrollIntoView?.({block: 'start'}); target.focus({preventScroll: true});}
        }, 150);
        return () => clearInterval(timer);
    }, [location.hash, location.search]);
    const canAll = auth.isReportingResolved() && auth.canReadReporting();
    const periodOnly = () => {
        const query = new URLSearchParams(location.search), next = new URLSearchParams();
        PERIOD_PARAMS.forEach(key => query.get(key) && next.set(key, query.get(key)!));
        return next.toString();
    };
    const tabs = canAll ? <Tabs ariaLabel="Costs" activeTabId={all ? 'all' : 'mine'} tabs={[{id: 'mine', label: 'My costs'}, {id: 'all', label: 'All costs'}]}
        onChange={({detail}) => navigate({pathname: detail.activeTabId === 'all' ? '/costs/all' : '/costs', search: periodOnly()})}/> : null;
    let body;
    if (!all) body = <MyCostsView/>;
    else if (!auth.isReportingResolved()) body = <StatusIndicator type="loading">Checking access</StatusIndicator>;
    else if (auth.isReportingCheckFailed()) body = <Alert type="error" action={<Button onClick={() => window.location.reload()}>Reload page</Button>}>We couldn't check your access to reports. Reload the page to try again.</Alert>;
    else if (!auth.canReadReporting()) body = <PortalMessage type="warning" header="All costs is for administrators and the Reporting group"
        action={<Button href={`#/costs${periodOnly() ? `?${periodOnly()}` : ''}`}>Go to My costs</Button>}>Your own costs are in My costs.</PortalMessage>;
    else body = <AllCostsView/>;
    return <div className="costs-page costs-area">{tabs}{body}</div>;
}

function Costs(props: IdeaAppLayoutProps) {
    return <IdeaAppLayout {...props} contentType="default" header={<Header variant="h1" description={COSTS_DESCRIPTION}>Costs</Header>} content={<CostsContent/>}/>;
}

export default withRouter(Costs);
