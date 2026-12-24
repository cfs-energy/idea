import React from 'react';
import {Alert, ExpandableSection} from '../../ui';
import CatalogSettingsSection from './catalog-settings-section';

type Values = Record<string, any>;
/** What stops storage measurement from reading anything, if switched on; the section badge and the settings index both say it. */
export function storageMeasurementWarning(values: Values): string | undefined {
    const storage = values['shared-storage'] ?? {};
    const attachments = Object.keys(storage).filter(name => storage[name]?.provider === 'fsx_netapp_ontap');
    const provider = values.metrics?.provider;
    const supported = provider === 'dogstatsd' || provider === 'cloudwatch';
    // One login reads a whole SVM, so an attachment is set up when it or another attachment on its SVM has one. The server decides the same way.
    const svm = (name: string) => String(storage[name].fsx_netapp_ontap?.svm?.management_dns ?? '').toLowerCase().replace(/^https?:\/\//, '').replace(/\/+$/, '');
    const read = new Set(attachments.filter(name => svm(name) && storage[name].fsx_netapp_ontap?.metrics?.username && storage[name].fsx_netapp_ontap?.metrics?.password_secret_arn).map(svm));
    return !supported ? 'provider unsupported' : !attachments.length ? 'nothing to measure' : attachments.some(name => !read.has(svm(name))) ? 'needs credentials' : undefined;
}

export default function StorageMeasurementSettings(props: React.ComponentProps<typeof CatalogSettingsSection>) {
    const storage = props.values['shared-storage'] ?? {};
    const attachments = Object.keys(storage).filter(name => storage[name]?.provider === 'fsx_netapp_ontap');
    const provider = props.values.metrics?.provider;
    const supported = provider === 'dogstatsd' || provider === 'cloudwatch';
    const warning = storageMeasurementWarning(props.values);
    const incomplete = warning === 'needs credentials';
    const enabled = props.values['cluster-manager']?.metrics?.storage?.enabled === true;
    const settings = props.settings.filter(setting => setting.module !== 'shared-storage' || attachments.includes(setting.path.split('.')[0])).map(setting => ({...setting,
        advanced: setting.module === 'cluster-manager' && setting.path !== 'metrics.storage.enabled',
    }));
    return <CatalogSettingsSection {...props} settings={settings} editDisabled={props.editDisabled || !supported || !attachments.length}
        onWarning={warning}>
        {!attachments.length && <Alert type="info">No ONTAP attachments configured. EFS and Lustre do not use these measurement credentials.</Alert>}
        {!supported && <Alert type="info">Storage measurement needs Datadog or CloudWatch metrics, and this cluster uses neither. Change it in Monitoring.</Alert>}
        {attachments.length > 0 && (!enabled || incomplete) && (steps => enabled
            // switched on: the amber "On, needs credentials" state already says what is wrong, so the body is the steps, not a second warning
            ? <div className="settings-setup">{steps}</div>
            : <Alert type="info" header="Set up ONTAP measurement">{steps}</Alert>)(<>
            Measures how much each person stores on the ONTAP file systems. It needs a read-only ONTAP login, which an engineer sets up.
            <ExpandableSection headerText="Setup steps" variant="footer">
                Grant a read-only SVM REST user access to <span className="mono">/api/storage/quota/reports</span> and <span className="mono">/api/storage/volumes</span>. That also lets folder sizes come from ONTAP File System Analytics once it is on for the volume. Configure user quotas and network access to SVM HTTPS. Store its password in Secrets Manager with the cluster and module tags granting cluster-manager access. Enter the username and password secret ARN for each attachment, save, then restart. Attachments on the same SVM are read through one login, so one of them is enough. Keep TLS verification configured for the SVM certificate.
            </ExpandableSection>
        </>)}
    </CatalogSettingsSection>;
}
