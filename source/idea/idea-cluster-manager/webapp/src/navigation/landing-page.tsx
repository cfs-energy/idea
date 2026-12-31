import React, {useEffect, useState} from 'react';
import {Navigate, useLocation} from 'react-router-dom';
import {AppContext} from '../common';
import {Constants} from '../common/constants';
import {LANDING_PATHS} from './task-navigation';

export function resolveLandingPath(userChoice?: string, clusterChoice?: string, dashboardEnabled = true): string {
    const usable = (choice?: string) => choice === 'reports' && !dashboardEnabled ? undefined : LANDING_PATHS[choice || ''];
    // no choice, or one that cannot be shown: the Home cockpit
    return usable(userChoice) ?? usable(clusterChoice) ?? LANDING_PATHS.home;
}

export const LandingPage: React.FC = () => {
    const [path, setPath] = useState<string | null>(null);
    // passed on, so a redirect through here (the old Terminal page opening the shell) keeps what it asked for
    const {state} = useLocation();
    useEffect(() => {
        const context = AppContext.get();
        Promise.all([
            context.auth().getUser(),
            context.getClusterSettingsService().getModuleSettings(Constants.MODULE_CLUSTER_MANAGER)
        ]).then(([user, settings]) => {
            setPath(resolveLandingPath(user.landing_page, settings?.web_portal?.default_landing_page, context.getClusterSettingsService().isCustomDashboardEnabled()));
        }).catch(() => setPath(LANDING_PATHS.home));
    }, []);
    return path ? <Navigate to={path} replace state={state}/> : null;
};
