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

import React, {Component, ReactNode, RefObject} from "react";

import {HpcApplication, SocaUserInputParamMetadata} from "../../client/data-model";
import {SchedulerAdminClient} from "../../client";
import {AppContext} from "../../common";
import Utils from "../../common/utils";
import IdeaForm from "../../components/form";
import {Box, Button, CodeEditor, CodeEditorProps, ColumnLayout, Container, FormField, Header, Link, SpaceBetween, TextContent} from "../../ui";
import {Wizard} from "../../components/wizard/wizard";
import IdeaFormBuilder from "../../components/form-builder";
import {IdeaFormField} from "../../components/form-field";
import {IdeaSideNavigationProps} from "../../components/side-navigation";
import {docsUrl} from "../../common/docs-links";
import IdeaAppLayout, {IdeaAppLayoutProps} from "../../components/app-layout";
import {withRouter} from "../../navigation/navigation-utils";

import SampleJobScriptSimple from "./sample-job-script-simple.txt?raw"
import SampleJobScriptJinja2 from "./sample-job-script-jinja2.txt?raw"
import SampleJobParams from "./sample-job-params.json"
import {listAllProjects} from "./hpc-utils";
import {isNotFound, LoadFailed} from "./load-failed";


export interface UpdateHpcApplicationProps extends IdeaAppLayoutProps, IdeaSideNavigationProps {
}

export interface UpdateHpcApplicationState {
    application?: HpcApplication
    isCreate: boolean
    applicationId?: string
    preferences: CodeEditorProps.Preferences
    submitting: boolean
    submitError: string
    loadError?: string
    // the link names no form, or one that does not exist
    loadMissing?: string
    language: CodeEditorProps.Language
    jobScriptTemplate: string,
    scriptInterpreter: string
    activeStep: number
    thumbnailData?: string,
    thumbnailName?: string,
    updatedApplication: HpcApplication
    project_ids: string[]
}

interface AvailableVariableProps {
    name: string
    required: boolean
    isReferenced: boolean
    isDefined: boolean
    description?: string
}

function AvailableVariable(props: AvailableVariableProps) {
    // cpus counts as used once the form defines it: the node count reads the form value
    const used = props.name === 'cpus' ? props.isDefined : props.isReferenced
    const text = `(${props.required ? 'required' : 'optional'}${props.description ? ', ' + props.description : ''})`
    return (
        <div>
            <Box variant="code" color={used ? 'text-status-success' : 'text-status-error'}>{props.name}</Box>{' '}
            <Box variant="span" color="text-body-secondary">{text} {used ? 'used in the script' : 'not used in the script'}</Box>
        </div>
    )
}

const ICON_MAX_SIDE = 150

/** The icon's size once it fits in ICON_MAX_SIDE on both sides; a smaller image keeps its size. */
export function iconSize(width: number, height: number): {width: number, height: number} {
    const scale = Math.min(1, ICON_MAX_SIDE / Math.max(width, height, 1))
    return {width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale))}
}

/** The picked image as a data URL, scaled down on a canvas in the page: no library, no worker, no CDN. */
export async function resizeApplicationIcon(file: File): Promise<string> {
    const bitmap = await createImageBitmap(file)
    const {width, height} = iconSize(bitmap.width, bitmap.height)
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    canvas.getContext('2d')!.drawImage(bitmap, 0, 0, width, height)
    bitmap.close()
    return canvas.toDataURL(file.type === 'image/jpeg' ? 'image/jpeg' : 'image/png')
}

class UpdateHpcApplication extends Component<UpdateHpcApplicationProps, UpdateHpcApplicationState> {

    formBuilder: RefObject<IdeaFormBuilder | null>
    thumbnailInput: RefObject<HTMLInputElement | null>
    titleFormField: RefObject<IdeaFormField | null>
    projectsFormField: RefObject<IdeaFormField | null>
    jobScriptForm: RefObject<IdeaForm | null>

    constructor(props: UpdateHpcApplicationProps) {
        super(props);
        this.formBuilder = React.createRef()
        this.thumbnailInput = React.createRef()
        this.titleFormField = React.createRef()
        this.projectsFormField = React.createRef()
        this.jobScriptForm = React.createRef()
        this.state = {
            application: {},
            isCreate: this.props.location.pathname.startsWith('/soca/applications/create'),
            applicationId: '',
            preferences: {wrapLines: true},
            submitting: false,
            submitError: '',
            jobScriptTemplate: 'jinja2',
            language: 'sh',
            scriptInterpreter: 'pbs',
            activeStep: 0,
            updatedApplication: {},
            project_ids: []
        }
    }

    componentDidMount() {
        this.load()
    }

    load = () => {
        this.setState({loadError: undefined, loadMissing: undefined})
        if (this.isUpdate()) {
            const query = new URLSearchParams(this.props.location.search)
            const applicationId = Utils.asString(query.get('id'))
            if (Utils.isEmpty(applicationId)) {
                this.setState({loadMissing: 'No submission form was named in this link.'})
                return
            }
            this.schedulerAdmin().getHpcApplication({
                application_id: applicationId
            }).then(result => {
                let project_ids: string[] = []
                result.application?.projects?.forEach(project => {
                    project_ids.push(project.project_id!)
                })
                this.setState({
                    application: result.application,
                    applicationId: applicationId,
                    updatedApplication: {...result.application},
                    jobScriptTemplate: (result.application?.job_script_template) ? result.application?.job_script_template : '',
                    thumbnailData: (result.application?.thumbnail_data) ? result.application?.thumbnail_data : '',
                    'project_ids': project_ids
                })
            }).catch(error => isNotFound(error)
                ? this.setState({loadMissing: 'This submission form no longer exists.'})
                : this.setState({loadError: error?.message || ''}))
        } else {
            this.getDefaultJobScriptTemplate().then((script: string) => {
                this.setState({
                    jobScriptTemplate: script
                })
            })
        }

    }

    schedulerAdmin(): SchedulerAdminClient {
        return AppContext.get().client().schedulerAdmin()
    }

    getFormBuilder(): IdeaFormBuilder {
        return this.formBuilder.current!
    }

    getJobScriptForm(): IdeaForm {
        return this.jobScriptForm.current!
    }

    getTitleFormField(): IdeaFormField {
        return this.titleFormField.current!
    }

    getProjectsFormField(): IdeaFormField {
        return this.projectsFormField.current!
    }

    isCreate(): boolean {
        return this.state.isCreate
    }

    isUpdate(): boolean {
        return !this.isCreate()
    }

    isReady(): boolean {
        if (this.isCreate()) {
            return true
        } else {
            return Utils.isNotEmpty(this.state.applicationId)
        }
    }

    fetchSampleJobScript(): Promise<string> {
        return Promise.resolve(this.state.updatedApplication.job_script_type === 'default' ? SampleJobScriptSimple : SampleJobScriptJinja2)
    }

    getDefaultJobScriptTemplate() {
        if (this.state.updatedApplication?.job_script_template) {
            return Promise.resolve(this.state.updatedApplication.job_script_template!)
        } else {
            return this.fetchSampleJobScript()
        }
    }

    onResetJobScript = () => {
        const application = this.getUpdatedApplication()
        if (application) {
            this.setState({
                updatedApplication: application
            }, () => {
                this.fetchSampleJobScript().then(jobScript => {
                    this.setState({
                        jobScriptTemplate: jobScript
                    })
                })
            })
        }
    }

    getRecommendedJobParameters(): SocaUserInputParamMetadata[] {
        if (this.state.updatedApplication?.form_template && this.state.updatedApplication.form_template.sections) {
            const params: any[] = []
            this.state.updatedApplication.form_template.sections.forEach(section => {
                if (section.params) {
                    params.push(...section.params)
                }
                if (section.groups) {
                    section.groups.forEach(group => {
                        if (group.params) {
                            params.push(...group.params)
                        }
                    })
                }
            })
            return params
        } else {
            return JSON.parse(JSON.stringify(SampleJobParams))
        }
    }

    getUpdatedApplication(): HpcApplication | null {
        const currentStep = this.state.activeStep
        let application: HpcApplication | null = null
        if (currentStep === 0) {
            const params = this.getFormBuilder().getFormParams()
            application = {
                ...this.state.updatedApplication,
                form_template: {
                    sections: [
                        {
                            params: params
                        }
                    ]
                }
            }
        } else if (currentStep === 1) {
            if (!this.getJobScriptForm().validate()) {
                return null
            }
            const values = this.getJobScriptForm().getValues()
            const jobScriptTemplate = this.state.jobScriptTemplate
            application = {
                ...this.state.updatedApplication,
                job_script_template: jobScriptTemplate,
                job_script_interpreter: values.job_script_interpreter,
                job_script_type: values.job_script_type
            }
        } else if (currentStep === 2) {
            let isValid = true
            if (!this.getTitleFormField().triggerValidate()) {
                isValid = false
            }
            if (!this.getProjectsFormField().triggerValidate()) {
                isValid = false
            }
            if (!isValid) {
                return null
            }
            const applicationTitle = this.getTitleFormField().getTypedValue()
            const applicationThumbnail = this.state.thumbnailData
            let project_ids = this.getProjectsFormField().getValueAsStringArray()

            let projects: any = []
            project_ids.forEach(project_id => {
                projects.push({
                    project_id: project_id
                })
            })

            application = {
                ...this.state.updatedApplication,
                title: applicationTitle,
                thumbnail_data: applicationThumbnail,
                projects: projects
            }
        }
        return application
    }

    isFormDesigned(): boolean {
        if (this.state.updatedApplication.form_template) {
            return true
        }
        return false
    }

    getDesignedFormVariables(): SocaUserInputParamMetadata[] {
        return this.state.updatedApplication.form_template?.sections![0].params!
    }

    isVariableDefined(name: string): boolean {
        const params = this.getDesignedFormVariables()
        if (!params) {
            return false
        }
        const found = params.find(param => param.name === name)
        if (found) {
            return true
        }
        return false
    }

    onWizardNavigate = (stepIndex: number) => {
        const application = this.getUpdatedApplication()
        if (application) {
            this.setState({
                activeStep: stepIndex,
                updatedApplication: application
            })
        }
    }

    onSubmit = () => {
        const application = this.getUpdatedApplication()
        let createOrUpdate
        if (this.isCreate()) {
            createOrUpdate = (request: any) => this.schedulerAdmin().createHpcApplication(request)
        } else {
            createOrUpdate = (request: any) => this.schedulerAdmin().updateHpcApplication(request)
        }
        if (application) {
            this.setState({submitting: true, submitError: ''})
            createOrUpdate({
                application: application
            }).then(() => {
                this.props.navigate('/soca/applications')
            }).catch(error => {
                this.setState({submitting: false, submitError: error?.message || 'The submission form was not saved. Try again.'})
            })
        }
    }

    render() {

        const isVariableReferencedInScript = (name: string) => {
            if (this.state.updatedApplication.job_script_type === 'jinja2') {
                const matches1 = this.state.jobScriptTemplate.match(`{{.*(\\b${name}\\b).*}}`)
                const matches2 = this.state.jobScriptTemplate.match(`{%.*(\\b${name}\\b).*%}`)
                const matches = [
                    ...(matches1 || []),
                    ...(matches2 || [])
                  ];
                if (matches.length === 0) {
                    return false
                }
                return matches[1] === name
            } else {
                return this.state.jobScriptTemplate.search(`%${name}%`) >= 0
            }
        }

        return (
            <IdeaAppLayout
                ideaPageId={this.props.ideaPageId}
                onPageChange={this.props.onPageChange}
                sideNavHeader={this.props.sideNavHeader}
                sideNavItems={this.props.sideNavItems}
                onSideNavChange={this.props.onSideNavChange}
                onFlashbarChange={this.props.onFlashbarChange}
                flashbarItems={this.props.flashbarItems}
                breadcrumbItems={[
                    {
                        text: 'IDEA',
                        href: '#/'
                    },
                    {
                        text: 'Images and applications',
                        href: '#/virtual-desktop/software-stacks'
                    },
                    {
                        text: 'Submission forms',
                        href: '#/soca/applications'
                    },
                    {
                        text: (this.isCreate()) ? 'Create submission form' : 'Edit submission form',
                        href: '#'
                    }
                ]}
                contentType={"wizard"}
                header={<Header variant="h2">{this.isCreate() ? 'Create submission form'
                    : this.state.updatedApplication.title ? `Edit ${this.state.updatedApplication.title}` : 'Edit submission form'}</Header>}
                content={this.state.loadError !== undefined || this.state.loadMissing
                    ? <LoadFailed what="submission form" message={this.state.loadError} missing={this.state.loadMissing} onRetry={this.load}
                                  onBack={() => this.props.navigate('/soca/applications')} backLabel="Back to submission forms"/>
                    : this.isReady() &&
                    <Wizard
                        i18nStrings={{
                            stepNumberLabel: stepNumber =>
                                `Step ${stepNumber}`,
                            collapsedStepsLabel: (stepNumber, stepsCount) =>
                                `Step ${stepNumber} of ${stepsCount}`,
                            skipToButtonLabel: (step, stepNumber) =>
                                `Skip to ${step.title}`,
                            cancelButton: "Cancel",
                            previousButton: "Previous",
                            nextButton: "Next",
                            submitButton: this.isCreate() ? "Create submission form" : "Save submission form",
                            optional: "optional"
                        }}
                        isLoadingNextStep={this.state.submitting}
                        onNavigate={(event) => {
                            this.onWizardNavigate(event.detail.requestedStepIndex)
                        }}
                        onSubmit={this.onSubmit}
                        onCancel={() => {
                            this.props.navigate('/soca/applications')
                        }}
                        activeStepIndex={this.state.activeStep}
                        steps={[
                            {
                                title: 'Design the form',
                                description: <>The fields people fill in when they submit a job. Some names are kept for the scheduler: see <Link external href={`${docsUrl('update-hpc-application')}#reserved-parameter-names`}>Reserved parameter names</Link>.</>,
                                content: (
                                    <IdeaFormBuilder
                                        ref={this.formBuilder}
                                        params={this.getRecommendedJobParameters()}
                                        infoSection={this.isCreate() &&
                                            <div>
                                                <p>This starts from a sample form. Change it as you need, or choose <strong>Reset form</strong> to start empty.</p>
                                            </div>
                                        }
                                    />
                                )
                            },
                            {
                                title: 'Write the job script',
                                content: (
                                    <Container variant="default">
                                        <SpaceBetween direction="vertical" size="xl">
                                            <IdeaForm
                                                columns={2}
                                                ref={this.jobScriptForm}
                                                name="job-script-interpreter"
                                                showHeader={false}
                                                showActions={false}
                                                onStateChange={(event) => {
                                                    if (event.param.name === 'job_script_type') {
                                                        this.setState({
                                                            updatedApplication: {
                                                                ...this.state.updatedApplication,
                                                                job_script_type: event.value
                                                            }
                                                        })
                                                    }
                                                }}
                                                values={{
                                                    job_script_interpreter: this.state.updatedApplication.job_script_interpreter,
                                                    job_script_type: this.state.updatedApplication.job_script_type
                                                }}
                                                params={[
                                                    {
                                                        name: 'job_script_interpreter',
                                                        title: 'Interpreter',
                                                        data_type: 'str',
                                                        param_type: 'select',
                                                        default: 'pbs',
                                                        choices: [
                                                            {
                                                                title: 'PBS job script',
                                                                description: 'Submitted with qsub.',
                                                                value: 'pbs'
                                                            },
                                                            {
                                                                title: 'Linux shell script',
                                                                description: 'Run with /bin/bash.',
                                                                value: 'bash'
                                                            }
                                                        ]
                                                    },
                                                    {
                                                        name: 'job_script_type',
                                                        title: 'Template type',
                                                        data_type: 'str',
                                                        param_type: 'select',
                                                        default: 'jinja2',
                                                        choices: [
                                                            {
                                                                title: 'Simple',
                                                                description: 'Replaces %name% with the form value.',
                                                                value: 'default'
                                                            },
                                                            {
                                                                title: 'Advanced (Jinja2)',
                                                                description: 'A Jinja2 template: loops, conditions and filters.',
                                                                value: 'jinja2'
                                                            }
                                                        ]
                                                    }
                                                ]}/>
                                            <FormField
                                                label="Variables you can use"
                                                description="From the form you designed in the previous step."
                                            >
                                                <ul>
                                                    <li><AvailableVariable name="project_name"
                                                                           isReferenced={isVariableReferencedInScript('project_name')}
                                                                           isDefined={this.isVariableDefined('project_name')}
                                                                           required={true}
                                                                           description={"included automatically"}/></li>
                                                    <li><AvailableVariable name="cpus" isReferenced={isVariableReferencedInScript('cpus')}
                                                                           required={true}
                                                                           isDefined={this.isVariableDefined('cpus')}
                                                                           description={"used for node count computation"}/></li>
                                                    {this.isFormDesigned() && this.getDesignedFormVariables().map(param => {
                                                        if (param.param_type!.startsWith('heading')) {
                                                            return ''
                                                        }
                                                        if (param.name === 'cpus') {
                                                            return ''
                                                        }
                                                        if (param.name === 'project_name') {
                                                            return ''
                                                        }
                                                        if (!param.name) {
                                                            return ''
                                                        }
                                                        return <li key={param.name}>
                                                            <AvailableVariable name={param.name}
                                                                               isReferenced={isVariableReferencedInScript(param.name)}
                                                                               isDefined={this.isVariableDefined(param.name)}
                                                                               required={Utils.isTrue(param.validate?.required)}/>
                                                        </li>
                                                    })}
                                                </ul>
                                            </FormField>
                                            <FormField
                                                label="Job script"
                                                description="The script each job runs, filled in from the form."
                                                stretch={true}
                                            >
                                                <SpaceBetween size="xs" direction="vertical">
                                                    <CodeEditor
                                                        id="job-script-editor"
                                                        language={this.state.language}
                                                        value={this.state.jobScriptTemplate}
                                                        preferences={this.state.preferences}
                                                        onPreferencesChange={e => this.setState({
                                                            preferences: e.detail
                                                        })}
                                                        onChange={(e) => {
                                                            this.setState({
                                                                jobScriptTemplate: e.detail.value
                                                            })
                                                        }}
                                                        loading={false}
                                                    />
                                                    <Button variant="normal" onClick={this.onResetJobScript}>Reset job script</Button>
                                                </SpaceBetween>
                                            </FormField>
                                        </SpaceBetween>
                                    </Container>
                                )
                            },
                            {
                                title: 'Name and share it',
                                errorText: this.state.submitError || undefined,
                                content: (
                                    <ColumnLayout columns={2} minColumnWidth={320}>
                                        <Container variant="default">
                                            <SpaceBetween size="m" direction="vertical">
                                                <IdeaFormField
                                                    ref={this.titleFormField}
                                                    module="submit-application-profile"
                                                    param={{
                                                        name: 'title',
                                                        title: 'Title',
                                                        description: 'The name people pick when they submit a job.',
                                                        data_type: 'str',
                                                        param_type: 'text',
                                                        validate: {
                                                            required: true
                                                        },
                                                        default: this.state.updatedApplication.title
                                                    }}/>
                                                <IdeaFormField
                                                    ref={this.projectsFormField}
                                                    module="submit-application-profile"
                                                    value={this.state.project_ids}
                                                    onFetchOptions={event => {
                                                        return listAllProjects(AppContext.get().client().projects()).then(projects => {
                                                            let choices: any = []
                                                            projects.forEach(project => {
                                                                choices.push({
                                                                    title: project.title,
                                                                    value: project.project_id,
                                                                    description: project.name
                                                                })
                                                            })
                                                            return {
                                                                listing: choices
                                                            }
                                                        })
                                                    }}
                                                    param={{
                                                        name: 'project_ids',
                                                        title: 'Projects',
                                                        description: 'Only members of these projects see this form.',
                                                        param_type: 'select',
                                                        multiple: true,
                                                        data_type: 'str',
                                                        validate: {
                                                            required: true
                                                        },
                                                        dynamic_choices: true
                                                    }}/>
                                                <FormField label="Thumbnail"
                                                           description="A .jpg or .png image shown beside the title.">
                                                    <SpaceBetween size="xs" direction="horizontal" alignItems="center">
                                                        <input type="file"
                                                               hidden
                                                               style={{display: 'none'}}
                                                               ref={this.thumbnailInput}
                                                               accept="image/png,image/jpeg"
                                                               aria-label="Thumbnail image"
                                                               onChange={event => {
                                                                   const file = event.target.files?.[0]
                                                                   if (!file) return
                                                                   this.setState({thumbnailName: file.name})
                                                                   resizeApplicationIcon(file)
                                                                       .then(thumbnailData => this.setState({thumbnailData, submitError: ''}))
                                                                       .catch(() => this.setState({submitError: 'That image could not be read. Pick a .png or .jpg file.'}))
                                                               }}/>
                                                        <Button onClick={() => this.thumbnailInput.current?.click()}>Choose image</Button>
                                                        {this.state.thumbnailName && <span style={{color: 'var(--text-2)'}}>{this.state.thumbnailName}</span>}
                                                    </SpaceBetween>
                                                    {this.state.thumbnailData && <Box padding="m">
                                                        <img width={80} src={this.state.thumbnailData} alt="thumbnail"/>
                                                    </Box>}
                                                </FormField>
                                            </SpaceBetween>
                                        </Container>
                                    </ColumnLayout>
                                )
                            }
                        ]}
                    />
                }
            />
        )
    }
}

export default withRouter(UpdateHpcApplication)
