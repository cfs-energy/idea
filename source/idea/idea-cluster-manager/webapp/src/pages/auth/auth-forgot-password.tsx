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

import {AUTH_PARAM_USERNAME, IdeaAuthProps, IdeaAuthState} from "./auth-interfaces";
import {Button} from "../../ui";
import AuthLayout from "./auth-layout";
import IdeaAuthContext from "./auth-context";
import IdeaForm from "../../components/form";
import {AppContext} from "../../common";
import {withRouter} from "../../navigation/navigation-utils";
import {NETWORK_ERROR, REQUEST_TIMEOUT} from "../../common/error-codes";

class IdeaAuthForgotPassword extends Component<IdeaAuthProps, IdeaAuthState> {
    static contextType = IdeaAuthContext
    form: RefObject<IdeaForm | null>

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

    onSubmit() {
        this.setState({
            loading: true
        }, () => {
            if (this.getForm().validate()) {
                this.getForm().clearError()
                const values = this.getForm().getValues()
                AppContext.get().auth().forgotPassword(values.username).then(_ => {
                    this.props.navigate('/auth/confirm-forgot-password')
                }).catch(error => {
                    if(error.errorCode === NETWORK_ERROR || error.errorCode === REQUEST_TIMEOUT) {
                        this.getForm().setError(error.errorCode, error.message)
                    } else {
                        this.getForm().setError(error.errorCode, error.message)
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
        return <AuthLayout
            content={
                <div className="auth-content">
                    <h1 className="title">Reset your password</h1>
                    <p className="description">Enter your username. We'll email a code to the address on your account.</p>
                    <IdeaForm name="login-form"
                              ref={this.form}
                              showHeader={false}
                              showActions={false}
                              onSubmit={(_) => {
                                  this.onSubmit()
                              }}
                              stretch={true}
                              params={[
                                  {
                                      ...AUTH_PARAM_USERNAME,
                                      default: AppContext.get().auth().getForgotPasswordUserName()
                                  }
                              ]}/>
                    <div className="actions">
                        <Button variant="primary" loading={this.state.loading} loadingText="Sending the code" onClick={() => {
                            this.onSubmit()
                        }}>Send reset code</Button>
                        <a className="auth-link" href="#/auth/login">Back to sign in</a>
                    </div>
                </div>
            }
        />
    }
}

export default withRouter(IdeaAuthForgotPassword)
