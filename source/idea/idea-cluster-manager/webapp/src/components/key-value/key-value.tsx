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
import {Box} from "../../ui"
import Utils from "../../common/utils";
import {ColumnLayout, isDataText, Link, sentenceCase, SpaceBetween} from "../../ui"
import {AppContext} from "../../common";
import {CopyToClipBoard} from "../common";
import {formatDateTime} from "../../common/dates";

export interface KeyValueProps {
    title: string
    value?: any
    clipboard?: boolean
    // a figure or timestamp the caller already formatted: set it in the mono face
    mono?: boolean
    children?: React.JSX.Element
    type?: 'memory' | 'date' | 'amount' | 'boolean' | 'react-node' | 'link' | 'external-link' | 'ec2:instance-id' | 'ec2:security-group-id' | 'ec2:asg-arn' | 'ec2:asg-name' |
        'cognito:user-pool-id' | 's3:bucket-name'
    suffix?: string
    renderType?: 'key-value' | 'metric'
}

export interface KeyValueState {

}

export interface KeyValueGroupProps {
    title: string
    children: React.ReactNode | React.ReactNode[]
}

export interface KeyValueGroupState {

}

export class KeyValue extends Component<KeyValueProps, KeyValueState> {
    // a list value sits under its label: markers inside the box, no browser indent
    static LIST_STYLE: React.CSSProperties = {margin: 0, paddingLeft: 0, listStylePosition: 'inside'}


    isMemoryType(): boolean {
        if (this.props.type == null) {
            return false
        }
        return this.props.type === 'memory'
    }

    isDateType(): boolean {
        if (this.props.type == null) {
            return false
        }
        return this.props.type === 'date'
    }

    isAmountType(): boolean {
        if (this.props.type == null) {
            return false
        }
        return this.props.type === 'amount'
    }

    isBooleanType(): boolean {
        if (Utils.isBoolean(this.props.value)) {
            return true
        }
        return this.props.type != null && this.props.type === 'boolean';
    }

    isReactNodeType(): boolean {
        if (this.props.type == null) {
            return false
        }
        return this.props.type === 'react-node'
    }

    getRenderType(): string {
        if (Utils.isEmpty(this.props.renderType)) {
            return 'key-value'
        }
        return this.props.renderType!
    }

    isRenderTypeMetric(): boolean {
        return this.getRenderType() === 'metric'
    }

    isClipboardCopy(): boolean {
        if (this.props.clipboard == null) {
            return false
        }
        return this.props.clipboard
    }

    isValueEmpty(): boolean {
        if (this.props.children != null) {
            return false
        }
        if (typeof this.props.value === 'undefined') {
            return true
        }
        if (this.props.value == null) {
            return true
        }
        return Utils.isEmpty(this.props.value)
    }

    getValue(): string | string[] | React.JSX.Element {
        if (this.props.children != null) {
            return this.props.children
        }

        if (this.isBooleanType()) {
            if (Utils.isTrue(this.props.value)) {
                return 'Yes'
            } else {
                return 'No'
            }
        }

        if (this.isMemoryType()) {
            return Utils.getFormattedMemory(this.props.value)
        }

        if (this.isAmountType()) {
            return Utils.getFormattedAmount(this.props.value)
        }

        if (this.isDateType()) {
            // an empty or unparsable date shows the empty marker, never "Invalid Date"
            const date = new Date(this.props.value)
            return Utils.isEmpty(this.props.value) || Number.isNaN(date.getTime()) ? '' : formatDateTime(date)
        }

        if (this.isReactNodeType()) {
            return this.props.value
        }

        if (Utils.isArray(this.props.value)) {
            return this.props.value
        } else {
            let value = Utils.asString(this.props.value)
            if (Utils.isNotEmpty(this.props.suffix)) {
                return `${value} ${this.props.suffix}`
            } else {
                return value
            }
        }
    }

    getFormattedValue() {
        let value = this.getValue()
        if (this.props.type == null) {
            if (Utils.isEmpty(value)) {
                return '—'
            }
            return value
        }

        if (Utils.isEmpty(value)) {
            return '—'
        }

        switch (this.props.type) {
            case 'ec2:instance-id':
                return (<SpaceBetween direction="horizontal" size="xs">
                    <Link external={true} href={Utils.getEc2InstanceUrl(AppContext.get().auth().getAwsRegion(), Utils.asString(value))}>{value}</Link>
                    <Link external={true} href={Utils.getSessionManagerConnectionUrl(AppContext.get().auth().getAwsRegion(), Utils.asString(value))}>(Connect)</Link>
                </SpaceBetween>)
            case 'ec2:security-group-id':
                return <Link external={true} href={Utils.getSecurityGroupUrl(AppContext.get().auth().getAwsRegion(), Utils.asString(value))}>{value}</Link>
            case 'ec2:asg-arn':
                let arn = Utils.asString(value)
                let split = arn.split('/')
                let name = split[split.length - 1]
                return <Link external={true} href={Utils.getASGUrl(AppContext.get().auth().getAwsRegion(), name)}>{value}</Link>
            case 'ec2:asg-name':
                return <Link external={true} href={Utils.getASGUrl(AppContext.get().auth().getAwsRegion(), Utils.asString(value))}>{value}</Link>
            case 'cognito:user-pool-id':
                return <Link external={true} href={Utils.getCognitoUserPoolUrl(AppContext.get().auth().getAwsRegion(), Utils.asString(value))}>{value}</Link>
            case 's3:bucket-name':
                return <Link external={true} href={Utils.getS3BucketUrl(AppContext.get().auth().getAwsRegion(), Utils.asString(value))}>{value}</Link>
            case 'link':
                return <Link href={Utils.asString(value)}>{value}</Link>
            case 'external-link':
                return <Link external={true} href={Utils.asString(value)}>{value}</Link>
        }

        return value
    }

    buildValue() {
        if (this.isRenderTypeMetric()) {
            return (
                <div style={{margin: '10px 0'}}>
                    <span style={{
                        fontSize: 'x-large'
                    }}>{this.getValue()}</span>
                </div>
            )
        } else {
            if (this.isClipboardCopy() && !this.isValueEmpty()) {
                if (Utils.isArray(this.props.value)) {
                    let values: string[] = this.props.value
                    return (<ul style={KeyValue.LIST_STYLE}>
                        {values.map((value, index) => {
                            return <li key={`${this.props.title}-${index}`}>
                                <span className="ui-kv__copy"><span>{Utils.asString(value)}</span><CopyToClipBoard text={Utils.asString(value)} label={`Copy ${this.props.title}`} feedback={`${this.props.title} (${(index + 1)}) copied`}/></span>
                            </li>
                        })}
                    </ul>)
                } else {
                    return <span className="ui-kv__copy"><span>{this.getFormattedValue()}</span><CopyToClipBoard text={Utils.asString(this.getValue())} label={`Copy ${this.props.title}`} feedback={`${this.props.title} copied`}/></span>
                }
            } else {
                if (Utils.isArray(this.props.value)) {
                    let values: string[] = this.props.value
                    return (<ul style={KeyValue.LIST_STYLE}>
                        {values.map((value, index) => {
                            return <li key={`${this.props.title}-${index}`}>
                                {Utils.asString(value)}
                            </li>
                        })}
                    </ul>)
                } else {
                    return this.getFormattedValue()
                }
            }
        }
    }

    // IDs, sizes, money and cloud resource names read as data: the mono face
    isMonoValue(): boolean {
        const type = this.props.type
        // a value offered for copying is an ID, a path or a command
        return !!this.props.mono || this.isClipboardCopy() || (type != null && (type === 'memory' || type === 'amount' || type === 'date' || type.includes(':')))
            // a plain value that is a figure, a time or an id ("40 GiB", "12:00:00", "31211") reads as data too
            || ((type == null || type === 'react-node') && this.props.children == null && isDataText(this.props.value))
            || isDataText(this.props.children)
    }

    render() {
        // the same label and value as the kit's KeyValuePairs, so every detail grid reads alike
        return (
            <div className="ui-kv__pair">
                <div className="ui-kv__label">{sentenceCase(this.props.title)}</div>
                <div className={this.isMonoValue() && !this.isRenderTypeMetric() ? 'ui-kv__value ui-kv__value--mono' : 'ui-kv__value'}>{this.buildValue()}</div>
            </div>
        )
    }
}

export class KeyValueGroup extends Component<KeyValueGroupProps, KeyValueGroupState> {

    render() {
        return (
            <Box>
                <div className="ui-kv__group-title">{this.props.title}</div>
                <ColumnLayout columns={2}>
                    {this.props.children}
                </ColumnLayout>
            </Box>
        )
    }
}
