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
import "./form-builder.css";
import {Box, Button, CodeEditor, ColumnLayout, Container, Grid, Icon, Input, SpaceBetween, Tabs} from "../../ui"
import type {CodeEditorProps} from "../../ui"
import {SocaUserInputChoice, SocaUserInputParamMetadata} from "../../client/data-model";
import IdeaForm from "../../components/form";
import {IdeaFormField} from '../../components/form-field'
import Utils from "../../common/utils";

export interface IdeaFormBuilderProps {
    params: SocaUserInputParamMetadata[]
    infoSection?: React.ReactNode
}

export interface IdeaFormBuilderState {
    metadata: IdeaFormBuilderFieldProps[]
    output: SocaUserInputParamMetadata[]
    preferences: CodeEditorProps.Preferences
    // the row being dragged by its handle, and the row it is over
    dragging?: string
    dragOver?: string
    language: CodeEditorProps.Language
    content: string,
    values: any
}

export interface IdeaFormBuilderFieldProps {
    id: string
    param: SocaUserInputParamMetadata
    onCreate?: (field: IdeaFormBuilderField) => void
    onDelete?: (field: IdeaFormBuilderField) => void
    onCopy?: (field: IdeaFormBuilderField) => void
    onUpdate?: (field: IdeaFormBuilderField) => void
    onInsertBefore?: (field: IdeaFormBuilderField) => void
    onInsertAfter?: (field: IdeaFormBuilderField) => void
    /** the reorder controls the builder puts at the start of the row */
    handle?: React.ReactNode
}

export interface IdeaFormBuilderFieldState {
    debugMode: boolean
    edit: boolean
    param: SocaUserInputParamMetadata
    choices: SocaUserInputChoice[]
    showPreview: boolean
    buildParams: SocaUserInputParamMetadata[]
}

class IdeaFormBuilderField extends Component<IdeaFormBuilderFieldProps, IdeaFormBuilderFieldState> {

    form: RefObject<IdeaForm | null>
    preview: RefObject<IdeaFormField | null>

    constructor(props: IdeaFormBuilderFieldProps) {
        super(props);
        this.form = React.createRef()
        this.preview = React.createRef()

        this.state = {
            debugMode: false,
            edit: false,
            param: this.props.param,
            choices: (this.props.param.choices) ? this.props.param.choices : [],
            showPreview: true,
            buildParams: [
                {
                    name: 'field_type',
                    title: 'Field Type',
                    description: 'Form Field Type',
                    data_type: 'str',
                    param_type: 'select',
                    default: this.getFieldType(),
                    choices: [
                        {
                            title: 'Text',
                            value: 'text'
                        },
                        {
                            title: 'Number',
                            value: 'number'
                        },
                        {
                            title: 'Select',
                            value: 'select'
                        },
                        {
                            title: 'Text Area',
                            value: 'textarea'
                        },
                        {
                            title: 'Toggle',
                            value: 'toggle'
                        },
                        {
                            title: 'Password',
                            value: 'password'
                        },
                        {
                            title: 'Heading 1',
                            value: 'heading1'
                        },
                        {
                            title: 'Heading 2',
                            value: 'heading2'
                        },
                        {
                            title: 'Heading 3',
                            value: 'heading3'
                        },
                        {
                            title: 'Heading 4',
                            value: 'heading4'
                        },
                        {
                            title: 'Heading 5',
                            value: 'heading5'
                        }
                    ]
                },
                {
                    name: 'name',
                    title: 'Name',
                    description: 'Name of the form field',
                    data_type: 'str',
                    param_type: 'text',
                    default: this.props.param.name
                },
                {
                    name: 'title',
                    title: 'Title',
                    description: 'Title of the form field',
                    data_type: 'str',
                    param_type: 'text',
                    default: this.props.param.title
                },
                {
                    name: 'description',
                    title: 'Description',
                    description: 'Description for the form field',
                    data_type: 'str',
                    param_type: 'text',
                    default: this.props.param.description,
                    when: {
                        param: 'field_type',
                        not_in: ['heading1', 'heading2', 'heading3', 'heading4', 'heading5']
                    }
                },
                {
                    name: 'help_text',
                    title: 'Help Text',
                    description: 'Help text for the form field.',
                    data_type: 'str',
                    param_type: 'text',
                    default: this.props.param.help_text,
                    when: {
                        param: 'field_type',
                        not_in: ['heading1', 'heading2', 'heading3', 'heading4', 'heading5']
                    }
                },
                {
                    name: 'readonly',
                    title: 'Is Readonly?',
                    description: 'User will not be able to edit this value.',
                    data_type: 'bool',
                    param_type: 'confirm',
                    default: this.props.param.readonly,
                    when: {
                        param: 'field_type',
                        not_in: ['heading1', 'heading2', 'heading3', 'heading4', 'heading5']
                    }
                },
                {
                    name: 'required',
                    title: 'Is Required?',
                    description: 'User must enter this value.',
                    data_type: 'bool',
                    param_type: 'confirm',
                    default: this.props.param.validate?.required,
                    when: {
                        param: 'field_type',
                        not_in: ['heading1', 'heading2', 'heading3', 'heading4', 'heading5']
                    }
                }
            ]
        }
    }

    componentDidMount() {
        this.onCreate()
    }

    getId(): string {
        return this.props.id
    }

    getPreview(): IdeaFormField {
        return this.preview.current!
    }

    getFieldTypeToParam(name: string): any {
        if (name === 'text') {
            return {
                'data_type': 'str',
                'param_type': 'text'
            }
        } else if (name === 'textarea') {
            return {
                'data_type': 'str',
                'param_type': 'text',
                'multiline': true
            }
        } else if (name === 'toggle') {
            return {
                'data_type': 'bool',
                'param_type': 'confirm'
            }
        } else if (name === 'select') {
            return {
                'data_type': 'str',
                'param_type': 'select'
            }
        } else if (name === 'number') {
            return {
                'data_type': 'int',
                'param_type': 'text'
            }
        } else if (name === 'password') {
            return {
                'data_type': 'str',
                'param_type': 'password'
            }
        } else if (name.startsWith('heading')) {
            return {
                'data_type': 'str',
                'param_type': name
            }
        } else {
            return {
                'data_type': 'str',
                'param_type': 'text'
            }
        }
    }

    getFieldType(): string {
        const dataType = this.props.param.data_type!
        const paramType = this.props.param.param_type!
        const multiline = Utils.asBoolean(this.props.param.multiline)
        let result = 'text'
        if (['heading1', 'heading2', 'heading3', 'heading4', 'heading5', 'heading6'].includes(paramType)) {
            result = paramType
        } else if (paramType === 'password') {
            result = 'password'
        } else if (paramType === 'select') {
            result = 'select'
        } else if (paramType === 'text' && multiline) {
            result = 'textarea'
        } else if (dataType === 'int' || dataType === 'float') {
            result = 'number'
        } else if (dataType === 'bool') {
            result = 'toggle'
        }
        return result
    }

    build(): any {
        if (this.form.current) {

            let param = this.form.current!.getValues()

            if (this.getFieldType() === 'heading') {
                return {
                    title: Utils.asString(param.title),
                    param_type: 'heading3'
                }
            }

            param.multiple = Utils.asBoolean(param.multiple)
            param.multiline = Utils.asBoolean(param.multiline)
            param.readonly = Utils.asBoolean(param.readonly)
            param.validate = {
                required: Utils.asBoolean(param.required)
            }
            param.choices = this.state.choices
            param.default = this.getPreview().getAnyValue()

            const fieldTypeValue = param.field_type!
            const paramType = this.getFieldTypeToParam(fieldTypeValue)

            return {
                ...param,
                ...paramType
            }
        } else {
            return this.state.param
        }
    }

    getParam(): SocaUserInputParamMetadata {
        let param: any = this.state.param
        // clean up properties in un expected places.
        // properties are appropriately set by build() in the right place and name
        delete param['required']
        delete param['field_type']
        return param
    }

    getBuildParam(name: string): SocaUserInputParamMetadata {
        const found = this.state.buildParams.find((param) => param.name! === name)
        return found!
    }

    onEdit = () => {
        if (this.state.edit) {
            const param = this.build()
            const buildParams = this.state.buildParams
            buildParams.forEach((buildParam) => {
                buildParam.default = param[buildParam.name!]
            })
            this.setState({
                param,
                buildParams
            }, () => {
                this.setState({
                    edit: false
                })
                if (this.props.onUpdate) {
                    this.props.onUpdate(this)
                }
            })
        } else {
            this.setState({
                edit: true
            })
        }
    }

    onClose = () => {
        this.setState({
            edit: false
        })
    }

    onCreate = () => {
        if (this.props.onCreate) {
            this.props.onCreate(this)
        }
    }

    onDelete = () => {
        if (this.props.onDelete) {
            this.props.onDelete(this)
        }
    }

    onCopy = () => {
        if (this.props.onCopy) {
            this.props.onCopy(this)
        }
    }

    setChoices(choices: SocaUserInputChoice[]) {
        this.setState({
            param: {
                ...this.state.param,
                choices: choices
            },
            choices: choices,
            showPreview: false
        }, () => {
            this.setState({
                showPreview: true
            })
        })
    }

    render() {
        return (
            <Grid gridDefinition={[{colspan: 1}, {colspan: 9}, {colspan: 2}]}>
                <div style={{display: "flex", flexDirection: 'column', alignItems: 'center', justifyContent: 'center', height: '100%'}}>
                    {this.props.handle}
                </div>
                {this.state.edit &&
                    <div>
                        {this.state.debugMode && <p>{this.props.id}</p>}
                        <Container variant="default">
                            <IdeaForm
                                ref={this.form}
                                name={this.props.id}
                                showHeader={false}
                                showActions={false}
                                params={this.state.buildParams}
                                columns={2}
                                values={this.props.param}
                                onStateChange={(event) => {
                                    const param = this.build()
                                    this.setState({
                                        param: param
                                    })
                                }}
                            />

                            {this.state.param.param_type === 'select' && <div>
                                <Box
                                    margin={{bottom: "xxxs", top: 'l'}}
                                    color="text-label">
                                    Choices
                                </Box>
                                <SpaceBetween size="xs">
                                    {this.state.choices.map((item: SocaUserInputChoice, index: number) => {
                                        // by position: two new rows start out identical
                                        const update = (change: Partial<SocaUserInputChoice>) => {
                                            const choices = this.state.choices
                                            choices[index] = {...choices[index], ...change}
                                            this.setChoices(choices)
                                        }
                                        return <Grid key={index} gridDefinition={[{colspan: 5}, {colspan: 5}, {colspan: 2}]}>
                                            <Input ariaLabel={`Choice ${index + 1} label`} placeholder="Label" value={Utils.asString(item.title)}
                                                   onChange={event => update({title: event.detail.value})}/>
                                            <Input ariaLabel={`Choice ${index + 1} value`} placeholder="Value" value={Utils.asString(item.value)}
                                                   onChange={event => update({value: event.detail.value})}/>
                                            <Button iconName="remove" ariaLabel={`Remove choice ${index + 1}`} onClick={() => {
                                                const choices = this.state.choices
                                                choices.splice(index, 1)
                                                this.setChoices(choices)
                                            }}/>
                                        </Grid>
                                    })}
                                    <div>
                                        <Button iconName="add-plus" onClick={() => {
                                            const choices = this.state.choices
                                            choices.push({})
                                            this.setChoices(choices)
                                        }}>Add</Button>
                                    </div>
                                </SpaceBetween>
                            </div>}

                            <SpaceBetween direction="vertical" size="m">
                                <div>
                                    <h4>Preview</h4>
                                    <div style={{backgroundColor: 'var(--surface-2)', boxSizing: 'border-box', padding: '20px'}}>
                                        {this.state.showPreview && <IdeaFormField
                                            ref={this.preview}
                                            module={this.props.id}
                                            param={this.state.param}
                                        />}
                                    </div>
                                </div>


                                <Box float="right">
                                    <SpaceBetween size={"xs"} direction="horizontal">
                                        <Button onClick={this.onEdit} variant="primary" iconName="check">Save</Button>
                                    </SpaceBetween>
                                </Box>
                            </SpaceBetween>
                        </Container>
                    </div>
                }
                {!this.state.edit &&
                    <div>
                        {this.state.debugMode && <p>{this.props.id}</p>}
                        <Container variant="default">
                            <IdeaFormField
                                module={this.props.id}
                                param={this.build()}
                                value={this.state.param.default}
                            />
                        </Container>
                    </div>
                }
                <SpaceBetween size="xs" direction="vertical">
                    <SpaceBetween size="xxxs" direction="horizontal">
                        {!this.state.edit && <Button onClick={this.onEdit} variant="normal" iconName="edit" ariaLabel="Edit field"/>}
                        {this.state.edit &&
                            <Button onClick={this.onClose} variant="normal" iconName="window-close" ariaLabel="Close editor"/>}
                    </SpaceBetween>
                    <Button onClick={this.onCopy} variant="normal" iconName="copy" ariaLabel="Copy field"/>
                    <Button onClick={this.onDelete} variant="normal" iconName="trash" ariaLabel="Delete field"/>
                </SpaceBetween>
            </Grid>
        )
    }
}

class SocaFormBuilder extends Component<IdeaFormBuilderProps, IdeaFormBuilderState> {

    fields: {
        [k: string]: IdeaFormBuilderField
    }

    previewForm: RefObject<IdeaForm | null>

    constructor(props: IdeaFormBuilderProps) {
        super(props);
        this.fields = {}
        this.previewForm = React.createRef()
        this.state = {
            metadata: [],
            output: [],
            preferences: {wrapLines: true},
            content: '',
            language: 'json',
            values: {}
        }
    }

    componentDidMount() {
        this.props.params.forEach((param) => {
            this.addField(param)
        })
    }

    getExampleParam(): SocaUserInputParamMetadata {
        return {
            name: `example_name_${Utils.getRandomInt(10000, 99999)}`,
            title: 'Example Title',
            description: 'Example Description',
            help_text: 'Example help text',
            data_type: 'str',
            param_type: 'text',
            validate: {
                required: true
            }
        }
    }

    addField(param?: SocaUserInputParamMetadata, position?: number) {
        const metadata = this.state.metadata
        const entry = {
            id: Utils.getUUID(),
            param: (param) ? param : this.getExampleParam()
        }
        if (position == null || position < 0) {
            metadata.push(entry)
        } else {
            metadata.splice(position, 0, entry)
        }
        this.setState({
            metadata: metadata
        })
    }

    getField(fieldId: string): IdeaFormBuilderField | null {
        if (fieldId in this.fields) {
            return this.fields[fieldId]
        }
        return null
    }

    setFields(params: SocaUserInputParamMetadata[]) {
        const metadata: IdeaFormBuilderFieldProps[] = []
        params.forEach(param => metadata.push({
            id: Utils.getUUID(),
            param: param
        }))
        this.setState({
            metadata: metadata
        })
    }

    moveField(fieldId: string, oldIndex: number, newIndex: number) {
        const formField = this.getField(fieldId)
        if (formField == null) {
            return
        }
        const fields: any[] = this.state.metadata
        if (newIndex >= fields.length) {
            let k = newIndex - fields.length + 1;
            while (k--) {
                fields.push(null);
            }
        }
        const fieldMetadata = this.state.metadata[oldIndex]
        fieldMetadata.param = formField.build()
        fields.splice(newIndex, 0, fields.splice(oldIndex, 1)[0]);
        this.setState({
            metadata: fields
        })
    }

    getFieldIndex(fieldId: string): number {
        let found = -1
        this.state.metadata.forEach((entry, index) => {
            if (entry.id === fieldId) {
                found = index
                return false
            }
        })
        if (found >= 0) {
            return found
        }
        return -1
    }

    buildFormBuilder() {
        return (
            // Reorder by dragging a row's handle, or with its Move up / Move down buttons.
            <div>
                {
                    this.state.metadata.map((entry, index) => {
                        const last = this.state.metadata.length - 1
                        return (
                            <div key={entry.id} className={`idea-form-builder__row${this.state.dragOver === entry.id ? ' idea-form-builder__row--over' : ''}`}
                                 draggable={this.state.dragging === entry.id}
                                 onDragStart={event => {
                                     event.dataTransfer.effectAllowed = 'move'
                                     event.dataTransfer.setData('text/plain', entry.id)
                                 }}
                                 onDragOver={event => {
                                     if (!this.state.dragging) return
                                     event.preventDefault()
                                     if (this.state.dragOver !== entry.id) this.setState({dragOver: entry.id})
                                 }}
                                 onDrop={event => {
                                     event.preventDefault()
                                     const from = this.state.dragging ? this.getFieldIndex(this.state.dragging) : -1
                                     if (from >= 0 && from !== index) this.moveField(this.state.dragging!, from, index)
                                     this.setState({dragging: undefined, dragOver: undefined})
                                 }}
                                 onDragEnd={() => this.setState({dragging: undefined, dragOver: undefined})}>
                                                        <IdeaFormBuilderField
                                                            handle={<>
                                                                <Button variant="icon" iconName="angle-up" ariaLabel="Move field up" disabled={index === 0}
                                                                        onClick={() => this.moveField(entry.id, index, index - 1)}/>
                                                                <span className="idea-form-builder__grip" title="Drag to reorder"
                                                                      onPointerDown={() => this.setState({dragging: entry.id})}
                                                                      onPointerUp={() => this.setState({dragging: undefined})}><Icon name="expand"/></span>
                                                                <Button variant="icon" iconName="angle-down" ariaLabel="Move field down" disabled={index === last}
                                                                        onClick={() => this.moveField(entry.id, index, index + 1)}/>
                                                            </>}
                                                            key={entry.id}
                                                            id={entry.id}
                                                            param={entry.param}
                                                            onCreate={(field) => {
                                                                const metadata = this.state.metadata
                                                                metadata.forEach((entry) => {
                                                                    if (field.getId() === entry.id) {
                                                                        entry.param = field.getParam()
                                                                    }
                                                                })
                                                                this.setState({
                                                                    metadata: metadata
                                                                })
                                                                this.fields[field.getId()] = field
                                                            }}
                                                            onDelete={(field) => {
                                                                let found: number = -1
                                                                this.state.metadata.forEach((entry, index) => {
                                                                    if (entry.id === field.getId()) {
                                                                        found = index
                                                                    }
                                                                })
                                                                const metadata = this.state.metadata
                                                                if (found >= 0) {
                                                                    metadata.splice(found, 1)
                                                                }
                                                                this.setState({
                                                                    metadata: metadata
                                                                })
                                                                delete this.fields[field.getId()]
                                                            }}
                                                            onUpdate={(field) => {
                                                                const metadata = this.state.metadata
                                                                metadata.forEach((entry) => {
                                                                    if (field.getId() === entry.id) {
                                                                        entry.param = field.getParam()
                                                                    }
                                                                })
                                                                this.setState({
                                                                    metadata: metadata
                                                                })
                                                            }}
                                                            onCopy={(field) => {
                                                                const param = field.getParam()
                                                                this.addField({
                                                                    ...param,
                                                                    name: `${param.name}_${Utils.getRandomInt(10000, 99999)}`
                                                                }, this.getFieldIndex(field.getId()) + 1)
                                                            }}
                                                        />
                            </div>
                        )
                    })
                }
            </div>
        )
    }

    getFormParams() {
        if (this.state.metadata.length === 0) {
            return []
        }
        const params: any[] = []
        this.state.metadata.forEach((entry) => {
            params.push(entry.param)
        })
        return params
    }

    buildJsonEditor() {
        return <CodeEditor
            id="param-metadata-json"
            ariaLabel="Form parameters as JSON"
            language={this.state.language}
            value={this.state.content}
            preferences={this.state.preferences}
            onPreferencesChange={e => this.setState({
                preferences: e.detail
            })}
            onChange={(e) => {
                this.setState({
                    content: e.detail.value
                })
                try {
                    this.setFields(JSON.parse(e.detail.value))
                } catch (e) {
                    console.error(e)
                }
            }}
            loading={false}
        />
    }

    buildInfoSection() {
        if (this.props.infoSection) {
            return this.props.infoSection
        } else {
            return <div>
                <p>Add and order the fields in <strong>Fields</strong>, then try the form in <strong>Preview</strong>.</p>
            </div>
        }
    }

    render() {
        return (
            <div className={"idea-form-builder"}>
                {/* the description, then its two actions; side by side only where both fit */}
                <div className="idea-form-builder__intro">
                    {this.buildInfoSection()}
                    <SpaceBetween size="xs" direction="horizontal">
                        <Button variant="normal" onClick={() => this.setFields([])}>Reset form</Button>
                        <Button onClick={() => this.addField()}>Add form field</Button>
                    </SpaceBetween>
                </div>

                <Tabs
                    onChange={(event) => {
                        if (event.detail.activeTabId === 'json-content') {
                            this.setState({
                                content: JSON.stringify(this.getFormParams(), null, 4)
                            })
                        }
                    }}
                    tabs={[
                        {
                            id: 'preview-form',
                            label: 'Preview',
                            content: (
                                // one column on a phone: the form first, the values it produces under it
                                <ColumnLayout columns={2} minColumnWidth={320}>
                                    <Container variant="default">
                                        <IdeaForm ref={this.previewForm}
                                                  name="preview-form"
                                                  params={this.getFormParams()}
                                                  showHeader={false}
                                                  primaryCtaTitle="Check values"
                                                  primaryCtaVariant="normal"
                                                  secondaryCtaTitle="Reset"
                                                  onSubmit={() => {
                                                      if (!this.previewForm.current!.validate()) {
                                                          return
                                                      }
                                                      this.setState({
                                                          values: this.previewForm.current!.getValues()
                                                      })
                                                  }}
                                        />
                                    </Container>
                                    {/* the values panel keeps its own height instead of stretching to the form's */}
                                    <div className="form-builder__values">
                                    <Container variant="default">
                                        <p>Choose <strong>Check values</strong> to see what the form sends.</p>
                                        <div className={"form-parameters"}>
                                            <pre>{JSON.stringify(this.state.values, null, 4)}</pre>
                                        </div>
                                    </Container>
                                    </div>
                                </ColumnLayout>
                            )
                        },
                        {
                            id: 'build-form',
                            label: 'Fields',
                            content: (this.buildFormBuilder())
                        },
                        {
                            id: 'json-content',
                            label: 'JSON',
                            content: (this.buildJsonEditor())
                        }
                    ]}/>
            </div>
        )
    }
}

export default SocaFormBuilder
