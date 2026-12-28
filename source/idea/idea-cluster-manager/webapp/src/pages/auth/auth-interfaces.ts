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

import {SocaUserInputParamMetadata} from "../../client/data-model";
import {IdeaAppNavigationProps} from "../../navigation/navigation-utils";

export interface IdeaAuthProps extends IdeaAppNavigationProps {
    administrator?: boolean
}

export interface IdeaAuthState {
    loading: boolean
    layoutLoading: boolean
    canSubmit?: boolean
}

// Labels only: a hint that repeats its label is noise on a sign-in card.
export const AUTH_PARAM_USERNAME: SocaUserInputParamMetadata = {
    name: 'username',
    title: 'Username',
    param_type: 'text',
    data_type: 'str',
    auto_focus: true,
    validate: {
        required: true
    }
}

export const AUTH_PARAM_PASSWORD: SocaUserInputParamMetadata = {
    name: 'password',
    title: 'Password',
    param_type: 'password',
    data_type: 'str',
    validate: {
        required: true
    }
}

export const AUTH_PARAM_VERIFICATION_CODE: SocaUserInputParamMetadata = {
    name: 'verificationCode',
    title: 'Verification code',
    param_type: 'text',
    data_type: 'str',
    auto_focus: true,
    validate: {
        required: true
    }
}

/** The new password and its confirmation are two plain fields, so the rules check live on every keystroke. */
export const AUTH_PARAM_NEW_PASSWORD: SocaUserInputParamMetadata = {
    name: 'password',
    title: 'New password',
    param_type: 'password',
    data_type: 'str',
    auto_focus: true,
    validate: {
        required: true
    }
}

export const AUTH_PARAM_CONFIRM_PASSWORD: SocaUserInputParamMetadata = {
    name: 'confirmPassword',
    title: 'Confirm new password',
    param_type: 'password',
    data_type: 'str',
    validate: {
        required: true
    }
}

export const PASSWORD_MISMATCH = 'The two passwords do not match.'
