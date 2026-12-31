/*
 * Pure PBS job script directive parser and surgical updater.
 * Reads only the PBS header (up to the first executable line), preserves untouched lines
 * and CRLF/LF endings byte-for-byte, and reports directives the side panel cannot safely
 * represent as {kind: 'script'} ("set in the script").
 */

export type PbsFieldState<T> =
    | {kind: 'unset'}
    | {kind: 'value'; value: T}
    | {kind: 'script'; raw: string};

export interface ParsedPbsScript {
    project: PbsFieldState<string>;
    queue: PbsFieldState<string>;
    instanceType: PbsFieldState<string>;
    nodes: PbsFieldState<number>;
    walltime: PbsFieldState<string>;
    hasProjectLine: boolean;
    hasSelect: boolean;
    /** Normalized header directives fingerprint; changes only when #PBS directives change. */
    directiveFingerprint: string;
}

export type EditablePbsField = 'project' | 'queue' | 'instanceType' | 'nodes' | 'walltime';

export interface SampleScriptOptions {
    project?: string;
    queue?: string;
    instanceType?: string;
    nodes?: number;
    walltime?: string;
    jobName?: string;
}

interface ResourceToken {
    key: string;
    value: string;
    raw: string;
    start: number;
    end: number;
}

interface HeaderScan {
    eol: '\r\n' | '\n';
    lines: string[];
    /** Index of the first executable line (exclusive upper bound of PBS header). */
    headerEnd: number;
    /** Index of the last #PBS line inside the header, or -1. */
    lastPbsLine: number;
    hasShebang: boolean;
}

const PBS_PREFIX = /^[ \t]*#PBS\b/;

// OpenPBS qsub flags that consume a following argument token
const FLAGS_WITH_ARG = new Set([
    '-a', '-A', '-c', '-C', '-e', '-J', '-j', '-k', '-l', '-m', '-M',
    '-N', '-o', '-p', '-P', '-q', '-r', '-R', '-S', '-u', '-v', '-W',
]);

function scanHeader(script: string): HeaderScan {
    const eol: '\r\n' | '\n' = script.includes('\r\n') ? '\r\n' : '\n';
    const lines = script.split(/\r?\n/);
    const hasShebang = lines.length > 0 && lines[0].startsWith('#!');
    let headerEnd = lines.length;
    let lastPbsLine = -1;

    for (let i = 0; i < lines.length; i++) {
        const trimmed = lines[i].trim();
        if (i === 0 && hasShebang) {
            continue;
        }
        if (trimmed === '') {
            continue;
        }
        if (PBS_PREFIX.test(lines[i])) {
            lastPbsLine = i;
            continue;
        }
        if (trimmed.startsWith('#')) {
            continue;
        }
        headerEnd = i;
        break;
    }

    return {eol, lines, headerEnd, lastPbsLine, hasShebang};
}

interface FlagOccurrence {
    lineIndex: number;
    flag: string;
    value: string;
    /** Exact raw argument token before unquoting, so quoted values are detected. */
    rawValue: string;
    /** Character range inside the line covering both flag and value. */
    start: number;
    end: number;
    /** True when this flag is the only token after #PBS on the line. */
    soleOnLine: boolean;
}

interface TokenSpan {
    text: string;
    start: number;
    end: number;
}

function tokenizeAfterPbs(line: string): TokenSpan[] {
    const match = PBS_PREFIX.exec(line);
    if (!match) {
        return [];
    }
    const tokens: TokenSpan[] = [];
    let i = match[0].length;
    while (i < line.length) {
        while (i < line.length && (line[i] === ' ' || line[i] === '\t')) {
            i++;
        }
        if (i >= line.length) {
            break;
        }
        // inline shell comment ends directives only if unquoted '#' starts a token
        if (line[i] === '#') {
            break;
        }
        const start = i;
        let quote: '"' | "'" | null = null;
        while (i < line.length) {
            const ch = line[i];
            if (quote) {
                if (ch === quote) {
                    quote = null;
                }
                i++;
            } else if (ch === '"' || ch === "'") {
                quote = ch;
                i++;
            } else if (ch === ' ' || ch === '\t') {
                break;
            } else {
                i++;
            }
        }
        tokens.push({text: line.slice(start, i), start, end: i});
    }
    return tokens;
}

function unquote(value: string): string {
    if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
        return value.slice(1, -1);
    }
    return value;
}

function parseLineFlags(line: string, lineIndex: number): FlagOccurrence[] {
    const tokens = tokenizeAfterPbs(line);
    const occurrences: FlagOccurrence[] = [];
    let i = 0;
    while (i < tokens.length) {
        const tok = tokens[i];
        if (FLAGS_WITH_ARG.has(tok.text) && i + 1 < tokens.length) {
            const valTok = tokens[i + 1];
            occurrences.push({
                lineIndex,
                flag: tok.text,
                value: unquote(valTok.text),
                rawValue: valTok.text,
                start: tok.start,
                end: valTok.end,
                soleOnLine: tokens.length === 2,
            });
            i += 2;
            continue;
        }
        if (tok.text.length > 2 && FLAGS_WITH_ARG.has(tok.text.slice(0, 2))) {
            const rawVal = tok.text.slice(2);
            occurrences.push({
                lineIndex,
                flag: tok.text.slice(0, 2),
                value: unquote(rawVal),
                rawValue: rawVal,
                start: tok.start,
                end: tok.end,
                soleOnLine: tokens.length === 1,
            });
            i += 1;
            continue;
        }
        i += 1;
    }
    return occurrences;
}

/**
 * Splits a `-l` resource list like `nodes=2,instance_type=c8i.4xlarge` into key=value spans.
 * Commas inside quoted values are preserved.
 */
function parseResourceTokens(raw: string): ResourceToken[] {
    const result: ResourceToken[] = [];
    let i = 0;
    while (i < raw.length) {
        const partStart = i;
        while (i < raw.length && raw[i] !== ',') {
            i++;
        }
        const segment = raw.slice(partStart, i);
        const eq = segment.indexOf('=');
        if (eq > 0) {
            const key = segment.slice(0, eq).trim();
            const value = segment.slice(eq + 1).trim();
            result.push({key, value, raw: segment, start: partStart, end: i});
        }
        i++; // skip comma
    }
    return result;
}

function isExactRewritableResourceList(occ: FlagOccurrence, resTokens: ResourceToken[]): boolean {
    if (occ.rawValue.includes('"') || occ.rawValue.includes("'")) {
        return false;
    }
    return resTokens.length > 0 && resTokens.map((tok) => tok.raw).join(',') === occ.rawValue;
}

function collectResourceEntries(scan: HeaderScan): Array<{
    lineIndex: number;
    flagOcc: FlagOccurrence;
    token: ResourceToken;
    allTokensOnFlag: ResourceToken[];
    rewritable: boolean;
}> {
    const entries: Array<{
        lineIndex: number;
        flagOcc: FlagOccurrence;
        token: ResourceToken;
        allTokensOnFlag: ResourceToken[];
        rewritable: boolean;
    }> = [];
    for (let i = 0; i < scan.headerEnd; i++) {
        if (!PBS_PREFIX.test(scan.lines[i])) {
            continue;
        }
        for (const occ of parseLineFlags(scan.lines[i], i)) {
            if (occ.flag !== '-l') {
                continue;
            }
            const resTokens = parseResourceTokens(occ.value);
            const rewritable = isExactRewritableResourceList(occ, resTokens);
            for (const token of resTokens) {
                entries.push({lineIndex: i, flagOcc: occ, token, allTokensOnFlag: resTokens, rewritable});
            }
        }
    }
    return entries;
}

/** Parse all panel-relevant directives from a PBS script header. */
export function parsePbsScript(script: string): ParsedPbsScript {
    const scan = scanHeader(script);
    const projectHits: FlagOccurrence[] = [];
    const queueHits: FlagOccurrence[] = [];
    const headerDirectives: string[] = [];

    for (let i = 0; i < scan.headerEnd; i++) {
        if (!PBS_PREFIX.test(scan.lines[i])) {
            continue;
        }
        headerDirectives.push(scan.lines[i].trim());
        for (const occ of parseLineFlags(scan.lines[i], i)) {
            if (occ.flag === '-P') {
                projectHits.push(occ);
            } else if (occ.flag === '-q') {
                queueHits.push(occ);
            }
        }
    }

    const resources = collectResourceEntries(scan);
    const selectHits = resources.filter((e) => e.token.key === 'select');
    const hasSelect = selectHits.length > 0;
    const instanceHits = resources.filter((e) => e.token.key === 'instance_type');
    const nodesHits = resources.filter((e) => e.token.key === 'nodes');
    const walltimeHits = resources.filter((e) => e.token.key === 'walltime');

    const project: PbsFieldState<string> =
        projectHits.length === 0
            ? {kind: 'unset'}
            : projectHits.length === 1 && projectHits[0].value.length > 0
                ? {kind: 'value', value: projectHits[0].value}
                : {kind: 'script', raw: projectHits.map((h) => h.value).join(', ')};

    const queue: PbsFieldState<string> =
        queueHits.length === 0
            ? {kind: 'unset'}
            : queueHits.length === 1 && queueHits[0].value.length > 0
                ? {kind: 'value', value: queueHits[0].value}
                : {kind: 'script', raw: queueHits.map((h) => h.value).join(', ')};

    let instanceType: PbsFieldState<string>;
    const selectNamesInstance = selectHits.some((e) => e.token.value.includes('instance_type='));
    if (selectNamesInstance) {
        instanceType = {kind: 'script', raw: selectHits.map((e) => e.token.raw).join(',')};
    } else if (instanceHits.length === 0) {
        instanceType = {kind: 'unset'};
    } else if (
        instanceHits.length === 1 &&
        instanceHits[0].rewritable &&
        isSingleInstanceTypeValue(instanceHits[0].token.value)
    ) {
        instanceType = {kind: 'value', value: instanceHits[0].token.value};
    } else {
        instanceType = {kind: 'script', raw: instanceHits.map((e) => e.flagOcc.rawValue).join(', ')};
    }

    let nodes: PbsFieldState<number>;
    if (hasSelect) {
        nodes = {kind: 'script', raw: selectHits.map((e) => e.token.raw).join(',')};
    } else if (nodesHits.length === 0) {
        nodes = {kind: 'unset'};
    } else if (
        nodesHits.length === 1 &&
        nodesHits[0].rewritable &&
        /^[1-9][0-9]*$/.test(nodesHits[0].token.value)
    ) {
        nodes = {kind: 'value', value: Number(nodesHits[0].token.value)};
    } else {
        nodes = {kind: 'script', raw: nodesHits.map((e) => e.flagOcc.rawValue).join(', ')};
    }

    let walltime: PbsFieldState<string>;
    if (walltimeHits.length === 0) {
        walltime = {kind: 'unset'};
    } else if (
        walltimeHits.length === 1 &&
        walltimeHits[0].rewritable &&
        walltimeHits[0].token.value.length > 0
    ) {
        walltime = {kind: 'value', value: walltimeHits[0].token.value};
    } else {
        walltime = {kind: 'script', raw: walltimeHits.map((e) => e.flagOcc.rawValue).join(', ')};
    }

    return {
        project,
        queue,
        instanceType,
        nodes,
        walltime,
        hasProjectLine: projectHits.length > 0,
        hasSelect,
        directiveFingerprint: headerDirectives.join('\n'),
    };
}

function isSingleInstanceTypeValue(value: string): boolean {
    return value.length > 0 && !value.includes('+') && !value.includes(':');
}

function insertHeaderLine(scan: HeaderScan, newLine: string): string {
    const lines = [...scan.lines];
    let insertAt: number;
    if (scan.lastPbsLine >= 0) {
        insertAt = scan.lastPbsLine + 1;
    } else if (scan.hasShebang) {
        insertAt = 1;
    } else {
        insertAt = 0;
    }
    lines.splice(insertAt, 0, newLine);
    return lines.join(scan.eol);
}

function removeSpanFromLine(line: string, start: number, end: number): string {
    let removeStart = start;
    const removeEnd = end;
    while (removeStart > 0 && (line[removeStart - 1] === ' ' || line[removeStart - 1] === '\t')) {
        removeStart--;
    }
    return line.slice(0, removeStart) + line.slice(removeEnd);
}

function updateSimpleFlag(script: string, flag: '-P' | '-q', rawValue: string): string {
    const value = rawValue.trim();
    const scan = scanHeader(script);
    const hits: FlagOccurrence[] = [];
    for (let i = 0; i < scan.headerEnd; i++) {
        if (!PBS_PREFIX.test(scan.lines[i])) {
            continue;
        }
        for (const occ of parseLineFlags(scan.lines[i], i)) {
            if (occ.flag === flag) {
                hits.push(occ);
            }
        }
    }

    if (hits.length > 1) {
        // multiple occurrences: leave untouched so we never guess qsub precedence
        return script;
    }

    if (hits.length === 0) {
        if (!value) {
            return script;
        }
        return insertHeaderLine(scan, `#PBS ${flag} ${value}`);
    }

    const hit = hits[0];
    const lines = [...scan.lines];
    if (!value) {
        if (hit.soleOnLine) {
            lines.splice(hit.lineIndex, 1);
        } else {
            lines[hit.lineIndex] = removeSpanFromLine(lines[hit.lineIndex], hit.start, hit.end);
        }
        return lines.join(scan.eol);
    }

    const replacement = `${flag} ${value}`;
    lines[hit.lineIndex] =
        lines[hit.lineIndex].slice(0, hit.start) + replacement + lines[hit.lineIndex].slice(hit.end);
    return lines.join(scan.eol);
}

function updateResourceKey(script: string, key: 'instance_type' | 'nodes' | 'walltime', rawValue: string): string {
    const value = rawValue.trim();
    const scan = scanHeader(script);
    const entries = collectResourceEntries(scan);
    const hasSelect = entries.some((e) => e.token.key === 'select');

    if (key === 'nodes' && hasSelect) {
        return script;
    }
    if (key === 'instance_type' && entries.some((e) => e.token.key === 'select' && e.token.value.includes('instance_type='))) {
        return script;
    }

    const hits = entries.filter((e) => e.token.key === key);
    if (hits.length > 1) {
        return script;
    }
    if (hits.length === 1) {
        const hit = hits[0];
        if (!hit.rewritable) {
            return script;
        }
        if (key === 'instance_type' && !isSingleInstanceTypeValue(hit.token.value)) {
            return script;
        }
        if (key === 'nodes' && !/^[1-9][0-9]*$/.test(hit.token.value)) {
            return script;
        }
        const lines = [...scan.lines];
        const remaining = hit.allTokensOnFlag
            .map((tok) => (tok === hit.token ? (value ? `${key}=${value}` : null) : tok.raw))
            .filter((part): part is string => part !== null);

        if (remaining.length === 0) {
            if (hit.flagOcc.soleOnLine) {
                lines.splice(hit.lineIndex, 1);
            } else {
                lines[hit.lineIndex] = removeSpanFromLine(
                    lines[hit.lineIndex],
                    hit.flagOcc.start,
                    hit.flagOcc.end
                );
            }
        } else {
            const replacement = `-l ${remaining.join(',')}`;
            lines[hit.lineIndex] =
                lines[hit.lineIndex].slice(0, hit.flagOcc.start) +
                replacement +
                lines[hit.lineIndex].slice(hit.flagOcc.end);
        }
        return lines.join(scan.eol);
    }

    if (!value) {
        return script;
    }
    return insertHeaderLine(scan, `#PBS -l ${key}=${value}`);
}

/**
 * Surgically updates one PBS directive in the script header while leaving every other line
 * and line ending byte-for-byte unchanged. Pass empty string to remove the directive.
 */
export function updatePbsDirective(script: string, field: EditablePbsField, value: string): string {
    switch (field) {
        case 'project':
            return updateSimpleFlag(script, '-P', value);
        case 'queue':
            return updateSimpleFlag(script, '-q', value);
        case 'instanceType':
            return updateResourceKey(script, 'instance_type', value);
        case 'nodes':
            return updateResourceKey(script, 'nodes', value);
        case 'walltime':
            return updateResourceKey(script, 'walltime', value);
    }
}

/** Builds a clean sample PBS script from this user's real project, queue, and allowed size. */
export function buildSamplePbsScript(options: SampleScriptOptions): string {
    const lines = [
        '#!/bin/bash',
        `#PBS -N ${options.jobName || 'sample_job'}`,
    ];
    if (options.project) {
        lines.push(`#PBS -P ${options.project}`);
    }
    if (options.queue) {
        lines.push(`#PBS -q ${options.queue}`);
    }
    if (options.instanceType) {
        lines.push(`#PBS -l instance_type=${options.instanceType}`);
    }
    lines.push(`#PBS -l nodes=${options.nodes ?? 1}`);
    lines.push(`#PBS -l walltime=${options.walltime || '02:00:00'}`);
    lines.push(
        '',
        'cd "$PBS_O_WORKDIR" || exit 1',
        'echo "Started on $(hostname) at $(date)"',
        '',
        '# Replace this with your solver or command',
        'sleep 10',
        '',
        'echo "Finished at $(date)"',
        ''
    );
    return lines.join('\n');
}

/** Parses HH:MM:SS walltime into seconds, or null if not in HH:MM:SS form. */
export function parseWalltimeSeconds(walltime?: string): number | null {
    if (!walltime) {
        return null;
    }
    const match = /^(\d+):(\d{2}):(\d{2})$/.exec(walltime.trim());
    if (!match) {
        return null;
    }
    return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
}

export function formatWalltimeSeconds(totalSeconds: number): string {
    const clamped = Math.max(60, Math.round(totalSeconds));
    const hours = Math.floor(clamped / 3600);
    const minutes = Math.floor((clamped % 3600) / 60);
    const seconds = clamped % 60;
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`;
}

/** Suggests a doubled walltime (capped at 7 days, defaulting to 08:00:00 if unset). */
export function suggestRaisedWalltime(currentWalltime?: string): string {
    const current = parseWalltimeSeconds(currentWalltime);
    if (current == null || current <= 0) {
        return '08:00:00';
    }
    const maxSeconds = 168 * 3600;
    const doubled = Math.min(maxSeconds, current * 2);
    return formatWalltimeSeconds(doubled);
}
