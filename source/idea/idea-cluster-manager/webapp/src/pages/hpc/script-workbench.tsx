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

import React, {Component, createRef} from "react";
import {
    Alert,
    Box,
    Button,
    ButtonDropdown,
    CodeEditor,
    CodeEditorProps,
    Container,
    ExpandableSection,
    FormField,
    Input,
    Modal,
    Select,
    SelectProps,
    SpaceBetween,
} from "../../ui";
import {
    Project,
    QueueSummary,
    SocaInstanceTypeOptions,
    SocaJob,
    SubmitJobResult,
} from "../../client/data-model";
import {FileBrowserClient, ProjectsClient, SchedulerClient} from "../../client";
import {ProjectBedrockModels} from "../../components/common";
import QueueReference from "./queue-reference";
import {AppContext} from "../../common";
import Utils, {decodeFileContent, encodeFileContent} from "../../common/utils";
import {IdeaSideNavigationProps} from "../../components/side-navigation";
import IdeaAppLayout from "../../components/app-layout";
import {withRouter} from "../../navigation/navigation-utils";
import type {NavigateFunction} from "react-router-dom";
import {uuid} from "../../common/uuid";
import {
    buildSamplePbsScript,
    EditablePbsField,
    parsePbsScript,
    suggestRaisedWalltime,
    updatePbsDirective,
} from "./pbs-script";
import {
    formatInstanceSizeLabel,
    formatQueueSizesSummary,
    memoryGiB,
    pickDefaultNonArmInstance,
    pickHigherMemoryInstance,
} from "./instance-size";
import {collectRefusals, JobResultSummary} from "./job-result-summary";
import {FilePickerModal} from "./file-picker-modal";
import {PastJobPickerModal} from "./past-job-picker-modal";
import {NoSchedulerState} from "./no-scheduler-state";
import "./hpc.css";

export interface ScriptWorkbenchProps extends IdeaSideNavigationProps {
    navigate: NavigateFunction;
    ideaPageId: string;
    onPageChange: (event: any) => void;
    onFlashbarChange: (event: any) => void;
    flashbarItems: any[];
    searchParams: URLSearchParams;
}

interface DraftRecord {
    script: string;
    filePath?: string;
    savedAt: number;
}

interface PendingRecovery {
    kind: 'raise-memory' | 'raise-walltime';
    fromJobId?: string;
    summary: string;
    field: EditablePbsField;
    nextValue: string;
}

interface PendingSaveConfirm {
    targetPath: string;
    reason: 'exists' | 'changed';
}

export interface ScriptWorkbenchState {
    jobScript: string;
    currentFilePath?: string;
    dirty: boolean;
    clientSubmissionId: string;
    errorMessage: string;
    saveNotice: string;
    sourceDiffNotice: string;
    submitJobLoading: boolean;
    dryRunLoading: boolean;
    submitJobResult?: SubmitJobResult;
    lastResultIsDryRun: boolean;
    lastSubmittedScript: string | null;
    preferences: CodeEditorProps.Preferences;
    fileUploadError: string;
    isLoading: boolean;
    scriptModifiedSinceDryRun: boolean;
    projects: Project[];
    queues: QueueSummary[];
    instanceOptions: Map<string, SocaInstanceTypeOptions>;
    hourlyRates: Record<string, number>;
    filePickerMode: 'open' | 'save-as' | null;
    pastJobPickerOpen: boolean;
    savingFile: boolean;
    recoverableDraft: DraftRecord | null;
    pendingOverwriteAction: (() => void) | null;
    pendingSaveConfirm: PendingSaveConfirm | null;
    pendingRecovery: PendingRecovery | null;
    nodesDraft: string;
    nodesError: string;
    walltimeDraft: string;
    walltimeError: string;
}

const DEBOUNCE_CHECK_MS = 3000;
const DRAFT_SAVE_MS = 500;
const DRAFT_KEY_PREFIX = 'idea:write-script-draft:';

/** What the scheduler does with each directive. Only the project is required here, so a job is
 * never charged to a project the user did not pick. */
const DIRECTIVES: {directive: string; meaning: string}[] = [
    {directive: '#PBS -P <project>', meaning: 'Required. The project the job runs under and is charged to.'},
    {directive: '#PBS -q <queue>', meaning: "Optional. The cluster's default queue is used if omitted."},
    {directive: '#PBS -l instance_type=<type>', meaning: "Optional. The queue's default instance types are used if omitted."},
    {directive: '#PBS -l nodes=<n> or select=<n>', meaning: "Optional. The queue's default is used if omitted."},
    {directive: '#PBS -N <name>', meaning: 'Optional. The job name.'},
];

function draftStorageKey(): string {
    const user = AppContext.get().auth().getUsername() || 'anonymous';
    return `${DRAFT_KEY_PREFIX}${user}`;
}

function readDraft(): DraftRecord | null {
    try {
        const raw = window.localStorage.getItem(draftStorageKey());
        if (!raw) {
            return null;
        }
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed.script === 'string' && parsed.script.trim().length > 0) {
            return parsed as DraftRecord;
        }
    } catch {
        // localStorage can be disabled or corrupt; ignore cleanly
    }
    return null;
}

function writeDraft(script: string, filePath?: string) {
    try {
        if (!script.trim()) {
            window.localStorage.removeItem(draftStorageKey());
            return;
        }
        const payload: DraftRecord = {script, filePath, savedAt: Date.now()};
        window.localStorage.setItem(draftStorageKey(), JSON.stringify(payload));
    } catch {
        // storage quota or private mode; ignore cleanly
    }
}

function clearDraft() {
    try {
        window.localStorage.removeItem(draftStorageKey());
    } catch {
        // ignore
    }
}

function dirnameOf(path?: string): string | undefined {
    if (!path) {
        return undefined;
    }
    const clean = path.replace(/\/+$/, '');
    const slash = clean.lastIndexOf('/');
    return slash > 0 ? clean.slice(0, slash) : undefined;
}

function basenameOf(path?: string): string {
    if (!path) {
        return 'job.pbs';
    }
    const clean = path.replace(/\/+$/, '');
    const slash = clean.lastIndexOf('/');
    return slash >= 0 ? clean.slice(slash + 1) : clean;
}

function toTimestampMs(value?: string | number | null): number | null {
    if (value == null || value === '') {
        return null;
    }
    if (typeof value === 'number') {
        if (!Number.isFinite(value)) {
            return null;
        }
        return value > 1e12 ? value : value * 1000;
    }
    const trimmed = String(value).trim();
    if (!trimmed) {
        return null;
    }
    if (/^\d+(\.\d+)?$/.test(trimmed)) {
        const num = Number(trimmed);
        return num > 1e12 ? num : num * 1000;
    }
    const ms = Date.parse(trimmed);
    return Number.isNaN(ms) ? null : ms;
}

class ScriptWorkbench extends Component<ScriptWorkbenchProps, ScriptWorkbenchState> {
    private fileInputRef = createRef<HTMLInputElement>();
    private projectFieldRef = createRef<HTMLDivElement>();
    private checkTimer: ReturnType<typeof setTimeout> | null = null;
    private draftTimer: ReturnType<typeof setTimeout> | null = null;
    private checkSeq = 0;
    private checkInFlight = false;
    private lastCheckedFingerprint: string | null = null;
    private submittedWithIdScript: string | null = null;
    private loadedFileModDate: string | null = null;
    private pendingRecoveryRequest: {kind: 'raise-memory' | 'raise-walltime'; fromJobId?: string} | null = null;
    private mounted = false;

    constructor(props: ScriptWorkbenchProps) {
        super(props);
        this.state = {
            jobScript: "",
            currentFilePath: undefined,
            dirty: false,
            clientSubmissionId: uuid(),
            errorMessage: "",
            saveNotice: "",
            sourceDiffNotice: "",
            submitJobLoading: false,
            dryRunLoading: false,
            lastResultIsDryRun: true,
            lastSubmittedScript: null,
            preferences: {wrapLines: true},
            fileUploadError: "",
            isLoading: false,
            scriptModifiedSinceDryRun: false,
            projects: [],
            queues: [],
            instanceOptions: new Map(),
            hourlyRates: {},
            filePickerMode: null,
            pastJobPickerOpen: false,
            savingFile: false,
            recoverableDraft: null,
            pendingOverwriteAction: null,
            pendingSaveConfirm: null,
            pendingRecovery: null,
            nodesDraft: "",
            nodesError: "",
            walltimeDraft: "",
            walltimeError: "",
        };
    }

    isSchedulerDeployed(): boolean {
        try {
            return AppContext.get().getClusterSettingsService().isSchedulerDeployed() !== false;
        } catch {
            return true;
        }
    }

    componentDidMount() {
        this.mounted = true;
        window.addEventListener('beforeunload', this.handleBeforeUnload);

        if (!this.isSchedulerDeployed()) {
            return;
        }

        const username = AppContext.get().auth().getUsername();
        this.getProjectsClient()
            .getUserProjects({username})
            .then((result) => {
                if (this.mounted) {
                    this.setState({projects: result.projects ?? []});
                }
            })
            .catch(() => {
                if (this.mounted) {
                    this.setState({projects: []});
                }
            });

        this.loadQueuesAndSizes().catch(() => {});

        const draft = readDraft();
        if (draft) {
            this.setState({recoverableDraft: draft});
        }

        const filePath = this.props.searchParams.get('file');
        const suggest = this.props.searchParams.get('suggest');
        const fromJob = this.props.searchParams.get('from_job') || undefined;
        const submittedAt = this.props.searchParams.get('submitted_at') || undefined;
        if (filePath) {
            this.loadFileFromPath(filePath, {
                recoveryRequest:
                    suggest === 'raise-memory' || suggest === 'raise-walltime'
                        ? {kind: suggest, fromJobId: fromJob}
                        : undefined,
                fromJobId: fromJob,
                submittedAt,
            });
        }
    }

    componentWillUnmount() {
        this.mounted = false;
        window.removeEventListener('beforeunload', this.handleBeforeUnload);
        if (this.checkTimer) {
            clearTimeout(this.checkTimer);
        }
        if (this.draftTimer) {
            clearTimeout(this.draftTimer);
        }
    }

    handleBeforeUnload = (event: BeforeUnloadEvent) => {
        if (this.state.dirty && this.state.jobScript.trim().length > 0) {
            event.preventDefault();
            event.returnValue = '';
        }
    };

    getProjectsClient(): ProjectsClient {
        return AppContext.get().client().projects();
    }

    getSchedulerClient(): SchedulerClient {
        return AppContext.get().client().scheduler();
    }

    getFileBrowserClient(): FileBrowserClient {
        return AppContext.get().client().fileBrowser();
    }

    async loadQueuesAndSizes() {
        const scheduler = this.getSchedulerClient();
        const queueRes = await scheduler.listQueues({});
        const queues = queueRes.listing ?? [];
        if (!this.mounted) {
            return;
        }
        this.setState({queues});

        const allTypes = Array.from(
            new Set(queues.flatMap((q) => q.instance_types ?? []).filter(Boolean))
        );
        if (allTypes.length === 0) {
            return;
        }

        const firstQueueName = queues[0]?.name;
        if (firstQueueName) {
            scheduler
                .getInstanceTypeOptions({queue_name: firstQueueName, instance_types: allTypes})
                .then((optRes) => {
                    if (!this.mounted) {
                        return;
                    }
                    const map = new Map<string, SocaInstanceTypeOptions>();
                    for (const opt of optRes.instance_types ?? []) {
                        if (opt.name) {
                            map.set(opt.name, opt);
                        }
                    }
                    this.setState({instanceOptions: map}, () => {
                        this.tryResolveRecovery();
                    });
                })
                .catch(() => {});
        }

        Promise.resolve()
            .then(() =>
                AppContext.get()
                    .client()
                    .myCosts()
                    .getInstanceTypeRates({instance_types: allTypes})
            )
            .then((rateRes) => {
                if (this.mounted && rateRes?.rates) {
                    this.setState({hourlyRates: rateRes.rates});
                }
            })
            .catch(() => {});
    }

    tryResolveRecovery(scriptOverride?: string) {
        const req = this.pendingRecoveryRequest;
        const script = scriptOverride ?? this.state.jobScript;
        if (!req || !script || this.state.pendingRecovery) {
            return;
        }
        const recovery = this.computeRecovery(script, req.kind, req.fromJobId);
        if (recovery) {
            this.pendingRecoveryRequest = null;
            this.setState({pendingRecovery: recovery});
        }
    }

    computeRecovery(
        script: string,
        kind: 'raise-memory' | 'raise-walltime',
        fromJobId?: string
    ): PendingRecovery | null {
        const parsed = parsePbsScript(script);
        const jobLabel = fromJobId ? `Job ${fromJobId}` : 'This job';

        if (kind === 'raise-walltime') {
            if (parsed.walltime.kind === 'script') {
                return null;
            }
            const current = parsed.walltime.kind === 'value' ? parsed.walltime.value : undefined;
            const next = suggestRaisedWalltime(current);
            const summary = current
                ? `${jobLabel} may have hit its walltime limit. Raise walltime from ${current} to ${next}?`
                : `${jobLabel} may have hit its walltime limit. Set walltime to ${next}?`;
            return {kind, fromJobId, summary, field: 'walltime', nextValue: next};
        }

        // raise-memory
        if (parsed.instanceType.kind === 'script') {
            return null;
        }
        const currentType = parsed.instanceType.kind === 'value' ? parsed.instanceType.value : undefined;
        const queueName = parsed.queue.kind === 'value' ? parsed.queue.value : undefined;
        const queue = this.state.queues.find((q) => q.name === queueName);
        const candidates = queue?.instance_types?.length
            ? queue.instance_types
            : Array.from(this.state.instanceOptions.keys());
        const nextType = pickHigherMemoryInstance(currentType, candidates, this.state.instanceOptions);
        if (!nextType) {
            return null;
        }
        const currentMem = memoryGiB(currentType ? this.state.instanceOptions.get(currentType)?.memory : undefined);
        const nextMem = memoryGiB(this.state.instanceOptions.get(nextType)?.memory);
        const fromDesc = currentType ? `${currentType}${currentMem ? ` (${currentMem} GiB)` : ''}` : 'the current size';
        const toDesc = `${nextType}${nextMem ? ` (${nextMem} GiB)` : ''}`;
        return {
            kind,
            fromJobId,
            summary: `${jobLabel} ran out of memory. Switch from ${fromDesc} to ${toDesc}?`,
            field: 'instanceType',
            nextValue: nextType,
        };
    }

    getScriptProject(): Project | undefined {
        const lines = this.state.jobScript.split('\n');
        for (let index = lines.length - 1; index >= 0; index--) {
            const match = lines[index].match(/^#PBS\s+-P\s+(\S+)/);
            if (match !== null) {
                return this.state.projects.find((project) => project.name === match[1]);
            }
        }
        return undefined;
    }

    cancelDraftSave() {
        if (this.draftTimer) {
            clearTimeout(this.draftTimer);
            this.draftTimer = null;
        }
    }

    scheduleDraftSave(script: string, filePath?: string) {
        if (this.state.recoverableDraft !== null) {
            // Never overwrite an unacknowledged draft from an earlier session
            return;
        }
        this.cancelDraftSave();
        this.draftTimer = setTimeout(() => {
            this.draftTimer = null;
            if (this.state.recoverableDraft === null) {
                writeDraft(script, filePath);
            }
        }, DRAFT_SAVE_MS);
    }

    scheduleLiveCheck(script: string) {
        if (this.checkTimer) {
            clearTimeout(this.checkTimer);
            this.checkTimer = null;
        }
        if (!script.trim()) {
            return;
        }
        const parsed = parsePbsScript(script);
        if (!parsed.hasProjectLine) {
            return;
        }
        if (parsed.directiveFingerprint === this.lastCheckedFingerprint) {
            return;
        }
        this.checkTimer = setTimeout(() => {
            this.checkTimer = null;
            this.runDryRunCheck(false).catch(() => {});
        }, DEBOUNCE_CHECK_MS);
    }

    applyScriptChange(
        nextScript: string,
        opts?: {
            filePath?: string;
            dirty?: boolean;
            clearResult?: boolean;
            keepSourceDiffNotice?: boolean;
            afterUpdate?: () => void;
        }
    ) {
        const hasPriorDryRun = this.state.submitJobResult != null && this.state.lastResultIsDryRun;
        const parsed = parsePbsScript(nextScript);
        const fingerprintChanged = parsed.directiveFingerprint !== this.lastCheckedFingerprint;

        let nextSubmissionId = this.state.clientSubmissionId;
        if (this.submittedWithIdScript !== null && nextScript !== this.submittedWithIdScript) {
            nextSubmissionId = uuid();
            this.submittedWithIdScript = null;
        }

        const nextNodesDraft = parsed.nodes.kind === 'value' ? String(parsed.nodes.value) : '';
        const nextWalltimeDraft = parsed.walltime.kind === 'value' ? parsed.walltime.value : '';

        this.setState(
            {
                jobScript: nextScript,
                currentFilePath: opts && 'filePath' in opts ? opts.filePath : this.state.currentFilePath,
                dirty: opts?.dirty ?? true,
                clientSubmissionId: nextSubmissionId,
                errorMessage: "",
                saveNotice: "",
                sourceDiffNotice: opts?.keepSourceDiffNotice ? this.state.sourceDiffNotice : "",
                fileUploadError: "",
                submitJobResult: opts?.clearResult ? undefined : this.state.submitJobResult,
                scriptModifiedSinceDryRun: opts?.clearResult
                    ? false
                    : hasPriorDryRun
                        ? fingerprintChanged
                        : false,
                nodesDraft: nextNodesDraft,
                nodesError: "",
                walltimeDraft: nextWalltimeDraft,
                walltimeError: "",
            },
            () => {
                if (opts?.dirty !== false) {
                    this.scheduleDraftSave(nextScript, this.state.currentFilePath);
                }
                this.scheduleLiveCheck(nextScript);
                opts?.afterUpdate?.();
            }
        );
    }

    async fetchFileMeta(filePath: string): Promise<{exists: boolean; modDate: string | null}> {
        const dir = dirnameOf(filePath) || '/';
        const name = basenameOf(filePath);
        try {
            const res = await this.getFileBrowserClient().listFiles({cwd: dir});
            const match = (res.listing ?? []).find((entry) => !entry.is_dir && entry.name === name);
            if (!match) {
                return {exists: false, modDate: null};
            }
            return {exists: true, modDate: match.mod_date ?? null};
        } catch {
            return {exists: false, modDate: null};
        }
    }

    confirmIfDirty(action: () => void) {
        if (this.state.dirty && this.state.jobScript.trim().length > 0) {
            this.setState({pendingOverwriteAction: action});
        } else {
            action();
        }
    }

    async loadFileFromPath(
        filePath: string,
        opts?: {
            recoveryRequest?: {kind: 'raise-memory' | 'raise-walltime'; fromJobId?: string};
            fromJobId?: string;
            submittedAt?: string | number;
        }
    ) {
        this.setState({
            isLoading: true,
            errorMessage: "",
            fileUploadError: "",
            saveNotice: "",
            sourceDiffNotice: "",
        });
        try {
            const [response, meta] = await Promise.all([
                this.getFileBrowserClient().readFile({file: filePath}),
                this.fetchFileMeta(filePath),
            ]);
            if (!this.mounted) {
                return;
            }
            this.loadedFileModDate = meta.modDate;

            let sourceDiffNotice = "";
            if (opts?.fromJobId) {
                const modMs = toTimestampMs(meta.modDate);
                const submittedMs = toTimestampMs(opts.submittedAt);
                if (modMs != null && submittedMs != null) {
                    if (modMs > submittedMs) {
                        sourceDiffNotice = `This file changed after job ${opts.fromJobId} was submitted, so it may differ from what ran.`;
                    }
                } else {
                    sourceDiffNotice = `Opened the current file on disk, which may differ from what ran in job ${opts.fromJobId}.`;
                }
            }

            if (response.content != null) {
                const decodedContent = decodeFileContent(response.content);
                this.lastCheckedFingerprint = null;
                this.pendingRecoveryRequest = opts?.recoveryRequest ?? null;
                const recovery = opts?.recoveryRequest
                    ? this.computeRecovery(
                          decodedContent,
                          opts.recoveryRequest.kind,
                          opts.recoveryRequest.fromJobId
                      )
                    : null;
                if (recovery) {
                    this.pendingRecoveryRequest = null;
                }
                this.setState(
                    {
                        isLoading: false,
                        pendingRecovery: recovery,
                        sourceDiffNotice,
                    },
                    () => {
                        this.applyScriptChange(decodedContent, {
                            filePath,
                            dirty: false,
                            clearResult: true,
                            keepSourceDiffNotice: true,
                        });
                        this.tryResolveRecovery(decodedContent);
                    }
                );
            } else {
                this.setState({
                    isLoading: false,
                    errorMessage: "Could not read that file.",
                });
            }
        } catch (error: any) {
            if (!this.mounted) {
                return;
            }
            const msg =
                error?.errorCode === 'NOT_A_TEXT_FILE'
                    ? "This isn't a text file, so it can't be opened in Write script."
                    : error?.errorCode === 'FILE_NOT_FOUND'
                        ? `File not found: ${filePath}. It may have been moved or deleted.`
                        : error?.message || "Could not open file.";
            this.setState({isLoading: false, errorMessage: msg});
        }
    }

    handleFileUpload = (event: React.ChangeEvent<HTMLInputElement>) => {
        const files = event.target.files;
        if (!files || files.length === 0) {
            return;
        }
        const file = files[0];
        if (file.size > 5 * 1024 * 1024) {
            this.setState({fileUploadError: "File is larger than 5 MB."});
            event.target.value = "";
            return;
        }
        const reader = new FileReader();
        reader.onload = (e) => {
            const content = e.target?.result as string;
            this.lastCheckedFingerprint = null;
            this.applyScriptChange(content, {filePath: undefined, dirty: true, clearResult: true});
        };
        reader.onerror = () => {
            this.setState({fileUploadError: "Could not read the selected file."});
        };
        reader.readAsText(file);
        event.target.value = "";
    };

    insertSampleScript = () => {
        const enabledProjects = this.state.projects.filter((p) => p.enabled !== false && p.name);
        if (enabledProjects.length === 0) {
            this.setState({
                errorMessage:
                    "You aren't in a project yet, so a sample script can't be built for you. Ask your cluster administrator to add you to a project, or open an existing script.",
            });
            return;
        }
        const singleProject = enabledProjects.length === 1 ? enabledProjects[0].name : undefined;
        const chosenQueue =
            this.state.queues.find((q) => q.name === 'normal') ?? this.state.queues[0];
        const chosenSize = chosenQueue?.instance_types?.length
            ? pickDefaultNonArmInstance(chosenQueue.instance_types, this.state.instanceOptions)
            : undefined;

        const script = buildSamplePbsScript({
            project: singleProject,
            queue: chosenQueue?.name,
            instanceType: chosenSize,
        });
        this.lastCheckedFingerprint = null;
        this.loadedFileModDate = null;
        this.applyScriptChange(script, {
            filePath: undefined,
            dirty: true,
            clearResult: true,
            afterUpdate: () => {
                if (!singleProject) {
                    const projectTrigger = this.projectFieldRef.current?.querySelector('button');
                    if (projectTrigger instanceof HTMLElement) {
                        projectTrigger.focus();
                    }
                }
            },
        });
    };

    async checkAndSaveToPath(targetPath: string, mode: 'save' | 'save-as') {
        const meta = await this.fetchFileMeta(targetPath);
        if (!this.mounted) {
            return;
        }
        if (mode === 'save-as' && meta.exists) {
            this.setState({pendingSaveConfirm: {targetPath, reason: 'exists'}});
            return;
        }
        if (
            mode === 'save' &&
            this.loadedFileModDate &&
            meta.modDate &&
            meta.modDate !== this.loadedFileModDate
        ) {
            this.setState({pendingSaveConfirm: {targetPath, reason: 'changed'}});
            return;
        }
        await this.saveToPath(targetPath);
    }

    async saveToPath(targetPath: string) {
        const scriptAtSaveStart = this.state.jobScript;
        this.setState({savingFile: true, errorMessage: "", saveNotice: ""});
        const client = this.getFileBrowserClient();
        const encoded = encodeFileContent(scriptAtSaveStart);
        try {
            try {
                await client.saveFile({file: targetPath, content: encoded});
            } catch (err: any) {
                if (err?.errorCode === 'FILE_NOT_FOUND') {
                    const dir = dirnameOf(targetPath) || '/';
                    const name = basenameOf(targetPath);
                    await client.createFile({cwd: dir, filename: name, is_folder: false});
                    await client.saveFile({file: targetPath, content: encoded});
                } else {
                    throw err;
                }
            }
        } catch (err: any) {
            if (this.mounted) {
                this.setState({
                    savingFile: false,
                    errorMessage: err?.message || `Could not save to ${targetPath}.`,
                });
            }
            return;
        }

        const freshMeta = await this.fetchFileMeta(targetPath);
        if (!this.mounted) {
            return;
        }
        this.loadedFileModDate = freshMeta.modDate;
        const changedDuringSave = this.state.jobScript !== scriptAtSaveStart;
        this.cancelDraftSave();
        if (!changedDuringSave) {
            clearDraft();
        }
        this.setState(
            {
                savingFile: false,
                currentFilePath: targetPath,
                dirty: changedDuringSave,
                filePickerMode: null,
                recoverableDraft: changedDuringSave ? this.state.recoverableDraft : null,
                saveNotice: `Saved to ${targetPath}`,
            },
            () => {
                if (changedDuringSave) {
                    this.scheduleDraftSave(this.state.jobScript, targetPath);
                }
            }
        );
    }

    handleSaveClick = () => {
        if (this.state.currentFilePath) {
            this.checkAndSaveToPath(this.state.currentFilePath, 'save').catch(() => {});
        } else {
            this.setState({filePickerMode: 'save-as'});
        }
    };

    /**
     * Runs a PBS dry-run check. Returns true if the check succeeded with zero validation findings.
     * Ensures at most one check runs at a time and drops stale out-of-order answers.
     */
    async runDryRunCheck(explicit: boolean, scriptOverride?: string): Promise<boolean> {
        const script = scriptOverride ?? this.state.jobScript;
        if (!script.trim()) {
            if (explicit) {
                this.setState({errorMessage: "Write or open a PBS script before checking it."});
            }
            return false;
        }

        const parsed = parsePbsScript(script);
        if (!parsed.hasProjectLine) {
            if (explicit) {
                this.setState({
                    errorMessage: "Add a #PBS -P <project> line or choose a project before checking.",
                });
            }
            return false;
        }

        if (this.checkInFlight && !explicit) {
            // Re-schedule after the current in-flight check finishes
            this.scheduleLiveCheck(script);
            return false;
        }

        const seq = ++this.checkSeq;
        this.checkInFlight = true;
        const checkedFingerprint = parsed.directiveFingerprint;
        this.setState({dryRunLoading: true, errorMessage: ""});

        try {
            const result = await this.getSchedulerClient().submitJob({
                job_script_interpreter: 'pbs',
                job_script: encodeFileContent(script),
                dry_run: true,
            });
            if (!this.mounted || seq !== this.checkSeq) {
                return false;
            }
            this.lastCheckedFingerprint = checkedFingerprint;
            const latestFingerprint = parsePbsScript(this.state.jobScript).directiveFingerprint;
            const stale = latestFingerprint !== checkedFingerprint;
            this.setState({
                dryRunLoading: false,
                submitJobResult: result,
                lastResultIsDryRun: true,
                scriptModifiedSinceDryRun: stale,
            });
            if (stale) {
                this.scheduleLiveCheck(this.state.jobScript);
            }
            return collectRefusals(result).length === 0;
        } catch (error: any) {
            if (!this.mounted || seq !== this.checkSeq) {
                return false;
            }
            this.setState({
                dryRunLoading: false,
                errorMessage: error?.message || "Could not check the script.",
            });
            return false;
        } finally {
            if (seq === this.checkSeq) {
                this.checkInFlight = false;
            }
        }
    }

    isLastCheckPassedAndFresh(): boolean {
        const result = this.state.submitJobResult;
        if (!result || !this.state.lastResultIsDryRun || this.state.scriptModifiedSinceDryRun) {
            return false;
        }
        return collectRefusals(result).length === 0;
    }

    isLastCheckFailedAndFresh(): boolean {
        const result = this.state.submitJobResult;
        if (!result || !this.state.lastResultIsDryRun || this.state.scriptModifiedSinceDryRun) {
            return false;
        }
        return collectRefusals(result).length > 0;
    }

    handleSubmitJob = async () => {
        if (this.state.submitJobLoading) {
            return;
        }
        const script = this.state.jobScript;
        if (!script.trim()) {
            this.setState({errorMessage: "Write or open a PBS script before submitting."});
            return;
        }
        const parsed = parsePbsScript(script);
        if (!parsed.hasProjectLine) {
            this.setState({
                errorMessage: "Add a #PBS -P <project> line or choose a project before submitting.",
            });
            return;
        }

        // If the check hasn't run yet or is stale, check this exact captured script first
        if (!this.isLastCheckPassedAndFresh()) {
            const passed = await this.runDryRunCheck(true, script);
            if (!passed || !this.mounted) {
                return;
            }
        }

        let submissionId = this.state.clientSubmissionId;
        if (this.submittedWithIdScript !== null && script !== this.submittedWithIdScript) {
            submissionId = uuid();
        }
        this.submittedWithIdScript = script;

        this.setState({submitJobLoading: true, errorMessage: "", clientSubmissionId: submissionId});
        try {
            const result = await this.getSchedulerClient().submitJob({
                job_script_interpreter: 'pbs',
                job_script: encodeFileContent(script),
                client_submission_id: submissionId,
            });
            if (!this.mounted) {
                return;
            }
            const accepted = Utils.asBoolean(result.accepted, false);
            const changedDuringSubmit = this.state.jobScript !== script;
            if (accepted) {
                this.submittedWithIdScript = null;
                this.cancelDraftSave();
                if (!changedDuringSubmit) {
                    clearDraft();
                }
            }
            this.setState({
                submitJobLoading: false,
                submitJobResult: result,
                lastResultIsDryRun: false,
                lastSubmittedScript: accepted ? script : this.state.lastSubmittedScript,
                scriptModifiedSinceDryRun: false,
                currentFilePath:
                    this.state.currentFilePath || (accepted ? result.job?.job_script_path : undefined),
                dirty: accepted ? changedDuringSubmit : this.state.dirty,
                recoverableDraft: accepted && !changedDuringSubmit ? null : this.state.recoverableDraft,
                // Rotate once queued so retries of the exact same failed script still deduplicate
                clientSubmissionId: accepted ? uuid() : submissionId,
            });
        } catch (error: any) {
            if (!this.mounted) {
                return;
            }
            this.setState({
                submitJobLoading: false,
                errorMessage: error?.message || "Could not submit the job.",
            });
        }
    };

    commitNodesDraft = () => {
        const trimmed = this.state.nodesDraft.trim();
        if (trimmed === '' || /^[1-9][0-9]*$/.test(trimmed)) {
            this.setState({nodesError: "", nodesDraft: trimmed});
            this.handlePanelFieldChange('nodes', trimmed);
        } else {
            this.setState({nodesError: 'Enter a whole number, 1 or more.'});
        }
    };

    commitWalltimeDraft = () => {
        const trimmed = this.state.walltimeDraft.trim();
        if (trimmed === '' || /^\d+:[0-5]\d:[0-5]\d$/.test(trimmed)) {
            this.setState({walltimeError: "", walltimeDraft: trimmed});
            this.handlePanelFieldChange('walltime', trimmed);
        } else {
            this.setState({walltimeError: 'Use HH:MM:SS, such as 04:00:00.'});
        }
    };

    handlePanelFieldChange(field: EditablePbsField, value: string) {
        const next = updatePbsDirective(this.state.jobScript, field, value);
        if (next !== this.state.jobScript) {
            this.applyScriptChange(next, {dirty: true});
        }
    }

    renderWhatJobNeedsPanel() {
        const parsed = parsePbsScript(this.state.jobScript);
        const enabledProjects = this.state.projects.filter((p) => p.enabled !== false && p.name);

        const projectValue = parsed.project.kind === 'value' ? parsed.project.value : undefined;
        const queueValue = parsed.queue.kind === 'value' ? parsed.queue.value : undefined;
        const instanceTypeValue =
            parsed.instanceType.kind === 'value' ? parsed.instanceType.value : undefined;

        const projectOptions: SelectProps.Option[] = enabledProjects.map((p) => ({
            label: p.title ? `${p.title} (${p.name})` : p.name!,
            value: p.name!,
        }));
        if (projectValue && !projectOptions.some((o) => o.value === projectValue)) {
            projectOptions.unshift({label: projectValue, value: projectValue});
        }
        const selectedProjectOption = projectValue
            ? projectOptions.find((o) => o.value === projectValue) ?? null
            : null;

        const queueOptions: SelectProps.Option[] = [
            {label: 'Queue default', value: ''},
            ...this.state.queues.map((q) => ({
                label: q.architecture ? `${q.name} (${q.architecture})` : q.name!,
                value: q.name!,
            })),
        ];
        if (queueValue && !queueOptions.some((o) => o.value === queueValue)) {
            queueOptions.push({label: queueValue, value: queueValue});
        }
        const selectedQueueOption = queueValue
            ? queueOptions.find((o) => o.value === queueValue) ?? null
            : null;

        const activeQueue = queueValue
            ? this.state.queues.find((q) => q.name === queueValue)
            : undefined;
        const allowedSizeNames = activeQueue?.instance_types?.length
            ? activeQueue.instance_types
            : Array.from(
                  new Set(this.state.queues.flatMap((q) => q.instance_types ?? []).filter(Boolean))
              );

        const sizeOptions: SelectProps.Option[] = [
            {label: 'Queue default', value: ''},
            ...allowedSizeNames.map((name) => ({
                label: formatInstanceSizeLabel(
                    name,
                    this.state.instanceOptions.get(name),
                    this.state.hourlyRates[name]
                ),
                value: name,
            })),
        ];
        if (instanceTypeValue && !sizeOptions.some((o) => o.value === instanceTypeValue)) {
            sizeOptions.push({
                label: formatInstanceSizeLabel(
                    instanceTypeValue,
                    this.state.instanceOptions.get(instanceTypeValue),
                    this.state.hourlyRates[instanceTypeValue]
                ),
                value: instanceTypeValue,
            });
        }
        const selectedSizeOption = instanceTypeValue
            ? sizeOptions.find((o) => o.value === instanceTypeValue) ?? null
            : null;

        const submitDisabled =
            this.state.submitJobLoading ||
            this.state.dryRunLoading ||
            this.isLastCheckFailedAndFresh() ||
            !this.state.jobScript.trim();

        const scriptProject = this.getScriptProject();
        const walltimeForSummary =
            parsed.walltime.kind === 'value' ? parsed.walltime.value : undefined;
        const alreadySubmitted =
            this.state.lastSubmittedScript !== null &&
            this.state.lastSubmittedScript === this.state.jobScript;
        const queueSizesSummary = activeQueue
            ? formatQueueSizesSummary(activeQueue, this.state.instanceOptions)
            : undefined;

        return (
            <SpaceBetween size="m">
                <Container header={<h3 className="hpc-panel-title">What this job needs</h3>}>
                    <SpaceBetween size="s">
                        <FormField
                            label="Project"
                            constraintText={
                                parsed.project.kind === 'script'
                                    ? 'Set in the script (multiple #PBS -P lines).'
                                    : !parsed.hasProjectLine && this.state.jobScript.trim()
                                        ? 'Required to check and submit.'
                                        : undefined
                            }
                        >
                            {parsed.project.kind === 'script' ? (
                                <div className="hpc-script-locked mono">Set in the script</div>
                            ) : (
                                <div ref={this.projectFieldRef}>
                                    <Select
                                        selectedOption={selectedProjectOption}
                                        options={projectOptions}
                                        placeholder="Choose a project"
                                        onChange={(e) =>
                                            this.handlePanelFieldChange('project', e.detail.selectedOption.value ?? '')
                                        }
                                        ariaLabel="Project"
                                    />
                                </div>
                            )}
                        </FormField>

                        <FormField
                            label="Queue"
                            constraintText={
                                parsed.queue.kind === 'script'
                                    ? 'Set in the script.'
                                    : queueSizesSummary
                            }
                        >
                            {parsed.queue.kind === 'script' ? (
                                <div className="hpc-script-locked mono">Set in the script</div>
                            ) : (
                                <Select
                                    selectedOption={selectedQueueOption}
                                    options={queueOptions}
                                    placeholder="Queue default"
                                    onChange={(e) =>
                                        this.handlePanelFieldChange('queue', e.detail.selectedOption.value ?? '')
                                    }
                                    ariaLabel="Queue"
                                />
                            )}
                        </FormField>

                        <FormField
                            label="Machine size"
                            constraintText={
                                parsed.instanceType.kind === 'script'
                                    ? 'Set in the script.'
                                    : undefined
                            }
                        >
                            {parsed.instanceType.kind === 'script' ? (
                                <div className="hpc-script-locked mono">Set in the script</div>
                            ) : (
                                <Select
                                    selectedOption={selectedSizeOption}
                                    options={sizeOptions}
                                    placeholder="Queue default"
                                    onChange={(e) =>
                                        this.handlePanelFieldChange(
                                            'instanceType',
                                            e.detail.selectedOption.value ?? ''
                                        )
                                    }
                                    ariaLabel="Machine size"
                                />
                            )}
                        </FormField>

                        <div className="hpc-panel-pair">
                            <FormField
                                label="Nodes"
                                constraintText="Whole number, 1 or more"
                                errorText={this.state.nodesError || undefined}
                            >
                                {parsed.nodes.kind === 'script' ? (
                                    <div className="hpc-script-locked mono">Set in the script</div>
                                ) : (
                                    <Input
                                        type="text"
                                        inputMode="numeric"
                                        placeholder="1"
                                        value={this.state.nodesDraft}
                                        invalid={Boolean(this.state.nodesError)}
                                        onChange={(e) =>
                                            this.setState({nodesDraft: e.detail.value, nodesError: ""})
                                        }
                                        onBlur={this.commitNodesDraft}
                                        onKeyDown={(e) => {
                                            if (e.detail.key === 'Enter') {
                                                e.preventDefault();
                                                this.commitNodesDraft();
                                            }
                                        }}
                                        ariaLabel="Nodes"
                                    />
                                )}
                            </FormField>

                            <FormField
                                label="Walltime"
                                constraintText="HH:MM:SS"
                                errorText={this.state.walltimeError || undefined}
                            >
                                {parsed.walltime.kind === 'script' ? (
                                    <div className="hpc-script-locked mono">Set in the script</div>
                                ) : (
                                    <Input
                                        placeholder="04:00:00"
                                        value={this.state.walltimeDraft}
                                        invalid={Boolean(this.state.walltimeError)}
                                        onChange={(e) =>
                                            this.setState({walltimeDraft: e.detail.value, walltimeError: ""})
                                        }
                                        onBlur={this.commitWalltimeDraft}
                                        onKeyDown={(e) => {
                                            if (e.detail.key === 'Enter') {
                                                e.preventDefault();
                                                this.commitWalltimeDraft();
                                            }
                                        }}
                                        ariaLabel="Walltime"
                                    />
                                )}
                            </FormField>
                        </div>

                        <div className="hpc-panel-actions">
                            <Button
                                variant="normal"
                                loading={this.state.dryRunLoading}
                                disabled={this.state.submitJobLoading || !this.state.jobScript.trim()}
                                onClick={() => this.runDryRunCheck(true)}
                            >
                                Check script
                            </Button>
                            <Button
                                variant={alreadySubmitted ? 'normal' : 'primary'}
                                loading={this.state.submitJobLoading}
                                disabled={submitDisabled}
                                disabledReason={
                                    this.isLastCheckFailedAndFresh()
                                        ? 'Fix the script issues before submitting.'
                                        : undefined
                                }
                                onClick={this.handleSubmitJob}
                            >
                                {alreadySubmitted ? 'Submit again' : 'Submit job'}
                            </Button>
                        </div>

                        <div aria-live="polite">
                            {this.state.errorMessage && (
                                <Alert type="error">{this.state.errorMessage}</Alert>
                            )}

                            {!this.state.errorMessage &&
                                this.state.submitJobResult == null &&
                                this.state.jobScript.trim().length > 0 &&
                                !parsed.hasProjectLine && (
                                    <div className="hpc-muted">
                                        Choose a project or add <span className="mono">#PBS -P &lt;project&gt;</span> to check cost and quotas.
                                    </div>
                                )}

                            {this.state.submitJobResult && (
                                <JobResultSummary
                                    result={this.state.submitJobResult}
                                    isDryRun={this.state.lastResultIsDryRun}
                                    stale={this.state.lastResultIsDryRun && this.state.scriptModifiedSinceDryRun}
                                    checking={this.state.dryRunLoading}
                                    walltime={walltimeForSummary}
                                    projectName={scriptProject?.title || scriptProject?.name || projectValue}
                                    onViewActiveJobs={() => this.props.navigate('/home/active-jobs')}
                                />
                            )}
                        </div>
                    </SpaceBetween>
                </Container>

                {scriptProject?.bedrock?.enabled && (
                    <Container header={<h3 className="hpc-panel-title">Bedrock models</h3>}>
                        <ProjectBedrockModels project={scriptProject} />
                    </Container>
                )}

                <Container>
                    <ExpandableSection headerText="Queues and PBS directives" defaultExpanded={false}>
                        <SpaceBetween size="s">
                            <QueueReference
                                queueName={queueValue}
                            />
                            <dl className="hpc-directives">
                                {DIRECTIVES.map(({directive, meaning}) => (
                                    <React.Fragment key={directive}>
                                        <dt className="mono">{directive}</dt>
                                        <dd>{meaning}</dd>
                                    </React.Fragment>
                                ))}
                            </dl>
                        </SpaceBetween>
                    </ExpandableSection>
                </Container>
            </SpaceBetween>
        );
    }

    render() {
        if (!this.isSchedulerDeployed()) {
            return (
                <IdeaAppLayout
                    ideaPageId={this.props.ideaPageId}
                    onPageChange={this.props.onPageChange}
                    toolsOpen={false}
                    tools={null}
                    sideNavHeader={this.props.sideNavHeader}
                    sideNavItems={this.props.sideNavItems}
                    onSideNavChange={this.props.onSideNavChange}
                    onFlashbarChange={this.props.onFlashbarChange}
                    flashbarItems={this.props.flashbarItems}
                    breadcrumbItems={[
                        {text: 'My jobs', href: '#/home/active-jobs'},
                        {text: 'Write script', href: ''},
                    ]}
                    content={<NoSchedulerState onGoHome={() => this.props.navigate('/home')} />}
                />
            );
        }

        const isEmpty = !this.state.jobScript.trim();
        const fileLabel = this.state.currentFilePath
            ? `${this.state.currentFilePath}${this.state.dirty ? ' (unsaved)' : ''}`
            : this.state.dirty
                ? 'Unsaved script'
                : 'New script';

        return (
            <IdeaAppLayout
                ideaPageId={this.props.ideaPageId}
                onPageChange={this.props.onPageChange}
                toolsOpen={false}
                tools={null}
                sideNavHeader={this.props.sideNavHeader}
                sideNavItems={this.props.sideNavItems}
                onSideNavChange={this.props.onSideNavChange}
                onFlashbarChange={this.props.onFlashbarChange}
                flashbarItems={this.props.flashbarItems}
                breadcrumbItems={[
                    {text: 'My jobs', href: '#/home/active-jobs'},
                    {text: 'Write script', href: ''},
                ]}
                content={
                    <div className="hpc-workbench">
                        <div className="hpc-workbench__editor">
                            <Container
                                header={
                                    <div className="hpc-editor-bar">
                                        <div className="hpc-editor-bar__meta">
                                            <h2 className="hpc-panel-title">Job script</h2>
                                            <span className="hpc-editor-bar__path mono" title={fileLabel}>
                                                {fileLabel}
                                            </span>
                                        </div>
                                        <div className="hpc-editor-bar__actions">
                                            <ButtonDropdown
                                                items={[
                                                    {id: 'past-job', text: 'From a past job'},
                                                    {id: 'browse', text: 'Open from Files'},
                                                    {id: 'upload', text: 'Upload from computer'},
                                                    {id: 'sample', text: 'Insert sample script'},
                                                ]}
                                                onItemClick={({detail}) => {
                                                    if (detail.id === 'past-job') {
                                                        this.confirmIfDirty(() =>
                                                            this.setState({pastJobPickerOpen: true})
                                                        );
                                                    } else if (detail.id === 'browse') {
                                                        this.confirmIfDirty(() =>
                                                            this.setState({filePickerMode: 'open'})
                                                        );
                                                    } else if (detail.id === 'upload') {
                                                        this.fileInputRef.current?.click();
                                                    } else if (detail.id === 'sample') {
                                                        this.confirmIfDirty(() => this.insertSampleScript());
                                                    }
                                                }}
                                            >
                                                Open
                                            </ButtonDropdown>
                                            <Button
                                                variant="normal"
                                                loading={this.state.savingFile}
                                                disabled={isEmpty}
                                                onClick={this.handleSaveClick}
                                            >
                                                Save
                                            </Button>
                                            <Button
                                                variant="link"
                                                disabled={isEmpty || this.state.savingFile}
                                                onClick={() => this.setState({filePickerMode: 'save-as'})}
                                            >
                                                Save as
                                            </Button>
                                        </div>
                                    </div>
                                }
                            >
                                <SpaceBetween size="s">
                                    <input
                                        ref={this.fileInputRef}
                                        type="file"
                                        accept=".sh,.pbs,.que,.txt,.slurm"
                                        style={{display: 'none'}}
                                        onChange={this.handleFileUpload}
                                    />

                                    {this.state.recoverableDraft && (
                                        <Alert
                                            type="info"
                                            header="Unsaved draft found"
                                            action={
                                                <SpaceBetween direction="horizontal" size="xs">
                                                    <Button
                                                        variant="normal"
                                                        onClick={() => {
                                                            const draft = this.state.recoverableDraft;
                                                            if (draft) {
                                                                this.cancelDraftSave();
                                                                this.lastCheckedFingerprint = null;
                                                                this.loadedFileModDate = null;
                                                                this.setState({recoverableDraft: null}, () => {
                                                                    this.applyScriptChange(draft.script, {
                                                                        filePath: draft.filePath,
                                                                        dirty: true,
                                                                        clearResult: true,
                                                                    });
                                                                });
                                                            }
                                                        }}
                                                    >
                                                        Restore draft
                                                    </Button>
                                                    <Button
                                                        variant="link"
                                                        onClick={() => {
                                                            this.cancelDraftSave();
                                                            clearDraft();
                                                            this.setState({recoverableDraft: null});
                                                        }}
                                                    >
                                                        Discard
                                                    </Button>
                                                </SpaceBetween>
                                            }
                                        >
                                            You left an unsaved script in this browser earlier.
                                        </Alert>
                                    )}

                                    {this.state.sourceDiffNotice && (
                                        <div className="hpc-muted">{this.state.sourceDiffNotice}</div>
                                    )}

                                    {this.state.pendingRecovery && (
                                        <Alert
                                            type="info"
                                            header="Suggested fix before running again"
                                            action={
                                                <SpaceBetween direction="horizontal" size="xs">
                                                    <Button
                                                        variant="normal"
                                                        onClick={() => {
                                                            const rec = this.state.pendingRecovery;
                                                            if (rec) {
                                                                this.handlePanelFieldChange(rec.field, rec.nextValue);
                                                                this.setState({pendingRecovery: null});
                                                            }
                                                        }}
                                                    >
                                                        Apply change
                                                    </Button>
                                                    <Button
                                                        variant="link"
                                                        onClick={() => this.setState({pendingRecovery: null})}
                                                    >
                                                        Keep original
                                                    </Button>
                                                </SpaceBetween>
                                            }
                                        >
                                            {this.state.pendingRecovery.summary}
                                        </Alert>
                                    )}

                                    {this.state.saveNotice && (
                                        <Alert
                                            type="success"
                                            dismissible
                                            onDismiss={() => this.setState({saveNotice: ""})}
                                        >
                                            {this.state.saveNotice}
                                        </Alert>
                                    )}

                                    {this.state.fileUploadError && (
                                        <Alert
                                            type="error"
                                            dismissible
                                            onDismiss={() => this.setState({fileUploadError: ""})}
                                        >
                                            {this.state.fileUploadError}
                                        </Alert>
                                    )}

                                    {isEmpty && !this.state.isLoading && (
                                        <div className="hpc-start-choices">
                                            <span className="hpc-muted">Start with:</span>
                                            <Button
                                                variant="normal"
                                                onClick={() => this.setState({pastJobPickerOpen: true})}
                                            >
                                                A past job
                                            </Button>
                                            <Button
                                                variant="normal"
                                                onClick={() => this.setState({filePickerMode: 'open'})}
                                            >
                                                A file
                                            </Button>
                                            <Button variant="normal" onClick={this.insertSampleScript}>
                                                Sample script
                                            </Button>
                                        </div>
                                    )}

                                    <CodeEditor
                                        language="sh"
                                        value={this.state.jobScript}
                                        preferences={this.state.preferences}
                                        onPreferencesChange={(e) =>
                                            this.setState({preferences: e.detail})
                                        }
                                        onChange={(e) => {
                                            this.applyScriptChange(e.detail.value, {dirty: true});
                                        }}
                                        loading={this.state.isLoading}
                                        editorContentHeight={520}
                                    />
                                </SpaceBetween>
                            </Container>
                        </div>

                        <aside className="hpc-workbench__side" aria-label="Job settings and check">
                            {this.renderWhatJobNeedsPanel()}
                        </aside>

                        <FilePickerModal
                            mode={this.state.filePickerMode ?? 'open'}
                            visible={this.state.filePickerMode !== null}
                            initialDir={
                                dirnameOf(this.state.currentFilePath) ||
                                `/data/home/${AppContext.get().auth().getUsername()}`
                            }
                            initialFilename={basenameOf(this.state.currentFilePath)}
                            onDismiss={() => this.setState({filePickerMode: null})}
                            onSelectPath={(path) => {
                                const mode = this.state.filePickerMode;
                                this.setState({filePickerMode: null});
                                if (mode === 'open') {
                                    this.loadFileFromPath(path);
                                } else if (mode === 'save-as') {
                                    this.checkAndSaveToPath(path, 'save-as').catch(() => {});
                                }
                            }}
                        />

                        <PastJobPickerModal
                            visible={this.state.pastJobPickerOpen}
                            onDismiss={() => this.setState({pastJobPickerOpen: false})}
                            onSelectJob={(job: SocaJob) => {
                                this.setState({pastJobPickerOpen: false});
                                if (job.job_script_path) {
                                    this.loadFileFromPath(job.job_script_path, {
                                        fromJobId: job.job_id,
                                        submittedAt: job.queue_time,
                                    });
                                }
                            }}
                        />

                        <Modal
                            visible={this.state.pendingSaveConfirm !== null}
                            onDismiss={() => this.setState({pendingSaveConfirm: null})}
                            size="small"
                            header={
                                this.state.pendingSaveConfirm?.reason === 'changed'
                                    ? 'File changed on disk'
                                    : 'Overwrite existing file?'
                            }
                            footer={
                                <Box float="right">
                                    <SpaceBetween direction="horizontal" size="xs">
                                        <Button
                                            variant="link"
                                            onClick={() => this.setState({pendingSaveConfirm: null})}
                                        >
                                            Cancel
                                        </Button>
                                        <Button
                                            variant="primary"
                                            onClick={() => {
                                                const confirm = this.state.pendingSaveConfirm;
                                                this.setState({pendingSaveConfirm: null});
                                                if (confirm) {
                                                    this.saveToPath(confirm.targetPath).catch(() => {});
                                                }
                                            }}
                                        >
                                            Overwrite
                                        </Button>
                                    </SpaceBetween>
                                </Box>
                            }
                        >
                            {this.state.pendingSaveConfirm?.reason === 'changed' ? (
                                <>
                                    <span className="mono">{this.state.pendingSaveConfirm.targetPath}</span>{' '}
                                    changed since you opened it. Overwrite it with your editor contents?
                                </>
                            ) : (
                                <>
                                    <span className="mono">{this.state.pendingSaveConfirm?.targetPath}</span>{' '}
                                    already exists. Overwrite it?
                                </>
                            )}
                        </Modal>

                        <Modal
                            visible={this.state.pendingOverwriteAction !== null}
                            onDismiss={() => this.setState({pendingOverwriteAction: null})}
                            size="small"
                            header="Replace unsaved script?"
                            footer={
                                <Box float="right">
                                    <SpaceBetween direction="horizontal" size="xs">
                                        <Button
                                            variant="link"
                                            onClick={() => this.setState({pendingOverwriteAction: null})}
                                        >
                                            Cancel
                                        </Button>
                                        <Button
                                            variant="primary"
                                            onClick={() => {
                                                const run = this.state.pendingOverwriteAction;
                                                this.setState({pendingOverwriteAction: null});
                                                run?.();
                                            }}
                                        >
                                            Replace script
                                        </Button>
                                    </SpaceBetween>
                                </Box>
                            }
                        >
                            You have unsaved edits in the editor. Opening another script will replace them.
                        </Modal>
                    </div>
                }
            />
        );
    }
}

export default withRouter(ScriptWorkbench);
