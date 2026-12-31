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
import {formatMoney, Link, SpaceBetween, unitLabel} from "../../ui"
import {Box} from "../../ui"

import {SocaUserInputParamMetadata} from "../../client/data-model";

export interface IdeaFormReviewFieldProps {
    param: SocaUserInputParamMetadata
    value: any
}

export interface IdeaFormReviewFieldState {
    showPassword: boolean
}

class IdeaFormReviewField extends Component<IdeaFormReviewFieldProps, IdeaFormReviewFieldState> {

    constructor(props: IdeaFormReviewFieldProps) {
        super(props)
        this.state = {
            showPassword: false
        }
    }

    getParamName(): string {
        return this.props.param.name!
    }

    isMultiple(): boolean {
        if (this.props.param.multiple != null) {
            return this.props.param.multiple
        }
        return false
    }

    isMultiline(): boolean {
        if (this.props.param.multiline != null) {
            return this.props.param.multiline
        }
        return false
    }

    isAmount(): boolean {
        return this.props.param.data_type === 'amount'
    }

    isMemory(): boolean {
        return this.props.param.data_type === 'memory'
    }

    // a field that says "0 means no limit" reviews a 0 in those words
    zeroMeansNoLimit(amount: unknown): boolean {
        return Number(amount) === 0 && /0 (means|is) no limit/i.test(`${this.props.param.description ?? ''} ${this.props.param.help_text ?? ''}`)
    }

    isPassword(): boolean {
        return this.props.param.param_type === 'password'
    }

    // lines stay lines, without list bullets hanging left of the column
    buildFormattedMultilineValue(value: string) {
        return <div className="idea-review__lines">{String(value).split(/\r?\n/).map((line, index) => <div key={index}>{line}</div>)}</div>
    }

    // short picks read as one comma-separated line in the mono face ("normal, high, low")
    buildFormattedMultipleValue(values: any[]) {
        if (values.length === 0) return '—'
        if (this.isMultiline()) {
            return <div className="idea-review__lines">{values.map((value, index) => <div key={index}>{this.buildFormattedMultilineValue(value)}</div>)}</div>
        }
        return <span className="mono">{values.map(String).join(', ')}</span>
    }

    buildPassword(value: string) {
        const password = () => {
            if (this.state.showPassword) {
                return value
            } else {
                return '********'
            }
        }
        const toggle = () => {
            this.setState({
                showPassword: !this.state.showPassword
            })
        }
        return (
            <SpaceBetween direction="horizontal" size="xs">
                {password()}
                <Link variant={"secondary"} fontSize={"body-s"} onFollow={toggle}
                      ariaLabel={this.state.showPassword ? "Hide password" : "Show password"}>
                    {(this.state.showPassword) ? "Hide" : "Show"}
                </Link>
            </SpaceBetween>
        )
    }

    getParamValue() {
        let paramValue = this.props.value
        if (paramValue == null) {
            return '—'
        }
        if (this.isPassword()) {
            return this.buildPassword(paramValue)
        }
        if (this.isMultiple()) {
            return this.buildFormattedMultipleValue(paramValue)
        } else if (typeof paramValue === 'boolean') {
            if (paramValue) {
                return 'Yes'
            } else {
                return 'No'
            }
        } else if (this.isMultiline()) {
            return this.buildFormattedMultilineValue(paramValue)
        } else if (this.isAmount()) {
            if (this.zeroMeansNoLimit(paramValue.amount)) return 'No limit'
            return <span className="mono">{formatMoney(paramValue.amount, paramValue.unit ?? 'USD')}</span>
        } else if (this.isMemory()) {
            if (this.zeroMeansNoLimit(paramValue.value)) return 'No limit'
            return <span className="mono">{`${paramValue.value} ${unitLabel(paramValue.unit ?? '')}`.trim()}</span>
        } else if (typeof paramValue === 'number') {
            // custom.zero_label: what a 0 enforces when it is not "no limit" (a fallback to another setting)
            if (paramValue === 0 && this.props.param.custom?.zero_label) return String(this.props.param.custom.zero_label)
            return this.zeroMeansNoLimit(paramValue) ? 'No limit' : <span className="mono">{paramValue.toLocaleString()}</span>
        } else {
            return paramValue
        }
    }

    render() {
        return (
            <div>
                <Box
                    margin={{bottom: "xxxs"}}
                    color="text-label">
                    {this.props.param.title}
                </Box>
                <div>{this.getParamValue()}</div>
            </div>
        )
    }

}

export default IdeaFormReviewField
