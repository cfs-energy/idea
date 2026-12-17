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

import {Box, Button, Header, Modal, Select, SpaceBetween, Tabs, TextContent, usePhone} from "../../../ui";
import React, {useState} from "react";
import {VirtualDesktopSession} from "../../../client/data-model";
import {AppContext} from "../../../common";

// package_config.dcv.clients.<group>.<flavor>.{url,label}; the label falls back to these
const CLIENTS: {[os: string]: [string, string, string][]} = {
    windows: [['windows', 'zip', 'Windows (ZIP)'], ['windows', 'msi', 'Windows (MSI)']],
    mac: [['macos', 'm1', 'macOS (Apple Silicon)'], ['macos', 'intel', 'macOS (Intel)']],
    linux: [['linux', 'rhel_centos7', 'RHEL/CentOS 7'], ['linux', 'rhel_centos_rocky8', 'RHEL/CentOS/Rocky 8'], ['linux', 'rhel_centos_rocky9', 'RHEL/CentOS/Rocky 9'], ['linux', 'suse15', 'SUSE 15']],
    ubuntu: [['linux', 'ubuntu2004', 'Ubuntu 20.04'], ['linux', 'ubuntu2204', 'Ubuntu 22.04'], ['linux', 'ubuntu2404', 'Ubuntu 24.04']],
}

function clientDownload(group: string, flavor: string, fallback: string): {label: string, url?: string} {
    const entry = AppContext.get()?.getClusterSettingsService()?.globalSettings?.package_config?.dcv?.clients?.[group]?.[flavor]
    return {label: entry?.label || fallback, url: entry?.url || undefined}
}

export interface DcvClientHelpModalProps {
    session: VirtualDesktopSession
    onDismiss: () => void
    onDownloadDcvSessionFile: (session: VirtualDesktopSession) => Promise<boolean>
    onLaunchSession: (session: VirtualDesktopSession) => Promise<boolean>
    visible: boolean
}

// the tab for the computer the person is on; the browser tab is the one that always works
function platformTab(): string {
    const platform = typeof navigator === 'undefined' ? '' : `${navigator.platform} ${navigator.userAgent}`
    if (/Win/i.test(platform)) return 'dcv-native-windows'
    if (/Mac/i.test(platform)) return 'dcv-native-mac-os'
    if (/Linux|X11/i.test(platform)) return 'dcv-native-linux'
    return 'web-browser'
}

export function DcvClientHelpModal(props: DcvClientHelpModalProps) {
    const [tab, setTab] = useState(platformTab)
    const phone = usePhone()
    const ready = props.session.state === 'READY'
    const native = (os: string, name: string) => <SpaceBetween size="s">
        <TextContent><p><strong>Step 1.</strong> Download the DCV {name} client.</p></TextContent>
        <SpaceBetween size="xs" direction="horizontal">
            {CLIENTS[os].map(([group, flavor, fallback]) => {
                const client = clientDownload(group, flavor, fallback)
                return <Button key={flavor} variant="link" iconName="download" href={client.url} target="_blank"
                               disabled={!client.url} disabledReason="This cluster has no download for it.">{client.label}</Button>
            })}
        </SpaceBetween>
        <TextContent><p><strong>Step 2.</strong> Install the DCV client on your computer.</p></TextContent>
        <SpaceBetween size="xs" direction="horizontal" alignItems="center">
            <TextContent><p><strong>Step 3.</strong> Download this desktop's connection file (.dcv).</p></TextContent>
            <Button disabled={!ready} disabledReason="You can download it when the desktop is ready." variant="link" iconName="download"
                    onClick={() => props.onDownloadDcvSessionFile(props.session).finally()}>Download</Button>
            {!ready && <span className="vd-quiet">Available when the desktop is ready</span>}
        </SpaceBetween>
        <TextContent><p><strong>Step 4.</strong> Open the .dcv file with the DCV client.</p></TextContent>
    </SpaceBetween>
    const tabs = [
                {label: 'Windows', id: 'dcv-native-windows', content: native('windows', 'Windows')},
                {label: 'macOS', id: 'dcv-native-mac-os', content: native('mac', 'macOS')},
                {label: 'Linux', id: 'dcv-native-linux', content: native('linux', 'Linux')},
                {label: 'Ubuntu', id: 'dcv-native-ubuntu', content: native('ubuntu', 'Ubuntu')},
                {
                    label: 'Browser', id: 'web-browser', content: <SpaceBetween size="s">
                        <Box>Open it in this browser tab. Nothing to install.</Box>
                        <Box><Button disabled={!ready} disabledReason="You can connect when the desktop is ready." variant="primary" iconName="external"
                                     onClick={() => props.onLaunchSession(props.session).finally()}>Connect</Button></Box>
                    </SpaceBetween>
                }
    ]
    return (
        <Modal visible={props.visible}
               onDismiss={props.onDismiss}
               size="large"
               header={<Header>{`Connect to ${props.session.name}`}</Header>}
               footer={<Box float="right"><Button variant="normal" onClick={props.onDismiss}>Close</Button></Box>}>
            {phone
                ? <SpaceBetween size="s">
                    <Select ariaLabel="Client" selectedOption={tabs.find(t => t.id === tab)!} onChange={({detail}) => setTab(detail.selectedOption.value!)}
                            options={tabs.map(t => ({label: t.label, value: t.id}))}/>
                    {tabs.find(t => t.id === tab)!.content}
                </SpaceBetween>
                : <Tabs activeTabId={tab} onChange={({detail}) => setTab(detail.activeTabId)} tabs={tabs}/>}
        </Modal>
    )
}
