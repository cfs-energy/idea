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

import React, {Component, RefObject} from "react";

import {AUTH_PARAM_USERNAME, AUTH_PARAM_PASSWORD, IdeaAuthProps, IdeaAuthState} from "./auth-interfaces";
import {Alert, Button} from "../../ui";
import AuthLayout from "./auth-layout";
import IdeaAuthContext from "./auth-context";
import {AppContext} from "../../common";
import {AUTH_LOGIN_CHALLENGE, AUTH_PASSWORD_RESET_REQUIRED, NETWORK_ERROR, REQUEST_TIMEOUT, SERVER_ERROR} from "../../common/error-codes";
import {takeSessionEnded} from "../../common/session-return";
import IdeaForm from "../../components/form";
import Utils from "../../common/utils";
import {withRouter} from "../../navigation/navigation-utils";

class IdeaAuthLogin extends Component<IdeaAuthProps, IdeaAuthState> {
    static contextType = IdeaAuthContext
    form: RefObject<IdeaForm | null>
    sessionEnded = takeSessionEnded()

    constructor(props: IdeaAuthProps) {
        super(props);
        this.form = React.createRef()
        this.state = {
            loading: false,
            layoutLoading: false
        }
    }

    getForm(): IdeaForm {
        return this.form.current!
    }

    onSubmit = () => {
        this.setState({
            loading: true
        }, () => {
            if (this.getForm().validate()) {
                this.getForm().clearError()
                const values = this.getForm().getValues()
                // the route guard moves on once the session starts, back to where the person was
                AppContext.get().auth().login(values.username, values.password).catch(error => {
                    if (error.errorCode === AUTH_LOGIN_CHALLENGE) {
                        this.props.navigate('/auth/challenge')
                    } else if (error.errorCode === AUTH_PASSWORD_RESET_REQUIRED && Utils.isForgotPasswordEnabled()) {
                        this.props.navigate('/auth/confirm-forgot-password')
                    } else {
                        if(error.errorCode === NETWORK_ERROR || error.errorCode === REQUEST_TIMEOUT || error.errorCode === SERVER_ERROR) {
                            // says nothing about the password, so it stays in the form
                            this.getForm().setError(error.errorCode, error.message)
                        } else {
                            this.getForm().setError(error.errorCode, 'The username or password is not correct.')
                            this.getForm().setParamValue('password', '')
                        }
                    }
                }).finally(() => {
                    this.setState({
                        loading: false
                    })
                })
            } else {
                this.setState({
                    loading: false
                })
            }
        })
    }

    render() {
        const getSubtitle = () => {
            return AppContext.get().getSubtitle()
        }
        const hasSubtitle = () => {
            return Utils.isNotEmpty(getSubtitle())
        }

        const isAdministrator = this.props.administrator === true;
        const isSsoEnabled = Utils.isSsoEnabled();
        const showPasswordForm = isAdministrator || !isSsoEnabled;
        const forgotPasswordEnabled = Utils.isForgotPasswordEnabled();

        return <AuthLayout
            content={
                <div className="auth-content">
                    <h1 className="title">{isAdministrator ? "Administrator sign-in" : AppContext.get().getTitle()}</h1>
                    {hasSubtitle() && <p className="subtitle">{getSubtitle()}</p>}
                    {!isAdministrator && this.sessionEnded && <Alert type="info">Your session ended. Sign in to continue.</Alert>}
                    {!isAdministrator && isSsoEnabled && AppContext.get().auth().ssoDidNotComplete() && <Alert type="error">Sign-in with your company account did not complete. Try again. If it keeps failing, contact your administrator.</Alert>}
                    {showPasswordForm && <>
                        <IdeaForm name="login-form"
                                  ref={this.form}
                                  modalSize={"max"}
                                  showHeader={false}
                                  showActions={false}
                                  onSubmit={(_) => { this.onSubmit(); }}
                                  stretch={true}
                                  params={[AUTH_PARAM_USERNAME, AUTH_PARAM_PASSWORD]}
                        />
                        <div className="actions">
                            <Button variant="primary" loading={this.state.loading} loadingText="Signing in" onClick={() => { this.onSubmit(); }}>Sign in</Button>
                            {!isAdministrator && (forgotPasswordEnabled
                                ? <a className="auth-link" href="#/auth/forgot-password">Forgot password?</a>
                                : <p className="auth-help">Forgot your password? Ask an administrator to set a new one.</p>
                            )}
                        </div>
                    </>}
                    {!showPasswordForm && <div className="actions">
                        <Button variant="primary" onClick={() => { AppContext.get().auth().initiateSso(); }}>Sign in with SSO</Button>
                    </div>}
                </div>
            }
        />
    }
}

export default withRouter(IdeaAuthLogin)
