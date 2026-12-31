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
import {Box, Button, Modal, ModalFooterContext, sentenceCase, SpaceBetween} from "../../ui"

export interface IdeaConfirmProps {
    title: string
    confirmLabel?: string
    onConfirm?: () => void
    cancelLabel?: string
    onCancel?: () => void
    confirmButtonVariant?: "primary" | "normal" | "link"
    /** the danger button; left out, a destructive title (Delete, Remove, Terminate…) turns it on */
    dangerConfirm?: boolean
    children: React.ReactNode
}

export interface IdeaConfirmState {
    showModal: boolean
}

class IdeaConfirm extends Component<IdeaConfirmProps, IdeaConfirmState> {
    constructor(props: IdeaConfirmProps) {
        super(props);
        this.state = {
            showModal: false
        }
    }

    show() {
        this.setState({
            showModal: true
        })
    }

    hide() {
        this.setState({
            showModal: false
        }, () => {
            if (this.props.onCancel) {
                this.props.onCancel()
            }
        })
    }

    // the confirm button repeats the title's verb ("Delete 1 file"); a title that is not an action gets "Continue"
    getConfirmLabel() {
        if (this.props.confirmLabel) {
            return this.props.confirmLabel
        }
        const title = sentenceCase(this.props.title)
        return ACTION_VERBS.test(title) ? title : 'Continue'
    }

    getCancelLabel() {
        if (this.props.cancelLabel) {
            return this.props.cancelLabel
        }
        return 'Cancel'
    }

    // a confirm whose action destroys or takes something away gets the danger button without asking
    isDanger() {
        return this.props.dangerConfirm ?? DESTRUCTIVE_VERBS.test(this.props.title)
    }

    render() {
        const danger = this.isDanger()
        return (
            <Modal visible={this.state.showModal}
                   size="small"
                   onDismiss={() => {
                       this.hide()
                   }}
                   header={sentenceCase(this.props.title)}
                   footer={
                       <Box float="right">
                           {/* the caller decides here: dangerConfirm={false} keeps a destructive-sounding label plain */}
                           <ModalFooterContext.Provider value={false}>
                           <SpaceBetween size="xs" direction="horizontal">
                               <Button variant="link" onClick={() => {
                                   this.hide()
                               }}>{this.getCancelLabel()}</Button>
                               <Button
                                   variant={this.props.confirmButtonVariant || "primary"}
                                   className={danger ? 'ui-btn--danger' : undefined}
                                   onClick={() => {
                                       this.hide()
                                       if (this.props.onConfirm) {
                                           this.props.onConfirm()
                                       }
                                   }}
                               >{this.getConfirmLabel()}</Button>
                           </SpaceBetween>
                           </ModalFooterContext.Provider>
                       </Box>
                   }
            >
                {this.props.children}
            </Modal>
        )
    }
}

const ACTION_VERBS = /^(Delete|Remove|Terminate|Force|Stop|Hibernate|Reboot|Restart|Reset|Disable|Enable|Grant|Revoke|Resume|Clear|Refresh|Submit|Start|Cancel|Discard|Replace|Overwrite|Run|Apply|Save|Launch|Move|Rename|Restore)\b/i
const DESTRUCTIVE_VERBS = /^(Delete|Remove|Terminate|Force|Reset|Disable|Revoke|Discard|Overwrite|Replace)\b/i

export default IdeaConfirm
