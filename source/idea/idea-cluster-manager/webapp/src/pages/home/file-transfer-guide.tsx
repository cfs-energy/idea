// The File transfer tab's FileZilla and WinSCP guides: numbered steps, each setting in a mono well, on the SSH access page's pattern.
import type {ReactNode} from "react";
import {Button, Container, CopyToClipboard, Header, Link} from "../../ui";
import "./ssh-access.css";

export interface FileTransferGuideProps {
    app: 'filezilla' | 'winscp'
    host: string
    username: string
    onDownloadKey: (format: 'pem' | 'ppk') => void
    pemLoading: boolean
    ppkLoading: boolean
}

const APPS = {
    filezilla: {
        title: 'FileZilla',
        downloads: [['macOS', 'osx'], ['Windows', 'win64'], ['Linux', 'linux']].map(([os, platform]) =>
            ({text: `Download FileZilla for ${os}`, href: `https://filezilla-project.org/download.php?platform=${platform}`})),
        labels: {host: 'Host', port: 'Port', protocol: 'Protocol', logon: 'Logon type', user: 'User', key: 'Key file'},
        trust: <>Choose <strong>Always trust</strong>, then <strong>OK</strong>.</>,
        note: null as string | null
    },
    winscp: {
        title: 'WinSCP (Windows)',
        downloads: [{text: 'Download WinSCP for Windows', href: 'https://winscp.net/eng/download.php'}],
        labels: {host: 'Host name', port: 'Port number', protocol: 'File protocol', logon: 'Logon type', user: 'User name', key: 'Private key file'},
        trust: <>Choose <strong>Yes</strong>.</>,
        note: 'WinSCP is only available on Windows. Use FileZilla on a Mac or Linux.'
    }
}

/** One setting: its name over its value in a well, with a copy button for the values you paste. */
function Setting({label, value, copy}: {label: string, value: string, copy?: boolean}) {
    return <div className="ssh-labelled">
        <div className="ssh-label">{label}</div>
        <div className="ssh-command">
            {copy ? <CopyToClipboard variant="inline" textToCopy={value} copyButtonAriaLabel={`Copy ${label.toLowerCase()}`} copySuccessText="Copied" copyErrorText="Copy failed"/>
                : <span className="ui-copy__text mono file-transfer__plain">{value}</span>}
        </div>
    </div>
}

export default function FileTransferGuide({app, host, username, onDownloadKey, pemLoading, ppkLoading}: FileTransferGuideProps) {
    const spec = APPS[app]
    const keyFormat = app === 'winscp' ? 'ppk' : 'pem'
    const steps: {title: string, body: ReactNode}[] = [
        {title: `Download ${app === 'winscp' ? 'WinSCP' : 'FileZilla'}`, body: <ul className="ssh-list">
            {spec.downloads.map(link => <li key={link.href}><Link external={true} href={link.href}>{link.text}</Link></li>)}
        </ul>},
        {title: 'Download your key file', body: <div className="ssh-actions file-transfer__keys">
            <Button iconName="download" onClick={() => onDownloadKey('pem')} loading={pemLoading}>Key file for macOS and Linux (.pem)</Button>
            <Button iconName="download" onClick={() => onDownloadKey('ppk')} loading={ppkLoading}>Key file for Windows (.ppk)</Button>
        </div>},
        {title: `Add your cluster to ${app === 'winscp' ? 'WinSCP' : 'FileZilla'}`, body: <>
            <p className="ssh-text file-transfer__text">{app === 'winscp'
                ? <>In WinSCP choose <strong>New Site</strong> and enter these settings.</>
                : <>In FileZilla open <strong>File &gt; Site Manager</strong> and add a site with these settings.</>}</p>
            <div className="file-transfer__settings">
                <Setting label={spec.labels.host} value={host} copy/>
                <Setting label={spec.labels.port} value="22" copy/>
                <Setting label={spec.labels.protocol} value="SFTP"/>
                {app === 'filezilla' && <Setting label={spec.labels.logon} value="Key file"/>}
                <Setting label={spec.labels.user} value={username} copy/>
                <Setting label={spec.labels.key} value={`the .${keyFormat} file from step 2`}/>
            </div>
            {app === 'winscp' && <p className="ssh-text file-transfer__text">
                Leave the password blank. Choose <strong>Advanced</strong>, then <strong>SSH &gt; Authentication</strong>, and load your key under <strong>Private key file</strong>.
            </p>}
        </>},
        {title: 'Connect and copy files', body: <>
            <p className="ssh-text file-transfer__text">
                On first connect {app === 'winscp' ? 'WinSCP' : 'FileZilla'} asks whether to trust {host || 'the login node'}. {spec.trust}
            </p>
            <p className="ssh-text file-transfer__text">Drag files between the panes to copy them.</p>
        </>}
    ]
    return <Container header={<Header variant="h3" description={spec.note ?? undefined}>{spec.title}</Header>}>
        <ol className="ssh-steps">
            {steps.map(step => <li key={step.title} className="ssh-step">
                <h4 className="ssh-step__title">{step.title}</h4>
                <div className="ssh-step__body">{step.body}</div>
            </li>)}
        </ol>
    </Container>
}
