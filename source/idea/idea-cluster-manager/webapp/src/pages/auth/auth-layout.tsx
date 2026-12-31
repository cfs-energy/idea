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
import {Flashbar} from "../../ui";
import {AppContext} from "../../common";
import './auth.css'
import Utils from "../../common/utils";
import AppLogger from "../../common/app-logger";
import {maintenanceFlashbarItems} from "../../service/cluster-settings-service";

export interface AuthLayoutProps {
    loading?: boolean
    content: React.JSX.Element
}

export interface AuthLayoutState {
    ready: boolean
}

class AuthLayout extends Component<AuthLayoutProps, AuthLayoutState> {

    private logger: AppLogger

    constructor(props: AuthLayoutProps) {
        super(props);
        this.state = {
            ready: false
        }
        this.logger = new AppLogger({
            name: 'auth-layout.ts'
        })
        this.logger.debug('AuthLayout component constructed with initial state: ', this.state);
    }

    componentDidMount() {
        this.logger.debug('AuthLayout component mounted. Checking login status.');
        AppContext.get().auth().isLoggedIn().then((status) => {
            this.logger.debug(`Login status received: ${status}`);
            // Pending SSO redirects do not settle; false means the login page should be shown.
            this.logger.debug('Setting state to ready.');
            this.setState({
                ready: true
            }, () => {
                this.logger.debug('State set to ready. Hiding loading animation.');
                Utils.hideLoadingAnimation();
            })
        }).catch(error => {
            this.logger.error('Error while checking login status: ', error);
        });
    }

    isLoading(): boolean {
        if (this.props.loading == null) {
            this.logger.debug('Loading prop is null. Returning false.');
            return false;
        }
        this.logger.debug(`Loading prop is: ${this.props.loading}`);
        return this.props.loading;
    }

    // Before sign in there is no token for the settings API, so the banner can only come from the
    // value served with the page.
    buildMaintenanceNotifications() {
        const items = maintenanceFlashbarItems(AppContext.get().getClusterSettingsService().getMaintenance())
        return (items.length > 0) ? <Flashbar items={items}/> : undefined
    }

    render() {
        this.logger.debug(`Rendering AuthLayout component. Ready state: ${this.state.ready}`);
        // Colours come from tokens, so sign-in follows the theme index.tsx applied before any page mounted.
        return <div className="idea-auth">
            {this.buildMaintenanceNotifications()}
            {this.state.ready && <main className="idea-auth__main">
                <div className="auth-content-wrapper">
                    <div className="idea-auth__card">
                        <img className="idea-auth__logo" src={AppContext.get().getLogoUrl() || '/logo.png'} alt=""/>
                        {!this.isLoading() && this.props.content}
                    </div>
                    <p className="copyright">{AppContext.get().getCopyRightText()}</p>
                </div>
            </main>}
        </div>
    }
}

export default AuthLayout;
