import IdeaAppLayout from '../../components/app-layout';
import AccountReconcileSettings from './account-reconcile-settings';

// no page header: the Operations tab already names it, and the card below carries the actions
export default function ReconciliationRuns(props: any) {
    return <IdeaAppLayout
        {...props}
        content={<AccountReconcileSettings active={true} identityProvider={null} mode="runs"/>}/>;
}
