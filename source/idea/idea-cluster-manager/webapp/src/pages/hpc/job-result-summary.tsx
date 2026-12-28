/*
 * Shared check / dry-run / submit result summary used by both Write script and Submit job.
 * Renders cost, quotas, budget, refusal reasons, and submission confirmation using
 * responsive definition lists (no wide tables that overflow on 375px phones).
 */

import React, {useState} from 'react';
import {
    JobValidationResultEntry,
    SocaJobEstimatedBOMCostLineItem,
    SubmitJobResult,
} from '../../client/data-model';
import {Alert, Box, Button, ExpandableSection, Link, SpaceBetween, StatusIndicator} from '../../ui';
import {AppContext} from '../../common';
import {
    displaySavedScriptPath,
    formatDurationMinutes,
    formatMoney,
    parseWalltimeSeconds,
} from './hpc-utils';
import {buildBudgetUsage} from '../../components/job-budget-usage';

export interface JobResultSummaryProps {
    result: SubmitJobResult;
    /** Whether this result is from a dry-run check rather than a queued submission. */
    isDryRun: boolean;
    /** True while the script has changed since this check ran. */
    stale?: boolean;
    /** True while a new check is currently in flight. */
    checking?: boolean;
    /** Optional walltime string (e.g. "04:00:00") to explain the cost basis. */
    walltime?: string;
    /** Display name of the project, used when the project has no budget configured. */
    projectName?: string;
    /** Optional callback to navigate to Active jobs after submission. */
    onViewActiveJobs?: () => void;
    /** Optional callback to open the generated script (used by Submit job). */
    onOpenInWriteScript?: (path: string) => void;
    /** Optional extra tabs/sections for Submit job's "Script" or "Details" view. */
    generatedScript?: string;
    /** Hide inline Details/Script toggles when the host page provides its own segmented views. */
    hideInlineDetails?: boolean;
}

export function costBasisText(walltime?: string): string {
    const seconds = parseWalltimeSeconds(walltime);
    return seconds != null && seconds > 0
        ? `for ${formatDurationMinutes(seconds)} requested`
        : 'for 1 hour (no run time limit set)';
}

/** Formats a BOM line-item quantity + unit without ever printing "undefined". */
export function formatLineItemQuantity(item: SocaJobEstimatedBOMCostLineItem): string {
    const qty = item.quantity;
    if (qty == null || !Number.isFinite(qty)) {
        return '—';
    }
    const formattedQty = Number.isInteger(qty) ? qty.toLocaleString('en-US') : qty.toFixed(2);
    const unit = (item.unit ?? '').trim();
    if (!unit) {
        return formattedQty;
    }
    if (unit === 'per hour' || unit === 'hours' || unit === 'hour') {
        return `${formattedQty} hr`;
    }
    return `${formattedQty} ${unit}`;
}

export function collectRefusals(result: SubmitJobResult): JobValidationResultEntry[] {
    return [
        ...(result.validations?.results ?? []),
        ...(result.incidentals?.results ?? []),
    ];
}

function isMissingBudget(result: SubmitJobResult): string | null {
    const budget = result.budget_usage as ({budget_name?: string; is_missing?: boolean} | undefined);
    if (budget?.is_missing) {
        const name = budget.budget_name;
        return name ? `Budget not found: ${name}` : 'Project budget not found';
    }
    const incident = (result.incidentals?.results ?? []).find((entry) =>
        /budget not found/i.test(entry.message ?? '')
    );
    return incident?.message ?? null;
}

export function JobResultSummary({
    result,
    isDryRun,
    stale = false,
    checking = false,
    walltime,
    projectName,
    onViewActiveJobs,
    generatedScript,
    hideInlineDetails = false,
}: JobResultSummaryProps) {
    const [showDetails, setShowDetails] = useState(false);
    const [showScript, setShowScript] = useState(false);

    const refusals = collectRefusals(result);
    const missingBudgetMsg = isMissingBudget(result);
    // When the only finding is a missing budget notice on a dry run, keep showing it cleanly
    const failed = isDryRun ? refusals.length > 0 : !result.accepted;

    const bom = result.estimated_bom_cost;
    const priceUnavailable = bom?.price_unavailable === true;
    const costAmount = bom?.line_items_total?.amount ?? bom?.total?.amount;
    const hasCost = bom != null && !priceUnavailable && costAmount != null;

    const effectiveWalltime = walltime ?? result.job?.params?.walltime;
    const basis = costBasisText(effectiveWalltime);
    const basisCapitalized = basis.charAt(0).toUpperCase() + basis.slice(1);

    const quotas = result.service_quotas ?? [];
    const quotaShortage = quotas.find((q) => (q.available ?? 0) - (q.consumed ?? 0) < (q.desired ?? 0));

    const budget = result.budget_usage;
    let remainingBudget: number | null = null;
    if (budget && !missingBudgetMsg && budget.budget_limit?.amount != null) {
        const used = Math.max(budget.actual_spend?.amount ?? 0, budget.forecasted_spend?.amount ?? 0);
        remainingBudget = budget.budget_limit.amount - used;
    }

    const currentUsername = (() => {
        try {
            return AppContext.get().auth().getUsername();
        } catch {
            return undefined;
        }
    })();
    const savedScriptDisplay = displaySavedScriptPath(result.job_script_path, currentUsername);
    const projectLabel = projectName || result.job?.project || 'this project';
    const jobId = result.job?.job_id;
    const lineItems = bom?.line_items ?? [];

    return (
        <SpaceBetween size="s">
            {failed ? (
                <Alert
                    type="error"
                    header={
                        isDryRun
                            ? 'Fix the script before submitting it'
                            : 'Job submission failed'
                    }
                >
                    {refusals.length > 0 ? (
                        <SpaceBetween size="xs">
                            <div>This job can&apos;t be queued:</div>
                            <ul className="hpc-refusal-list">
                                {refusals.map((entry, idx) => (
                                    <li key={idx}>{entry.message || entry.error_code}</li>
                                ))}
                            </ul>
                        </SpaceBetween>
                    ) : (
                        <div>The scheduler did not return a reason. Contact your cluster administrator.</div>
                    )}
                </Alert>
            ) : isDryRun ? (
                <Alert
                    type={stale ? 'info' : 'success'}
                    header={stale ? 'Script changed since last check' : 'Script passed the check'}
                >
                    {checking
                        ? 'Checking updated script...'
                        : stale
                            ? 'Previous check figures are shown below until the new check finishes.'
                            : 'Ready to submit.'}
                </Alert>
            ) : (
                <Alert
                    type="success"
                    header={jobId && jobId !== 'tbd' ? `Job ${jobId} submitted` : 'Job submitted'}
                >
                    <SpaceBetween size="xs">
                        <div>
                            Your job is in the queue.{' '}
                            {onViewActiveJobs && (
                                <Link
                                    href="#/home/active-jobs"
                                    onFollow={(e) => {
                                        e.preventDefault();
                                        onViewActiveJobs();
                                    }}
                                >
                                    View active jobs
                                </Link>
                            )}
                        </div>
                        {savedScriptDisplay && (
                            <div>
                                The script is saved as <span className="mono">{savedScriptDisplay}</span>.
                            </div>
                        )}
                    </SpaceBetween>
                </Alert>
            )}

            {(bom != null || quotas.length > 0 || budget != null || missingBudgetMsg != null || !failed) && (
                <dl className="hpc-result-rows">
                    {bom != null && (
                        <div>
                            <dt>Estimated cost</dt>
                            <dd>
                                {priceUnavailable ? (
                                    <span>Price not available</span>
                                ) : hasCost ? (
                                    <span>
                                        <span className="hpc-money mono">{formatMoney(costAmount)}</span>{' '}
                                        <span className="hpc-muted">{basis}</span>
                                    </span>
                                ) : (
                                    <span>Price not available</span>
                                )}
                            </dd>
                        </div>
                    )}

                    {quotas.length > 0 && (
                        <div>
                            <dt>Service quotas</dt>
                            <dd>
                                {quotaShortage ? (
                                    <span>
                                        Not enough quota: {quotaShortage.quota_name} (need{' '}
                                        <span className="mono">{quotaShortage.desired}</span>, available{' '}
                                        <span className="mono">
                                            {Math.max(0, (quotaShortage.available ?? 0) - (quotaShortage.consumed ?? 0))}
                                        </span>
                                        )
                                    </span>
                                ) : (
                                    'Enough for this job'
                                )}
                            </dd>
                        </div>
                    )}

                    {(budget != null || missingBudgetMsg != null || !failed) && (
                        <div>
                            <dt>Project budget</dt>
                            <dd>
                                {missingBudgetMsg ? (
                                    <span>{missingBudgetMsg}</span>
                                ) : budget == null ? (
                                    <span className="hpc-muted">No budget on {projectLabel}</span>
                                ) : priceUnavailable ? (
                                    <span>Budget impact can&apos;t be calculated without a price.</span>
                                ) : remainingBudget != null && remainingBudget < 0 ? (
                                    <StatusIndicator type="warning">
                                        Over by <span className="mono">{formatMoney(Math.abs(remainingBudget))}</span> after forecast
                                    </StatusIndicator>
                                ) : remainingBudget != null ? (
                                    <span>
                                        <span className="mono">{formatMoney(remainingBudget)}</span> remaining
                                        {budget?.budget_name ? (
                                            <span className="hpc-muted"> ({budget.budget_name})</span>
                                        ) : null}
                                    </span>
                                ) : (
                                    '—'
                                )}
                            </dd>
                        </div>
                    )}
                </dl>
            )}

            {!hideInlineDetails && (lineItems.length > 0 || quotas.length > 0 || (budget != null && !missingBudgetMsg) || generatedScript) && (
                <SpaceBetween size="xs" direction="horizontal">
                    {(lineItems.length > 0 || quotas.length > 0 || (budget != null && !missingBudgetMsg)) && (
                        <Button
                            variant="link"
                            onClick={() => setShowDetails((v) => !v)}
                            ariaExpanded={showDetails}
                        >
                            Details
                        </Button>
                    )}
                    {generatedScript && (
                        <Button
                            variant="link"
                            onClick={() => setShowScript((v) => !v)}
                            ariaExpanded={showScript}
                        >
                            Script
                        </Button>
                    )}
                </SpaceBetween>
            )}

            {showDetails && (
                <Box padding={{top: 'xs'}}>
                    <SpaceBetween size="m">
                        {bom != null && (
                            <div>
                                <h4 className="hpc-detail-heading">Estimated total</h4>
                                <div className="hpc-muted">{basisCapitalized}</div>
                                {priceUnavailable ? (
                                    <Box padding={{top: 'xs'}}>Price not available</Box>
                                ) : (
                                    <>
                                        {hasCost && (
                                            <Box padding={{top: 'xs'}}>
                                                <span className="hpc-money mono">{formatMoney(costAmount)}</span>
                                            </Box>
                                        )}
                                        {lineItems.length > 0 && (
                                            <ul className="hpc-line-items">
                                                {lineItems.map((item, index) => (
                                                    <li key={index} className="hpc-line-item">
                                                        <span className="hpc-line-item__title">{item.title}</span>
                                                        <span className="hpc-line-item__meta mono">
                                                            {formatLineItemQuantity(item)}
                                                            {item.unit_price?.amount != null && item.unit_price.amount > 0
                                                                ? ` × ${formatMoney(item.unit_price.amount)}`
                                                                : ''}
                                                            {item.total_price?.amount != null
                                                                ? ` = ${formatMoney(item.total_price.amount)}`
                                                                : ''}
                                                        </span>
                                                    </li>
                                                ))}
                                            </ul>
                                        )}
                                    </>
                                )}
                            </div>
                        )}

                        {quotas.length > 0 && (
                            <ExpandableSection headerText="Service quotas" defaultExpanded={!!quotaShortage}>
                                <ul className="hpc-line-items">
                                    {quotas.map((quota, index) => (
                                        <li key={index}>
                                            <span>{quota.quota_name}</span>
                                            <span className="mono">
                                                {quota.desired ?? 0} desired · {quota.consumed ?? 0} used of {quota.available ?? 0}
                                            </span>
                                        </li>
                                    ))}
                                </ul>
                            </ExpandableSection>
                        )}

                        {budget != null && !missingBudgetMsg && (
                            <div>
                                <h4 className="hpc-detail-heading">Budget</h4>
                                {priceUnavailable ? (
                                    <div>Budget impact can&apos;t be calculated without a price.</div>
                                ) : (
                                    buildBudgetUsage(budget)
                                )}
                            </div>
                        )}
                    </SpaceBetween>
                </Box>
            )}

            {showScript && generatedScript && (
                <Box padding={{top: 'xs'}}>
                    <SpaceBetween size="xs">
                        <div className="hpc-detail-heading">PBS job script</div>
                        {result.job_script_path && (
                            <div>
                                <Link href={`#/home/script-workbench?file=${encodeURIComponent(result.job_script_path)}`}>
                                    Open in Write script
                                </Link>
                            </div>
                        )}
                        <pre className="hpc-script-preview mono">{generatedScript}</pre>
                    </SpaceBetween>
                </Box>
            )}
        </SpaceBetween>
    );
}
