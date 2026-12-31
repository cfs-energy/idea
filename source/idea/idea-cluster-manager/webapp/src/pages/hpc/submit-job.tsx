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

import {buildBudgetUsage} from '../../components/job-budget-usage';
import React, {Component, RefObject} from "react";

import IdeaForm from "../../components/form";
import IdeaConfirm from "../../components/modals";
import {
    Alert,
    Box,
    Button, ButtonDropdown,
    ColumnLayout,
    Container, ExpandableSection,
    Form,
    FormField,
    Header, Icon, Link, Mono,
    Modal,
    Select, SelectProps,
    SegmentedControl, SpaceBetween, StatusIndicator, Table, TextFilter, Tiles
} from "../../ui";
import {
    HpcApplication, JobValidationResultEntry, QueueSummary,
    SocaInstanceTypeOptions,
    SocaJobEstimatedBOMCostLineItem,
    SocaUserInputChoice,
    SocaUserInputParamMetadata,
    SubmitJobResult
} from "../../client/data-model";
import {ProjectsClient, SchedulerClient} from "../../client";
import IdeaException from '../../common/exceptions'
import {AppContext} from "../../common";
import Utils, {encodeFileContent} from "../../common/utils";
import {TableProps} from "../../ui";
import {IdeaSideNavigationProps} from "../../components/side-navigation";
import {JobTemplate} from "../../service/job-templates-service";
import IdeaAppLayout, {IdeaAppLayoutProps} from "../../components/app-layout";
import {withRouter} from "../../navigation/navigation-utils";
import {updateJobScriptSelect} from "./pbs-select";
import {ncpusExceedsCoresMessage} from "./hpc-utils";

import {renderJobTemplate, replacePlaceholders} from "./job-template"
import {availabilityLabel, readingFromReadings} from "../../components/availability/availability"
import {formatInstanceSizeLabel, formatQueueSizesSummary} from "./instance-size"
import {JobResultSummary} from "./job-result-summary"
import {NoSchedulerState} from "./no-scheduler-state"
import "./hpc.css"
import {uuid} from "../../common/uuid";


export interface SubmitJobProps extends IdeaAppLayoutProps, IdeaSideNavigationProps {

}

export interface JobSizeEstimate {
    nodeCount: number
    cpusPerInstance: number
    instanceType: string
    // what sized it, so the alert can say why; hyperThreading: more than one thread per core
    cpus?: number
    hyperThreading?: boolean
    // the form's own Nodes value before it was set to the count the CPUs need
    nodesFrom?: number
}

/** The job's size in words: the CPUs asked for, the nodes they need and why, and a Nodes field the size overrode. */
/** Two letters for an application without a thumbnail: two words' first letters, or a one-word title's capitals (OpenFOAM: OF). */
export function appInitials(title?: string): string {
    const words = (title ?? '').split(/[\s_-]+/).filter(Boolean)
    if (words.length > 1) return (words[0][0] + words[1][0]).toUpperCase()
    const word = words[0] ?? ''
    const capitals = word.slice(1).match(/[A-Z0-9]/)
    return (word[0] ?? '').toUpperCase() + (capitals ? capitals[0] : word.slice(1, 2)).toUpperCase()
}

export function jobSizeText(estimate: JobSizeEstimate): React.ReactNode {
    // a type's vCPU count is threads x cores: with one thread per core a 32 vCPU type gives 16
    const each = estimate.hyperThreading === false ? `${estimate.cpusPerInstance} cores each, one thread per core` : `${estimate.cpusPerInstance} CPUs each`
    const nodes = estimate.nodeCount === 1 ? 'node' : 'nodes'
    return <>
        {estimate.cpus != null ? <><Mono>{estimate.cpus}</Mono> CPUs need </> : 'This job requests '}
        <Mono>{estimate.nodeCount}</Mono> {'\u00d7'} <Mono>{estimate.instanceType}</Mono> {nodes} ({each}), one EC2 instance per node.
        {estimate.nodesFrom != null && <> Nodes changed from <Mono>{estimate.nodesFrom}</Mono> to <Mono>{estimate.nodeCount}</Mono> to fit them.</>}
    </>
}

export interface SubmitJobState {
    splitPanelOpen: boolean

    showApplicationSelectModal: boolean
    applications: HpcApplication[]
    // the first list of applications has answered (or failed)
    applicationsLoaded?: boolean
    applicationFilterText: string,
    filteredApplications: HpcApplication[]
    selectedApplicationId: string | null
    selectedProject: SelectProps.Option | null
    projectOptions: SelectProps.Option[]
    projectValidationShown: boolean

    showJobTemplatesModal: boolean
    jobTemplates: JobTemplate[]
    jobTemplateFilterText: string,
    filteredJobTemplates: JobTemplate[]
    selectedJobTemplateId: string | null

    showSaveJobTemplatesModal: boolean

    jobSubmissionParameters: any
    application?: HpcApplication
    submitJobResult?: SubmitJobResult
    jobScript?: string
    activeTab: string

    jobSizeEstimate?: JobSizeEstimate
    queues: QueueSummary[]
    instanceOptionMap?: Map<string, SocaInstanceTypeOptions>
    hourlyRates?: Record<string, number>
    // capacity readings for the queues' instance types (Scheduler.ListInstanceAvailability)
    availability?: { [key: string]: any }
    errorMessage: string
    submitJobLoading: boolean
    dryRunLoading: boolean

    // idempotency key for Scheduler.SubmitJob. stable while the same submission is retried,
    // regenerated once a submission has been accepted so the next one is a new job.
    clientSubmissionId: string
}

// no. of compute nodes above which the user must explicitly confirm the submission.
const JOB_SIZE_CONFIRM_NODE_COUNT = 10

// job params that change the no. of compute nodes the job will request.
const JOB_SIZE_PARAMS = ['cpus', 'nodes', 'instance_type', 'ht_support', 'enable_ht_support', 'queue', 'queue_name']

const TAB_SUBMIT_JOB = 'submit-job'
const TAB_COST_ESTIMATES = 'cost-estimates'
const TAB_JOB_SCRIPT = 'job-script'
const TAB_JOB_PARAMETERS = 'job-parameters'

/** What a queue allows, as a sentence: plain-word sizes when specs are loaded, else instance types or rules text. */
export function queueRulesText(
    queue?: {name?: string, architecture?: string, instance_types?: string[], instance_type_rules?: string},
    optionMap?: ReadonlyMap<string, SocaInstanceTypeOptions>
): string {
    if (queue?.name && optionMap && optionMap.size > 0) {
        const plain = formatQueueSizesSummary(queue, optionMap)
        if (plain) {
            return plain
        }
    }
    const types = queue?.instance_types ?? []
    if (types.length > 0) {
        const list = types.length === 1 ? types[0] : `${types.slice(0, -1).join(', ')} and ${types[types.length - 1]}`
        return `Queue ${queue!.name} allows ${list}.`
    }
    return queue?.instance_type_rules ? `Queue ${queue.name}. ${queue.instance_type_rules}` : ''
}

/** The time the cost estimate covers: the walltime the job asks for, else the one hour the estimator assumes. */
const sentenceCase = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)

export function costBasisText(walltime?: string | null): string {
    const match = /^(\d+):(\d\d)(?::\d\d)?$/.exec(walltime ?? '')
    if (!match) {
        return 'for 1 hour (no run time limit set)'
    }
    const hours = Number(match[1]), minutes = Number(match[2])
    return `for ${[hours ? `${hours} hr` : '', minutes ? `${minutes} min` : ''].filter(Boolean).join(' ') || '1 hour'} requested`
}

/** The application picker for someone with no applications: why, and the way to run a job anyway. */
export function NoApplications({navigate}: {navigate: (path: string) => void}) {
    return <SpaceBetween size="s">
        <Box>No applications are available for your projects. Ask an administrator to add you to a project, or write your own job script.</Box>
        <Button onClick={() => navigate('/home/script-workbench')}>Write script</Button>
    </SpaceBetween>
}

class SubmitJob extends Component<SubmitJobProps, SubmitJobState> {

    jobSubmissionForm: RefObject<IdeaForm | null>
    saveJobTemplateForm: RefObject<IdeaForm | null>
    jobSizeConfirmModal: RefObject<IdeaConfirm | null>
    instanceTypeOptionsCacheKey: string | null
    instanceTypeOptionsCache: SocaInstanceTypeOptions[]
    jobSizeEstimateTimeout: any | null = null

    constructor(props: SubmitJobProps) {
        super(props);
        this.jobSubmissionForm = React.createRef()
        this.saveJobTemplateForm = React.createRef()
        this.jobSizeConfirmModal = React.createRef()
        this.instanceTypeOptionsCacheKey = null
        this.instanceTypeOptionsCache = []
        this.state = {
            splitPanelOpen: false,

            queues: [],
            applications: [],
            applicationFilterText: '',
            filteredApplications: [],
            selectedApplicationId: null,
            selectedProject: null,
            projectOptions: [],
            projectValidationShown: false,

            jobSubmissionParameters: {},

            showJobTemplatesModal: false,
            jobTemplates: [],
            jobTemplateFilterText: '',
            filteredJobTemplates: [],
            selectedJobTemplateId: null,

            showSaveJobTemplatesModal: false,

            showApplicationSelectModal: false,
            activeTab: 'submit-job',

            errorMessage: '',
            submitJobLoading: false,
            dryRunLoading: false,

            clientSubmissionId: uuid()
        }
    }

    getSchedulerClient(): SchedulerClient {
        return AppContext.get().client().scheduler()
    }

    getProjectsClient(): ProjectsClient {
        return AppContext.get().client().projects()
    }

    getJobSubmissionForm(): IdeaForm {
        return this.jobSubmissionForm.current!
    }

    getJobSizeConfirmModal(): IdeaConfirm {
        return this.jobSizeConfirmModal.current!
    }

    getSaveJobTemplateForm(): IdeaForm {
        return this.saveJobTemplateForm.current!
    }

    isSchedulerDeployed(): boolean {
        try {
            return AppContext.get().getClusterSettingsService().isSchedulerDeployed() !== false
        } catch {
            return true
        }
    }

    loadSizeMetadata(queues: QueueSummary[], extraTypes: string[] = []) {
        const types = Array.from(new Set([
            ...queues.flatMap(q => q.instance_types ?? []),
            ...extraTypes,
        ].filter(Boolean)))
        if (types.length === 0) {
            return
        }
        const firstQueue = queues[0]?.name
        Promise.all([
            firstQueue
                ? this.getSchedulerClient().getInstanceTypeOptions({queue_name: firstQueue, instance_types: types}).catch(() => ({instance_types: []}))
                : Promise.resolve({instance_types: []}),
            AppContext.get().client().myCosts().getInstanceTypeRates({instance_types: types}).catch(() => ({rates: {}})),
        ]).then(([optRes, rateRes]) => {
            const map = new Map<string, SocaInstanceTypeOptions>(this.state.instanceOptionMap ?? [])
            for (const opt of optRes.instance_types ?? []) {
                if (opt.name) {
                    map.set(opt.name, opt)
                }
            }
            this.setState({
                instanceOptionMap: map,
                hourlyRates: {...(this.state.hourlyRates ?? {}), ...(rateRes.rates ?? {})}
            })
        }).catch(() => undefined)
    }

    componentDidMount() {
        if (!this.isSchedulerDeployed()) {
            return
        }
        // the page opens on the list of forms, so a job is one click from here
        this.getSchedulerClient().getUserApplications({})
            .then(result => this.setState({applications: result.applications ?? [], filteredApplications: result.applications ?? [], applicationsLoaded: true}))
            .catch(error => {
                this.setState({applicationsLoaded: true})
                this.onError(error, 'Failed to list applications')
            })
        this.getSchedulerClient().listQueues()
            .then(result => {
                const queues = result.listing ?? []
                this.setState({queues})
                this.loadSizeMetadata(queues)
            })
            .catch(() => this.setState({queues: []}))
        // a hint only: no readings, no badges
        this.getSchedulerClient().listInstanceAvailability()
            .then(result => this.setState({availability: result.readings ?? {}}))
            .catch(() => undefined)
        this.initialize()
    }

    getErrorMessage = (error: any): string => {
        if (Utils.isNotEmpty(error?.message)) {
            return error.message
        }
        if (Utils.isNotEmpty(error?.errorCode)) {
            return 'The request failed. Try again; if it repeats, tell an administrator.'
        }
        return `${error}`
    }

    onError = (error: any, header: string) => {
        this.props.onFlashbarChange({
            items: [
                {
                    type: 'error',
                    header: header,
                    content: this.getErrorMessage(error),
                    dismissible: true
                }
            ]
        })
    }

    componentWillUnmount() {
        if (this.jobSizeEstimateTimeout) {
            clearTimeout(this.jobSizeEstimateTimeout)
            this.jobSizeEstimateTimeout = null
        }
    }

    /** A restored project is selected only when the application still offers it; otherwise none is preselected so a job is never billed to the wrong project. */
    loadApplication(application: HpcApplication, restoredProject?: string) {
        let projectOptions: any = []
        application.projects?.forEach(project => {
            projectOptions.push({
                label: project.title,
                description: `Project Code: ${project.name}`,
                value: project.name
            })
        })
        const appInstanceChoices: string[] = []
        application.form_template?.sections?.forEach(section => {
            section.params?.forEach(param => {
                if (param.name === 'instance_type') {
                    param.choices?.forEach(choice => {
                        if (typeof choice.value === 'string') {
                            appInstanceChoices.push(choice.value)
                        }
                    })
                }
            })
        })
        if (appInstanceChoices.length > 0 && this.state.queues.length > 0) {
            this.loadSizeMetadata(this.state.queues, appInstanceChoices)
        }
        this.setState({
            application: {
                ...application
            },
            selectedApplicationId: null,
            showApplicationSelectModal: false,
            projectOptions: projectOptions,
            projectValidationShown: false,
            selectedProject: restoredProject !== undefined
                ? projectOptions.find((option: SelectProps.Option) => option.value === restoredProject) ?? null
                : projectOptions.length === 1
                    ? projectOptions[0]
                    : null
        })
    }

    initialize(stateBase64?: string | null) {

        const queryParams = new URLSearchParams(this.props.location.search)
        if (stateBase64 == null) {
            stateBase64 = queryParams.get('state')
        } else {
            this.updateUrlState(stateBase64)
        }

        let state: any = null
        if (stateBase64) {
            // ?state= is user-editable and template_data comes from stored job templates;
            // a corrupt value must not throw inside componentDidMount and blank the page
            try {
                const bytes = atob(stateBase64)
                let json = bytes
                try {
                    json = new TextDecoder('utf-8', {fatal: true}).decode(Uint8Array.from(bytes, (char) => char.charCodeAt(0)))
                } catch {
                    // templates saved before 26.11.2 hold é as one Latin-1 byte, which is not valid UTF-8
                }
                state = JSON.parse(json)
            } catch (error) {
                console.error('failed to decode job submission state', error)
                state = null
            }
        }

        if (state && state.applicationId) {
            this.getSchedulerClient().getUserApplications({
                application_ids: [state.applicationId]
            }).then(result => {
                if (result.applications?.length > 0) {
                    this.loadApplication(result.applications[0], Utils.isEmpty(state.project) ? undefined : state.project)
                }
            }).catch(error => {
                this.onError(error, 'Failed to load the application')
            })
        }

        let jobSubmissionParameters: any = null
        if (state && state.params) {
            jobSubmissionParameters = state.params
        }

        const inputFile = queryParams.get('input_file')
        if (inputFile) {
            jobSubmissionParameters = {
                ...jobSubmissionParameters,
                input_file: inputFile,
                job_name: inputFile.substring(inputFile.lastIndexOf('/') + 1, inputFile.length)
                    .replaceAll(`.`, '_')
                    .replaceAll(/\s+/g, '_')  // Replace spaces with underscores
                    .replace(/[^A-Za-z0-9_-]/g, '')  // Remove any other invalid characters
                    .substring(0, 50),  // Limit to 50 characters to match backend validation
            }
        }

        this.setState({
            jobSubmissionParameters: jobSubmissionParameters
        })
    }

    buildUrlState = () => {
        // the address, browser history and saved templates never carry a password field's value
        const passwords = new Set((this.state.application?.form_template?.sections ?? [])
            .flatMap(section => section.params ?? [])
            .filter(param => param.param_type === 'password')
            .map(param => param.name))
        // the form holds what is typed; the state copy is filled only by a preview or submit
        const source = this.getJobSubmissionFormValues() ?? this.state.jobSubmissionParameters
        const params = source == null ? source
            : Object.fromEntries(Object.entries(source).filter(([name]) => !passwords.has(name)))
        const state = {
            project: this.state.selectedProject?.value,
            applicationId: this.state.application?.application_id,
            params: params
        }
        return encodeFileContent(JSON.stringify(state))
    }

    updateUrlState = (stateBase64?: string) => {
        if (stateBase64) {
            this.props.searchParams.set('state', stateBase64)
        } else {
            this.props.searchParams.set('state', this.buildUrlState())
        }
        this.props.setSearchParams(this.props.searchParams)
    }

    resetForm() {
        this.setState({
            application: undefined,
            submitJobResult: undefined,
            jobSizeEstimate: undefined
        }, () => {
            // set() alone changed the object and left ?state= in the address, so a reload restored the form
            this.props.searchParams.delete('state')
            this.props.setSearchParams(this.props.searchParams)
        })
    }

    buildApplicationSelectModal() {
        const onCancel = () => {
            this.setState({
                selectedApplicationId: null,
                showApplicationSelectModal: false
            })
        }
        return (
            <Modal visible={this.state.showApplicationSelectModal}
                   size="large"
                   onDismiss={onCancel}
                   header="Choose an application"
                   footer={
                       <Box float="right">
                           <SpaceBetween size="xs" direction="horizontal">
                               <Button variant="normal" onClick={onCancel}>Cancel</Button>
                               <Button variant="primary"
                                       disabled={this.state.selectedApplicationId == null}
                                       onClick={() => {
                                           this.state.applications.forEach(application => {
                                               if(application.application_id === this.state.selectedApplicationId) {
                                                   this.loadApplication(application)
                                               }
                                           })
                                       }}>Select</Button>
                           </SpaceBetween>
                       </Box>
                   }
            >
                <div className="hpc-modal-scroll">
                    {this.state.applications.length === 0 ? <NoApplications navigate={this.props.navigate}/> :
                    <SpaceBetween size="m" direction="vertical">
                        <TextFilter
                            filteringText={this.state.applicationFilterText}
                            filteringPlaceholder="Search available applications"
                            onChange={(event) => {
                                this.setState({
                                    applicationFilterText: event.detail.filteringText
                                })
                            }}
                            onDelayedChange={(event) => {
                                const filteringText = event.detail.filteringText.trim().toLowerCase()
                                let filteredApplications: HpcApplication[] = []
                                if (Utils.isEmpty(filteringText)) {
                                    filteredApplications = [...this.state.applications]
                                } else {
                                    this.state.applications.forEach((application) => {
                                        if (application.title) {
                                            if (application.title.trim().toLowerCase().includes(filteringText)) {
                                                filteredApplications.push(application)
                                            }
                                        }
                                    })
                                }
                                this.setState({
                                    filteredApplications: filteredApplications
                                })
                            }}
                        />
                        <Tiles
                            value={this.state.selectedApplicationId}
                            onChange={(event) => this.setState({
                                selectedApplicationId: event.detail.value
                            })}
                            columns={4}
                            items={this.state.filteredApplications.map((application) => {
                                return {
                                    label: application.title!,
                                    value: application.application_id!,
                                    image: (
                                        this.getApplicationImage(application)
                                    )
                                }
                            })}
                        />
                    </SpaceBetween>}
                </div>
            </Modal>
        )
    }

    loadAllJobTemplates(): Promise<boolean> {
        return new Promise((resolve, reject) => {
            AppContext.get().jobTemplates().listJobTemplates().then(jobTemplates => {
                this.setState({
                    jobTemplates: [...jobTemplates],
                    filteredJobTemplates: [...jobTemplates]
                }, () => {
                    resolve(true)
                })
            }).catch(error => {
                reject(error)
            })
        })
    }

    showJobTemplatesSelectionModal() {
        this.loadAllJobTemplates().then(() => {
            this.setState({
                showJobTemplatesModal: true
            })
        }).catch(error => {
            this.onError(error, 'Failed to load job templates')
        })
    }

    showSaveJobTemplateForm() {
        this.loadAllJobTemplates().then(() => {
            this.setState({
                showSaveJobTemplatesModal: true
            }, () => {
                this.getSaveJobTemplateForm().showModal()
            })
        }).catch(error => {
            this.onError(error, 'Failed to load job templates')
        })
    }

    buildSaveJobTemplateForm() {
        const getJobTemplateChoices = () => {
            return this.state.jobTemplates.map(template => {
                return {
                    title: template.title,
                    description: template.description,
                    value: template.id!
                }
            })
        }
        const onCancel = () => {
            this.setState({
                showSaveJobTemplatesModal: false
            })
        }
        return (
            <IdeaForm ref={this.saveJobTemplateForm}
                      name="save-job-template"
                      modal={true}
                      modalSize="medium"
                      title="Save job template"
                      description="You can create a new job template or update an existing one"
                      onCancel={onCancel}
                      onStateChange={(event) => {
                          if (event.param.name === 'job_template_id') {
                              const found = this.state.jobTemplates.find(jobTemplate => jobTemplate.id === event.value)
                              if (found) {
                                  this.getSaveJobTemplateForm().setParamValue('title', found.title)
                                  this.getSaveJobTemplateForm().setParamValue('description', found.description)
                              }
                          }
                      }}
                      onSubmit={() => {
                          if (!this.getSaveJobTemplateForm().validate()) {
                              return
                          }

                          const values = this.getSaveJobTemplateForm().getValues()
                          if (values.create_new) {
                              AppContext.get().jobTemplates().createJobTemplate({
                                  title: values.title,
                                  description: values.description,
                                  template_data: this.buildUrlState()
                              }).catch(error => {
                                  this.onError(error, 'Failed to save the job template')
                              }).finally(onCancel)
                          } else {
                              AppContext.get().jobTemplates().updateJobTemplate({
                                  id: values.job_template_id,
                                  title: values.title,
                                  description: values.description,
                                  template_data: this.buildUrlState()
                              }).catch(error => {
                                  this.onError(error, 'Failed to update the job template')
                              }).finally(onCancel)
                          }
                      }}
                      params={[
                          {
                              name: 'create_new',
                              title: 'Create new Job Template?',
                              description: 'Check to create a new one, or no to select an existing job template',
                              data_type: 'bool',
                              param_type: 'confirm',
                              default: true
                          },
                          {
                              title: 'Job Template',
                              name: 'job_template_id',
                              description: 'Select an existing job template',
                              param_type: 'select',
                              data_type: 'str',
                              choices: getJobTemplateChoices(),
                              validate: {
                                  required: true
                              },
                              when: {
                                  param: 'create_new',
                                  eq: false
                              }
                          },
                          {
                              title: 'Title',
                              name: 'title',
                              description: 'Enter a title for your job template',
                              param_type: 'text',
                              data_type: 'str',
                              validate: {
                                  required: true
                              }
                          },
                          {
                              title: 'Description',
                              name: 'description',
                              description: 'Enter a description for your job template',
                              param_type: 'text',
                              data_type: 'str',
                              multiline: true,
                              validate: {
                                  required: true
                              }
                          }
                      ]}
            />
        )
    }

    buildJobTemplatesSelectionModal() {
        const onCancel = () => {
            this.setState({
                selectedJobTemplateId: null,
                showJobTemplatesModal: false
            })
        }
        const onDeleteJobTemplate = () => {
            AppContext.get().jobTemplates().deleteJobTemplate(this.state.selectedJobTemplateId!).then(() => {
                this.loadAllJobTemplates().catch(error => {
                    this.onError(error, 'Failed to load job templates')
                }).finally(() => {
                    this.setState({
                        selectedJobTemplateId: null
                    })
                })
            }).catch(error => {
                this.onError(error, 'Failed to delete the job template')
            })
        }
        const onLoadJobTemplate = () => {
            AppContext.get().jobTemplates().getJobTemplate(this.state.selectedJobTemplateId!).then(jobTemplate => {
                this.setState({
                    selectedJobTemplateId: null,
                    showJobTemplatesModal: false,
                    errorMessage: ''
                }, () => {
                    this.initialize(jobTemplate.template_data)
                })
            }).catch(error => {
                this.onError(error, 'Failed to load the job template')
            })
        }
        return (
            <Modal visible={this.state.showJobTemplatesModal}
                   size="large"
                   onDismiss={onCancel}
                   header="Load a job template"
                   footer={
                       <div>
                           <Box float="left">
                               <SpaceBetween size="xs" direction="horizontal">
                                   <Button variant="normal"
                                           disabled={this.state.selectedJobTemplateId == null}
                                           onClick={onDeleteJobTemplate}>Delete</Button>
                               </SpaceBetween>
                           </Box>
                           <Box float="right">
                               <SpaceBetween size="xs" direction="horizontal">
                                   <Button variant="normal" onClick={onCancel}>Cancel</Button>
                                   <Button variant="primary"
                                           disabled={this.state.selectedJobTemplateId == null}
                                           onClick={onLoadJobTemplate}>Load job template</Button>
                               </SpaceBetween>
                           </Box>
                       </div>
                   }
            >
                <div className="hpc-modal-scroll">
                    <SpaceBetween size="m" direction="vertical">
                        <TextFilter
                            filteringText={this.state.jobTemplateFilterText}
                            filteringPlaceholder="Find job templates"
                            onChange={(event) => {
                                this.setState({
                                    jobTemplateFilterText: event.detail.filteringText
                                })
                            }}
                            onDelayedChange={(event) => {
                                const filteringText = event.detail.filteringText.trim().toLowerCase()
                                let filteredJobTemplates: JobTemplate[] = []
                                if (Utils.isEmpty(filteringText)) {
                                    filteredJobTemplates = [...this.state.jobTemplates]
                                } else {
                                    this.state.jobTemplates.forEach((jobTemplate) => {
                                        if (jobTemplate.title) {
                                            if (jobTemplate.title.trim().toLowerCase().includes(filteringText)) {
                                                filteredJobTemplates.push(jobTemplate)
                                            }
                                        }
                                    })
                                }
                                this.setState({
                                    filteredJobTemplates: filteredJobTemplates
                                })
                            }}
                        />
                        <Tiles
                            value={this.state.selectedJobTemplateId}
                            onChange={(event) => this.setState({
                                selectedJobTemplateId: event.detail.value
                            })}
                            columns={3}
                            items={this.state.filteredJobTemplates.map((jobTemplate) => {
                                return {
                                    label: jobTemplate.title!,
                                    description: jobTemplate.description,
                                    value: jobTemplate.id!
                                }
                            })}
                        />
                    </SpaceBetween>
                </div>
            </Modal>
        )
    }

    getJobSubmissionFormTemplateParams(): SocaUserInputParamMetadata[] {
        if (this.state.application && this.state.application.form_template) {
            if (this.state.application.form_template.sections && this.state.application.form_template.sections.length > 0) {
                return this.state.application.form_template.sections[0].params!
            }
        }
        return []
    }

    hasFormTemplate = () => {
        if (!this.state.application) {
            return false
        }
        if (!this.state.application.form_template) {
            return false
        }
        if (!this.state.application.form_template.sections) {
            return false
        }
        if (this.state.application.form_template.sections.length === 0) {
            return false
        }
        if (!this.state.application.form_template.sections[0].params) {
            return false
        }
        if (this.state.application.form_template.sections[0].params.length === 0) {
            return false
        }
        return true
    }

    getApplicationImage(application: HpcApplication) {
        if (application.thumbnail_data) {
            return <img
                width={60}
                src={application.thumbnail_data}
                alt={application.title}
            />
        } else if (application.thumbnail_url) {
            return <img
                width={60}
                src={application.thumbnail_url}
                alt={application.title}
            />
        } else {
            // no thumbnail: the title's initials in a quiet square, never the words "No Image"
            return <span className="hpc-app-initials" aria-hidden="true">{appInitials(application.title)}</span>
        }
    }

    buildApplicationCard(application: HpcApplication) {
        return <SpaceBetween direction="horizontal" size="xs" alignItems="center">
            {this.getApplicationImage(application)}
            <span>{application.title}</span>
        </SpaceBetween>
    }

    getJobSubmissionFormParamsWithQueueHint(): SocaUserInputParamMetadata[] {
        const params = this.getJobSubmissionFormTemplateParams()
        const values = this.getJobSubmissionFormValues()
        const queueValue = (name: string) => values?.[name]
            ?? this.state.jobSubmissionParameters?.[name]
            ?? params.find(param => param.name === name)?.default
        const queueName = queueValue('queue_name') || queueValue('queue')
        const queue = this.state.queues.find(queue => queue.name === queueName)
        const readings = this.state.availability
        const optionMap = this.state.instanceOptionMap ?? new Map<string, SocaInstanceTypeOptions>()
        const rates = this.state.hourlyRates ?? {}
        // every instance-type choice carries its level and specs-first label (vCPU, memory, GPU, price, EC2 type second)
        const withLevel = (choice: SocaUserInputChoice): SocaUserInputChoice => {
            if (choice.options) {
                return {...choice, options: choice.options.map(withLevel)}
            }
            const name = typeof choice.value === 'string' ? choice.value : undefined
            const reading = name ? readingFromReadings(readings, name) : undefined
            const opt = name ? optionMap.get(name) : undefined
            const rate = name ? rates[name] : undefined
            const formattedTitle = name && (opt || rate != null)
                ? formatInstanceSizeLabel(name, opt, rate)
                : choice.title
            return {
                ...choice,
                title: formattedTitle,
                ...(reading ? {availability: reading.level, availability_confirmed: reading.confirmed} : {})
            }
        }
        const defaultsNow = (queue?.instance_types ?? [])
            .map(type => [type, readingFromReadings(readings, type)] as const)
            .filter(([, reading]) => reading)
            .map(([type, reading]) => `${type} ${availabilityLabel(reading!).toLowerCase()}`)
        return params.map(param => param.name !== 'instance_type' ? param : {
            ...param,
            choices: param.choices?.map(withLevel),
            description: [
                param.description,
                queueRulesText(queue, optionMap),
                !param.choices?.length && defaultsNow.length ? `Capacity right now: ${defaultsNow.join(', ')}.` : '',
            ].filter(Boolean).join(' ')
        })
    }

    /** The walltime the job asks for: the dry run's own reading of the script, else the script's directive. */
    requestedWalltime(): string | undefined {
        return this.state.submitJobResult?.job?.params?.walltime
            ?? /#PBS\s+-l\s+(?:\S*,)?walltime=(\d+:\d\d(?::\d\d)?)/.exec(this.state.jobScript ?? '')?.[1]
    }

    buildSubmitJobForm() {

        const getProjectErrorText = () => {
            if (this.state.selectedProject || !this.state.projectValidationShown) {
                return ''
            }
            return 'Project is required to submit the job'
        }

        return (
            <div>
                <Form variant="embedded">
                    <SpaceBetween size="l" direction="vertical">
                        {this.state.application ? <FormField label="Application">
                            <SpaceBetween size="m" direction="horizontal" alignItems="center">
                                <div className={"hpc-application-card"}>
                                    {this.buildApplicationCard(this.state.application)}
                                </div>
                                <Button variant="normal" onClick={() => this.setState({showApplicationSelectModal: true, filteredApplications: [...this.state.applications]})}>Change</Button>
                            </SpaceBetween>
                        </FormField> : this.buildApplicationChoices()}
                        {this.state.application && <FormField label="Project"
                                    description="The project this job is charged to."
                                    errorText={getProjectErrorText()}
                        >
                            <Select selectedOption={this.state.selectedProject}
                                    options={this.state.projectOptions}
                                    placeholder="Choose a project"
                                    onChange={(event) => {
                                        this.setState({
                                            selectedProject: event.detail.selectedOption,
                                            projectValidationShown: true
                                        })
                                    }}
                            />
                        </FormField>}
                        {this.hasFormTemplate() &&
                            <IdeaForm
                                ref={this.jobSubmissionForm}
                                name="job-submission-form"
                                columns={1}
                                showHeader={false}
                                showActions={false}
                                values={this.state.jobSubmissionParameters}
                                onStateChange={(event) => {
                                    if (['queue', 'queue_name'].includes(event.param.name!)) {
                                        this.setState({}) // refresh the instance type description from the form's current queue
                                    }
                                    if (JOB_SIZE_PARAMS.includes(event.param.name!)) {
                                        this.scheduleJobSizeEstimate()
                                    }
                                }}
                                params={this.getJobSubmissionFormParamsWithQueueHint()}/>
                        }
                        {this.buildJobSizeEstimate()}
                    </SpaceBetween>
                </Form>
            </div>
        )
    }

    /** Before anything is chosen the page is the list of submission forms: each one a button that opens its form. */
    buildApplicationChoices() {
        if (!this.state.applicationsLoaded) {
            return <StatusIndicator type="loading">Loading applications</StatusIndicator>
        }
        if (this.state.applications.length === 0) {
            return <NoApplications navigate={this.props.navigate}/>
        }
        // the projects line only helps when the applications differ in who can use them
        const projectsOf = (application: HpcApplication) => (application.projects ?? []).map(project => project.title || project.name).join(', ')
        const sameProjects = new Set(this.state.applications.map(projectsOf)).size === 1
        return <section aria-labelledby="hpc-app-choices-title">
            <h3 id="hpc-app-choices-title" className="hpc-app-choices__title">Choose an application</h3>
            <p className="hpc-app-choices__text">Each one opens a form for its job. To run a script of your own, use Write script, or <Button variant="inline-link" onClick={() => this.showJobTemplatesSelectionModal()}>load a saved template</Button>.</p>
            <ul className="hpc-app-choices">
                {this.state.applications.map(application => <li key={application.application_id}>
                    <button type="button" className="hpc-app-choice" onClick={() => this.loadApplication(application)}>
                        <span className="hpc-app-choice__title">{application.title}</span>
                        {application.description && <span className="hpc-app-choice__text">{application.description}</span>}
                        {!sameProjects && !!application.projects?.length && <span className="hpc-app-choice__meta">{projectsOf(application)}</span>}
                    </button>
                </li>)}
            </ul>
        </section>
    }

    buildJobSizeEstimate() {
        const jobSizeEstimate = this.state.jobSizeEstimate
        if (!jobSizeEstimate) {
            return
        }
        const isLargeJob = jobSizeEstimate.nodeCount >= JOB_SIZE_CONFIRM_NODE_COUNT
        return (
            <Alert type={(isLargeJob) ? 'warning' : 'info'} header="Compute nodes">
                {jobSizeText(jobSizeEstimate)}
                {isLargeJob && <p>The node count comes from the CPUs. Ask for fewer CPUs if this is more than you meant.</p>}
            </Alert>
        )
    }

    buildJobSizeConfirmModal() {
        const jobSizeEstimate = this.state.jobSizeEstimate
        return (
            <IdeaConfirm ref={this.jobSizeConfirmModal}
                         title="Confirm job size"
                         confirmLabel="Submit job"
                         onConfirm={this.runSubmitJob}>
                <Alert type="warning">
                    {jobSizeEstimate && jobSizeText(jobSizeEstimate)} The node count comes from the CPUs: cancel and ask for fewer if this is more than you meant.
                </Alert>
            </IdeaConfirm>
        )
    }

    onDryRun = () => {
        // clear the previous result so a failed run doesn't leave the last success on screen.
        // pin the form tab: with submitJobResult unset, the result tabs are disabled and would render blank.
        this.setState({
            errorMessage: '',
            submitJobResult: undefined,
            activeTab: 'submit-job',
            dryRunLoading: true,
            projectValidationShown: true
        })
        this.submitJob(true)
            .then(() => {
                this.setState({
                    activeTab: 'submit-job',
                    dryRunLoading: false
                })
            }, (error) => {
                this.setState({
                    errorMessage: this.getErrorMessage(error),
                    activeTab: 'submit-job',
                    dryRunLoading: false
                })
            })
    }

    onSubmitJob = () => {
        // the previous dry-run result is NOT cleared here: cancelling the size confirmation
        // modal must be a no-op, so clearing waits until runSubmitJob() actually runs.
        this.setState({
            errorMessage: '',
            submitJobLoading: true,
            projectValidationShown: true
        }, () => {
            // a job that provisions more than a handful of instances must be confirmed by the user.
            // a transient estimate failure skips confirmation; max_nodes_per_job on the server is the backstop.
            this.updateJobSizeEstimate().then(jobSizeEstimate => {
                if (jobSizeEstimate && jobSizeEstimate.nodeCount >= JOB_SIZE_CONFIRM_NODE_COUNT) {
                    this.setState({
                        submitJobLoading: false
                    }, () => {
                        this.getJobSizeConfirmModal().show()
                    })
                } else {
                    this.runSubmitJob()
                }
            })
        })
    }

    runSubmitJob = () => {
        this.setState({
            errorMessage: '',
            submitJobResult: undefined,
            activeTab: 'submit-job',
            submitJobLoading: true
        }, () => {
            this.submitJob(false)
                .then(() => {
                    this.setState({
                        activeTab: 'submit-job',
                        submitJobLoading: false
                    })
                }, (error) => {
                    this.setState({
                        errorMessage: this.getErrorMessage(error),
                        activeTab: 'submit-job',
                        submitJobLoading: false
                    })
                })
        })
    }

    buildEmptyTabMessage = () => {
        return <Box color="text-body-secondary">
            <div><strong>Dry run</strong> checks the job, its cost and your service quotas without queueing it.</div>
            <div><strong>Submit job</strong> queues it.</div>
        </Box>
    }

    buildCostEstimates() {

        const getColumnDefinitions = (): TableProps.ColumnDefinition<SocaJobEstimatedBOMCostLineItem>[] => {
            return [
                {
                    id: 'title',
                    header: 'Item',
                    cell: item => item.title
                },
                {
                    id: 'qty',
                    header: 'Qty',
                    align: 'end',
                    cell: item => <Mono>{(item.quantity ?? 0).toFixed(2)}</Mono>
                },
                {
                    id: 'unit',
                    header: 'Unit',
                    cell: item => item.unit
                },
                {
                    id: 'unit-price',
                    header: 'Unit price',
                    align: 'end',
                    cell: item => <Mono>{Utils.getFormattedAmount(item.unit_price)}</Mono>
                },
                {
                    id: 'total-price',
                    header: 'Total price',
                    align: 'end',
                    cell: item => <Mono className="hpc-money">{Utils.getFormattedAmount(item.total_price)}</Mono>
                }
            ]
        }

        if (this.state.submitJobResult && this.state.submitJobResult.estimated_bom_cost) {
            const estimated_bom_cost = this.state.submitJobResult.estimated_bom_cost
            return (
                <ColumnLayout columns={1}>
                    {!estimated_bom_cost.price_unavailable &&
                        <Table items={(estimated_bom_cost.line_items) ? estimated_bom_cost.line_items! : []}
                               columnDefinitions={getColumnDefinitions()}/>}

                    {/* the total on one row with its price; what it covers on a quiet line under it */}
                    <div className="hpc-estimate-total">
                        <h3>Estimated total</h3>
                        <h3 className="hpc-estimate-total__price">{estimated_bom_cost.price_unavailable ? 'Price not available' : Utils.getFormattedAmount(estimated_bom_cost?.line_items_total)}</h3>
                        <p className="hpc-estimate-total__basis">{sentenceCase(costBasisText(this.requestedWalltime()))}</p>
                    </div>

                    <ExpandableSection header="How these numbers are worked out">
                        <p>These numbers are just an estimate.</p>
                        <ul>
                            <li>Does not reflect any additional charges such as network or storage transfer, usage of io1 volume (default to
                                gp3)
                            </li>
                            <li>Compute rate is retrieved for your running region</li>
                            <li>FSx Persistent Baseline: (50 MB/s/TiB baseline, up to 1.3 GB/s/TiB burst)</li>
                            <li>FSx Scratch Baseline: (200 MB/s/TiB baseline, up to 1.3 GB/s/TiB burst)</li>
                            <li>EBS/FSx rates as of May 2020 based on us-east-1</li>
                        </ul>
                    </ExpandableSection>
                </ColumnLayout>
            )
        } else {
            return this.buildEmptyTabMessage()
        }
    }

    buildServiceQuotas() {
        if (this.state.submitJobResult?.service_quotas) {
            return <ColumnLayout columns={1}>
                <Table items={this.state.submitJobResult.service_quotas}
                       columnDefinitions={[
                           {
                               id: 'name',
                               header: 'Quota Name',
                               cell: q => q.quota_name
                           },
                           {
                               id: 'available',
                               header: 'Available',
                               cell: q => q.available
                           },
                           {
                               id: 'consumed',
                               header: 'Consumed',
                               cell: q => q.consumed
                           },
                           {
                               id: 'desired',
                               header: 'Desired',
                               cell: q => q.desired
                           }
                       ]}/>
            </ColumnLayout>
        } else {
            return this.buildEmptyTabMessage()
        }
    }

    buildBudgetUsage() {

        const hasBudget = () => {
            return typeof this.state.submitJobResult?.budget_usage !== 'undefined'
        }

        const hasBudgetError = () => {
            if (!this.state.submitJobResult?.incidentals?.results) return false;
            return this.state.submitJobResult.incidentals.results.some(result =>
                result.error_code === 'Budgets.LimitExceeded' &&
                result.message && result.message.includes('Budget not found')
            );
        }

        if (this.isSubmitted()) {
            if (hasBudgetError()) {
                return <Box color="text-status-error">
                    <StatusIndicator type="error">
                        Budget not found for project: <strong>{this.state.selectedProject?.label}</strong>.
                        The configured budget no longer exists in AWS Budgets.
                    </StatusIndicator>
                </Box>
            } else if (hasBudget()) {
                const budget = this.state.submitJobResult?.budget_usage!

                if (this.state.submitJobResult?.estimated_bom_cost?.price_unavailable) {
                    return <Box>Budget impact can't be calculated without a price.</Box>
                }

                return buildBudgetUsage(budget, undefined, true)
            } else {
                return <Box color="text-body-secondary">
                    Budgets are not enabled for project: <strong>{this.state.selectedProject?.label}</strong>
                </Box>
            }
        }
    }

    isSubmitted = () => {
        return typeof this.state.submitJobResult?.job !== 'undefined'
    }

    hasSubmitJobResult = () => {
        return this.state.submitJobResult != null
    }

    // a successful dry run returns accepted = false, and a job script submitted via the bash
    // interpreter is accepted without a job object.
    isAccepted = () => {
        return this.isSubmitted() || Utils.asBoolean(this.state.submitJobResult?.accepted)
    }

    hasSubmissionErrors = () => {
        return Utils.isNotEmpty(this.state.errorMessage)
    }

    isDryRun = () => {
        return this.hasSubmitJobResult() && Utils.asBoolean(this.state.submitJobResult?.dry_run)
    }

    hasValidationErrors = () => {
        return this.state.submitJobResult?.validations &&
            this.state.submitJobResult.validations.results &&
            this.state.submitJobResult.validations.results?.length > 0
    }

    hasIncidentalErrors = () => {
        return this.state.submitJobResult?.incidentals &&
            this.state.submitJobResult.incidentals.results &&
            this.state.submitJobResult.incidentals.results?.length > 0
    }

    showTab = (tabId: string) => {
        this.setState({
            activeTab: tabId
        })
    }

    buildSubmitJobResults() {
        // gate on the result and not on result.job: a rejected job is returned without a job object,
        // carrying the validations that explain the rejection.
        if (this.hasSubmitJobResult() && this.state.submitJobResult) {
            return (
                <SpaceBetween size="m">
                    <JobResultSummary
                        result={this.state.submitJobResult}
                        isDryRun={this.isDryRun()}
                        walltime={this.requestedWalltime()}
                        projectName={this.state.selectedProject?.label || this.state.selectedProject?.value}
                        hideInlineDetails={true}
                        onViewActiveJobs={() => this.props.navigate('/home/active-jobs')}
                    />
                    {!this.isDryRun() && this.isAccepted() && (
                        <div>
                            <Button variant="normal" onClick={() => this.resetForm()}>
                                Submit another job
                            </Button>
                        </div>
                    )}
                </SpaceBetween>
            )
        } else if (this.hasSubmissionErrors()) {
            return (
                <div>
                    <Box variant="h3" color="text-status-error"><Icon name="status-negative"/> Job not submitted</Box>
                    <p>{this.state.errorMessage}</p>
                </div>
            )
        } else {
            return this.buildEmptyTabMessage()
        }
    }

    buildJobActions() {
        const canSubmitJob = () => {
            if (Utils.isEmpty(this.state.application?.application_id)) {
                return false
            }
            if (Utils.isEmpty(this.state.selectedProject?.value)) {
                return false
            }
            return true
        }
        const hasApplication = !Utils.isEmpty(this.state.application?.application_id)
        return (
            <SpaceBetween size="xs" direction="horizontal">
                {/* the occasional actions share one menu so the toolbar stays one row on a phone */}
                {this.state.application && <ButtonDropdown
                    ariaLabel="More job actions"
                    onItemClick={(event) => {
                        if (event.detail.id === 'reset') {
                            this.resetForm()
                        } else if (event.detail.id === 'load') {
                            this.showJobTemplatesSelectionModal()
                        } else if (event.detail.id === 'save') {
                            this.showSaveJobTemplateForm()
                        }
                    }}
                    items={[
                        {
                            id: 'reset',
                            text: 'Reset form',
                            disabled: !hasApplication
                        },
                        {
                            id: 'save',
                            text: 'Save job template',
                            disabled: !hasApplication,
                            disabledReason: 'Choose an application first'
                        },
                        {
                            id: 'load',
                            text: 'Load job template'
                        }
                    ]}>More</ButtonDropdown>}
                {/* the application list is a step of its own: nothing to run yet, so no dead Dry run or Submit */}
                {this.state.application && <Button variant="normal"
                        disabled={!canSubmitJob()}
                        disabledReason={this.state.application ? 'Choose a project first' : 'Choose an application first'}
                        loading={this.state.dryRunLoading}
                        iconName="bug"
                        onClick={this.onDryRun}>Dry run</Button>}
                {this.state.application && <Button variant="primary"
                        disabled={!canSubmitJob()}
                        disabledReason={this.state.application ? 'Choose a project first' : 'Choose an application first'}
                        loading={this.state.submitJobLoading}
                        iconName="play"
                        onClick={this.onSubmitJob}>Submit job</Button>}
            </SpaceBetween>
        )
    }

    getJobSubmissionParameters(): any {
        const form = this.getJobSubmissionForm()
        if (!form) {
            return
        }
        if (!form.validate()) {
            return
        }
        if (!this.state.selectedProject) {
            return
        }
        const values = form.getValues()
        return {
            ...values,
            project_name: this.state.selectedProject.value
        }
    }

    getJobSubmissionFormValues(): any {
        const form = this.getJobSubmissionForm()
        if (!form) {
            return null
        }
        return form.getValues()
    }

    /** the instance type that sizes the job: the smallest by cpu count of the selected types, or of the
     * queue profile defaults. The name is tracked so the size Alert pairs the count with its type. */
    getSmallestInstanceTypeOption(instanceTypeOptions: SocaInstanceTypeOptions[], values?: any): { name: string, cpuCount: number, coreCount: number } | null {
        const instanceTypes = this.getSelectedInstanceTypes(values)
        let smallest: { name: string, cpuCount: number, coreCount: number } | null = null
        instanceTypeOptions.forEach(instanceTypeOption => {
            if (instanceTypes.length > 0 && instanceTypes.indexOf(Utils.asString(instanceTypeOption.name)) < 0) {
                return
            }
            const coreCount = Utils.asNumber(instanceTypeOption.default_core_count, 0)
            const optionCpuCount = Utils.asNumber(instanceTypeOption.threads_per_core, 0) * coreCount
            if (isNaN(optionCpuCount) || optionCpuCount <= 0) {
                return
            }
            if (smallest === null || optionCpuCount < smallest.cpuCount) {
                smallest = {name: Utils.asString(instanceTypeOption.name), cpuCount: optionCpuCount, coreCount: coreCount}
            }
        })
        return smallest
    }

    getUnknownInstanceTypes(instanceTypeOptions: SocaInstanceTypeOptions[]): string[] {
        const instanceTypeNames = instanceTypeOptions.map(instanceTypeOption => Utils.asString(instanceTypeOption.name))
        return this.getSelectedInstanceTypes().filter(instanceType => instanceTypeNames.indexOf(instanceType) < 0)
    }

    getSelectedProjectName(): string | null {
        if (!this.state.selectedProject) {
            return null
        }
        if (Utils.isEmpty(this.state.selectedProject.value)) {
            return null
        }
        return this.state.selectedProject.value!
    }

    getSelectedQueue(values?: any): string | null {
        if (!values) {
            values = this.getJobSubmissionParameters()
        }
        if (!values) {
            return null
        }
        if(Utils.isNotEmpty(values.queue_name)) {
            return values.queue_name
        }
        if (Utils.isNotEmpty(values.queue)) {
            return values.queue
        }
        return null
    }

    getSelectedInstanceTypes(values?: any): string[] {
        if (!values) {
            values = this.getJobSubmissionParameters()
        }
        if (!values) {
            return []
        }
        if (!values.instance_type) {
            return []
        }
        return values.instance_type.split('+')
            .map((instanceType: string) => instanceType.trim())
            .filter((instanceType: string) => Utils.isNotEmpty(instanceType))
    }

    isHyperThreadingEnabled(values?: any): boolean | undefined {
        if (!values) {
            values = this.getJobSubmissionParameters()
        }
        if (!values) {
            return
        }
        if ('ht_support' in values) {
            return Utils.asBoolean(values['ht_support'], false)
        }
        if ('enable_ht_support' in values) {
            return Utils.asBoolean(values['enable_ht_support'], false)
        }
    }

    /** instance type options only change with the instance types, hyper-threading and queue selection.
     * cached so that editing cpus does not call the API on every keystroke. */
    getInstanceTypeOptionsCached(instanceTypes: string[], enableHtSupport: boolean | undefined, queueName: string | null): Promise<SocaInstanceTypeOptions[]> {
        const cacheKey = `${instanceTypes.join('+')}|${enableHtSupport}|${queueName}`
        if (this.instanceTypeOptionsCacheKey === cacheKey) {
            return Promise.resolve(this.instanceTypeOptionsCache)
        }
        return this.getSchedulerClient().getInstanceTypeOptions({
            enable_ht_support: enableHtSupport,
            instance_types: instanceTypes,
            queue_name: (queueName) ? queueName : undefined
        }).then(result => {
            this.instanceTypeOptionsCache = (result.instance_types) ? result.instance_types : []
            this.instanceTypeOptionsCacheKey = cacheKey
            return this.instanceTypeOptionsCache
        })
    }

    computeNodeCount(cpus: any, cpusPerInstance: number): number {
        if (cpusPerInstance <= 0) {
            return 0
        }
        const nodeCount = Math.ceil(Utils.asNumber(cpus, 0) / cpusPerInstance)
        if (!isFinite(nodeCount) || nodeCount <= 0) {
            return 0
        }
        return nodeCount
    }

    /** computes the no. of compute nodes the job will request, using the same inputs as the generated
     * #PBS -l select= line. returns null when it cannot be computed from the current form. */
    computeJobSizeEstimate(values: any): Promise<JobSizeEstimate | null> {
        if (!values) {
            return Promise.resolve(null)
        }
        // no early return on an empty selection: generateJobScript sizes the job from the
        // queue profile default options in that case, and the estimate must match the script
        const instanceTypes = this.getSelectedInstanceTypes(values)
        return this.getInstanceTypeOptionsCached(instanceTypes, this.isHyperThreadingEnabled(values), this.getSelectedQueue(values)).then(instanceTypeOptions => {
            const smallest = this.getSmallestInstanceTypeOption(instanceTypeOptions, values)
            if (!smallest) {
                return null
            }
            const params = this.getJobSubmissionFormTemplateParams()
            const hasCpusField = params.some(param => param.name === 'cpus')
            const hasNodesField = params.some(param => param.name === 'nodes')
            if (hasCpusField || (values.cpus != null && values.cpus !== '')) {
                const nodeCount = this.computeNodeCount(values.cpus, smallest.cpuCount)
                if (nodeCount === 0) {
                    return null
                }
                return {
                    nodeCount: nodeCount,
                    cpusPerInstance: smallest.cpuCount,
                    instanceType: smallest.name,
                    cpus: Utils.asNumber(values.cpus, 0),
                    hyperThreading: smallest.cpuCount > smallest.coreCount
                }
            }
            if (hasNodesField || (values.nodes != null && values.nodes !== '')) {
                const requestedNodes = Utils.asNumber(values.nodes, 0)
                if (!Number.isFinite(requestedNodes) || requestedNodes <= 0) {
                    return null
                }
                const nodeCount = Math.ceil(requestedNodes)
                return {
                    nodeCount: nodeCount,
                    cpusPerInstance: smallest.cpuCount,
                    instanceType: smallest.name,
                    cpus: nodeCount * smallest.cpuCount,
                    hyperThreading: smallest.cpuCount > smallest.coreCount
                }
            }
            return null
        })
    }

    /** A form with its own Nodes field follows the count its CPUs need, so the form, the script's
     * {{ nodes }} and the select line agree. Returns the value it replaced, if it changed one. */
    syncNodesField(nodeCount: number): number | undefined {
        const form = this.getJobSubmissionForm()
        if (!form || !this.getJobSubmissionFormTemplateParams().some(param => param.name === 'nodes')) {
            return undefined
        }
        const current = form.getValue('nodes')
        if (current == null || current === '' || Utils.asNumber(current, 0) === nodeCount) {
            return undefined
        }
        form.setParamValue('nodes', nodeCount)
        return Utils.asNumber(current, 0)
    }

    /**
     * debounced so that typing in a text based job param does not fetch instance type options per keystroke.
     */
    scheduleJobSizeEstimate() {
        if (this.jobSizeEstimateTimeout) {
            clearTimeout(this.jobSizeEstimateTimeout)
        }
        this.jobSizeEstimateTimeout = setTimeout(() => {
            this.jobSizeEstimateTimeout = null
            this.updateJobSizeEstimate()
        }, 500)
    }

    updateJobSizeEstimate(): Promise<JobSizeEstimate | null> {
        if (this.jobSizeEstimateTimeout) {
            clearTimeout(this.jobSizeEstimateTimeout)
            this.jobSizeEstimateTimeout = null
        }
        return this.computeJobSizeEstimate(this.getJobSubmissionFormValues())
            .then(jobSizeEstimate => {
                if (jobSizeEstimate && this.getJobSubmissionFormTemplateParams().some(param => param.name === 'cpus')) {
                    const nodesFrom = this.syncNodesField(jobSizeEstimate.nodeCount)
                    // a change made earlier keeps its note until the CPUs change the count again
                    jobSizeEstimate.nodesFrom = nodesFrom ?? (this.state.jobSizeEstimate?.nodeCount === jobSizeEstimate.nodeCount ? this.state.jobSizeEstimate?.nodesFrom : undefined)
                }
                this.setState({
                    jobSizeEstimate: (jobSizeEstimate) ? jobSizeEstimate : undefined
                })
                return jobSizeEstimate
            }, () => {
                this.setState({
                    jobSizeEstimate: undefined
                })
                return null
            })
    }

    generateJobScript(): Promise<string> {
        const queueName = this.getSelectedQueue()
        const projectName = this.getSelectedProjectName()
        if (Utils.areAllEmpty(queueName, projectName)) {
            return Promise.reject(new IdeaException({
                errorCode: 'INVALID_PARAMS',
                message: 'queue or project are required to generate the job script.'
            }))
        }
        if (!this.state.application?.job_script_template) {
            return Promise.reject(new IdeaException({
                errorCode: 'JOB_SCRIPT_NOT_FOUND',
                message: 'Application configuration is not valid. Job script template not found.'
            }))
        }
        const params = this.getJobSubmissionFormTemplateParams()
        const values = this.getJobSubmissionParameters()
        if (!values) {
            return Promise.reject(new IdeaException({
                errorCode: 'INVALID_PARAMS',
                message: 'Job parameters validation failed.'
            }))
        }
        if (this.state.selectedProject?.value && Utils.isEmpty(values.project_name)) {
            values.project_name = this.state.selectedProject.value
        }

        const hasCpusField = params.some(param => param.name === 'cpus')
        const hasNodesField = params.some(param => param.name === 'nodes')
        const selectedInstanceTypes = this.getSelectedInstanceTypes()
        const needsSizing = hasCpusField || selectedInstanceTypes.length > 0

        if (!needsSizing) {
            this.setState({
                jobSubmissionParameters: values,
                jobSizeEstimate: undefined
            })
            let jobScript = this.state.application.job_script_template!
            if (this.state.application?.job_script_type && this.state.application?.job_script_type === 'jinja2') {
                jobScript = renderJobTemplate(jobScript, values)
            } else {
                jobScript = replacePlaceholders(jobScript, values, params.map(param => param.name!).filter(name => Utils.isNotEmpty(name)))
            }
            return Promise.resolve(jobScript)
        }

        return this.getInstanceTypeOptionsCached(selectedInstanceTypes, this.isHyperThreadingEnabled(), queueName).then(instanceTypeOptions => {

            this.setState({
                jobSubmissionParameters: values
            })

            // begin select statement computation
            const unknownInstanceTypes = this.getUnknownInstanceTypes(instanceTypeOptions)
            if (unknownInstanceTypes.length > 0) {
                throw new IdeaException({
                    errorCode: 'INVALID_PARAMS',
                    message: `Instance type options not found for: ${unknownInstanceTypes.join(', ')}`
                })
            }
            // size from the smallest option and label it with that option's name, so the estimate
            // and confirmation modal show a consistent type/cpu pair (matches computeJobSizeEstimate).
            const smallest = this.getSmallestInstanceTypeOption(instanceTypeOptions, values)
            if (!smallest) {
                throw new IdeaException({
                    errorCode: 'INVALID_PARAMS',
                    message: 'Node computation failed. Unable to compute the cpu count of the selected instance type.'
                })
            }
            const cpusPerInstance = smallest.cpuCount
            // threads_per_core stays at the vCPU count when the options were not rebuilt for
            // hyper-threading off. writing that count as ncpus is rejected by the scheduler.
            if (this.isHyperThreadingEnabled(values) === false && smallest.coreCount > 0 && cpusPerInstance > smallest.coreCount) {
                throw new IdeaException({
                    errorCode: "INVALID_PARAMS",
                    message: ncpusExceedsCoresMessage(smallest.name, smallest.coreCount),
                })
            }
            let requestedCpus: number
            let nodeCount: number
            let nodesFrom: number | undefined

            if (hasCpusField || (values.cpus != null && values.cpus !== '')) {
                requestedCpus = Utils.asNumber(values.cpus, 0)
                if (isNaN(requestedCpus) || requestedCpus <= 0) {
                    throw new IdeaException({
                        errorCode: 'INVALID_PARAMS',
                        message: `Node computation failed. cpus must be greater than 0, found: ${values.cpus}`
                    })
                }
                nodeCount = Math.ceil(requestedCpus / cpusPerInstance)
                nodesFrom = this.syncNodesField(nodeCount)
                if ('nodes' in values) {
                    // the script's {{ nodes }} says what the select line asks for
                    values.nodes = nodeCount
                }
            } else if (hasNodesField || (values.nodes != null && values.nodes !== '')) {
                const requestedNodes = Utils.asNumber(values.nodes, 0)
                if (isNaN(requestedNodes) || requestedNodes <= 0) {
                    throw new IdeaException({
                        errorCode: 'INVALID_PARAMS',
                        message: `Node computation failed. nodes must be greater than 0, found: ${values.nodes}`
                    })
                }
                nodeCount = Math.ceil(requestedNodes)
                requestedCpus = nodeCount * cpusPerInstance
                values.cpus = requestedCpus
            } else {
                nodeCount = 1
                requestedCpus = cpusPerInstance
                values.cpus = requestedCpus
            }

            if (this.state.selectedProject?.value && Utils.isEmpty(values.project_name)) {
                values.project_name = this.state.selectedProject.value
            }

            this.setState({
                jobSizeEstimate: {
                    nodeCount: nodeCount,
                    cpusPerInstance: cpusPerInstance,
                    instanceType: smallest.name,
                    cpus: requestedCpus,
                    hyperThreading: cpusPerInstance > smallest.coreCount,
                    nodesFrom: nodesFrom ?? (this.state.jobSizeEstimate?.nodeCount === nodeCount ? this.state.jobSizeEstimate?.nodesFrom : undefined)
                }
            })

            // begin parameter replacement. it runs before the select update: a templated select line
            // ({{ ncpus }} / %ncpus%) is not a parsable PBS directive until the placeholders are gone.
            let jobScript = this.state.application?.job_script_template ?? ''
            if (this.state.application?.job_script_type && this.state.application?.job_script_type === 'jinja2') {
                jobScript = renderJobTemplate(jobScript, values)
            } else {
                jobScript = replacePlaceholders(jobScript, values, params.map(param => param.name!).filter(name => Utils.isNotEmpty(name)))
            }

            // chunk resources authored in the template (mpiprocs, mem, place, ...) are preserved
            return updateJobScriptSelect(jobScript, nodeCount, cpusPerInstance)
        })
    }

    submitJob(dryRun: boolean = false) {
        return new Promise((resolve, reject) => {
            this.generateJobScript().then((jobScript) => {
                if (Utils.isEmpty(jobScript)) {
                    reject(new IdeaException({
                        errorCode: 'SUBMIT_JOB_FAILED',
                        message: 'Failed to generate job submission script'
                    }))
                    return
                }
                this.setState({
                    jobScript: jobScript
                }, () => {
                    // after the values from generateJobScript are in state, so the address carries them
                    this.updateUrlState()
                    this.getSchedulerClient().submitJob({
                        project: this.state.selectedProject?.value,
                        dry_run: dryRun,
                        job_script_interpreter: this.state.application?.job_script_interpreter,
                        job_script: encodeFileContent(jobScript),
                        client_submission_id: this.state.clientSubmissionId
                    }).then(result => {
                        this.setState({
                            submitJobResult: result,
                            // the id only rotates once a job is queued, so a retry after a failure
                            // returns the first result instead of submitting the job again.
                            clientSubmissionId: (!dryRun && Utils.asBoolean(result.accepted)) ? uuid() : this.state.clientSubmissionId
                        }, () => {
                            resolve({})
                        })
                    }).catch(error => {
                        reject(error)
                    })
                })
            }).catch(error => {
                reject(error)
            })
        })
    }

    render() {
        if (!this.isSchedulerDeployed()) {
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
                        {text: 'My jobs', href: '#/home/active-jobs'},
                        {text: 'Submit job', href: ''}
                    ]}
                    content={<NoSchedulerState onGoHome={() => this.props.navigate('/home')}/>}
                />
            )
        }
        // set by the scheduler only when it kept the script; an older scheduler removes the
        // script and returns no path, so there is nothing to open and no path to guess.
        const scriptPath = this.state.submitJobResult?.job_script_path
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
                        text: 'Submit job',
                        href: ''
                    }
                ]}
                // no header: the My jobs tab already says Submit job, so the actions open the page on their own row
                contentType={"form"}
                content={
                    <div>
                        {this.buildApplicationSelectModal()}
                        {this.buildJobTemplatesSelectionModal()}
                        {this.buildJobSizeConfirmModal()}
                        {this.state.showSaveJobTemplatesModal && this.buildSaveJobTemplateForm()}
                        <div className="hpc-submit-actions">{this.buildJobActions()}</div>
                        <Container className={"hpc-submit-job"}>
                            {/* before any result there is only the form. After one, a segmented switch (not a second tab
                                strip under the page's tabs) shows the result's details */}
                            {(views => views.length === 1 ? views[0].content : <SpaceBetween size="l">
                                <SegmentedControl label="Show" selectedId={views.some(view => view.id === this.state.activeTab) ? this.state.activeTab : TAB_SUBMIT_JOB}
                                                  onChange={event => this.setState({activeTab: event.detail.selectedId})}
                                                  options={views.map(view => ({id: view.id, text: view.label}))}/>
                                {(views.find(view => view.id === this.state.activeTab) ?? views[0]).content}
                            </SpaceBetween>)([
                                    {
                                        id: TAB_SUBMIT_JOB,
                                        label: 'Form',
                                        content: (
                                            // until a form is chosen the choices take the whole width; then the form, with its result beside it on a wide screen
                                            !this.state.application ? this.buildSubmitJobForm() : <div className="hpc-submit-layout">
                                                {this.buildSubmitJobForm()}
                                                <div className="hpc-submit-side">{this.buildSubmitJobResults()}</div>
                                            </div>
                                        )
                                    },
                                    // the summary's three rows in full (line items, every quota, the budget), one view instead of three
                                    // that each repeated a row of the summary
                                    {
                                        id: TAB_COST_ESTIMATES,
                                        disabled: !this.isSubmitted(),
                                        label: 'Details',
                                        content: <SpaceBetween size="l">{this.buildCostEstimates()}{this.buildServiceQuotas()}{this.buildBudgetUsage()}</SpaceBetween>
                                    },
                                    {
                                        id: TAB_JOB_SCRIPT,
                                        disabled: !this.isSubmitted(),
                                        label: 'Script',
                                        content: (
                                            <div className={"job-script"}>
                                                <SpaceBetween size="m" direction="vertical">
                                                    <Header variant="h3"
                                                            description="The PBS job script generated from your inputs. It is what gets submitted to the scheduler."
                                                            actions={scriptPath && (
                                                                <Button iconName="external"
                                                                        href={`#/home/script-workbench?file=${encodeURIComponent(scriptPath)}`}>
                                                                    Open in Write script
                                                                </Button>
                                                            )}>PBS job script</Header>
                                                    {this.isDryRun() && (
                                                        <StatusIndicator type="success">
                                                            This script has been validated and is ready for submission.
                                                        </StatusIndicator>
                                                    )}
                                                    <pre className="hpc-script hpc-script--bare">{this.state.jobScript}</pre>
                                                </SpaceBetween>
                                            </div>
                                        )
                                    },
                                    {
                                        id: TAB_JOB_PARAMETERS,
                                        disabled: !this.isSubmitted(),
                                        label: 'Parameters',
                                        content: (
                                            <div className={"job-parameters"}>
                                                <Box variant="pre" className="hpc-script">{this.state.submitJobResult && JSON.stringify(this.state.submitJobResult.job, null, 4)}</Box>
                                            </div>
                                        )
                                    }
                                // the result tabs appear once a dry run or a submission has something to show
                                ].filter(tab => !tab.disabled))}
                        </Container>
                    </div>
                }
            />
        )
    }
}

export default withRouter(SubmitJob)
