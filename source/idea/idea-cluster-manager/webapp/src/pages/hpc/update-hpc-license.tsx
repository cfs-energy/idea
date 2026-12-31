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
import {IdeaAppLayoutProps} from "../../components/app-layout";
import {IdeaSideNavigationProps} from "../../components/side-navigation";
import {HpcLicenseResource} from "../../client/data-model";
import {SchedulerAdminClient} from "../../client";
import {AppContext} from "../../common";
import Utils from "../../common/utils";
import IdeaAppLayout from "../../components/app-layout/app-layout";
import {Alert, Box, Button, ColumnLayout, Container, ExpandableSection, Header, Link, Mono, SpaceBetween} from "../../ui";
import {Wizard} from "../../components/wizard/wizard";
import IdeaForm from "../../components/form";
import {Constants} from "../../common/constants";
import {ClusterSettingsService} from "../../service";
import {KeyValue} from "../../components/key-value";
import {CopyToClipBoard} from "../../components/common";
import {withRouter} from "../../navigation/navigation-utils";
import {isNotFound, LoadFailed} from "./load-failed";

export interface UpdateHpcLicenseProps extends IdeaAppLayoutProps, IdeaSideNavigationProps {

}

export interface UpdateHpcLicenseState {
    license: HpcLicenseResource
    licenseResourceName?: string
    activeStepIndex: number
    errorMessage: string
    showForm: boolean
    loadError?: string
    // the link names no license, or one that does not exist
    loadMissing?: string
}

const OPENPBS_RESOURCE_DEF_FILE = '/var/spool/pbs/server_priv/resourcedef'
const OPENPBS_SCHED_CONFIG_FILE = '/var/spool/pbs/sched_priv/sched_config'

/** One line to paste into a file or a shell: a code block with its own copy button, which copies the whole line. */
export function ConfigSnippet({text}: {text: string}) {
    return <div className="hpc-snippet">
        <pre className="mono">{text}</pre>
        <CopyToClipBoard text={text} feedback="Copied"/>
    </div>
}

class UpdateHpcLicense extends Component<UpdateHpcLicenseProps, UpdateHpcLicenseState> {

    createForm: RefObject<IdeaForm | null>

    constructor(props: UpdateHpcLicenseProps) {
        super(props);
        this.createForm = React.createRef()
        this.state = {
            license: {
                availability_check_cmd: this.getDefaultCheckAvailabilityScript()
            },
            activeStepIndex: 0,
            showForm: false,
            errorMessage: ''
        }
    }

    isCreate = (): boolean => {
        return this.props.location.pathname.startsWith('/soca/licenses/create')
    }

    isUpdate = (): boolean => {
        return this.props.location.pathname.startsWith('/soca/licenses/update')
    }

    getPythonScriptPath = (): string => {
        return `${this.clusterSettings().getClusterHomeDir()}/${this.clusterSettings().getModuleId(Constants.MODULE_SCHEDULER)}/scripts/license_check.py`
    }
    getDefaultCheckAvailabilityScript = (): string => {
        // python3: no supported base OS ships an unversioned `python` on PATH
        const script = `python3 ${this.getPythonScriptPath()}`
        return `${script} --server SERVER --port PORT --feature FEATURE`
    }

    schedulerAdmin(): SchedulerAdminClient {
        return AppContext.get().client().schedulerAdmin()
    }

    componentDidMount() {
        this.load()
    }

    load = () => {
        this.setState({loadError: undefined, loadMissing: undefined})
        if (this.isUpdate()) {
            const query = new URLSearchParams(this.props.location.search)
            const name = Utils.asString(query.get('name'))
            if (Utils.isEmpty(name)) {
                this.setState({loadMissing: 'No license was named in this link.'})
                return
            }
            this.schedulerAdmin().getHpcLicenseResource({
                name: name
            }).then(result => {
                this.setState({
                    license: result.license_resource!,
                    licenseResourceName: name,
                    showForm: true
                })
            }).catch(error => isNotFound(error)
                ? this.setState({loadMissing: `There is no license ${name}.`})
                : this.setState({loadError: error?.message || ''}))
        } else {
            this.setState({
                showForm: true
            })
        }
    }

    isReady(): boolean {
        if (this.isCreate()) {
            return true
        } else {
            return Utils.isNotEmpty(this.state.licenseResourceName)
        }
    }

    clusterSettings(): ClusterSettingsService {
        return AppContext.get().getClusterSettingsService()
    }

    createOrUpdate(license: HpcLicenseResource, dryRun: boolean = false) {
        let createOrUpdate
        if (this.isUpdate()) {
            createOrUpdate = (request: any) => this.schedulerAdmin().updateHpcLicenseResource(request)
        } else {
            createOrUpdate = (request: any) => this.schedulerAdmin().createHpcLicenseResource(request)
        }
        createOrUpdate({
            license_resource: license,
            dry_run: dryRun
        }).then(() => {
            if(dryRun) {
                this.setState({
                    activeStepIndex: 1,
                    license: license,
                    errorMessage: ''
                })
            } else {
                this.props.navigate('/soca/licenses')
            }
        }).catch(error => {
            this.setState({
                errorMessage: error.message
            })
        })
    }

    render() {

        const getOpenPBSResourceDefText = () => {
            return `${this.state.license.name} type=long`
        }
        const getOpenPBSResourcesText = () => {
            return `resources: "${this.state.license.name}, ncpus, mem, arch, host, vnode, aoe, eoe, compute_node"`
        }
        const getOpenPBSServerDynResourceText = () => {
            // availability_check_cmd already carries the interpreter, do not prefix another one
            return `server_dyn_res: "${this.state.license.name} !${this.state.license.availability_check_cmd}"`
        }

        return (
            <IdeaAppLayout
                ideaPageId={this.props.ideaPageId}
                onPageChange={this.props.onPageChange}
                sideNavHeader={this.props.sideNavHeader}
                sideNavItems={this.props.sideNavItems}
                onSideNavChange={this.props.onSideNavChange}
                sideNavActivePath={"/soca/licenses"}
                onFlashbarChange={this.props.onFlashbarChange}
                flashbarItems={this.props.flashbarItems}
                breadcrumbItems={[
                    {
                        text: 'IDEA',
                        href: '#/'
                    },
                    {
                        text: 'Manage jobs',
                        href: '#/soca/active-jobs'
                    },
                    {
                        text: 'Licenses',
                        href: '#/soca/licenses'
                    },
                    {
                        text: (this.isCreate()) ? 'Add license' : 'Edit license',
                        href: '#'
                    }
                ]}
                contentType={"wizard"}
                header={<Header variant="h2">{this.isCreate() ? 'Add license'
                    : <>Edit license {this.state.licenseResourceName && <Mono>{this.state.licenseResourceName}</Mono>}</>}</Header>}
                content={this.state.loadError !== undefined || this.state.loadMissing
                    ? <LoadFailed what="license" message={this.state.loadError} missing={this.state.loadMissing} onRetry={this.load}
                                  onBack={() => this.props.navigate('/soca/licenses')} backLabel="Back to licenses"/>
                    : <Wizard
                        activeStepIndex={this.state.activeStepIndex}
                        onNavigate={(event) => {
                            if (event.detail.requestedStepIndex === 0) {
                                this.setState({
                                    activeStepIndex: 0
                                })
                            } else if (event.detail.requestedStepIndex === 1) {
                                if (!this.createForm.current!.validate()) {
                                    return
                                }
                                let values = this.createForm.current!.getValues()
                                this.createOrUpdate(values, true)
                            }
                        }}
                        onSubmit={() =>{
                            this.createOrUpdate(this.state.license, false)
                        }}
                        onCancel={() => {
                            this.props.navigate('/soca/licenses')
                        }}
                        steps={[
                            {
                                title: 'License',
                                errorText: this.state.errorMessage,
                                content: (
                                    <Container>
                                        <SpaceBetween size={"m"}>
                                            {this.state.showForm && <IdeaForm
                                                ref={this.createForm}
                                                name={"license-resource"}
                                                showActions={false}
                                                values={this.state.license}
                                                params={[
                                                    {
                                                        name: 'title',
                                                        title: 'Title',
                                                        description: 'The name people see, for example ANSYS HPC.',
                                                        data_type: 'str',
                                                        param_type: 'text',
                                                        validate: {
                                                            required: true
                                                        }
                                                    },
                                                    {
                                                        name: 'name',
                                                        title: 'Resource name',
                                                        description: 'The name jobs ask for, as {app}_lic_{feature}.',
                                                        help_text: this.isUpdate() ? 'Can\'t be changed after creation.' : 'Letters, digits and underscores only.',
                                                        data_type: 'str',
                                                        param_type: 'text',
                                                        readonly: this.isUpdate(),
                                                        validate: {
                                                            required: true,
                                                            regex: '^(^[a-z][a-z0-9]*)_lic_([a-z][a-z0-9]*)$'
                                                        }
                                                    },
                                                    {
                                                        name: 'reserved_count',
                                                        title: 'Reserved',
                                                        description: 'Licenses kept back for local use. Jobs can\'t take these.',
                                                        data_type: 'int',
                                                        param_type: 'text'
                                                    },
                                                    {
                                                        name: 'availability_check_cmd',
                                                        title: 'Availability check',
                                                        description: 'The command that prints how many licenses are free.',
                                                        data_type: 'str',
                                                        param_type: 'text',
                                                        validate: {
                                                            required: true
                                                        }
                                                    }
                                                ]}/>}
                                            <Alert onDismiss={() => false}
                                                   dismissAriaLabel="Close alert"
                                                   header="The check script">
                                                <li>The scheduler ships a template check script.</li>
                                                <li>Edit <Mono>{this.getPythonScriptPath()}</Mono> for your license servers before the first use.</li>
                                                <ExpandableSection header={"license_check.py usage"}>
                                                    <Box variant="code" display="block" className="idea-code-block">{[`python3 ${this.getPythonScriptPath()} --help`, 'usage: license_check.py [-h] -s [SERVER] -p [PORT] -f [FEATURE]', '', 'optional arguments:', '  -h, --help            show this help message and exit', '  -s [SERVER], --server [SERVER]', '  FlexLM hostname', '  -p [PORT], --port [PORT]', '  FlexLM Port', '  -f [FEATURE], --feature [FEATURE]', '  FlexLM Feature'].join('\n')}</Box>
                                                </ExpandableSection>
                                            </Alert>
                                        </SpaceBetween>
                                    </Container>
                                )
                            },
                            {
                                title: 'Configure OpenPBS',
                                errorText: this.state.errorMessage,
                                content: (
                                    <SpaceBetween size={"l"}>
                                        <Alert>
                                            OpenPBS needs a few manual steps before jobs can ask for this license. Check the license below, then follow the steps.
                                        </Alert>
                                        <Container header={<Header variant={"h3"} actions={<SpaceBetween size={"s"}>
                                            <Button variant={"normal"} onClick={() => {
                                                this.setState({
                                                    activeStepIndex: 0
                                                })
                                            }}>Edit</Button>
                                        </SpaceBetween>}>License</Header>}>
                                            <ColumnLayout variant={"text-grid"} columns={2}>
                                                <KeyValue title="Title" value={this.state.license.title}/>
                                                <KeyValue title="Resource name" value={this.state.license.name} clipboard={true}/>
                                                <KeyValue title="Availability check" value={this.state.license.availability_check_cmd} clipboard={true}/>
                                                <KeyValue title="Reserved" value={this.state.license.reserved_count}/>
                                            </ColumnLayout>
                                        </Container>
                                        <Container header={<Header variant={"h3"}>Connect to the scheduler with ECS Exec</Header>}>
                                            <p>Open the scheduler application container using the <Link external href="https://docs.idea-hpc.com/help-and-support/faq#cluster-management">ECS Exec procedure</Link> for your account, region, cluster, and scheduler task.</p>
                                            <p>The files below are in the scheduler's persistent EFS volume at /var/spool/pbs. Their changes survive task replacement.</p>
                                        </Container>
                                        <Container header={<Header variant={"h3"} description={<>Resources listed here can be asked for at qsub time with <Mono>-l</Mono>.</>}>Update resourcedef</Header>}>
                                            <ol className="hpc-steps">
                                                <li>Open <ConfigSnippet text={OPENPBS_RESOURCE_DEF_FILE}/></li>
                                                <li>Add this line, then save the file:<ConfigSnippet text={getOpenPBSResourceDefText()}/></li>
                                            </ol>
                                        </Container>
                                        <Container header={<Header variant={"h3"}>Update sched_config</Header>}>
                                            <ol className="hpc-steps">
                                                <li>Open <ConfigSnippet text={OPENPBS_SCHED_CONFIG_FILE}/></li>
                                                <li>Add the license to the <Mono>resources</Mono> line, so a job starts only when its license is free. Keep any resources already there:
                                                    <ConfigSnippet text={getOpenPBSResourcesText()}/></li>
                                                <li>Add a <Mono>server_dyn_res</Mono> line, the command OpenPBS runs to count free licenses, then save the file:
                                                    <ConfigSnippet text={getOpenPBSServerDynResourceText()}/></li>
                                            </ol>
                                        </Container>
                                        <Container header={<Header variant={"h3"} description="Submissions pause while the task restarts. Adding several licenses? Add them all first, then replace the task once.">Replace the scheduler task</Header>}>
                                            <SpaceBetween size="s">
                                                <p className="hpc-steps__text">From your administrator shell, with your profile, region, ECS cluster and scheduler service:</p>
                                                <ConfigSnippet text={'aws --profile PROFILE --region REGION ecs update-service --cluster ECS_CLUSTER --service SCHEDULER_SERVICE --force-new-deployment'}/>
                                                <p className="hpc-steps__text">Wait for the service to settle and check the license count on Licenses before submitting jobs.</p>
                                            </SpaceBetween>
                                        </Container>
                                    </SpaceBetween>
                                )
                            }
                        ]}
                        i18nStrings={{
                            stepNumberLabel: stepNumber =>
                                `Step ${stepNumber}`,
                            collapsedStepsLabel: (stepNumber, stepsCount) =>
                                `Step ${stepNumber} of ${stepsCount}`,
                            skipToButtonLabel: (step, _) =>
                                `Skip to ${step.title}`,
                            cancelButton: "Cancel",
                            previousButton: "Previous",
                            nextButton: "Next",
                            submitButton: (this.isCreate()) ? 'Add license' : 'Save license',
                            optional: "optional"
                        }}/>
                }
            />
        )
    }


}

export default withRouter(UpdateHpcLicense)
