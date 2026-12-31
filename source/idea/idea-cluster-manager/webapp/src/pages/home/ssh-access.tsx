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

import {Alert, Button, Container, CopyToClipboard, EmptyState, ExpandableSection, Header, Link, SpaceBetween} from "../../ui";
import "./ssh-access.css";
import {IdeaSideNavigationProps} from "../../components/side-navigation";
import {AppContext} from "../../common";
import {bastionHost, describeKeyFailure} from "./bastion-host";
import {Constants} from "../../common/constants";
import IdeaAppLayout, {IdeaAppLayoutProps} from "../../components/app-layout";
import {withRouter} from "../../navigation/navigation-utils";

export interface SSHAccessProps extends IdeaAppLayoutProps, IdeaSideNavigationProps {

}

export interface SSHAccessState {
    downloadPpkLoading: boolean
    downloadPemLoading: boolean
    sshHostIp: string
    hostError: string | null
    keyError: string | null
    /** the cluster has no bastion module */
    notDeployed: boolean
    loaded: boolean
}

class SSHAccess extends Component<SSHAccessProps, SSHAccessState> {
    constructor(props: SSHAccessProps) {
        super(props);
        this.state = {
            downloadPpkLoading: false,
            downloadPemLoading: false,
            sshHostIp: '',
            hostError: null,
            keyError: null,
            notDeployed: false,
            loaded: false
        }
    }

    componentDidMount() {
        this.loadHost()
    }

    loadHost() {
        this.setState({hostError: null, notDeployed: false, loaded: false})
        AppContext.get().getClusterSettingsService().getModuleSettings(Constants.MODULE_BASTION_HOST).then(moduleInfo => {
            const host = bastionHost(moduleInfo)
            this.setState({sshHostIp: host, loaded: true})
        }).catch(error => {
            if (error?.errorCode === 'MODULE_NOT_FOUND') this.setState({notDeployed: true, loaded: true})
            else this.setState({hostError: 'Could not load the connection details.', loaded: true})
        })
    }

    onDownloadPrivateKey = (keyFormat: 'pem' | 'ppk') => {
        const busy = keyFormat === 'pem' ? 'downloadPemLoading' : 'downloadPpkLoading'
        this.setState({[busy]: true, keyError: null} as Pick<SSHAccessState, 'downloadPemLoading' | 'downloadPpkLoading' | 'keyError'>)
        AppContext.get().auth().downloadPrivateKey(keyFormat).catch(error => {
            this.setState({keyError: describeKeyFailure(error)})
        }).finally(() => {
            this.setState({[busy]: false} as Pick<SSHAccessState, 'downloadPemLoading' | 'downloadPpkLoading'>)
        })
    }

    downloadButton(keyFormat: 'pem' | 'ppk', primary = false) {
        return <Button variant={primary ? 'primary' : 'normal'} iconName="download"
                       loading={keyFormat === 'pem' ? this.state.downloadPemLoading : this.state.downloadPpkLoading}
                       onClick={() => this.onDownloadPrivateKey(keyFormat)}>Download private key</Button>
    }

    render() {
        const auth = AppContext.get().auth()
        const username = auth.getUsername()
        const keyName = (keyFormat: string) => `${username}_${auth.getClusterName()}_privatekey.${keyFormat}`
        const host = this.state.sshHostIp
        const pem = `~/.ssh/${keyName('pem')}`
        const target = `${username}@${host}`
        const alias = `${auth.getClusterName()}-${auth.getAwsRegion()}`
        const sshConfig = [
            `Host ${alias}`,
            `  User ${username}`,
            `  Hostname ${host}`,
            '  ServerAliveInterval 10',
            '  ServerAliveCountMax 2',
            `  IdentityFile ${pem}`
        ].join('\n')
        const keyError = this.state.keyError && <Alert type="error" dismissible={true} onDismiss={() => this.setState({keyError: null})}>{this.state.keyError}</Alert>
        const where = <>Save it in <code className="ssh-code">~/.ssh</code> on Linux and macOS, or <code className="ssh-code">%USERPROFILE%\.ssh</code> on Windows.</>

        if (!host) {
            if (!this.state.loaded) return this.renderLayout(<p className="ssh-quiet">Reading the connection details…</p>)
            if (this.state.notDeployed) return this.renderLayout(<EmptyState title="SSH access isn't set up on this cluster">
                There is no login node to connect to. If you need one, ask your administrator.
            </EmptyState>)
            // without an address there is nothing to connect to yet, but the key can already be saved
            return this.renderLayout(<SpaceBetween size="l">
                {this.state.hostError
                    ? <Alert type="error" action={<Button onClick={() => this.loadHost()}>Retry</Button>}>{this.state.hostError}</Alert>
                    : <Alert type="info" header="No login node address yet">This cluster has no login node address yet. Ask your administrator to set one. You can save your key now.</Alert>}
                {keyError}
                <Container header={<Header variant="h2" description={where}>Your private key</Header>}>
                    <div className="ssh-actions">
                        {this.downloadButton('pem', true)}
                        <Button iconName="download" loading={this.state.downloadPpkLoading} onClick={() => this.onDownloadPrivateKey('ppk')}>Download for PuTTY</Button>
                    </div>
                </Container>
            </SpaceBetween>)
        }

        const command = (text: string, label = 'Copy command') => <div className="ssh-command">
            <CopyToClipboard variant="inline" textToCopy={text} copyButtonAriaLabel={label} copySuccessText="Copied" copyErrorText="Copy failed"/>
        </div>
        const labelled = (label: string, text: string) => <div className="ssh-labelled" key={label}>
            <div className="ssh-label">{label}</div>
            {command(text)}
        </div>
        const steps = (items: {title: string, optional?: boolean, content: React.ReactNode}[]) => <ol className="ssh-steps">
            {items.map(item => <li key={item.title} className="ssh-step">
                <h3 className="ssh-step__title">{item.title}{item.optional && <span className="ssh-step__optional"> Optional</span>}</h3>
                <div className="ssh-step__body">{item.content}</div>
            </li>)}
        </ol>

        return this.renderLayout(
            <SpaceBetween size="l">
                {keyError}
                <Container header={<Header variant="h2" description="Linux, macOS and Windows 10 or later, using the built-in ssh command.">Connect from a terminal</Header>}>
                    {steps([
                        {title: 'Download your private key', content: <>
                            <p className="ssh-text">{where}</p>
                            <div className="ssh-actions">{this.downloadButton('pem', true)}</div>
                        </>},
                        {title: 'Restrict the key permissions', content: <>
                            {labelled('Linux and macOS', `chmod 600 ${pem}`)}
                            {labelled('Windows (PowerShell)', `icacls "$env:USERPROFILE\\.ssh\\${keyName('pem')}" /inheritance:r /grant:r "$($env:USERNAME):R"`)}
                        </>},
                        {title: 'Connect', content: command(`ssh -i ${pem} ${target}`)},
                        {title: 'Keep the session alive', optional: true, content: <>
                            <p className="ssh-text">
                                Add this to <code className="ssh-code">~/.ssh/config</code> (<code className="ssh-code">%USERPROFILE%\.ssh\config</code> on
                                Windows) so idle sessions stay open, then connect with <code className="ssh-code">ssh {alias}</code>.
                            </p>
                            <div className="ssh-config">
                                <pre className="ssh-config__text mono">{sshConfig}</pre>
                                <CopyToClipboard variant="icon" textToCopy={sshConfig} copyButtonAriaLabel="Copy the ssh config" copySuccessText="Copied" copyErrorText="Copy failed"/>
                            </div>
                        </>}
                    ])}
                    <div className="ssh-putty">
                        <ExpandableSection headerText="Using PuTTY">
                            {steps([
                                {title: 'Download your PuTTY private key', content: <div className="ssh-actions">{this.downloadButton('ppk')}</div>},
                                {title: 'Configure PuTTY', content: <ul className="ssh-list">
                                    <li><Link external={true} href="https://www.chiark.greenend.org.uk/~sgtatham/putty/latest.html">Download PuTTY</Link></li>
                                    <li>Host name: <code className="ssh-code">{host}</code></li>
                                    <li>When asked "login as", enter <code className="ssh-code">{username}</code></li>
                                    <li>Under Connection, SSH, Auth, set the private key file to <code className="ssh-code">{keyName('ppk')}</code></li>
                                    <li>Save the session, then open it</li>
                                </ul>},
                                {title: 'Keep the session alive', optional: true, content: <p className="ssh-text">
                                    Under Connection, set <strong>Seconds between keepalives</strong> to 3 so idle sessions stay open.
                                </p>}
                            ])}
                        </ExpandableSection>
                    </div>
                </Container>
                <Container header={<Header variant="h2" description="Run these on your computer. Replace my-file.txt and my-folder with your own names.">Copy files</Header>}>
                    <div className="ssh-stack">
                        {labelled('Copy a file to your home directory', `scp -i ${pem} my-file.txt ${target}:~/`)}
                        {labelled('Copy a file from your home directory', `scp -i ${pem} ${target}:~/my-file.txt .`)}
                        {labelled('Sync a folder (Linux and macOS)', `rsync -avz -e "ssh -i ${pem}" my-folder/ ${target}:~/my-folder/`)}
                        {labelled('Browse and transfer interactively', `sftp -i ${pem} ${target}`)}
                    </div>
                </Container>
                <Container header={<Header variant="h2" description="While a job is running, you can open a session on its compute node from the login node.">Connect to a job's compute node</Header>}>
                    {steps([
                        {title: 'Find the node', content: <>
                            <p className="ssh-text">Open the job in My jobs and check its execution hosts, or run this after you connect:</p>
                            {command('qstat -f <job id> | grep exec_host')}
                        </>},
                        {title: 'Connect from the login node', content: command('ssh <node host name>')}
                    ])}
                </Container>
            </SpaceBetween>
        )
    }

    renderLayout(content: React.ReactNode) {
        return (
            <IdeaAppLayout
                ideaPageId={this.props.ideaPageId}
                onPageChange={this.props.onPageChange}
                sideNavHeader={this.props.sideNavHeader}
                sideNavItems={this.props.sideNavItems}
                onSideNavChange={this.props.onSideNavChange}
                onFlashbarChange={this.props.onFlashbarChange}
                flashbarItems={this.props.flashbarItems}
                breadcrumbItems={[{text: 'SSH access', href: ''}]}
                header={<Header variant={"h1"} description="Work on the cluster from your own terminal, and move files to and from it.">SSH access</Header>}
                contentType={"default"}
                content={<div className="ssh-page">{content}</div>}/>
        )
    }
}

export default withRouter(SSHAccess)
