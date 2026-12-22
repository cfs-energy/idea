import {Fragment, RefObject, useEffect, useLayoutEffect, useRef, useState} from "react";
import {Alert, Button, Container, EmptyState, Header, Icon, Link, Spinner, StatusIndicator, Table, usePhone} from "../../ui";
import type {StatusIndicatorProps} from "../../ui";
import IdeaAppLayout, {IdeaAppLayoutProps} from "../../components/app-layout";
import {IdeaSideNavigationProps} from "../../components/side-navigation";
import {AppContext} from "../../common";
import {SocaJob, VirtualDesktopSession} from "../../client/data-model";
import {getConnectionInfo, openInNewTab, POPUP_BLOCKED_MESSAGE} from "../virtual-desktops/desktop-connection";
import {bastionAvailable, SHELL_LABEL, shellStore, terminalEnabled, useShell} from "./terminal/shell-store";
import {HomeSpend} from "../../components/home-spend";
import {hasAccess} from "../../navigation/task-navigation";
import type {IdeaAppNavigationProps} from "../../navigation/navigation-utils";
import {desktopStatus} from "./desktop-status";
import {DesktopShellButton, isWaiting, waitingText} from "../virtual-desktops/components/desktop-shell-button";
import {isBlackFrame} from "../virtual-desktops/components/black-frame";
import {COST_SO_FAR_MIN_WIDTH, JobCostSoFar, jobStatusLabel} from "../hpc/jobs";
import {JobRates, readJobRates} from "../hpc/hpc-utils";
import "./home.css";

// the page props App hands every page, without the router ones: the layout reads those itself
export type HomeCockpitProps = Omit<IdeaAppLayoutProps & IdeaSideNavigationProps, keyof IdeaAppNavigationProps>

/** How many of your jobs Home lists before pointing at the jobs page: fewer on a phone, so the spend is one scroll away. */
const JOBS_SHOWN = 8
const JOBS_SHOWN_PHONE = 5
const DESKTOPS_PATH = '#/home/virtual-desktops'
/** My desktops with the New desktop panel open. */
const LAUNCH_PATH = `${DESKTOPS_PATH}?launch=1`
/** How often Home reads the desktops again while one is starting or stopping. */
const DESKTOPS_POLL_MS = 15000
const JOBS_PATH = '#/home/active-jobs'
/** Previews are asked for a few at a time; a desktop that has just started has none yet, so it is asked again a few times. */
const PREVIEWS_PER_CALL = 3
const PREVIEW_TRIES = 5
const PREVIEW_RETRY_MS = 15000

/** Desktop cards: the narrowest a card gets, the grid gap (--space-3), and the most across (wider cards keep the meta whole). */
const CARD_MIN = 300
const CARD_GAP = 12
const CARD_COLUMNS = 4

/** The same words and colours as My jobs (JobStatus there), so one job never reads two ways. */
function JobState({job}: {job: SocaJob}) {
    const label = jobStatusLabel(job)
    const type: StatusIndicatorProps.Type = label.startsWith('Failed') ? 'error'
        : label === 'Held' ? 'warning'
        : label === 'Deleted' ? 'stopped' : label === 'Finished' || label === 'Running' ? 'success' : 'pending'
    return <StatusIndicator type={type}>{label}</StatusIndicator>
}

/** A job's state word without its detail ("Failed (exit 1)" counts as failed), lower-cased for a sentence. */
const bucketOf = (job: SocaJob) => jobStatusLabel(job).replace(/ \(.*\)$/, '').toLowerCase()

/** The line under the title: what is running, in one breath. Jobs are counted in the words the table shows, so the
 * parts add up to the total and to "All N jobs". Null for a list that is not deployed or failed to load. */
export function summaryLine(desktops: VirtualDesktopSession[] | null, jobs: SocaJob[] | null): string {
    const parts: string[] = []
    const running = desktops?.filter(desktop => desktop.state === 'READY').length ?? 0
    if (running) parts.push(`${running} ${running === 1 ? 'desktop' : 'desktops'} running`)
    const starting = desktops?.filter(desktop => desktopStatus(desktop.state).text === 'Starting').length ?? 0
    if (starting) parts.push(running ? `${starting} starting` : `${starting} ${starting === 1 ? 'desktop' : 'desktops'} starting`)
    if (jobs?.length) {
        const buckets = new Map<string, number>()
        jobs.forEach(job => buckets.set(bucketOf(job), (buckets.get(bucketOf(job)) ?? 0) + 1))
        const order = ['running', 'provisioning', 'queued', 'held', 'finishing', 'failed']
        const words = [...buckets].sort(([a], [b]) => (order.indexOf(a) + 1 || 99) - (order.indexOf(b) + 1 || 99))
            .map(([word, count]) => `${count} ${word}`)
        parts.push(`${jobs.length} ${jobs.length === 1 ? 'job' : 'jobs'}: ${words.join(', ')}`)
    }
    if (!parts.length && desktops && jobs) return 'Nothing running'
    return parts.join(' · ')
}

/** The summary with its figures in the mono face, each clause kept whole so a narrow screen breaks between them. */
function Summary({text}: {text: string}) {
    // the space between clauses sits outside them, so a line can break there
    return <>{text.split(/(?<=,| ·|:) /).map((clause, i) => <Fragment key={i}>{i > 0 && ' '}<span className="idea-home__clause">
        {clause.split(/(\d+)/).map((part, j) => j % 2 ? <span key={j} className="mono">{part}</span> : part)}
    </span></Fragment>)}</>
}

/**
 * How many desktop cards to show: at most two rows (three cards on a one-column phone).
 * Columns 0 means not measured yet, so everything shows.
 */
export function visibleDesktops(count: number, columns: number): number {
    if (!columns || count <= columns) return count
    const shown = Math.min(count, (columns === 1 ? 3 : 2) * columns)
    if (shown === count) return count
    return columns === 1 ? shown : shown - shown % columns
}

/** Running first, then starting or stopping, failed, stopped; newest first within each. */
export function orderDesktops(desktops: VirtualDesktopSession[]): VirtualDesktopSession[] {
    return [...desktops].sort((a, b) => desktopStatus(a.state).rank - desktopStatus(b.state).rank
        || String(b.created_on ?? '').localeCompare(String(a.created_on ?? '')))
}

/** Cards that fit across the grid at its measured width; 0 until it has been measured. */
function useColumns(ref: RefObject<HTMLElement | null>): number {
    const [columns, setColumns] = useState(0)
    useLayoutEffect(() => {
        const element = ref.current
        if (!element || typeof ResizeObserver === 'undefined') return
        const measure = () => {
            const width = element.clientWidth
            setColumns(width ? Math.min(CARD_COLUMNS, Math.max(1, Math.floor((width + CARD_GAP) / (CARD_MIN + CARD_GAP)))) : 0)
        }
        measure()
        const observer = new ResizeObserver(measure)
        observer.observe(element)
        return () => observer.disconnect()
    }, [ref])
    return columns
}

function uptime(created?: string): string {
    if (!created) return ''
    const minutes = Math.max(0, Math.round((Date.now() - new Date(created).getTime()) / 60000))
    if (Number.isNaN(minutes)) return ''
    return minutes < 60 ? `${minutes}m` : minutes < 2880 ? `${Math.floor(minutes / 60)}h ${minutes % 60}m` : `${Math.floor(minutes / 1440)}d`
}

/** The running desktops' screens, by remote session id. A preview that cannot be read is left out: the card still connects. */
function usePreviews(desktops: VirtualDesktopSession[]): Map<string, string> {
    const [previews, setPreviews] = useState<Map<string, string>>(new Map())
    // the ids in one string, so a re-read list that names the same desktops asks for nothing
    const ready = desktops.filter(desktop => desktop.state === 'READY' && !desktop.recovering && desktop.dcv_session_id)
    const key = ready.map(desktop => desktop.dcv_session_id).join(',')
    const latest = useRef(ready)
    latest.current = ready
    useEffect(() => {
        if (!key) return
        let live = true
        let timer: ReturnType<typeof setTimeout> | undefined
        const read = async (wanted: VirtualDesktopSession[], tries: number) => {
            const got = new Map<string, string>()
            for (let i = 0; live && i < wanted.length; i += PREVIEWS_PER_CALL) {
                const result = await AppContext.get().client().virtualDesktop().getSessionScreenshot({
                    screenshots: wanted.slice(i, i + PREVIEWS_PER_CALL).map(desktop => ({
                        idea_session_owner: desktop.owner ?? AppContext.get().auth().getUsername(),
                        idea_session_id: desktop.idea_session_id,
                        dcv_session_id: desktop.dcv_session_id,
                        create_time: desktop.created_on
                    }))
                }).catch(() => undefined)
                result?.success?.forEach(shot => shot.image_data && got.set(shot.dcv_session_id!, shot.image_data))
                if (live && got.size) setPreviews(known => new Map([...known, ...got]))
            }
            const missing = wanted.filter(desktop => !got.has(desktop.dcv_session_id!))
            if (live && missing.length && tries > 1) timer = setTimeout(() => void read(missing, tries - 1), PREVIEW_RETRY_MS)
        }
        void read(latest.current, PREVIEW_TRIES)
        return () => {
            live = false
            clearTimeout(timer)
        }
    }, [key])
    return previews
}

/** The desktop's screen, or an icon in the same frame: the state beside it says why there is none. */
function Preview({desktop, image}: {desktop: VirtualDesktopSession, image?: string}) {
    const [black, setBlack] = useState<string>()
    const live = desktop.state === 'READY' && !desktop.recovering
    if (live && image && black !== image) return <div className="idea-desk__preview">
        <img alt={`Screen of ${desktop.name}`} src={`data:image/jpeg;base64,${image}`} onLoad={event => isBlackFrame(event.currentTarget) && setBlack(image)}/>
    </div>
    const pending = desktopStatus(desktop.state).type === 'pending' || desktop.recovering
    return <div className={`idea-desk__preview${live ? '' : ' idea-desk__preview--off'}`} aria-hidden="true">
        {pending ? <Spinner/> : <Icon name="desktop"/>}
    </div>
}

function DesktopCard({desktop, preview, onError, onStarted}: {desktop: VirtualDesktopSession, preview?: string, onError: (message: string) => void, onStarted: (desktop: VirtualDesktopSession) => void}) {
    const [connecting, setConnecting] = useState(false)
    const [starting, setStarting] = useState(false)
    const start = () => {
        setStarting(true)
        AppContext.get().client().virtualDesktop().resumeSessions({
            sessions: [{idea_session_id: desktop.idea_session_id, dcv_session_id: desktop.dcv_session_id}]
        }).then(result => {
            // a refused start comes back in a successful answer
            const failed = result.failed?.[0]
            if (failed) onError(`Could not start ${desktop.name}: ${failed.failure_reason || 'no reason was returned, contact your administrator.'}`)
            else onStarted({...desktop, state: 'RESUMING', ...result.success?.[0]})
        }).catch(error => onError(`Could not start ${desktop.name}: ${error?.message ?? 'unknown error'}`))
            .finally(() => setStarting(false))
    }
    const status = desktopStatus(desktop.state)
    const os = desktop.software_stack?.name ?? desktop.base_os
    const meta = [desktop.server?.instance_type, os].filter(Boolean).join(' · ')
    const up = desktop.state === 'READY' ? uptime(desktop.created_on) : ''
    const connect = () => {
        setConnecting(true)
        getConnectionInfo(AppContext.get().client().virtualDesktop(), {
            idea_session_id: desktop.idea_session_id,
            idea_session_owner: desktop.owner,
            dcv_session_id: desktop.dcv_session_id
        }).then(info => {
            if (!openInNewTab(info)) onError(POPUP_BLOCKED_MESSAGE)
        }).catch(error => onError(`Could not connect to ${desktop.name}: ${error?.message ?? 'unknown error'}`))
            .finally(() => setConnecting(false))
    }
    const stopped = desktop.state === 'STOPPED'
    return <li className="idea-desk">
        <Preview desktop={desktop} image={preview}/>
        <div className="idea-desk__text">
            <span className="idea-desk__name" title={desktop.name}>{desktop.name}</span>
            <div className="idea-desk__state">
                <StatusIndicator type={status.type}>{status.text}</StatusIndicator>
                {up && <span className="idea-desk__up mono">up {up}</span>}
            </div>
            <p className="idea-desk__meta" title={meta}>
                {os && <span>{os}</span>}
                {desktop.server?.instance_type && <span className="mono">{desktop.server.instance_type}</span>}
            </p>
        </div>
        <div className="idea-desk__actions">
            {desktop.state === 'READY' && !desktop.recovering
                && <Button variant="primary" loading={connecting} ariaLabel={`Connect to ${desktop.name}`} onClick={connect}>Connect</Button>}
            {stopped && <Button variant="primary" loading={starting} ariaLabel={`Start ${desktop.name}`} onClick={start}>Start</Button>}
            <DesktopShellButton session={desktop} variant="primary"/>
            {isWaiting(desktop) && <p className="idea-desk__waiting">{waitingText(desktop)}</p>}
            <Button href={DESKTOPS_PATH} ariaLabel={`Manage ${desktop.name}`}>Manage</Button>
        </div>
    </li>
}

/** PBS writes an array job as "31230[]"; people read "31230 · array". */
export const jobIdText = (id?: string) => id?.endsWith('[]') ? `${id.slice(0, -2)} · array` : id ?? ''

/** A list that failed to load: say so where it would have been, with a way to ask again. */
function LoadFailed({what, onRetry}: {what: string, onRetry: () => void}) {
    return <div className="idea-home__failed">
        <p className="idea-home__quiet">Couldn't load your {what}. They'll show here when the portal can reach them.</p>
        <Button onClick={onRetry}>Retry</Button>
    </div>
}

/** On a phone a job is two lines: the name and what it costs, then its id, queue and state. */
function JobList({jobs, rates}: {jobs: SocaJob[], rates?: JobRates}) {
    return <ul className="idea-joblist" aria-label="Your jobs">
        {jobs.map(job => <li key={job.job_id} className="idea-joblist__item">
            <div className="idea-joblist__top">
                <Link href={`${JOBS_PATH}?job_id=${encodeURIComponent(job.job_id ?? '')}`}>{String(job.name ?? job.job_id)}</Link>
                <span className="idea-home__cost"><JobCostSoFar job={job} rates={rates}/></span>
            </div>
            <div className="idea-joblist__meta">
                <span className="mono">{[jobIdText(job.job_id), job.queue].filter(Boolean).join(' · ')}</span>
                <JobState job={job}/>
            </div>
        </li>)}
    </ul>
}

/** The signed-in person's cockpit: connect to what is running, see your jobs, see this month's spend. */
export function HomeCockpit(props: HomeCockpitProps) {
    const context = AppContext.get()
    const desktopsOn = hasAccess(context, 'desktop')
    const jobsOn = hasAccess(context, 'jobs')
    const phone = usePhone()
    const shell = useShell()
    const grid = useRef<HTMLDivElement>(null)
    const columns = useColumns(grid)
    const [desktops, setDesktops] = useState<VirtualDesktopSession[] | null>(null)
    const [jobs, setJobs] = useState<SocaJob[] | null>(null)
    // hourly rates read back from the last month of finished jobs, as My jobs does, so one job has one cost everywhere
    const [rates, setRates] = useState<JobRates>()
    const [jobsTotal, setJobsTotal] = useState<number | null>(null)
    const [desktopsFailed, setDesktopsFailed] = useState(false)
    const [jobsFailed, setJobsFailed] = useState(false)
    const [problem, setProblem] = useState<string | null>(null)
    const mounted = useRef(true)

    const loadDesktops = () => {
        setDesktops(null); setDesktopsFailed(false)
        context.client().virtualDesktop().listSessions({paginator: {page_size: 100}})
            .then(result => mounted.current && setDesktops(result.listing ?? []))
            .catch(() => mounted.current && setDesktopsFailed(true))
    }
    const loadJobs = () => {
        setJobs(null); setJobsFailed(false)
        // shortcut: the summary counts the first 100 active jobs, so past 100 its parts sum below "All N jobs"; page through if anyone runs that many
        context.client().scheduler().listActiveJobs({paginator: {page_size: 100}})
            .then(result => {
                if (!mounted.current) return
                setJobs(result.listing ?? [])
                setJobsTotal(result.paginator?.total ?? result.listing?.length ?? 0)
            })
            .catch(() => mounted.current && setJobsFailed(true))
        context.client().scheduler().listCompletedJobs({
            filters: [],
            paginator: {start: 0, page_size: 200},
            sort_by: {key: 'queue_time', order: 'desc'},
            date_range: {key: 'queue_time', start: new Date(Date.now() - 31 * 86400e3).toISOString(), end: new Date().toISOString()}
        }).then(result => mounted.current && setRates(readJobRates(result.listing ?? []))).catch(() => undefined)
    }

    useEffect(() => {
        mounted.current = true
        if (desktopsOn) loadDesktops()
        if (jobsOn) loadJobs()
        if (terminalEnabled()) void shellStore.loadTargets(context.client().terminal())
        return () => {
            mounted.current = false
        }
    }, []) // eslint-disable-line react-hooks/exhaustive-deps

    // a desktop on its way somewhere is read again until it gets there; a failed read keeps what is shown
    const moving = !!desktops?.some(desktop => desktopStatus(desktop.state).type === 'pending')
    useEffect(() => {
        if (!moving) return
        const timer = setInterval(() => {
            context.client().virtualDesktop().listSessions({paginator: {page_size: 100}})
                .then(result => mounted.current && setDesktops(result.listing ?? []))
                .catch(() => undefined)
        }, DESKTOPS_POLL_MS)
        return () => clearInterval(timer)
    }, [moving]) // eslint-disable-line react-hooks/exhaustive-deps

    const shellOpen = shell.tabs.some(tab => tab.target === 'bastion') && shell.expanded && shell.active === 'bastion'
    const canShell = bastionAvailable(shell)
    const summary = summaryLine(desktopsOn ? desktops : null, jobsOn ? jobs : null)
    const ordered = desktops ? orderDesktops(desktops) : []
    const shown = ordered.slice(0, visibleDesktops(ordered.length, columns))
    const hidden = ordered.length - shown.length
    const previews = usePreviews(shown)
    const jobsShown = (jobs ?? []).slice(0, phone ? JOBS_SHOWN_PHONE : JOBS_SHOWN)

    const shellButton = canShell && <button type="button" title="Opens a shell on the login node, docked below the page"
        className={`ui-btn ui-btn--normal idea-home__shell${shellOpen ? ' idea-home__shell--on' : ''}`} aria-label={SHELL_LABEL} aria-pressed={shellOpen} onClick={() => {
            if (shellOpen) shellStore.setExpanded(false)
            else shellStore.open('bastion', SHELL_LABEL)
        }}><Icon name="command-prompt"/><span className="ui-btn__label">{SHELL_LABEL}</span></button>

    // the app header's Shell button covers wider screens; on a phone it is folded into the account menu, so the page offers it
    const panelShell = phone && canShell
    const header = <Header variant="h1" description={summary ? <Summary text={summary}/> : undefined} actions={<>
        {/* a toggle, so a native button: the kit Button has no pressed state */}
        {panelShell && shellButton}
        {jobsOn && <Button href="#/soca/jobs/submit-job">Submit job</Button>}
        {/* copper stays with the desktops while one can be connected to or started, or is on its way there */}
        {desktopsOn && <Button variant={ordered.some(desktop => desktop.state === 'READY' || desktop.state === 'STOPPED' || isWaiting(desktop)) ? 'normal' : 'primary'} href={LAUNCH_PATH}>Launch desktop</Button>}
    </>}>Home</Header>

    const content = <div className="idea-home">
        {problem && <Alert type="error" dismissible onDismiss={() => setProblem(null)}>{problem}</Alert>}

        {desktopsOn && <Container header={<Header variant="h2" actions={<Link href={DESKTOPS_PATH}>{hidden > 0 ? `All ${ordered.length} desktops` : 'My desktops'}</Link>}>Your desktops</Header>}>
            <div ref={grid}>
                {desktopsOn && desktopsFailed && <LoadFailed what="desktops" onRetry={loadDesktops}/>}
                {desktopsOn && desktops == null && !desktopsFailed && <p className="idea-home__quiet">Reading your desktops…</p>}
                {desktopsOn && desktops?.length === 0 && <EmptyState title="No desktops running" level={3}>
                    Launch one to work in a full session with your applications.
                </EmptyState>}
                {shown.length > 0 && <ul className="idea-desks" style={columns ? {gridTemplateColumns: `repeat(${Math.min(columns, shown.length)}, minmax(0, 560px))`} : undefined}>
                    {shown.map(desktop => <DesktopCard key={desktop.idea_session_id} desktop={desktop} preview={previews.get(desktop.dcv_session_id ?? '')} onError={setProblem}
                        onStarted={started => setDesktops(list => (list ?? []).map(d => d.idea_session_id === started.idea_session_id ? started : d))}/>)}
                </ul>}
            </div>
        </Container>}

        {jobsOn && <Container header={<Header variant="h2" actions={<Link href={JOBS_PATH}>{jobsTotal ? `All ${jobsTotal.toLocaleString()} jobs` : 'My jobs'}</Link>}>Your jobs</Header>}
            footer={!jobsFailed && <span className="idea-home__foot">Jobs you submit with qsub show up here too.</span>}>
            {jobsFailed ? <LoadFailed what="jobs" onRetry={loadJobs}/>
                // nothing to list: the sentence alone, not a table of column headers over it
                : jobs != null && jobs.length === 0 ? <p className="idea-home__quiet">No jobs running or queued.</p>
                : phone && jobs != null && jobs.length > 0
                ? <JobList jobs={jobsShown} rates={rates}/>
                : <Table
                    variant="embedded"
                    cardColumns={false}
                    loading={jobs == null}
                    loadingText="Reading your jobs"
                    items={jobsShown}
                    trackBy="job_id"
                    empty={<p className="idea-home__quiet">No jobs running or queued.</p>}
                    ariaLabels={{tableLabel: 'Your jobs'}}
                    columnDefinitions={[
                        // a share, not the rest of the row: at 1920 the name column would otherwise run 1100px wide
                        {id: 'name', header: 'Job', isRowHeader: true, width: '40%', cell: job => <span className="idea-home__job">
                            <Link href={`${JOBS_PATH}?job_id=${encodeURIComponent(job.job_id ?? '')}`}>{String(job.name ?? job.job_id)}</Link>
                            <span className="mono idea-home__job-id">{jobIdText(job.job_id)}</span>
                        </span>},
                        {id: 'state', header: 'State', width: 160, cell: job => <JobState job={job}/>},
                        {id: 'queue', header: 'Queue', width: 160, cell: job => <span className="mono">{job.queue}</span>},
                        {id: 'cost', header: 'Cost so far', align: 'end', width: COST_SO_FAR_MIN_WIDTH, cell: job => <JobCostSoFar job={job} rates={rates}/>}
                    ]}
                />}
        </Container>}

        <div className="idea-home__spend"><HomeSpend/></div>
    </div>

    return <IdeaAppLayout
        ideaPageId={props.ideaPageId}
        onPageChange={props.onPageChange}
        sideNavHeader={props.sideNavHeader}
        sideNavItems={props.sideNavItems}
        onSideNavChange={props.onSideNavChange}
        onFlashbarChange={props.onFlashbarChange}
        flashbarItems={props.flashbarItems}
        breadcrumbItems={[{text: 'Home', href: ''}]}
        header={header}
        contentType="default"
        content={content}/>
}

export default HomeCockpit
