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
import {Icon} from "../../ui"
import "./password-strength-check.css"

export interface PasswordStrengthCheckProps {
    password?: string
    title?: string
}

interface PasswordStrengthCheckState {
    length: string
    special_char: string
    uppercase: string
    lowercase: string
    numeric: string
}

export class PasswordStrengthCheck extends Component<PasswordStrengthCheckProps, PasswordStrengthCheckState> {
    constructor(props: PasswordStrengthCheckProps) {
        super(props);
        this.state = {
            length: 'initial',
            special_char: 'initial',
            uppercase: 'initial',
            lowercase: 'initial',
            numeric: 'initial'
        }
    }

    public checkPassword(password: string): boolean {
        const hasNumber = /(?=.*\d)/.test(password)
        const hasUpper = /(?=.*[A-Z])/.test(password)
        const hasLower = /(?=.*[a-z])/.test(password)
        const lengthOk = password.trim().length >= 14
        // the symbols accounts_service.py PASSWORD_SYMBOLS accepts, the backslash among them (the user pool's set)
        const hasSpecialChar = /[\^$*.[\]{}()?"!@#%&/\\,><':;|_~`=+-]/.test(password)
        this.setState({
            length: (lengthOk) ? 'success' : 'error',
            special_char: (hasSpecialChar) ? 'success' : 'error',
            uppercase: (hasUpper) ? 'success' : 'error',
            lowercase: (hasLower) ? 'success' : 'error',
            numeric: (hasNumber) ? 'success' : 'error',
        })
        return hasNumber && hasUpper && hasLower && lengthOk && hasSpecialChar
    }

    render() {
        const rules: [keyof PasswordStrengthCheckState, string][] = [
            ['length', 'At least 14 characters'],
            ['uppercase', 'An uppercase letter'],
            ['lowercase', 'A lowercase letter'],
            ['numeric', 'A number'],
            ['special_char', 'A symbol, such as ! or #'],
        ]
        return <div className="idea-pw-rules">
            <div className="idea-pw-rules__title" id="idea-pw-rules">{this.props.title ?? "Your password needs"}</div>
            <ul aria-labelledby="idea-pw-rules">
                {rules.map(([key, text]) => {
                    const met = this.state[key] === 'success'
                    return <li key={key} className={met ? 'idea-pw-rules__met' : undefined}>
                        {met ? <Icon name="check" size="small"/> : <span className="idea-pw-rules__dot" aria-hidden="true"/>}
                        <span>{text}</span>
                        <span className="ui-sr-only">{met ? ', met' : ', not met yet'}</span>
                    </li>
                })}
            </ul>
        </div>
    }
}
